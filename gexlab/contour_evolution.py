"""Same-day intraday GEX evolution (delta net GEX and magnitude delta%).

Reads ONLY real live snapshots recorded by `gexlab.heatmap.live_columns()`
(`.npz` files captured during market hours). Never uses `session_columns()`
and never fabricates `held` or `modeled` baseline frames.

Conventions:
- `delta_gex = now_gex - base_gex` (signed USD per 1% move).
- `delta_pct_abs = (|now_gex| - |base_gex|) / |base_gex| * 100`
  (wall thickening is positive +, thinning is negative -).
- Output is purely descriptive; no `structural_score` and no trade advice.
"""
from __future__ import annotations

import math
from collections import defaultdict
from datetime import timedelta
from typing import Any

import numpy as np

from gexlab import config, heatmap
from gexlab.contour_adapter import GEX_UNIT, SOURCE_NAME, VALID_POSITIONS
from gexlab.engine.calendar import iso_z, ny_today, utc_now

BASELINE_MODES = ("5m", "15m", "30m", "60m", "first")
BASELINE_MINUTES = {"5m": 5, "15m": 15, "30m": 30, "60m": 60}

ABS_FLOOR_USD = 10_000.0
REL_BASE_FLOOR = 0.02
MIN_PCT_DISPLAY = 5.0
MIN_STRENGTH_REL = 0.05


def _aggregate_column(
    col: heatmap.Column,
    positions: str,
    expiry: str | None = None,
) -> dict[float, float]:
    """Sum signed per-contract GEX by rounded strike for a single real live column.

    When `expiry` is provided, restricts aggregation to that exact expiration date
    only (never mixes other expirations into a single-expiry delta).
    """
    book = col.book.only({expiry}) if expiry is not None else col.book
    if not len(book):
        return {}
    gex_arr, _ = heatmap.values(book, col.spot, col.at_s, positions)
    totals: dict[float, float] = defaultdict(float)
    for k, val in zip(book.K, gex_arr):
        kf = round(float(k), 4)
        vf = float(val)
        if math.isfinite(vf):
            totals[kf] += vf
    return dict(totals)


def _has_volume(col: heatmap.Column, expiry: str | None = None) -> bool:
    book = col.book.only({expiry}) if expiry is not None else col.book
    return bool(book.vol.size and np.any(book.vol > 0))


def _unavailable(
    ticker: str,
    positions: str,
    baseline: str,
    range_pct: float,
    reason: str,
    message: str,
    *,
    frame_count: int = 0,
    latest_at: str | None = None,
    available_span_min: float | None = None,
    expiry: str | None = None,
    session_date: str | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "available": False,
        "ticker": ticker,
        "positions": positions,
        "baseline_mode": baseline,
        "range_pct": float(range_pct),
        "source": SOURCE_NAME,
        "unit": GEX_UNIT,
        "reason": reason,
        "message": message,
        "frame_count": frame_count,
    }
    if expiry is not None:
        out["expiry"] = expiry
    if session_date is not None:
        out["session_date"] = session_date
    if latest_at is not None:
        out["latest_at"] = latest_at
    if available_span_min is not None:
        out["available_span_min"] = round(available_span_min, 1)
    return out


