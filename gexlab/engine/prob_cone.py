"""Forward implied probability cone and Tempest-Lite volatility metrics.

Built strictly from cached option chain volatility metrics (term structure and
25-delta skew). Zero additional /chains requests. Never modifies bsm.py, gex.py,
calendar.py, store.py, or gexlab.db.

Note: all outputs represent implied distributions derived from option pricing,
not price forecasts.
"""
from __future__ import annotations

import math
from datetime import date, datetime, time, timedelta
from typing import Any

from gexlab.engine import voldrift
from gexlab.engine.calendar import NY, UTC, TradingCalendar, settlement_dt
from gexlab.models import Chain

TRADING_HOURS_PER_DAY = 6.5
TRADING_DAYS_PER_YEAR = 252.0
TRADING_DAY_SEC = TRADING_HOURS_PER_DAY * 3600.0
TRADING_YEAR_SEC = TRADING_DAYS_PER_YEAR * TRADING_DAY_SEC

Z_P10 = -1.2816
Z_P25 = -0.6745
Z_P75 = 0.6745
Z_P90 = 1.2816
Z_1SIG_LOW = -1.0
Z_1SIG_HIGH = 1.0
Z_2SIG_LOW = -2.0
Z_2SIG_HIGH = 2.0

WEIGHT_NORM_Z = 0.6745
TERMINAL_WINDOW_MIN = 10.0
SHORT_HORIZON_GUARD_MIN = 30.0
IV_CLAMP_RATIO = 2.0

HORIZON_TARGETS: tuple[tuple[str, float, float, float], ...] = (
    # (label, target_trading_days, match_min_td, match_max_td)
    ("1D", 1.0, 0.5, 2.0),
    ("1W", 5.0, 3.0, 7.5),
    ("30D", 21.0, 15.0, 30.0),
    ("3M", 63.0, 45.0, 85.0),
)


def _as_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _session_bounds_utc(d: date, cal: TradingCalendar | None) -> tuple[datetime, datetime] | None:
    """Return (open_utc, close_utc) for date d if it is a trading session, else None."""
    if cal is not None:
        if not cal.is_session(d):
            return None
        sess = cal.sessions.get(d)
        open_t = sess.open if sess is not None else time(9, 30)
        close_t = cal.close_time(d)
    else:
        if d.weekday() >= 5:
            return None
        open_t = time(9, 30)
        close_t = time(16, 0)
    open_utc = datetime.combine(d, open_t, NY).astimezone(UTC)
    close_utc = datetime.combine(d, close_t, NY).astimezone(UTC)
    if close_utc <= open_utc:
        return None
    return open_utc, close_utc


def rth_seconds_between(
    start_dt: datetime,
    end_dt: datetime,
    cal: TradingCalendar | None = None,
) -> float:
    """Exact regular-trading-hours seconds between start_dt and end_dt.

    Uses read-only calendar close_time(d) so early-close sessions (e.g. 13:00 ET)
    are truncated accurately instead of assuming a flat 6.5h session.
    """
    s_utc = _as_utc(start_dt)
    e_utc = _as_utc(end_dt)
    if e_utc <= s_utc:
        return 0.0

    start_day = s_utc.astimezone(NY).date()
    end_day = e_utc.astimezone(NY).date()
    total = 0.0

    if cal is not None and cal.covered is not None and cal.covered[0] <= start_day and cal.covered[1] >= end_day:
        days = cal.sessions_between(start_day, end_day)
    else:
        days = []
        cur = start_day
        while cur <= end_day:
            days.append(cur)
            cur += timedelta(days=1)

    for d in days:
        bounds = _session_bounds_utc(d, cal)
        if bounds is None:
            continue
        open_utc, close_utc = bounds
        lo = s_utc if s_utc > open_utc else open_utc
        hi = e_utc if e_utc < close_utc else close_utc
        if hi > lo:
            total += (hi - lo).total_seconds()
    return total


def trading_years_between(
    start_dt: datetime,
    end_dt: datetime,
    cal: TradingCalendar | None = None,
) -> float:
    """RTH trading years between start_dt and end_dt on the 252 * 6.5h basis."""
    return rth_seconds_between(start_dt, end_dt, cal) / TRADING_YEAR_SEC


