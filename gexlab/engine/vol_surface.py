"""Volatility surface analytics built strictly from the cached option chain.

Zero additional ``/chains`` requests: reuses ``service.cached_chain(ticker)``,
``voldrift.own_iv()``, ``voldrift.atm_iv()``, and ``bsm.delta()`` (read-only).
Never modifies core GEX calculations, ``bsm.py``, ``gex.py``, or ``store.py``.
"""
from __future__ import annotations

import json
import logging
import math
import threading
import time as _time
from datetime import date, datetime, timedelta
from pathlib import Path

from gexlab import config, vol_archive
from gexlab.engine import bsm, prob_cone, voldrift
from gexlab.engine.calendar import NY, TradingCalendar, settlement_dt
from gexlab.models import Chain
from gexlab.sources.base import atomic_write_bytes

log = logging.getLogger(__name__)

_RV_CACHE_FILE: Path = config.CACHE_DIR / "rv20_cache.json"
_RV_TTL_S = 86400.0
_RV_LOCK = threading.Lock()
_RV_MEM: dict[tuple[str, str], dict] = {}


def _dte_days(expiry: date, settlement: str, chain: Chain, cal: TradingCalendar | None) -> float:
    if cal is not None:
        settle = settlement_dt(expiry, settlement, cal)
        return (settle - chain.valuation).total_seconds() / 86400.0
    return float((expiry - chain.valuation.date()).days)


def _expiry_settlements(chain: Chain) -> list[tuple[date, str]]:
    by_exp: dict[date, set[str]] = {}
    for c in chain.contracts:
        by_exp.setdefault(c.expiry, set()).add(c.settlement)
    return [(d, "PM" if "PM" in sts else "AM") for d, sts in sorted(by_exp.items())]


def compute_term_structure(chain: Chain, cal: TradingCalendar | None = None) -> list[dict]:
    """Per-expiry ATM implied volatility curve (IV in percent)."""
    spot = float(chain.spot.price)
    if spot <= 0:
        return []
    out: list[dict] = []
    for exp, st in _expiry_settlements(chain):
        dte = _dte_days(exp, st, chain, cal)
        if dte <= 0.0:
            continue
        atm, _reason = voldrift.atm_iv(
            chain.contracts,
            spot,
            exp,
            st,
            band=max(config.VOL_DRIFT_BAND, 0.05),
            min_usable=2,
        )
        if atm is None or atm.iv <= 0 or not math.isfinite(atm.iv):
            continue
        out.append({
            "expiry": exp.isoformat(),
            "settlement": st,
            "dte_days": round(dte, 2),
            "atm_iv_pct": round(atm.iv * 100.0, 2),
            "usable": atm.usable,
        })
    return out


def compute_skew_25d(
    chain: Chain,
    cal: TradingCalendar | None = None,
    *,
    min_dte_days: float = 0.75,
) -> list[dict]:
    """Per-expiry 25-delta skew (``put_iv - call_iv`` in vol pts, ``put_iv / call_iv`` ratio).

    Automatically filters out 0DTE expiries (``expiry <= session_date`` or ``dte < min_dte_days``).
    """
    spot = float(chain.spot.price)
    if spot <= 0:
        return []
    sess_day = voldrift.session_day(cal, chain.valuation) if cal is not None else chain.valuation.date()
    out: list[dict] = []
    for exp, st in _expiry_settlements(chain):
        if exp <= sess_day:
            continue
        dte = _dte_days(exp, st, chain, cal)
        if dte < min_dte_days:
            continue
        t_years = dte / 365.0
        best_put: tuple[float, float, float, float] | None = None   # (dist, delta, iv, strike)
        best_call: tuple[float, float, float, float] | None = None
        for c in chain.contracts:
            if c.expiry != exp or c.settlement != st or c.strike <= 0:
                continue
            iv = voldrift.own_iv(c)
            if iv is None or iv <= 0:
                continue
            try:
                d = bsm.delta(spot, float(c.strike), t_years, 0.0, iv, c.type, 0.0)
            except (ValueError, ZeroDivisionError, OverflowError):
                continue
            if not math.isfinite(d):
                continue
            if c.type == "put" and -0.45 <= d <= -0.08:
                dist = abs(d + 0.25)
                if best_put is None or dist < best_put[0]:
                    best_put = (dist, d, iv, float(c.strike))
            elif c.type == "call" and 0.08 <= d <= 0.45:
                dist = abs(d - 0.25)
                if best_call is None or dist < best_call[0]:
                    best_call = (dist, d, iv, float(c.strike))
        if best_put is None or best_call is None:
            continue
        put_iv_pct = best_put[2] * 100.0
        call_iv_pct = best_call[2] * 100.0
        skew_pts = put_iv_pct - call_iv_pct
        pc_ratio = put_iv_pct / call_iv_pct if call_iv_pct > 0 else None
        out.append({
            "expiry": exp.isoformat(),
            "settlement": st,
            "dte_days": round(dte, 2),
            "put_25d_iv_pct": round(put_iv_pct, 2),
            "call_25d_iv_pct": round(call_iv_pct, 2),
            "put_strike": best_put[3],
            "call_strike": best_call[3],
            "put_delta": round(best_put[1], 3),
            "call_delta": round(best_call[1], 3),
            "skew_pts": round(skew_pts, 2),
            "pc_ratio": round(pc_ratio, 3) if pc_ratio is not None else None,
        })
    return out