def compute_from_columns(
    ticker: str,
    cols: list[heatmap.Column],
    *,
    positions: str = "oi",
    baseline: str = "15m",
    range_pct: float = 5.0,
    expiry: str | None = None,
    session_date: str | None = None,
) -> dict[str, Any]:
    """Compute row-level intraday evolution from real `live` heatmap columns."""
    symbol = ticker.upper()
    if positions not in VALID_POSITIONS:
        raise ValueError(f"positions must be one of {', '.join(VALID_POSITIONS)}")
    if baseline not in BASELINE_MODES:
        raise ValueError(f"baseline must be one of {', '.join(BASELINE_MODES)}")
    if (
        isinstance(range_pct, bool)
        or not math.isfinite(range_pct)
        or range_pct <= 0
        or range_pct > 10
    ):
        raise ValueError("range_pct must be > 0 and <= 10.")

    live = sorted((c for c in cols if c.kind == "live"), key=lambda c: c.t)
    count = len(live)
    if count == 0:
        return _unavailable(
            symbol,
            positions,
            baseline,
            range_pct,
            "no_live_frames",
            "No live intraday snapshots recorded for this session yet.",
            frame_count=0,
            expiry=expiry,
            session_date=session_date,
        )

    latest = live[-1]
    latest_at = iso_z(latest.t)
    resolved_session_date = session_date or ny_today(latest.t).isoformat()
    if count == 1:
        return _unavailable(
            symbol,
            positions,
            baseline,
            range_pct,
            "single_frame",
            "Only 1 live snapshot recorded today; need at least 2 frames to compute evolution.",
            frame_count=1,
            latest_at=latest_at,
            expiry=expiry,
            session_date=resolved_session_date,
        )

    span_min = (latest.t - live[0].t).total_seconds() / 60.0
    if baseline == "first":
        base = live[0]
        if base.t >= latest.t:
            return _unavailable(
                symbol,
                positions,
                baseline,
                range_pct,
                "insufficient_history",
                "Earliest live snapshot has the same timestamp as latest.",
                frame_count=count,
                latest_at=latest_at,
                available_span_min=span_min,
                expiry=expiry,
                session_date=resolved_session_date,
            )
    else:
        target = latest.t - timedelta(minutes=BASELINE_MINUTES[baseline])
        base = next((c for c in reversed(live[:-1]) if c.t <= target), None)
        if base is None:
            return _unavailable(
                symbol,
                positions,
                baseline,
                range_pct,
                "insufficient_history",
                f"Live history covers {span_min:.0f}m, shorter than requested {baseline} baseline.",
                frame_count=count,
                latest_at=latest_at,
                available_span_min=span_min,
                expiry=expiry,
                session_date=resolved_session_date,
            )

    if expiry is not None and (expiry not in latest.book.expiries or expiry not in base.book.expiries):
        return _unavailable(
            symbol,
            positions,
            baseline,
            range_pct,
            "expiry_missing",
            f"Expiration {expiry} is not present in both comparison snapshots.",
            frame_count=count,
            latest_at=latest_at,
            available_span_min=span_min,
            expiry=expiry,
            session_date=resolved_session_date,
        )

    if positions == "oi_vol" and (not _has_volume(latest, expiry) or not _has_volume(base, expiry)):
        return _unavailable(
            symbol,
            positions,
            baseline,
            range_pct,
            "no_volume_baseline",
            "One or both comparison snapshots lack intraday volume; cannot compare oi_vol reliably.",
            frame_count=count,
            latest_at=latest_at,
            available_span_min=span_min,
            expiry=expiry,
            session_date=resolved_session_date,
        )

    now_map = _aggregate_column(latest, positions, expiry)
    base_map = _aggregate_column(base, positions, expiry)
    all_strikes = set(now_map) | set(base_map)
    lo = latest.spot * (1.0 - range_pct / 100.0)
    hi = latest.spot * (1.0 + range_pct / 100.0)
    visible_strikes = sorted((k for k in all_strikes if lo <= k <= hi), reverse=True)

    max_abs_now = max((abs(now_map[k]) for k in visible_strikes if k in now_map), default=0.0)
    max_abs_base = max((abs(base_map[k]) for k in visible_strikes if k in base_map), default=0.0)
    base_floor = max(ABS_FLOOR_USD, REL_BASE_FLOOR * max_abs_base)
    strength_floor = MIN_STRENGTH_REL * max_abs_now

    rows: list[dict[str, Any]] = []
    for k in visible_strikes:
        now_val = now_map.get(k)
        base_val = base_map.get(k)
        delta_gex: float | None = None
        delta_pct_abs: float | None = None

        if now_val is None and base_val is None:
            status = "missing"
        elif base_val is None:
            if abs(now_val or 0.0) >= max(ABS_FLOOR_USD, strength_floor):
                status = "new"
            else:
                status = "quiet"
        elif now_val is None:
            status = "gone" if abs(base_val) >= ABS_FLOOR_USD else "missing"
        else:
            delta_gex = now_val - base_val
            if base_val * now_val < 0 and abs(base_val) >= ABS_FLOOR_USD and abs(now_val) >= ABS_FLOOR_USD:
                status = "flipped"
            elif abs(base_val) < base_floor:
                status = "new" if abs(now_val) >= max(ABS_FLOOR_USD, strength_floor) else "small_base"
            else:
                delta_pct_abs = ((abs(now_val) - abs(base_val)) / abs(base_val)) * 100.0
                if abs(delta_pct_abs) >= MIN_PCT_DISPLAY and max(abs(now_val), abs(base_val)) >= strength_floor:
                    status = "changed"
                else:
                    status = "quiet"

        rows.append(
            {
                "strike": k,
                "base_gex": base_val,
                "now_gex": now_val,
                "delta_gex": delta_gex,
                "delta_pct_abs": round(delta_pct_abs, 2) if delta_pct_abs is not None else None,
                "status": status,
            }
        )

    elapsed_min = round((latest.t - base.t).total_seconds() / 60.0, 1)
    result: dict[str, Any] = {
        "available": True,
        "ticker": symbol,
        "positions": positions,
        "baseline_mode": baseline,
        "range_pct": float(range_pct),
        "session_date": resolved_session_date,
        "source": SOURCE_NAME,
        "unit": GEX_UNIT,
        "pct_basis": "magnitude_abs",
        "frame_count": count,
        "latest_at": latest_at,
        "baseline_at": iso_z(base.t),
        "elapsed_min": elapsed_min,
        "latest_spot": float(latest.spot),
        "baseline_spot": float(base.spot),
        "thresholds": {
            "abs_floor_usd": ABS_FLOOR_USD,
            "rel_base_floor": REL_BASE_FLOOR,
            "min_pct_display": MIN_PCT_DISPLAY,
            "min_strength_rel": MIN_STRENGTH_REL,
        },
        "rows": rows,
    }
    if expiry is not None:
        result["expiry"] = expiry
    return result


