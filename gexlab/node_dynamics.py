"""Dynamic GEX node classification, multi-window velocity, Movers, Halo, and EOD anchoring.

Isolated read-only module powering ``GET /api/nodes/dynamics``.
- Keeps core engine (``bsm.py``, ``gex.py``, ``store.py``) and ``heatmap.py`` untouched.
- Uses ``replay_archive.get_live_ring()`` as primary intraday frame source, with automatic
  fallback merge from ``heatmap.live_columns()`` after a mid-session restart.
- Uses ``replay_archive.load_latest_eod()`` for pre-market / after-hours / ETH EOD anchoring.
"""
from __future__ import annotations

import math
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Any

import numpy as np

from gexlab import config, heatmap, replay_archive
from gexlab.engine.calendar import iso_z, ny_today, utc_now

UTC = timezone.utc

WINDOWS: tuple[str, ...] = ("1m", "5m", "15m", "1h")
WINDOW_TARGETS_S: dict[str, float] = {
    "1m": 60.0,
    "5m": 300.0,
    "15m": 900.0,
    "1h": 3600.0,
}
WINDOW_MIN_ELAPSED_S: dict[str, float] = {
    "1m": 30.0,
    "5m": 210.0,
    "15m": 720.0,
    "1h": 2700.0,
}

GATEKEEPER_RATIO = 0.25
GATEKEEPER_MAX = 3

ABS_FLOOR_USD = 10_000.0
REL_BASE_FLOOR = 0.02
TREND_PCT_MIN = 5.0
TREND_KING_REL_MIN = 0.01
HALO_KING_REL_MIN = 0.05
HALO_PCT_MIN = 10.0

_ROLE_PRIORITY: dict[str, int] = {
    "KING": 0,
    "G+": 1,
    "G-": 1,
    "GK": 2,
    "ATM": 3,
}


def _round_strike(k: float) -> float:
    return round(float(k), 4)


def _normalize_utc(t: datetime) -> datetime:
    if t.tzinfo is None:
        return t.replace(tzinfo=UTC)
    return t.astimezone(UTC)