def trading_dte_days(
    as_of: datetime,
    expiry: date,
    settlement: str,
    cal: TradingCalendar | None = None,
) -> float:
    """RTH trading days remaining from as_of to settlement."""
    settle_utc = settlement_dt(expiry, settlement, cal)
    return rth_seconds_between(as_of, settle_utc, cal) / TRADING_DAY_SEC


def _is_market_open(ts: datetime, cal: TradingCalendar | None) -> bool:
    ts_utc = _as_utc(ts)
    if cal is not None:
        return cal.market_open(ts_utc)
    ny = ts_utc.astimezone(NY)
    if ny.weekday() >= 5:
        return False
    t = ny.time().replace(microsecond=0)
    return time(9, 30) <= t < time(16, 0)


def _skew_weight(z: float) -> float:
    return min(1.0, abs(z) / WEIGHT_NORM_Z)


def _lognormal_price(spot: float, sigma: float, t_years: float, z: float) -> float:
    return spot * math.exp(-0.5 * sigma * sigma * t_years + sigma * math.sqrt(t_years) * z)


def _is_finite_pos(val: float | None) -> bool:
    return val is not None and math.isfinite(val) and val > 0.0


def _monotonic_ok(spot: float, vals: dict[str, float]) -> bool:
    if not all(math.isfinite(v) and v > 0.0 for v in vals.values()):
        return False
    sig_ok = (
        vals["sigma2_low"] <= vals["sigma1_low"] <= spot <= vals["sigma1_high"] <= vals["sigma2_high"]
    )
    pct_ok = vals["p10"] <= vals["p25"] <= spot <= vals["p75"] <= vals["p90"]
    return sig_ok and pct_ok


def compute_quantile_band(
    spot: float,
    t_trading_years: float,
    iv_atm_pct: float,
    *,
    put_25d_iv_pct: float | None = None,
    call_25d_iv_pct: float | None = None,
    iv_expiry: str | None = None,
    skew_expiry: str | None = None,
    remaining_min: float | None = None,
) -> dict[str, Any] | None:
    """Compute Skew-Adjusted Lognormal quantile band with strict monotonicity guard.

    Falls back to pure symmetric lognormal (method='lognormal_fallback') if 25d skew
    is missing, non-positive after blending, or produces non-monotonic bands.
    """
    if not _is_finite_pos(spot) or not _is_finite_pos(t_trading_years) or not _is_finite_pos(iv_atm_pct):
        return None

    sigma_atm = float(iv_atm_pct) / 100.0
    z_map = {
        "p10": Z_P10,
        "p25": Z_P25,
        "p75": Z_P75,
        "p90": Z_P90,
        "sigma1_low": Z_1SIG_LOW,
        "sigma1_high": Z_1SIG_HIGH,
        "sigma2_low": Z_2SIG_LOW,
        "sigma2_high": Z_2SIG_HIGH,
    }

    method = "lognormal_fallback"
    used_put_pct: float | None = None
    used_call_pct: float | None = None
    raw_vals: dict[str, float] | None = None

    if _is_finite_pos(put_25d_iv_pct) and _is_finite_pos(call_25d_iv_pct):
        sig_p25 = float(put_25d_iv_pct) / 100.0
        sig_c25 = float(call_25d_iv_pct) / 100.0
        candidate: dict[str, float] = {}
        valid_skew = True
        for key, z in z_map.items():
            w = _skew_weight(z)
            wing = (sig_p25 - sigma_atm) if z < 0.0 else (sig_c25 - sigma_atm)
            sig_eff = sigma_atm + w * wing
            if not _is_finite_pos(sig_eff):
                valid_skew = False
                break
            px = _lognormal_price(float(spot), sig_eff, float(t_trading_years), z)
            if not _is_finite_pos(px):
                valid_skew = False
                break
            candidate[key] = px
        if valid_skew and _monotonic_ok(float(spot), candidate):
            raw_vals = candidate
            method = "skew_lognormal"
            used_put_pct = round(float(put_25d_iv_pct), 2)
            used_call_pct = round(float(call_25d_iv_pct), 2)

    if raw_vals is None:
        raw_vals = {
            key: _lognormal_price(float(spot), sigma_atm, float(t_trading_years), z)
            for key, z in z_map.items()
        }
        if not all(_is_finite_pos(v) for v in raw_vals.values()):
            return None

    return {
        "available": True,
        "status": "ok",
        "method": method,
        "spot": round(float(spot), 4),
        "t_trading_years": round(float(t_trading_years), 8),
        "remaining_min": round(float(remaining_min), 1) if remaining_min is not None else None,
        "iv_atm_pct": round(float(iv_atm_pct), 2),
        "iv_expiry": iv_expiry,
        "skew_expiry": skew_expiry if method == "skew_lognormal" else None,
        "put_25d_iv_pct": used_put_pct,
        "call_25d_iv_pct": used_call_pct,
        **{k: round(v, 4) for k, v in raw_vals.items()},
    }