def evolution_for_ticker(
    ticker: str,
    *,
    positions: str = "oi",
    baseline: str = "15m",
    range_pct: float = 5.0,
    expiry: str | None = None,
) -> dict[str, Any]:
    """Read real intraday live snapshots for `ticker` and compute row-level (or single-expiry) evolution."""
    symbol = ticker.upper()
    if positions not in VALID_POSITIONS:
        raise ValueError(f"positions must be one of {', '.join(VALID_POSITIONS)}")
    if baseline not in BASELINE_MODES:
        raise ValueError(f"baseline must be one of {', '.join(BASELINE_MODES)}")
    if config.is_demo():
        return _unavailable(
            symbol,
            positions,
            baseline,
            range_pct,
            "demo_mode",
            "Intraday evolution is disabled in demo mode because synthetic fixtures have no real history.",
            frame_count=0,
            expiry=expiry,
        )

    from gexlab import service

    now = utc_now()
    cal = service.get_calendar(now)
    win = heatmap.session_window(cal, now) if cal is not None else None
    day = win[0] if win is not None else ny_today(now)
    session_date = day.isoformat()
    if expiry is not None and cal is not None and heatmap.before_open(cal, now) and session_date != expiry:
        return _unavailable(
            symbol,
            positions,
            baseline,
            range_pct,
            "session_date_mismatch",
            f"Market has not opened yet; previous session ({session_date}) snapshots cannot be used for {expiry}.",
            frame_count=0,
            expiry=expiry,
            session_date=session_date,
        )
    cols = heatmap.live_columns(symbol, day)
    return compute_from_columns(
        symbol,
        cols,
        positions=positions,
        baseline=baseline,
        range_pct=range_pct,
        expiry=expiry,
        session_date=session_date,
    )