def classify_nodes(
    strike_rows: list[dict[str, Any]],
    live_spot: float,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Classify per-strike GEX nodes into KING, GK, G+, G-, and ATM.

    Returns ``(classified_rows_desc, summary)``.
    """
    agg: dict[float, float] = defaultdict(float)
    for row in strike_rows:
        try:
            k = _round_strike(row["strike"])
        except (KeyError, TypeError, ValueError):
            continue
        raw_net = row.get("net_gex")
        if raw_net is None:
            cg = row.get("call_gex") or 0.0
            pg = row.get("put_gex") or 0.0
            net = float(cg) + float(pg)
        else:
            net = float(raw_net)
        if not math.isfinite(k) or not math.isfinite(net):
            continue
        agg[k] += net

    if not agg:
        return [], {
            "king_strike": None,
            "king_gex": None,
            "g_plus_strike": None,
            "g_minus_strike": None,
            "atm_strike": None,
            "gatekeeper_strikes": [],
            "total_strikes": 0,
        }

    spot = float(live_spot)
    items = list(agg.items())  # (strike, net_gex)

    # Rank by |net_gex| descending; tie-break by distance to spot, then lower strike.
    ranked = sorted(items, key=lambda kv: (-abs(kv[1]), abs(kv[0] - spot), kv[0]))
    rank_by_k: dict[float, int] = {kv[0]: idx + 1 for idx, kv in enumerate(ranked)}

    # KING: largest non-zero |net_gex|
    king_strike: float | None = None
    king_gex: float | None = None
    if abs(ranked[0][1]) > 0:
        king_strike, king_gex = ranked[0][0], float(ranked[0][1])
    abs_king = abs(king_gex) if king_gex is not None else 0.0

    # G+: largest positive net_gex > 0
    pos_items = [(k, v) for k, v in items if v > 0]
    g_plus_strike: float | None = None
    if pos_items:
        g_plus_strike = min(pos_items, key=lambda kv: (-kv[1], abs(kv[0] - spot), kv[0]))[0]

    # G-: most negative net_gex < 0
    neg_items = [(k, v) for k, v in items if v < 0]
    g_minus_strike: float | None = None
    if neg_items:
        g_minus_strike = min(neg_items, key=lambda kv: (kv[1], abs(kv[0] - spot), kv[0]))[0]

    # ATM: single strike closest to live_spot
    atm_strike = min((k for k, _ in items), key=lambda k: (abs(k - spot), k))

    # Gatekeepers: strictly between live_spot and King, excluding King, |gex| >= 25% |king|, max 3
    gatekeeper_strikes: list[float] = []
    if king_strike is not None and abs_king > 0:
        lo = min(spot, king_strike)
        hi = max(spot, king_strike)
        eps = 1e-9
        gk_cands = [
            (k, v)
            for k, v in items
            if k != king_strike
            and (lo + eps) < k < (hi - eps)
            and abs(v) >= GATEKEEPER_RATIO * abs_king - 1e-9
        ]
        gk_cands.sort(key=lambda kv: (-abs(kv[1]), abs(kv[0] - spot), kv[0]))
        gatekeeper_strikes = [k for k, _ in gk_cands[:GATEKEEPER_MAX]]
    gk_set = set(gatekeeper_strikes)

    rows_out: list[dict[str, Any]] = []
    for k, net in sorted(items, key=lambda kv: kv[0], reverse=True):
        roles: list[str] = []
        if king_strike is not None and k == king_strike:
            roles.append("KING")
        if g_plus_strike is not None and k == g_plus_strike:
            roles.append("G+")
        if g_minus_strike is not None and k == g_minus_strike:
            roles.append("G-")
        if k in gk_set:
            roles.append("GK")
        if k == atm_strike:
            roles.append("ATM")
        roles.sort(key=lambda r: _ROLE_PRIORITY.get(r, 99))
        primary_role = roles[0] if roles else None
        pct_of_king = round((abs(net) / abs_king) * 100.0, 1) if abs_king > 0 else 0.0
        rows_out.append(
            {
                "strike": k,
                "net_gex": round(net, 2),
                "pct_of_king": pct_of_king,
                "rank_abs": rank_by_k[k],
                "roles": roles,
                "primary_role": primary_role,
            }
        )

    summary = {
        "king_strike": king_strike,
        "king_gex": round(king_gex, 2) if king_gex is not None else None,
        "g_plus_strike": g_plus_strike,
        "g_minus_strike": g_minus_strike,
        "atm_strike": atm_strike,
        "gatekeeper_strikes": gatekeeper_strikes,
        "total_strikes": len(rows_out),
    }
    return rows_out, summary


def _aggregate_book(
    book: heatmap.Book,
    spot: float,
    at_s: float,
    positions: str = "oi",
    exp_set: set[str] | None = None,
) -> dict[float, float]:
    sub = book.only(exp_set) if exp_set is not None else book
    if not len(sub):
        return {}
    gex_arr, _ = heatmap.values(sub, spot, at_s, positions)
    totals: dict[float, float] = defaultdict(float)
    for k, val in zip(sub.K, gex_arr):
        kf = _round_strike(float(k))
        vf = float(val)
        if math.isfinite(kf) and math.isfinite(vf):
            totals[kf] += vf
    return dict(totals)


def _book_has_volume(book: heatmap.Book, exp_set: set[str] | None = None) -> bool:
    sub = book.only(exp_set) if exp_set is not None else book
    return bool(sub.vol.size and np.any(sub.vol > 0))


def _filter_live_day_cols(cols: list[Any], day: date) -> list[Any]:
    out: dict[datetime, Any] = {}
    for c in cols:
        if getattr(c, "kind", None) != "live":
            continue
        if getattr(c, "session_mode", None) == "eth_es_implied":
            continue
        t_utc = _normalize_utc(c.t)
        if ny_today(t_utc) != day:
            continue
        out[t_utc] = c
    return [out[k] for k in sorted(out)]


def _load_merged_live_frames(ticker: str, day: date, cols_override: list[Any] | None = None) -> list[Any]:
    if cols_override is not None:
        return _filter_live_day_cols(cols_override, day)
    ring = _filter_live_day_cols(replay_archive.get_live_ring(ticker, day), day)
    hm_cols = _filter_live_day_cols(heatmap.live_columns(ticker, day), day)
    if not ring or len(ring) < len(hm_cols):
        merged: dict[datetime, Any] = {}
        for c in hm_cols:
            merged[_normalize_utc(c.t)] = c
        for c in ring:
            merged[_normalize_utc(c.t)] = c
        return [merged[k] for k in sorted(merged)]
    return ring


def _match_baseline(live_cols: list[Any], window: str) -> tuple[Any | None, float | None]:
    """Match baseline column for ``window`` against ``live_cols[-1]`` with tolerance."""
    if len(live_cols) < 2:
        return None, None
    latest = live_cols[-1]
    latest_t = _normalize_utc(latest.t)
    prev = live_cols[:-1]

    if window == "1m":
        # Prefer closest to 60s with elapsed >= 45s; fallback to latest frame >= 30s.
        primary: list[tuple[float, Any]] = []
        fallback: list[tuple[float, Any]] = []
        for c in prev:
            elapsed = (latest_t - _normalize_utc(c.t)).total_seconds()
            if elapsed >= 45.0:
                primary.append((elapsed, c))
            elif elapsed >= 30.0:
                fallback.append((elapsed, c))
        if primary:
            elapsed, col = min(primary, key=lambda pair: (abs(pair[0] - 60.0), pair[0]))
            return col, round(elapsed, 1)
        if fallback:
            elapsed, col = min(fallback, key=lambda pair: pair[0])
            return col, round(elapsed, 1)
        return None, None

    target = WINDOW_TARGETS_S[window]
    min_elapsed = WINDOW_MIN_ELAPSED_S[window]
    cands: list[tuple[float, Any]] = []
    for c in prev:
        elapsed = (latest_t - _normalize_utc(c.t)).total_seconds()
        if elapsed >= min_elapsed:
            cands.append((elapsed, c))
    if not cands:
        return None, None
    elapsed, col = min(cands, key=lambda pair: (abs(pair[0] - target), pair[0]))
    return col, round(elapsed, 1)


def _empty_windows_meta() -> dict[str, dict[str, Any]]:
    return {
        w: {"available": False, "actual_elapsed_s": None, "baseline_t": None}
        for w in WINDOWS
    }


def _strike_delta(
    now_gex: float,
    base_gex: float | None,
    *,
    base_floor: float,
    abs_king: float,
) -> tuple[float | None, float | None, str]:
    if base_gex is None:
        return None, None, "flat"
    delta = now_gex - base_gex
    pct_abs: float | None = None
    if abs(base_gex) >= base_floor:
        pct_abs = ((abs(now_gex) - abs(base_gex)) / abs(base_gex)) * 100.0
    if base_gex * now_gex < 0 and abs(base_gex) >= ABS_FLOOR_USD and abs(now_gex) >= ABS_FLOOR_USD:
        trend = "flip"
    else:
        sig = abs(delta) >= max(ABS_FLOOR_USD, TREND_KING_REL_MIN * abs_king) or (
            pct_abs is not None and abs(pct_abs) >= TREND_PCT_MIN
        )
        if not sig or abs(now_gex) == abs(base_gex):
            trend = "flat"
        elif abs(now_gex) > abs(base_gex):
            trend = "building"
        else:
            trend = "fading"
    return delta, (round(pct_abs, 2) if pct_abs is not None else None), trend


def _halo_from_window_deltas(
    deltas_for_strike: list[tuple[float, float | None]],
    abs_king: float,
) -> str | None:
    """Return ``"up"`` / ``"down"`` when >=2 available windows move significantly in the same signed direction.

    Signed direction tracks ``delta_gex`` (positive -> ``"up"``, negative -> ``"down"``).
    """
    up_votes = 0
    down_votes = 0
    abs_thresh = max(ABS_FLOOR_USD, HALO_KING_REL_MIN * abs_king) if abs_king > 0 else ABS_FLOOR_USD
    for delta, pct_abs in deltas_for_strike:
        significant = abs(delta) >= abs_thresh or (pct_abs is not None and abs(pct_abs) >= HALO_PCT_MIN)
        if not significant or delta == 0:
            continue
        if delta > 0:
            up_votes += 1
        else:
            down_votes += 1
    if up_votes >= 2 and up_votes > down_votes:
        return "up"
    if down_votes >= 2 and down_votes > up_votes:
        return "down"
    return None


def _build_movers(rows: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    building_cands: list[dict[str, Any]] = []
    fading_cands: list[dict[str, Any]] = []
    for r in rows:
        sd = r.get("_strength_delta")
        if sd is None or sd == 0:
            continue
        item = {
            "strike": r["strike"],
            "delta_gex": r["delta_gex"],
            "delta_pct_abs": r["delta_pct_abs"],
            "strength_delta": round(sd, 2),
            "net_gex": r["net_gex"],
            "trend": r["trend"],
            "primary_role": r["primary_role"],
        }
        if sd > 0:
            building_cands.append(item)
        else:
            fading_cands.append(item)
    building_cands.sort(key=lambda x: (-x["strength_delta"], -abs(x["delta_gex"] or 0.0), x["strike"]))
    fading_cands.sort(key=lambda x: (x["strength_delta"], -abs(x["delta_gex"] or 0.0), x["strike"]))
    return {
        "building": building_cands[:3],
        "fading": fading_cands[:3],
    }


def _strip_private(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    for r in rows:
        r.pop("_strength_delta", None)
    return rows


def compute_velocity(
    ticker: str,
    day: date,
    rows: list[dict[str, Any]],
    *,
    king_gex: float | None,
    selected_window: str = "5m",
    positions: str = "oi",
    expiries: list[str] | None = None,
    range_pct: float = 5.0,
    live_spot: float | None = None,
    cols_override: list[Any] | None = None,
    is_rth: bool = True,
    unavailable_reason: str | None = None,
) -> dict[str, Any]:
    """Attach multi-window delta, trend, Halo, and Movers to classified node rows."""
    if selected_window not in WINDOWS:
        raise ValueError(f"window must be one of {', '.join(WINDOWS)}")
    del range_pct, live_spot  # rows are already window-filtered by caller

    windows_meta = _empty_windows_meta()
    abs_king = abs(king_gex) if king_gex is not None else 0.0

    # Initialize default velocity fields on every row (mutated in-place on copies).
    out_rows = [
        {
            **r,
            "delta_gex": None,
            "delta_pct_abs": None,
            "trend": "flat",
            "halo": None,
            "_strength_delta": None,
        }
        for r in rows
    ]

    if not is_rth:
        return {
            "velocity_available": False,
            "velocity_reason": unavailable_reason or "eod_frozen",
            "windows_meta": windows_meta,
            "movers": {"building": [], "fading": []},
            "rows": _strip_private(out_rows),
        }

    live_cols = _load_merged_live_frames(ticker, day, cols_override=cols_override)
    if len(live_cols) < 2:
        reason = "no_live_frames" if not live_cols else "single_frame"
        return {
            "velocity_available": False,
            "velocity_reason": reason,
            "windows_meta": windows_meta,
            "movers": {"building": [], "fading": []},
            "rows": _strip_private(out_rows),
        }

    exp_set = set(expiries) if expiries else None
    latest = live_cols[-1]
    if positions == "oi_vol" and not _book_has_volume(latest.book, exp_set):
        return {
            "velocity_available": False,
            "velocity_reason": "no_volume_baseline",
            "windows_meta": windows_meta,
            "movers": {"building": [], "fading": []},
            "rows": _strip_private(out_rows),
        }

    now_map: dict[float, float] = {r["strike"]: float(r["net_gex"]) for r in out_rows}
    # Compute baseline maps for every matched window to power both selected delta and Halo.
    win_maps: dict[str, tuple[dict[float, float], float]] = {}
    for w in WINDOWS:
        base_col, elapsed_s = _match_baseline(live_cols, w)
        if base_col is None or elapsed_s is None:
            continue
        if positions == "oi_vol" and not _book_has_volume(base_col.book, exp_set):
            continue
        base_map = _aggregate_book(base_col.book, base_col.spot, base_col.at_s, positions, exp_set)
        max_abs_base = max((abs(base_map[k]) for k in now_map if k in base_map), default=0.0)
        base_floor = max(ABS_FLOOR_USD, REL_BASE_FLOOR * max_abs_base)
        windows_meta[w] = {
            "available": True,
            "actual_elapsed_s": elapsed_s,
            "baseline_t": iso_z(_normalize_utc(base_col.t)),
        }
        win_maps[w] = (base_map, base_floor)

    if not win_maps:
        return {
            "velocity_available": False,
            "velocity_reason": "insufficient_history",
            "windows_meta": windows_meta,
            "movers": {"building": [], "fading": []},
            "rows": _strip_private(out_rows),
        }

    sel_pack = win_maps.get(selected_window)
    for r in out_rows:
        k = r["strike"]
        now_val = float(r["net_gex"])

        halo_votes: list[tuple[float, float | None]] = []
        for w, (b_map, b_floor) in win_maps.items():
            b_val = b_map.get(k)
            if b_val is None:
                continue
            d_w, pct_w, _ = _strike_delta(now_val, b_val, base_floor=b_floor, abs_king=abs_king)
            if d_w is not None:
                halo_votes.append((d_w, pct_w))
        r["halo"] = _halo_from_window_deltas(halo_votes, abs_king)

        if sel_pack is not None:
            sel_map, sel_floor = sel_pack
            b_sel = sel_map.get(k)
            if b_sel is not None:
                d_s, pct_s, trend = _strike_delta(now_val, b_sel, base_floor=sel_floor, abs_king=abs_king)
                if d_s is not None:
                    r["delta_gex"] = round(d_s, 2)
                    r["delta_pct_abs"] = pct_s
                    r["trend"] = trend
                    r["_strength_delta"] = abs(now_val) - abs(b_sel)

    movers = _build_movers(out_rows) if sel_pack is not None else {"building": [], "fading": []}
    return {
        "velocity_available": sel_pack is not None,
        "velocity_reason": None if sel_pack is not None else "insufficient_history",
        "windows_meta": windows_meta,
        "movers": movers,
        "rows": _strip_private(out_rows),
    }


def _demo_dynamics(
    ticker: str,
    window: str,
    range_pct: float,
    expiries: list[str] | None,
    preview_eod: bool,
    positions: str,
) -> dict[str, Any]:
    """Deterministic demo payload (supports ``preview_eod=True`` for UI preview)."""
    from gexlab import service

    chain, _, _ = service.cached_chain(ticker)
    cal = service.get_calendar(chain.as_of)
    live_spot = float(chain.spot.price)
    book = heatmap.Book.from_contracts(chain.contracts, cal)
    exp_set = set(expiries) if expiries else None
    gex_map = _aggregate_book(book, live_spot, chain.valuation.timestamp(), positions, exp_set)
    lo = live_spot * (1.0 - range_pct / 100.0)
    hi = live_spot * (1.0 + range_pct / 100.0)
    raw_rows = [
        {"strike": k, "net_gex": v}
        for k, v in gex_map.items()
        if lo <= k <= hi
    ]
    classified, summary = classify_nodes(raw_rows, live_spot)
    now_utc = _normalize_utc(chain.as_of)
    abs_king = abs(summary["king_gex"] or 0.0)

    if preview_eod:
        offset = round(max(0.5, live_spot * 0.0025), 2)
        snap_spot = round(live_spot - offset, 2)
        snap_dt = now_utc.replace(hour=20, minute=58, second=0, microsecond=0)
        rows = [
            {
                **r,
                "delta_gex": None,
                "delta_pct_abs": None,
                "trend": "flat",
                "halo": None,
            }
            for r in classified
        ]
        return {
            "ticker": ticker,
            "as_of": iso_z(now_utc),
            "session_mode": "closed",
            "live_spot": live_spot,
            "window": window,
            "windows_meta": _empty_windows_meta(),
            "velocity_available": False,
            "velocity_reason": "eod_frozen",
            "eod_anchor": {
                "active": True,
                "source": "eod_snapshot",
                "snapshot_date": ny_today(now_utc).isoformat(),
                "snapshot_time": iso_z(snap_dt),
                "snapshot_spot": snap_spot,
                "live_spot": live_spot,
                "spot_delta": round(live_spot - snap_spot, 4),
                "is_final_close": True,
            },
            "summary": summary,
            "movers": {"building": [], "fading": []},
            "rows": rows,
        }

    # Deterministic live synthetic multi-window deltas.
    scale_by_w = {"1m": 0.025, "5m": 0.06, "15m": 0.11, "1h": 0.18}
    windows_meta: dict[str, dict[str, Any]] = {}
    for w in WINDOWS:
        sec = WINDOW_TARGETS_S[w]
        windows_meta[w] = {
            "available": True,
            "actual_elapsed_s": sec,
            "baseline_t": iso_z(now_utc - timedelta(seconds=sec)),
        }

    sel_scale = scale_by_w[window]
    rows_out: list[dict[str, Any]] = []
    for idx, r in enumerate(classified):
        now_val = float(r["net_gex"])
        phase = ((idx * 7 + len(ticker)) % 5) - 2  # deterministic in {-2,-1,0,1,2}
        if r["primary_role"] == "KING":
            phase = 2
        elif r["primary_role"] == "GK":
            phase = -1 if idx % 2 else 2
        signed_frac = phase * 0.5 * sel_scale
        base_val = now_val / (1.0 + signed_frac) if (1.0 + signed_frac) > 0.25 else now_val * 0.85
        d_val = now_val - base_val
        base_floor = max(ABS_FLOOR_USD, REL_BASE_FLOOR * abs_king)
        d_sel, pct_sel, trend = _strike_delta(now_val, base_val, base_floor=base_floor, abs_king=abs_king)
        halo_votes: list[tuple[float, float | None]] = []
        for w in WINDOWS:
            wf = phase * 0.5 * scale_by_w[w]
            bw = now_val / (1.0 + wf) if (1.0 + wf) > 0.25 else now_val * 0.85
            dw, pw, _ = _strike_delta(now_val, bw, base_floor=base_floor, abs_king=abs_king)
            if dw is not None:
                halo_votes.append((dw, pw))
        halo = _halo_from_window_deltas(halo_votes, abs_king)
        rows_out.append(
            {
                **r,
                "delta_gex": round(d_sel if d_sel is not None else d_val, 2),
                "delta_pct_abs": pct_sel,
                "trend": trend,
                "halo": halo,
                "_strength_delta": abs(now_val) - abs(base_val),
            }
        )

    movers = _build_movers(rows_out)
    return {
        "ticker": ticker,
        "as_of": iso_z(now_utc),
        "session_mode": "rth",
        "live_spot": live_spot,
        "window": window,
        "windows_meta": windows_meta,
        "velocity_available": True,
        "velocity_reason": None,
        "eod_anchor": {
            "active": False,
            "source": None,
            "snapshot_date": None,
            "snapshot_time": None,
            "snapshot_spot": None,
            "live_spot": live_spot,
            "spot_delta": 0.0,
            "is_final_close": False,
        },
        "summary": summary,
        "movers": movers,
        "rows": _strip_private(rows_out),
    }


def build_node_dynamics(
    ticker: str,
    *,
    window: str = "5m",
    range_pct: float = 5.0,
    expiries: list[str] | None = None,
    preview_eod: bool = False,
    positions: str = "oi",
) -> dict[str, Any]:
    """Assemble full ``/api/nodes/dynamics`` response for ``ticker``."""
    sym = ticker.upper()
    if window not in WINDOWS:
        raise ValueError(f"window must be one of {', '.join(WINDOWS)}")
    if isinstance(range_pct, bool) or not math.isfinite(range_pct) or range_pct <= 0 or range_pct > 10:
        raise ValueError("range_pct must be > 0 and <= 10")
    if positions not in ("oi", "oi_vol"):
        raise ValueError("positions must be oi or oi_vol")

    if config.is_demo():
        return _demo_dynamics(sym, window, float(range_pct), expiries, preview_eod, positions)

    from gexlab import service

    chain, _, _ = service.cached_chain(sym)
    now = utc_now()
    cal = service.get_calendar(now)
    today = ny_today(now)
    market_open = cal.market_open(now) if cal is not None else False
    before_open = heatmap.before_open(cal, now) if cal is not None else False
    is_eth = chain.session_mode == "eth_es_implied" and chain.eth_implied is not None
    session_mode = "eth_es_implied" if is_eth else ("rth" if market_open else "closed")
    live_spot = float(chain.spot.price)
    exp_set = set(expiries) if expiries else None
    lo = live_spot * (1.0 - float(range_pct) / 100.0)
    hi = live_spot * (1.0 + float(range_pct) / 100.0)

    if session_mode == "rth":
        book = heatmap.Book.from_contracts(chain.contracts, cal)
        used_pos = positions
        if used_pos == "oi_vol" and not _book_has_volume(book, exp_set):
            used_pos = "oi"
        gex_map = _aggregate_book(book, live_spot, chain.valuation.timestamp(), used_pos, exp_set)
        raw_rows = [{"strike": k, "net_gex": v} for k, v in gex_map.items() if lo <= k <= hi]
        classified, summary = classify_nodes(raw_rows, live_spot)
        vel = compute_velocity(
            sym,
            today,
            classified,
            king_gex=summary["king_gex"],
            selected_window=window,
            positions=used_pos,
            expiries=expiries,
            range_pct=float(range_pct),
            live_spot=live_spot,
            is_rth=True,
        )
        return {
            "ticker": sym,
            "as_of": iso_z(chain.as_of),
            "session_mode": session_mode,
            "live_spot": live_spot,
            "window": window,
            "windows_meta": vel["windows_meta"],
            "velocity_available": vel["velocity_available"],
            "velocity_reason": vel["velocity_reason"],
            "eod_anchor": {
                "active": False,
                "source": None,
                "snapshot_date": None,
                "snapshot_time": None,
                "snapshot_spot": None,
                "live_spot": live_spot,
                "spot_delta": 0.0,
                "is_final_close": False,
            },
            "summary": summary,
            "movers": vel["movers"],
            "rows": vel["rows"],
        }

    # Non-RTH (before_open / eth_es_implied / closed): eod_snapshot -> chain_fallback -> none
    eod = replay_archive.load_latest_eod(
        sym,
        before_day=today,
        allow_same_day=not before_open,
    )
    raw_rows: list[dict[str, Any]] = []
    eod_anchor: dict[str, Any]
    unavail_reason = "eod_frozen"

    if eod is not None:
        gex_map = _aggregate_book(eod["book"], float(eod["spot"]), float(eod["at_s"]), "oi", exp_set)
        raw_rows = [{"strike": k, "net_gex": v} for k, v in gex_map.items() if lo <= k <= hi]
        eod_anchor = {
            "active": True,
            "source": "eod_snapshot",
            "snapshot_date": eod["day"].isoformat(),
            "snapshot_time": iso_z(eod["t"]),
            "snapshot_spot": float(eod["spot"]),
            "live_spot": live_spot,
            "spot_delta": round(live_spot - float(eod["spot"]), 4),
            "is_final_close": bool(eod["is_final_close"]),
        }
    else:
        book = heatmap.Book.from_contracts(chain.contracts, cal)
        if len(book):
            gex_map = _aggregate_book(book, live_spot, chain.valuation.timestamp(), "oi", exp_set)
            raw_rows = [{"strike": k, "net_gex": v} for k, v in gex_map.items() if lo <= k <= hi]
            eod_anchor = {
                "active": True,
                "source": "chain_fallback",
                "snapshot_date": ny_today(chain.valuation).isoformat(),
                "snapshot_time": iso_z(chain.valuation),
                "snapshot_spot": live_spot,
                "live_spot": live_spot,
                "spot_delta": 0.0,
                "is_final_close": False,
            }
        else:
            unavail_reason = "market_closed"
            eod_anchor = {
                "active": True,
                "source": "none",
                "snapshot_date": None,
                "snapshot_time": None,
                "snapshot_spot": None,
                "live_spot": live_spot,
                "spot_delta": None,
                "is_final_close": False,
            }

    classified, summary = classify_nodes(raw_rows, live_spot)
    vel = compute_velocity(
        sym,
        today,
        classified,
        king_gex=summary["king_gex"],
        selected_window=window,
        positions="oi",
        expiries=expiries,
        range_pct=float(range_pct),
        live_spot=live_spot,
        is_rth=False,
        unavailable_reason=unavail_reason,
    )
    return {
        "ticker": sym,
        "as_of": iso_z(chain.as_of),
        "session_mode": session_mode,
        "live_spot": live_spot,
        "window": window,
        "windows_meta": vel["windows_meta"],
        "velocity_available": vel["velocity_available"],
        "velocity_reason": vel["velocity_reason"],
        "eod_anchor": eod_anchor,
        "summary": summary,
        "movers": vel["movers"],
        "rows": vel["rows"],
    }