def _pick_skew_for_cone(skew: list[dict]) -> dict | None:
    """Pick nearest non-0DTE 25d skew entry (dte_days >= 0.75)."""
    valid = [
        s for s in skew
        if s.get("dte_days", 0.0) >= 0.75
        and _is_finite_pos(s.get("put_25d_iv_pct"))
        and _is_finite_pos(s.get("call_25d_iv_pct"))
    ]
    if not valid:
        return None
    return min(valid, key=lambda s: s["dte_days"])


def _select_cone_iv(
    term: list[dict],
    sess_day: date,
    mode: str,
    remaining_min: float | None,
) -> tuple[dict | None, bool, bool]:
    """Select ATM IV point for the cone.

    Returns (point, terminal_window, iv_clamped_from_0dte).
    """
    usable = [p for p in term if _is_finite_pos(p.get("atm_iv_pct"))]
    if not usable:
        return None, False, False

    sess_iso = sess_day.isoformat()
    zero_candidates = [p for p in usable if p.get("expiry") == sess_iso]
    zero_pt = next((p for p in zero_candidates if p.get("settlement") == "PM"), None)
    if zero_pt is None and zero_candidates:
        zero_pt = zero_candidates[0]

    non_zero = [p for p in usable if p.get("expiry", "") > sess_iso or p.get("dte_days", 0.0) >= 0.75]
    next_pt = min(non_zero, key=lambda p: p["dte_days"]) if non_zero else None

    if mode != "live":
        return (next_pt or usable[0]), False, False

    rem = 0.0 if remaining_min is None else float(remaining_min)
    terminal_window = rem < TERMINAL_WINDOW_MIN
    iv_clamped = False

    if (
        terminal_window
        and zero_pt is not None
        and next_pt is not None
        and float(zero_pt["atm_iv_pct"]) > IV_CLAMP_RATIO * float(next_pt["atm_iv_pct"])
    ):
        return next_pt, True, True

    if rem >= SHORT_HORIZON_GUARD_MIN and zero_pt is not None:
        return zero_pt, terminal_window, False

    return (next_pt or zero_pt or usable[0]), terminal_window, iv_clamped