def compute_rv20_from_closes(closes: list[float], window: int = 20) -> float | None:
    """Annualized 20-day realized volatility (percent) from chronological close prices."""
    clean = [float(x) for x in closes if x is not None and math.isfinite(x) and x > 0]
    if len(clean) < window + 1:
        return None
    tail = clean[-(window + 1):]
    rets = [math.log(tail[i] / tail[i - 1]) for i in range(1, len(tail))]
    mean = sum(rets) / len(rets)
    var = sum((r - mean) ** 2 for r in rets) / max(1, len(rets) - 1)
    rv = math.sqrt(var) * math.sqrt(252.0) * 100.0
    return round(rv, 2) if math.isfinite(rv) else None


def _is_valid_rv_ts(val: object) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)


def _read_rv_disk() -> dict:
    try:
        if _RV_CACHE_FILE.exists():
            raw = json.loads(_RV_CACHE_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return raw
            log.warning("rv20 cache root is not a JSON object (%s); ignoring", type(raw).__name__)
    except Exception:  # noqa: BLE001
        pass
    return {}


def _write_rv_disk(data: dict) -> None:
    try:
        atomic_write_bytes(_RV_CACHE_FILE, json.dumps(data).encode("utf-8"))
    except Exception:  # noqa: BLE001
        pass


def _fetch_daily_closes_default(ticker: str, last_completed: date) -> tuple[list[float], str]:
    """Fetch ~45 calendar days of daily closes once per session (Schwab preferred, Alpaca fallback)."""
    start = last_completed - timedelta(days=50)
    try:
        from gexlab.sources import schwab
        if schwab.connected():
            client = schwab._client(schwab._creds_or_raise())
            r = client.price_history(
                schwab.market_symbol(ticker),
                periodType="month",
                frequencyType="daily",
                frequency=1,
                startDate=datetime.combine(start, datetime.min.time()),
                endDate=datetime.combine(last_completed + timedelta(days=1), datetime.min.time()),
                needExtendedHoursData=False,
            )
            if r.status_code == 200:
                candles = (r.json() or {}).get("candles") or []
                closes = []
                for c in candles:
                    if c.get("close") is None:
                        continue
                    dt_ms = c.get("datetime")
                    if dt_ms is not None:
                        try:
                            bar_day = datetime.fromtimestamp(float(dt_ms) / 1000.0, tz=NY).date()
                            if bar_day > last_completed:
                                continue
                        except (TypeError, ValueError, OSError):
                            pass
                    closes.append(float(c["close"]))
                if len(closes) >= 21:
                    return closes, f"schwab_daily ({ticker})"
    except Exception as exc:  # noqa: BLE001
        log.debug("RV20 schwab daily fetch skipped for %s: %s", ticker, exc)

    # Fallback: Alpaca daily bars (uses ETF proxy for index tickers since Alpaca has no index bars).
    sym = ticker
    label = f"alpaca_daily ({ticker})"
    if ticker in config.ALPACA_INDEX:
        sym = config.ALPACA_INDEX[ticker]["etf"]
        label = f"alpaca_daily ({sym} proxy)"
    try:
        from gexlab import magnitude
        bars = magnitude.fetch_daily_bars(sym, start, last_completed, adjustment="split")
        closes = []
        for b in bars:
            if b.get("c") is None:
                continue
            t_raw = b.get("t")
            if t_raw is not None:
                try:
                    bar_day = datetime.fromisoformat(str(t_raw).replace("Z", "+00:00")).astimezone(NY).date()
                    if bar_day > last_completed:
                        continue
                except (TypeError, ValueError):
                    pass
            closes.append(float(b["c"]))
        if len(closes) >= 21:
            return closes, label
    except Exception as exc:  # noqa: BLE001
        log.debug("RV20 alpaca daily fetch skipped for %s: %s", sym, exc)
    return [], "unavailable"


def _extract_prev_close(closes: list[float]) -> float | None:
    clean = [float(x) for x in closes if x is not None and math.isfinite(x) and x > 0]
    return round(clean[-1], 4) if clean else None


def get_rv20(
    ticker: str,
    last_completed: date,
    *,
    fetch_closes=None,
    clock=_time.time,
) -> dict:
    """24h-cached RV20 and prev_close lookup for ``ticker`` as of ``last_completed``."""
    sym = ticker.upper()
    if config.is_demo() and fetch_closes is None:
        return {
            "rv20_pct": 14.2,
            "source": "demo_fixture",
            "as_of": last_completed.isoformat(),
            "available": True,
            "prev_close": None,
            "prev_close_date": None,
        }

    day_key = last_completed.isoformat()
    cache_key = (sym, day_key)
    now_s = clock()
    with _RV_LOCK:
        mem = _RV_MEM.get(cache_key)
        if mem and _is_valid_rv_ts(mem.get("_ts")) and (now_s - mem["_ts"]) < _RV_TTL_S:
            return {
                **{k: v for k, v in mem.items() if k != "_ts"},
                "prev_close": mem.get("prev_close"),
                "prev_close_date": mem.get("prev_close_date"),
            }
        if fetch_closes is None:
            disk = _read_rv_disk()
            entry = disk.get(f"{sym}:{day_key}")
            if (
                isinstance(entry, dict)
                and _is_valid_rv_ts(entry.get("_ts"))
                and (now_s - entry["_ts"]) < _RV_TTL_S
            ):
                _RV_MEM[cache_key] = entry
                # Backward compatible with older cache entries lacking prev_close.
                return {
                    **{k: v for k, v in entry.items() if k != "_ts"},
                    "prev_close": entry.get("prev_close"),
                    "prev_close_date": entry.get("prev_close_date"),
                }

    loader = fetch_closes or _fetch_daily_closes_default
    try:
        closes, source = loader(sym, last_completed)
    except Exception as exc:  # noqa: BLE001
        log.debug("RV20 loader failed for %s: %s", sym, exc)
        closes, source = [], "error"
    rv = compute_rv20_from_closes(closes)
    prev_close = _extract_prev_close(closes)
    result = {
        "available": rv is not None,
        "rv20_pct": rv,
        "source": source,
        "as_of": day_key,
        "prev_close": prev_close,
        "prev_close_date": day_key if prev_close is not None else None,
    }
    if rv is not None:
        stored = {**result, "_ts": now_s}
        with _RV_LOCK:
            _RV_MEM[cache_key] = stored
            if fetch_closes is None:
                disk = _read_rv_disk()
                disk[f"{sym}:{day_key}"] = stored
                _write_rv_disk(disk)
    return result


def _pick_reference_point(term: list[dict], target_dte: float = 30.0) -> dict | None:
    if not term:
        return None
    non_short = [p for p in term if p["dte_days"] >= 7.0]
    if non_short:
        return min(non_short, key=lambda p: abs(p["dte_days"] - target_dte))
    non_zero = [p for p in term if p["dte_days"] >= 0.75]
    if non_zero:
        return max(non_zero, key=lambda p: p["dte_days"])
    return term[0]


def _pick_skew_ref(skew: list[dict]) -> dict | None:
    if not skew:
        return None
    ge3 = [s for s in skew if s["dte_days"] >= 3.0]
    if ge3:
        return ge3[0]
    return skew[0]


def _is_finite_num(val: object) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val))


def _empty_varswap(
    reason: str,
    *,
    expiry: str | None = None,
    dte_days: float | None = None,
    atm_iv_pct: float | None = None,
    put_wing_count: int = 0,
    call_wing_count: int = 0,
) -> dict:
    return {
        "available": False,
        "varswap_iv_pct": None,
        "atm_iv_pct": round(float(atm_iv_pct), 2) if (atm_iv_pct is not None and _is_finite_num(atm_iv_pct)) else None,
        "skew_prem_pts": None,
        "dte_days": round(float(dte_days), 2) if (dte_days is not None and _is_finite_num(dte_days)) else None,
        "expiry": expiry,
        "put_wing_count": int(put_wing_count),
        "call_wing_count": int(call_wing_count),
        "wing_truncated": False,
        "r_assumed": 0.0,
        "reason": reason,
    }


def compute_varswap_iv(
    chain: Chain,
    cal: TradingCalendar | None = None,
    ref_pt: dict | None = None,
    *,
    min_dte_days: float = 2.0,
    min_wing_strikes: int = 4,
) -> dict:
    """Model-free 1/K^2 variance-swap implied volatility on the same expiry as ``ref_pt``.

    Uses r = 0.0 put-call parity forward approximation and Cboe two-consecutive-zero-bid
    truncation. Requires ``dte_days >= min_dte_days`` and at least ``min_wing_strikes``
    valid OTM quotes on both sides. Never labels a near-term chain as 30D VIX.
    """
    if not ref_pt or not ref_pt.get("expiry"):
        return _empty_varswap("no_ref_expiry")
    exp_str = str(ref_pt["expiry"])
    st = str(ref_pt.get("settlement") or "PM")
    atm_iv_pct = ref_pt.get("atm_iv_pct")
    if atm_iv_pct is None or not _is_finite_num(atm_iv_pct) or float(atm_iv_pct) <= 0.0:
        return _empty_varswap("no_atm_iv", expiry=exp_str)
    try:
        exp = date.fromisoformat(exp_str)
    except ValueError:
        return _empty_varswap("invalid_expiry", expiry=exp_str, atm_iv_pct=float(atm_iv_pct))

    dte = _dte_days(exp, st, chain, cal)
    if not math.isfinite(dte) or dte < min_dte_days:
        return _empty_varswap("dte_too_short", expiry=exp_str, dte_days=dte, atm_iv_pct=float(atm_iv_pct))
    t_years = dte / 365.0
    if not math.isfinite(t_years) or t_years <= 0.0:
        return _empty_varswap("invalid_t", expiry=exp_str, dte_days=dte, atm_iv_pct=float(atm_iv_pct))

    by_strike: dict[float, dict[str, tuple[float, float]]] = {}
    for c in chain.contracts:
        if c.expiry != exp or c.settlement != st:
            continue
        if not _is_finite_num(c.strike) or float(c.strike) <= 0.0:
            continue
        if not _is_finite_num(c.bid) or not _is_finite_num(c.ask):
            continue
        bid = float(c.bid)
        ask = float(c.ask)
        if bid < 0.0 or ask <= 0.0 or ask < bid:
            continue
        mid = 0.5 * (bid + ask)
        if not math.isfinite(mid) or mid <= 0.0:
            continue
        k = float(c.strike)
        slot = by_strike.setdefault(k, {})
        if c.type in ("call", "put"):
            slot[c.type] = (bid, mid)

    if not by_strike:
        return _empty_varswap("no_quotes", expiry=exp_str, dte_days=dte, atm_iv_pct=float(atm_iv_pct))

    # Forward price F = K* + (C_mid - P_mid) under r = 0.0 using tightest |C - P| pair with positive bids.
    best_pair: tuple[float, float, float, float] | None = None
    for k, slot in by_strike.items():
        call_q = slot.get("call")
        put_q = slot.get("put")
        if call_q is None or put_q is None:
            continue
        if call_q[0] <= 0.0 or put_q[0] <= 0.0:
            continue
        diff = abs(call_q[1] - put_q[1])
        if best_pair is None or diff < best_pair[0]:
            best_pair = (diff, k, call_q[1], put_q[1])

    if best_pair is None:
        return _empty_varswap("no_parity_pair", expiry=exp_str, dte_days=dte, atm_iv_pct=float(atm_iv_pct))
    _, k_star, c_star, p_star = best_pair
    forward = k_star + (c_star - p_star)
    if not math.isfinite(forward) or forward <= 0.0:
        return _empty_varswap("invalid_forward", expiry=exp_str, dte_days=dte, atm_iv_pct=float(atm_iv_pct))

    strikes_sorted = sorted(by_strike)
    le_f = [k for k in strikes_sorted if k <= forward]
    if not le_f:
        return _empty_varswap("no_k0", expiry=exp_str, dte_days=dte, atm_iv_pct=float(atm_iv_pct))
    k0 = le_f[-1]
    k0_slot = by_strike[k0]
    k0_c = k0_slot.get("call")
    k0_p = k0_slot.get("put")
    if k0_c is not None and k0_p is not None and k0_c[0] > 0.0 and k0_p[0] > 0.0:
        q0 = 0.5 * (k0_c[1] + k0_p[1])
    elif k0_c is not None and k0_c[0] > 0.0:
        q0 = k0_c[1]
    elif k0_p is not None and k0_p[0] > 0.0:
        q0 = k0_p[1]
    else:
        return _empty_varswap("no_k0_quote", expiry=exp_str, dte_days=dte, atm_iv_pct=float(atm_iv_pct))

    # Outward OTM put scan (below K0, descending): stop after two consecutive non-positive bids.
    put_ks = [k for k in reversed(strikes_sorted) if k < k0]
    puts: list[tuple[float, float, float]] = []
    zero_streak = 0
    put_hit_edge = len(put_ks) > 0
    for k in put_ks:
        pq = by_strike[k].get("put")
        if pq is not None and pq[0] > 0.0:
            zero_streak = 0
            puts.append((k, pq[1], pq[0]))
        else:
            zero_streak += 1
            if zero_streak >= 2:
                put_hit_edge = False
                break

    # Outward OTM call scan (above K0, ascending): stop after two consecutive non-positive bids.
    call_ks = [k for k in strikes_sorted if k > k0]
    calls: list[tuple[float, float, float]] = []
    zero_streak = 0
    call_hit_edge = len(call_ks) > 0
    for k in call_ks:
        cq = by_strike[k].get("call")
        if cq is not None and cq[0] > 0.0:
            zero_streak = 0
            calls.append((k, cq[1], cq[0]))
        else:
            zero_streak += 1
            if zero_streak >= 2:
                call_hit_edge = False
                break

    if len(puts) < min_wing_strikes or len(calls) < min_wing_strikes:
        return _empty_varswap(
            "insufficient_wings",
            expiry=exp_str,
            dte_days=dte,
            atm_iv_pct=float(atm_iv_pct),
            put_wing_count=len(puts),
            call_wing_count=len(calls),
        )

    # Combine sorted strikes: puts (ascending) + K0 + calls (ascending).
    selected: list[tuple[float, float]] = [(k, mid) for k, mid, _ in reversed(puts)]
    selected.append((k0, q0))
    selected.extend((k, mid) for k, mid, _ in calls)

    n = len(selected)
    sum_term = 0.0
    for i, (k, q_val) in enumerate(selected):
        if i == 0:
            dk = selected[1][0] - k
        elif i == n - 1:
            dk = k - selected[n - 2][0]
        else:
            dk = 0.5 * (selected[i + 1][0] - selected[i - 1][0])
        if dk <= 0.0 or k <= 0.0:
            continue
        sum_term += (dk / (k * k)) * q_val

    var = (2.0 / t_years) * sum_term - (1.0 / t_years) * ((forward / k0 - 1.0) ** 2)
    if not math.isfinite(var) or var <= 0.0:
        return _empty_varswap(
            "invalid_variance",
            expiry=exp_str,
            dte_days=dte,
            atm_iv_pct=float(atm_iv_pct),
            put_wing_count=len(puts),
            call_wing_count=len(calls),
        )

    varswap_iv_pct = math.sqrt(var) * 100.0
    if not math.isfinite(varswap_iv_pct) or varswap_iv_pct <= 0.0:
        return _empty_varswap(
            "invalid_variance",
            expiry=exp_str,
            dte_days=dte,
            atm_iv_pct=float(atm_iv_pct),
            put_wing_count=len(puts),
            call_wing_count=len(calls),
        )

    # Flag wing truncation if a side hit the fetched chain boundary with an undecayed bid.
    outer_put_bid = puts[-1][2]
    outer_call_bid = calls[-1][2]
    decay_floor = max(0.05, q0 * 0.01)
    wing_truncated = bool(
        (put_hit_edge and outer_put_bid >= decay_floor)
        or (call_hit_edge and outer_call_bid >= decay_floor)
    )

    vs_pct = round(varswap_iv_pct, 2)
    atm_pct = round(float(atm_iv_pct), 2)
    return {
        "available": True,
        "varswap_iv_pct": vs_pct,
        "atm_iv_pct": atm_pct,
        "skew_prem_pts": round(vs_pct - atm_pct, 2),
        "dte_days": round(dte, 2),
        "expiry": exp_str,
        "put_wing_count": len(puts),
        "call_wing_count": len(calls),
        "wing_truncated": wing_truncated,
        "r_assumed": 0.0,
        "reason": None,
    }