def build_prob_cone(
    chain: Chain,
    cal: TradingCalendar | None = None,
    *,
    term: list[dict] | None = None,
    skew: list[dict] | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Build short-horizon forward implied probability cone (+30m, +1h, to_close)."""
    ref_dt = _as_utc(now if now is not None else chain.valuation)
    sess_day = voldrift.session_day(cal, ref_dt) if cal is not None else ref_dt.astimezone(NY).date()
    spot = float(chain.spot.price) if chain.spot is not None else 0.0
    term_pts = term if term is not None else []
    skew_pts = skew if skew is not None else []

    is_eth = getattr(chain, "session_mode", None) == "eth_es_implied"
    if is_eth:
        mode = "eth_frozen_iv"
    elif _is_market_open(ref_dt, cal):
        mode = "live"
    else:
        mode = "market_closed"

    bounds = _session_bounds_utc(sess_day, cal)
    close_utc = bounds[1] if bounds is not None else datetime.combine(sess_day, time(16, 0), NY).astimezone(UTC)
    remaining_min: float | None = None
    if mode == "live":
        remaining_min = max(0.0, (close_utc - ref_dt).total_seconds() / 60.0)

    iv_pt, terminal_window, iv_clamped = _select_cone_iv(term_pts, sess_day, mode, remaining_min)
    skew_ref = _pick_skew_for_cone(skew_pts)

    if not _is_finite_pos(spot) or iv_pt is None:
        return {
            "available": False,
            "mode": mode,
            "spot": round(spot, 4) if _is_finite_pos(spot) else None,
            "method": None,
            "iv_atm_pct": None,
            "iv_expiry": None,
            "skew_expiry": None,
            "put_25d_iv_pct": None,
            "call_25d_iv_pct": None,
            "remaining_min": round(remaining_min, 1) if remaining_min is not None else None,
            "terminal_window": terminal_window,
            "iv_clamped_from_0dte": iv_clamped,
            "frozen_iv": mode != "live",
            "clock_basis": "rth_252x6.5h",
            "horizons": {},
            "next_session_1d": None,
            "reason": "insufficient_iv_or_spot",
            "note": "Implied distribution, not a forecast.",
        }

    iv_atm_pct = float(iv_pt["atm_iv_pct"])
    iv_expiry = iv_pt.get("expiry")
    put_25d = float(skew_ref["put_25d_iv_pct"]) if skew_ref is not None else None
    call_25d = float(skew_ref["call_25d_iv_pct"]) if skew_ref is not None else None
    skew_expiry = skew_ref.get("expiry") if skew_ref is not None else None

    horizons: dict[str, dict[str, Any]] = {}
    next_session_1d: dict[str, Any] | None = None
    top_method = "lognormal_fallback"

    if mode == "live" and remaining_min is not None:
        # +30m horizon
        if remaining_min < 30.0:
            horizons["+30m"] = {
                "label": "+30m",
                "available": False,
                "status": "exceeds_close",
                "remaining_min": round(remaining_min, 1),
            }
        else:
            t30 = trading_years_between(ref_dt, ref_dt + timedelta(minutes=30), cal)
            b30 = compute_quantile_band(
                spot, t30, iv_atm_pct,
                put_25d_iv_pct=put_25d, call_25d_iv_pct=call_25d,
                iv_expiry=iv_expiry, skew_expiry=skew_expiry, remaining_min=30.0,
            )
            if b30 is not None:
                horizons["+30m"] = {"label": "+30m", **b30}
                top_method = b30["method"]
            else:
                horizons["+30m"] = {"label": "+30m", "available": False, "status": "unavailable"}

        # +1h horizon (always exceeds_close when remaining_min < 60, which includes < 30)
        if remaining_min < 60.0:
            horizons["+1h"] = {
                "label": "+1h",
                "available": False,
                "status": "exceeds_close",
                "remaining_min": round(remaining_min, 1),
            }
        else:
            t60 = trading_years_between(ref_dt, ref_dt + timedelta(minutes=60), cal)
            b60 = compute_quantile_band(
                spot, t60, iv_atm_pct,
                put_25d_iv_pct=put_25d, call_25d_iv_pct=call_25d,
                iv_expiry=iv_expiry, skew_expiry=skew_expiry, remaining_min=60.0,
            )
            if b60 is not None:
                horizons["+1h"] = {"label": "+1h", **b60}
                top_method = b60["method"]
            else:
                horizons["+1h"] = {"label": "+1h", "available": False, "status": "unavailable"}

        # to_close horizon
        t_close = trading_years_between(ref_dt, close_utc, cal)
        b_close = compute_quantile_band(
            spot, t_close, iv_atm_pct,
            put_25d_iv_pct=put_25d, call_25d_iv_pct=call_25d,
            iv_expiry=iv_expiry, skew_expiry=skew_expiry, remaining_min=remaining_min,
        )
        if b_close is not None:
            horizons["to_close"] = {"label": "to_close", **b_close, "terminal_window": terminal_window}
            top_method = b_close["method"]
        else:
            horizons["to_close"] = {"label": "to_close", "available": False, "status": "unavailable"}
    else:
        closed_status = mode
        for lbl in ("+30m", "+1h", "to_close"):
            horizons[lbl] = {
                "label": lbl,
                "available": False,
                "status": closed_status,
                "frozen_iv": True,
            }
        t_1d = 1.0 / TRADING_DAYS_PER_YEAR
        b_next = compute_quantile_band(
            spot, t_1d, iv_atm_pct,
            put_25d_iv_pct=put_25d, call_25d_iv_pct=call_25d,
            iv_expiry=iv_expiry, skew_expiry=skew_expiry, remaining_min=None,
        )
        if b_next is not None:
            next_session_1d = {
                "label": "next_session_1d",
                "frozen_iv": True,
                **b_next,
            }
            top_method = b_next["method"]

    has_any = any(h.get("available") for h in horizons.values()) or (next_session_1d is not None)
    return {
        "available": has_any,
        "mode": mode,
        "spot": round(spot, 4),
        "method": top_method,
        "iv_atm_pct": round(iv_atm_pct, 2),
        "iv_expiry": iv_expiry,
        "skew_expiry": skew_expiry if top_method == "skew_lognormal" else None,
        "put_25d_iv_pct": round(put_25d, 2) if (top_method == "skew_lognormal" and put_25d is not None) else None,
        "call_25d_iv_pct": round(call_25d, 2) if (top_method == "skew_lognormal" and call_25d is not None) else None,
        "remaining_min": round(remaining_min, 1) if remaining_min is not None else None,
        "terminal_window": terminal_window,
        "iv_clamped_from_0dte": iv_clamped,
        "frozen_iv": mode != "live",
        "clock_basis": "rth_252x6.5h",
        "horizons": horizons,
        "next_session_1d": next_session_1d,
        "note": "Implied distribution, not a forecast.",
    }


def compute_horizon_moves(
    spot: float,
    term: list[dict],
    as_of: datetime,
    cal: TradingCalendar | None = None,
) -> list[dict[str, Any]]:
    """Compute implied 1-sigma price moves for 1D, 1W, 30D, and 3M horizons.

    Because the cached chain covers WINDOW_DAYS (0 to 7 calendar days), horizons
    without a real matching expiry scale the reference ATM IV (nearest dte >= 7,
    otherwise farthest available expiry) by sqrt(T_target / T_ref) and mark
    proxy_scaled = True.
    """
    if not _is_finite_pos(spot) or not term:
        return []

    enriched: list[dict[str, Any]] = []
    for p in term:
        iv_pct = p.get("atm_iv_pct")
        exp_str = p.get("expiry")
        st = p.get("settlement", "PM")
        if not _is_finite_pos(iv_pct) or not exp_str:
            continue
        try:
            exp_d = date.fromisoformat(exp_str)
            td = trading_dte_days(as_of, exp_d, st, cal)
        except Exception:  # noqa: BLE001
            td = float(p.get("dte_days", 0.0)) * (TRADING_DAYS_PER_YEAR / 365.0)
        if td <= 0.0:
            td = max(0.01, float(p.get("dte_days", 0.0)) * (TRADING_DAYS_PER_YEAR / 365.0))
        enriched.append({
            **p,
            "trading_dte_days": td,
        })

    if not enriched:
        return []

    ge7 = [p for p in enriched if float(p.get("dte_days", 0.0)) >= 7.0]
    if ge7:
        ref_pt = min(ge7, key=lambda p: abs(float(p["dte_days"]) - 30.0))
    else:
        ref_pt = max(enriched, key=lambda p: float(p.get("dte_days", 0.0)))

    ref_td = float(ref_pt["trading_dte_days"])
    t_ref = max(ref_td / TRADING_DAYS_PER_YEAR, 1e-6)
    ref_iv = float(ref_pt["atm_iv_pct"]) / 100.0

    out: list[dict[str, Any]] = []
    for label, target_td, min_td, max_td in HORIZON_TARGETS:
        t_target = target_td / TRADING_DAYS_PER_YEAR
        matches = [p for p in enriched if min_td <= p["trading_dte_days"] <= max_td]
        if matches:
            chosen = min(matches, key=lambda p: abs(p["trading_dte_days"] - target_td))
            iv_pct = float(chosen["atm_iv_pct"])
            iv_dec = iv_pct / 100.0
            move_frac = iv_dec * math.sqrt(t_target)
            out.append({
                "horizon": label,
                "iv_pct": round(iv_pct, 2),
                "move_pct": round(move_frac * 100.0, 2),
                "move_abs": round(float(spot) * move_frac, 2),
                "expiry": chosen["expiry"],
                "proxy_scaled": False,
                "trading_dte_days": round(float(chosen["trading_dte_days"]), 2),
                "target_trading_days": target_td,
            })
        else:
            ref_move_frac = ref_iv * math.sqrt(t_ref)
            scaled_move_frac = ref_move_frac * math.sqrt(t_target / t_ref)
            out.append({
                "horizon": label,
                "iv_pct": round(float(ref_pt["atm_iv_pct"]), 2),
                "move_pct": round(scaled_move_frac * 100.0, 2),
                "move_abs": round(float(spot) * scaled_move_frac, 2),
                "expiry": ref_pt["expiry"],
                "proxy_scaled": True,
                "trading_dte_days": round(target_td, 2),
                "target_trading_days": target_td,
            })
    return out


def compute_skew_tilt(
    skew: list[dict],
    term: list[dict],
    skew_ref: dict | None = None,
    ref_pt: dict | None = None,
) -> dict[str, Any]:
    """Compute wing premiums relative to ATM and normalized 25-delta Call/Put tilt."""
    chosen_skew = skew_ref
    if chosen_skew is None and skew:
        ge3 = [s for s in skew if s.get("dte_days", 0.0) >= 3.0]
        chosen_skew = ge3[0] if ge3 else skew[0]

    if chosen_skew is None:
        return {
            "available": False,
            "expiry": None,
            "settlement": None,
            "dte_days": None,
            "atm_iv_pct": None,
            "put_wing_pts": None,
            "call_wing_pts": None,
            "tilt_pts": None,
            "tilt_norm": None,
        }

    exp = chosen_skew.get("expiry")
    st = chosen_skew.get("settlement")
    match_term = next(
        (p for p in term if p.get("expiry") == exp and p.get("settlement") == st),
        None,
    )
    if match_term is None and ref_pt is not None:
        match_term = ref_pt

    put_iv = chosen_skew.get("put_25d_iv_pct")
    call_iv = chosen_skew.get("call_25d_iv_pct")
    atm_iv = match_term.get("atm_iv_pct") if match_term is not None else None

    if not (_is_finite_pos(put_iv) and _is_finite_pos(call_iv) and _is_finite_pos(atm_iv)):
        return {
            "available": False,
            "expiry": exp,
            "settlement": st,
            "dte_days": chosen_skew.get("dte_days"),
            "atm_iv_pct": round(float(atm_iv), 2) if _is_finite_pos(atm_iv) else None,
            "put_wing_pts": None,
            "call_wing_pts": None,
            "tilt_pts": None,
            "tilt_norm": None,
        }

    p_f = float(put_iv)
    c_f = float(call_iv)
    a_f = float(atm_iv)
    tilt = p_f - c_f
    return {
        "available": True,
        "expiry": exp,
        "settlement": st,
        "dte_days": chosen_skew.get("dte_days"),
        "atm_iv_pct": round(a_f, 2),
        "put_wing_pts": round(p_f - a_f, 2),
        "call_wing_pts": round(c_f - a_f, 2),
        "tilt_pts": round(tilt, 2),
        "tilt_norm": round(tilt / a_f, 4) if a_f > 0 else None,
    }


def compute_sigma_today(
    spot: float,
    prev_close: float | None,
    prev_close_date: str | None,
    term: list[dict],
    *,
    is_eth: bool = False,
) -> dict[str, Any]:
    """Compute today's spot move expressed in 1-day implied sigma units vs prev_close."""
    if not _is_finite_pos(spot):
        return {"available": False, "reason": "spot_unavailable", "eth": bool(is_eth)}
    if not _is_finite_pos(prev_close) or not prev_close_date:
        return {"available": False, "reason": "prev_close_unavailable", "eth": bool(is_eth)}
    usable = [p for p in term if _is_finite_pos(p.get("atm_iv_pct"))]
    if not usable:
        return {"available": False, "reason": "iv_unavailable", "eth": bool(is_eth)}

    # Prefer ~1D expiry (dte >= 0.75 closest to 1.0 trading/calendar day)
    ge_075 = [p for p in usable if float(p.get("dte_days", 0.0)) >= 0.75]
    iv_pt = min(ge_075, key=lambda p: abs(float(p["dte_days"]) - 1.0)) if ge_075 else usable[0]
    iv_pct = float(iv_pt["atm_iv_pct"])

    pc = float(prev_close)
    sp = float(spot)
    sigma_1d_abs = pc * (iv_pct / 100.0) / math.sqrt(TRADING_DAYS_PER_YEAR)
    if not _is_finite_pos(sigma_1d_abs):
        return {"available": False, "reason": "invalid_sigma", "eth": bool(is_eth)}

    move_abs = sp - pc
    move_pct = (move_abs / pc) * 100.0
    move_sigma = move_abs / sigma_1d_abs
    return {
        "available": True,
        "prev_close": round(pc, 4),
        "prev_close_date": str(prev_close_date),
        "spot": round(sp, 4),
        "move_abs": round(move_abs, 4),
        "move_pct": round(move_pct, 3),
        "sigma_1d_abs": round(sigma_1d_abs, 4),
        "move_sigma": round(move_sigma, 2),
        "iv_atm_pct": round(iv_pct, 2),
        "iv_source_expiry": iv_pt.get("expiry"),
        "eth": bool(is_eth),
    }