def analyze_vol_surface(
    chain: Chain,
    cal: TradingCalendar | None = None,
    *,
    rv20_info: dict | None = None,
    db_path: Path | None = None,
    archive: bool = True,
) -> dict:
    """Build full Volatility panel payload from a single cached ``Chain``."""
    sess_day = voldrift.session_day(cal, chain.valuation) if cal is not None else chain.valuation.date()
    term = compute_term_structure(chain, cal)
    skew = compute_skew_25d(chain, cal)
    ref_pt = _pick_reference_point(term)
    skew_ref = _pick_skew_ref(skew)

    if rv20_info is None:
        from gexlab import magnitude
        last_done = magnitude.last_completed_session(cal, chain.valuation) if cal is not None else (sess_day - timedelta(days=1))
        rv20_info = get_rv20(chain.ticker, last_done)

    atm_iv_pct = ref_pt["atm_iv_pct"] if ref_pt else None
    rv20_pct = rv20_info.get("rv20_pct") if rv20_info else None
    vrp_pts = round(atm_iv_pct - rv20_pct, 2) if (atm_iv_pct is not None and rv20_pct is not None) else None
    is_eth = getattr(chain, "session_mode", None) == "eth_es_implied"
    is_rth = bool(cal.market_open(chain.valuation)) if cal is not None else True

    if archive and (not is_eth) and is_rth and atm_iv_pct is not None and (db_path is not None or not config.is_demo()):
        vol_archive.record_daily(
            chain.ticker,
            sess_day,
            atm_iv_pct,
            dte_days=ref_pt["dte_days"] if ref_pt else None,
            expiry=ref_pt["expiry"] if ref_pt else None,
            spot=float(chain.spot.price),
            rv20=rv20_pct,
            db_path=db_path,
        )

    iv_rank = vol_archive.iv_rank_stats(chain.ticker, atm_iv_pct, db_path=db_path)

    spot = float(chain.spot.price)
    cone = prob_cone.build_prob_cone(chain, cal, term=term, skew=skew)
    horizon_moves = prob_cone.compute_horizon_moves(spot, term, chain.valuation, cal)
    skew_tilt = prob_cone.compute_skew_tilt(skew, term, skew_ref=skew_ref, ref_pt=ref_pt)
    sigma_today = prob_cone.compute_sigma_today(
        spot,
        rv20_info.get("prev_close") if rv20_info else None,
        rv20_info.get("prev_close_date") if rv20_info else None,
        term,
        is_eth=is_eth,
    )
    varswap = compute_varswap_iv(chain, cal, ref_pt)

    return {
        "available": bool(term or skew),
        "ticker": chain.ticker,
        "spot": spot,
        "session_date_et": sess_day.isoformat(),
        "valuation": chain.valuation.isoformat(),
        "session_mode": getattr(chain, "session_mode", None),
        "summary": {
            "atm_iv_pct": atm_iv_pct,
            "ref_expiry": ref_pt["expiry"] if ref_pt else None,
            "ref_dte_days": ref_pt["dte_days"] if ref_pt else None,
            "rv20_pct": rv20_pct,
            "vrp_pts": vrp_pts,
            "skew_25d_pts": skew_ref["skew_pts"] if skew_ref else None,
            "skew_pc_ratio": skew_ref["pc_ratio"] if skew_ref else None,
            "skew_ref_expiry": skew_ref["expiry"] if skew_ref else None,
            "skew_ref_dte_days": skew_ref["dte_days"] if skew_ref else None,
        },
        "term_structure": term,
        "skew_25d": skew,
        "rv": rv20_info,
        "iv_rank": iv_rank,
        "warnings": list(chain.warnings) if getattr(chain, "warnings", None) else [],
        "prob_cone": cone,
        "horizon_moves": horizon_moves,
        "skew_tilt": skew_tilt,
        "sigma_today": sigma_today,
        "varswap": varswap,
    }
