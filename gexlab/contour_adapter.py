"""Offline adapter for the external `nightwatch-contour` analysis library.

This module maps an Edge GEX Lab `Chain` onto the snapshot shape expected by
`nightwatch_contour.analyze_heatmap`, without copying Contour code into this
repository and without making any network calls.

Conventions & notes:
- Edge GEX Lab expresses signed dealer GEX in dollars per 1% underlying move
  (call +, put -). Contour's formation, key-level, path, and score logic is
  scale-invariant and depends only on signs and relative magnitudes.
- Contour overwrites duplicate `(strike, expiration)` entries (last cell wins),
  so this adapter ALWAYS sums signed `c.gex` across call/put pairs and multiple
  roots (e.g. SPX AM / SPXW PM) sharing the same `(strike, expiry)` cell.
- Duplicate contract symbols (`c.symbol`) inside `chain.contracts` are skipped
  after the first valid occurrence and counted in `aggregation`.
- Output describes heatmap structure only; it is not a trading signal or
  investment advice.
"""
from __future__ import annotations

import math
from collections import Counter, defaultdict
from datetime import date, datetime, timezone
from typing import Any

from gexlab.engine import bsm
from gexlab.engine.calendar import NY, iso_z
from gexlab.models import Chain, Contract

SOURCE_NAME = "nightwatch-contour"
GEX_UNIT = "usd_per_1pct_move"
VEX_UNIT = "usd_per_1vol_pt"
VEX_MIN_T_H = 0.5
VEX_MIN_T_YEARS = VEX_MIN_T_H / (365.0 * 24.0)
ALIGN_REL_FLOOR = 0.02
VALID_POSITIONS = ("oi", "oi_vol")


def _load_contour():
    """Import Contour entry points lazily so the rest of Edge GEX Lab stays decoupled."""
    try:
        from nightwatch_contour import analyze_heatmap, assess_structure
    except ImportError as exc:
        raise ImportError(
            "nightwatch-contour is not installed in this Python environment. "
            "Run `pip install -r requirements.txt` (or `install.bat`) to install it "
            "from the pinned GitHub dependency."
        ) from exc
    return analyze_heatmap, assess_structure


def _is_positive_finite(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
        and value > 0
    )


def _scan_raw_oi_vol(
    contracts: list[Contract],
) -> tuple[
    int,
    int,
    int,
    int,
    int,
    dict[tuple[float, str], int],
    dict[tuple[float, str], int],
]:
    """Compute raw OI and volume totals across unique valid contracts BEFORE `service.with_volume()`."""
    oi_total = 0
    oi_zero_contracts = 0
    volume_total = 0
    volume_applied_contracts = 0
    raw_valid_count = 0
    cell_oi: dict[tuple[float, str], int] = defaultdict(int)
    cell_vol_applied: dict[tuple[float, str], int] = defaultdict(int)
    seen_symbols: set[str] = set()

    for c in contracts:
        if not c.valid:
            continue
        if c.gex is None or isinstance(c.gex, bool) or not math.isfinite(c.gex):
            continue
        if not _is_positive_finite(c.strike) or not isinstance(c.expiry, date):
            continue
        symbol = (c.symbol or "").strip()
        if symbol:
            if symbol in seen_symbols:
                continue
            seen_symbols.add(symbol)

        c_oi = (
            int(c.oi)
            if isinstance(c.oi, (int, float))
            and not isinstance(c.oi, bool)
            and math.isfinite(c.oi)
            and c.oi > 0
            else 0
        )
        c_vol = (
            int(c.volume)
            if isinstance(c.volume, (int, float))
            and not isinstance(c.volume, bool)
            and math.isfinite(c.volume)
            and c.volume > 0
            else 0
        )
        raw_valid_count += 1
        oi_total += c_oi
        volume_total += c_vol
        if c_oi == 0:
            oi_zero_contracts += 1

        key = (float(c.strike), c.expiry.isoformat())
        cell_oi[key] += c_oi
        # Match service.with_volume(): volume is only added when gamma is present.
        if c_vol > 0 and c.gamma is not None:
            volume_applied_contracts += 1
            cell_vol_applied[key] += c_vol

    return (
        raw_valid_count,
        oi_total,
        oi_zero_contracts,
        volume_total,
        volume_applied_contracts,
        cell_oi,
        cell_vol_applied,
    )


def _allow_volume_now() -> bool:
    """Match service.build_map(): disable oi_vol before today's regular open."""
    from gexlab import config, heatmap, service
    from gexlab.engine.calendar import utc_now

    if config.is_demo():
        return True
    now = utc_now()
    cal = service.get_calendar(now)
    return not heatmap.before_open(cal, now)


def _build_snapshot_with_cells(
    chain: Chain,
    *,
    positions: str = "oi",
    data_freshness_seconds: float | None = None,
    allow_volume: bool = True,
) -> tuple[
    dict[str, Any],
    dict[str, Any],
    dict[tuple[float, str], int],
    dict[tuple[float, str], int],
    bool,
    dict[tuple[float, str], float],
    dict[tuple[float, str], float],
    dict[tuple[float, str], float],
    dict[tuple[float, str], bool],
]:
    if positions not in VALID_POSITIONS:
        raise ValueError(f"positions must be one of {', '.join(VALID_POSITIONS)}")

    spot = chain.spot.price if chain.spot is not None else None
    if not _is_positive_finite(spot):
        raise ValueError("chain.spot.price must be a positive finite number.")

    valuation = chain.valuation
    if valuation is None or valuation.tzinfo is None:
        raise ValueError("chain valuation timestamp must be timezone-aware.")

    raw_contracts: list[Contract] = chain.contracts or []
    warnings: list[str] = list(chain.warnings or [])

    (
        raw_valid_count,
        oi_total,
        oi_zero_contracts,
        volume_total,
        volume_applied_contracts,
        raw_cell_oi,
        raw_cell_vol_applied,
    ) = _scan_raw_oi_vol(raw_contracts)
    oi_all_zero = raw_valid_count > 0 and oi_total == 0
    volume_fallback = False
    volume_used = False

    contracts = raw_contracts
    if positions == "oi_vol":
        has_volume = any(c.valid and (c.volume or 0) > 0 for c in raw_contracts)
        if not allow_volume:
            warnings.append(
                "Before market open; falling back to open-interest GEX."
            )
        elif has_volume:
            from gexlab import service

            contracts = service.with_volume(raw_contracts, float(spot))
            volume_used = True
            volume_fallback = oi_all_zero and volume_applied_contracts > 0
        else:
            warnings.append(
                "No contract volume available for oi_vol; falling back to open-interest GEX."
            )

    totals: dict[tuple[float, str], float] = defaultdict(float)
    vex_totals: dict[tuple[float, str], float] = defaultdict(float)
    iv_w_sum: dict[tuple[float, str], float] = defaultdict(float)
    iv_w_tot: dict[tuple[float, str], float] = defaultdict(float)
    iv_eq_sum: dict[tuple[float, str], float] = defaultdict(float)
    iv_eq_cnt: dict[tuple[float, str], int] = defaultdict(int)
    vex_clamped_cells: dict[tuple[float, str], bool] = defaultdict(bool)
    seen_valid_symbols: set[str] = set()
    skip_reasons: Counter[str] = Counter()

    total_contracts = len(contracts)
    valid_contracts = 0
    skipped_invalid = 0
    duplicate_contracts = 0
    spot_f = float(spot)

    for c in contracts:
        if not c.valid:
            skipped_invalid += 1
            skip_reasons[c.invalid_reason or "invalid"] += 1
            continue
        if c.gex is None or isinstance(c.gex, bool) or not math.isfinite(c.gex):
            skipped_invalid += 1
            skip_reasons["invalid_gex"] += 1
            continue
        if not _is_positive_finite(c.strike):
            skipped_invalid += 1
            skip_reasons["invalid_strike"] += 1
            continue
        if not isinstance(c.expiry, date):
            skipped_invalid += 1
            skip_reasons["invalid_expiry"] += 1
            continue

        symbol = (c.symbol or "").strip()
        if symbol:
            if symbol in seen_valid_symbols:
                duplicate_contracts += 1
                continue
            seen_valid_symbols.add(symbol)

        key = (float(c.strike), c.expiry.isoformat())
        totals[key] += float(c.gex)
        valid_contracts += 1

        # Compute VEX using the exact same effective position count (`c.oi`),
        # which already reflects `OI + volume` when `positions == "oi_vol"`.
        c_t = c.T
        c_iv = c.iv
        c_pos = float(c.oi or 0) if isinstance(c.oi, (int, float)) and not isinstance(c.oi, bool) and c.oi > 0 else 0.0
        c_mult = float(c.multiplier) if _is_positive_finite(c.multiplier) else 100.0
        sign = 1.0 if c.type == "call" else -1.0
        if isinstance(c_t, (int, float)) and not isinstance(c_t, bool) and math.isfinite(c_t) and 0 < c_t < VEX_MIN_T_YEARS:
            vex_clamped_cells[key] = True
        if _is_positive_finite(c_t) and _is_positive_finite(c_iv):
            va = bsm.vanna(spot_f, float(c.strike), float(c_t), 0.0, float(c_iv), 0.0, min_t_years=VEX_MIN_T_YEARS)
            vex_totals[key] += sign * va * c_pos * c_mult * spot_f * 0.01
        else:
            vex_totals[key] += 0.0
        if _is_positive_finite(c_iv):
            iv_eq_sum[key] += float(c_iv)
            iv_eq_cnt[key] += 1
            if c_pos > 0:
                iv_w_sum[key] += float(c_iv) * c_pos
                iv_w_tot[key] += c_pos

    cells = [
        {"strike_usd": strike, "expiration": expiry, "net_dealer_gex_usd": net}
        for (strike, expiry), net in sorted(totals.items(), key=lambda item: (item[0][1], item[0][0]))
    ]

    snapshot: dict[str, Any] = {
        "data": {
            "ticker": chain.ticker,
            "session_date_et": valuation.astimezone(NY).date().isoformat(),
            "generated_at": iso_z(valuation),
            "spot_usd": float(spot),
            "cells": cells,
        }
    }

    if data_freshness_seconds is not None:
        if (
            isinstance(data_freshness_seconds, bool)
            or not math.isfinite(data_freshness_seconds)
            or data_freshness_seconds < 0
        ):
            raise ValueError("data_freshness_seconds must be a non-negative finite number.")
        snapshot["_meta"] = {"data_freshness_seconds": float(data_freshness_seconds)}

    volume_fallback_cells = (
        sum(
            1
            for key in totals
            if raw_cell_oi.get(key, 0) == 0 and raw_cell_vol_applied.get(key, 0) > 0
        )
        if volume_used
        else 0
    )

    stats: dict[str, Any] = {
        "total_contracts": total_contracts,
        "valid_contracts": valid_contracts,
        "skipped_invalid_contracts": skipped_invalid,
        "duplicate_contracts": duplicate_contracts,
        "cell_count": len(cells),
        "merged_contracts": valid_contracts - len(cells),
        "skip_reasons": dict(sorted(skip_reasons.items())),
        "warnings": warnings,
        "oi_total": oi_total,
        "oi_zero_contracts": oi_zero_contracts,
        "volume_total": volume_total,
        "oi_all_zero": oi_all_zero,
        "volume_fallback": volume_fallback,
        "volume_fallback_cells": volume_fallback_cells,
    }
    iv_cells_map: dict[tuple[float, str], float] = {}
    for key in totals:
        if iv_w_tot.get(key, 0.0) > 0:
            iv_cells_map[key] = round(iv_w_sum[key] / iv_w_tot[key], 6)
        elif iv_eq_cnt.get(key, 0) > 0:
            iv_cells_map[key] = round(iv_eq_sum[key] / iv_eq_cnt[key], 6)

    return (
        snapshot,
        stats,
        raw_cell_oi,
        raw_cell_vol_applied,
        volume_used,
        vex_totals,
        iv_cells_map,
        vex_clamped_cells,
    )


def _build_snapshot(
    chain: Chain,
    *,
    positions: str = "oi",
    data_freshness_seconds: float | None = None,
    allow_volume: bool = True,
) -> tuple[dict[str, Any], dict[str, Any]]:
    snapshot, stats, _, _, _, _, _, _ = _build_snapshot_with_cells(
        chain,
        positions=positions,
        data_freshness_seconds=data_freshness_seconds,
        allow_volume=allow_volume,
    )
    return snapshot, stats


def chain_to_snapshot(
    chain: Chain,
    *,
    positions: str = "oi",
    data_freshness_seconds: float | None = None,
) -> dict[str, Any]:
    """Convert an Edge GEX Lab `Chain` into a Contour snapshot dict."""
    snapshot, _ = _build_snapshot(
        chain,
        positions=positions,
        data_freshness_seconds=data_freshness_seconds,
    )
    return snapshot


def _jsonify(value: Any) -> Any:
    if isinstance(value, tuple):
        return [_jsonify(item) for item in value]
    if isinstance(value, list):
        return [_jsonify(item) for item in value]
    if isinstance(value, dict):
        return {k: _jsonify(v) for k, v in value.items()}
    return value


def analyze_chain(
    chain: Chain,
    *,
    direction: str | None = None,
    strike: float | None = None,
    expiration: str | date | None = None,
    include_score: bool = False,
    positions: str = "oi",
    data_freshness_seconds: float | None = None,
    allow_volume: bool = True,
) -> dict[str, Any]:
    """Run offline Contour analysis on a finalized Edge GEX Lab `Chain`.

    `include_score` defaults to False; Contour notes its structural score is
    rule-based with backtest overfitting risk and is intended for research only.
    """
    analyze_heatmap, assess_structure = _load_contour()
    snapshot, stats, _, _, _, vex_totals, _, _ = _build_snapshot_with_cells(
        chain,
        positions=positions,
        data_freshness_seconds=data_freshness_seconds,
        allow_volume=allow_volume,
    )
    analysis = analyze_heatmap(
        snapshot,
        direction=direction,
        strike=strike,
        expiration=expiration,
    )

    payload = _jsonify(analysis.to_dict())
    if include_score:
        assessment = assess_structure(analysis)
        payload["structural_score"] = assessment.to_dict() if assessment else None

    cells_list = snapshot["data"]["cells"]
    net_gex_total = sum(float(c["net_dealer_gex_usd"]) for c in cells_list)
    gross_gex_total = sum(abs(float(c["net_dealer_gex_usd"])) for c in cells_list)
    net_vex_total = sum(float(v) for v in vex_totals.values())
    gross_vex_total = sum(abs(float(v)) for v in vex_totals.values())
    if not cells_list or gross_gex_total <= 0 or gross_vex_total <= 0:
        gex_vex_align: str | None = None
    elif (
        abs(net_gex_total) < ALIGN_REL_FLOOR * gross_gex_total
        or abs(net_vex_total) < ALIGN_REL_FLOOR * gross_vex_total
    ):
        gex_vex_align = "neutral"
    elif net_gex_total > 0 and net_vex_total > 0:
        gex_vex_align = "aligned_pos"
    elif net_gex_total < 0 and net_vex_total < 0:
        gex_vex_align = "aligned_neg"
    else:
        gex_vex_align = "diverged"

    vex_by_strike: dict[float, float] = defaultdict(float)
    for (k, _exp), v in vex_totals.items():
        vex_by_strike[float(k)] += float(v)
    if vex_by_strike:
        peak_k, peak_v = max(vex_by_strike.items(), key=lambda item: (abs(item[1]), item[0]))
        if abs(peak_v) > 0:
            vex_peak_strike: float | None = peak_k
            vex_peak_net_vex: float | None = peak_v
        else:
            vex_peak_strike = None
            vex_peak_net_vex = None
    else:
        vex_peak_strike = None
        vex_peak_net_vex = None

    payload.update(
        {
            "source": SOURCE_NAME,
            "positions": positions,
            "feed": chain.feed,
            "unit": GEX_UNIT,
            "vex_unit": VEX_UNIT,
            "net_gex_total": net_gex_total,
            "net_vex_total": net_vex_total,
            "gex_vex_align": gex_vex_align,
            "vex_peak_strike": vex_peak_strike,
            "vex_peak_net_vex": vex_peak_net_vex,
            "aggregation": stats,
        }
    )
    if chain.session_mode is not None:
        payload["session_mode"] = chain.session_mode
    if chain.eth_implied is not None:
        payload["eth_implied"] = chain.eth_implied
    return payload


def analyze_ticker(
    ticker: str,
    *,
    direction: str | None = None,
    strike: float | None = None,
    expiration: str | date | None = None,
    include_score: bool = False,
    positions: str = "oi",
) -> dict[str, Any]:
    """Analyze a ticker using Edge GEX Lab's cached chain."""
    from gexlab import service

    chain, _slot, stale = service.cached_chain(ticker)
    result = analyze_chain(
        chain,
        direction=direction,
        strike=strike,
        expiration=expiration,
        include_score=include_score,
        positions=positions,
        allow_volume=_allow_volume_now(),
    )
    result["stale"] = stale
    return result


def _compute_freshness(metadata: dict[str, Any] | None, generated_at: str | None) -> str:
    """Match Contour's 900s freshness classification without requiring Contour to be imported."""
    age: float | None = None
    if isinstance(metadata, dict):
        raw = metadata.get("data_freshness_seconds")
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and math.isfinite(raw):
            age = float(raw)
    if age is None and generated_at:
        try:
            stamp = datetime.fromisoformat(generated_at.replace("Z", "+00:00"))
        except ValueError:
            return "unknown"
        if stamp.tzinfo is not None:
            age = (datetime.now(timezone.utc) - stamp).total_seconds()
    if age is None or age < 0:
        return "unknown"
    return "fresh" if age <= 900 else "stale"


def matrix_from_chain(
    chain: Chain,
    *,
    positions: str = "oi",
    range_pct: float = 5.0,
    data_freshness_seconds: float | None = None,
    allow_volume: bool = True,
) -> dict[str, Any]:
    """Build a read-only strike x expiry net GEX matrix from `_build_snapshot()`.

    Missing `(strike, expiry)` entries are encoded as `None` (JSON `null`), never `0`.
    `coverage_window` reports the actual expirations and DTE span present in the chain.
    """
    if (
        isinstance(range_pct, bool)
        or not math.isfinite(range_pct)
        or range_pct <= 0
        or range_pct > 10
    ):
        raise ValueError("range_pct must be > 0 and <= 10.")

    (
        snapshot,
        stats,
        raw_cell_oi,
        raw_cell_vol_applied,
        volume_used,
        vex_totals,
        iv_cells_map,
        vex_clamped_map,
    ) = _build_snapshot_with_cells(
        chain,
        positions=positions,
        data_freshness_seconds=data_freshness_seconds,
        allow_volume=allow_volume,
    )
    data = snapshot["data"]
    spot = float(data["spot_usd"])
    session_str = str(data["session_date_et"])
    session_date = date.fromisoformat(session_str)
    generated_at = data.get("generated_at")
    raw_cells = data["cells"]

    grid: dict[tuple[float, str], float] = {}
    all_strikes: set[float] = set()
    all_expiries: set[str] = set()
    for cell in raw_cells:
        k = float(cell["strike_usd"])
        exp = str(cell["expiration"])
        grid[(k, exp)] = float(cell["net_dealer_gex_usd"])
        all_strikes.add(k)
        all_expiries.add(exp)

    expirations = sorted(all_expiries)
    lo = spot * (1.0 - range_pct / 100.0)
    hi = spot * (1.0 + range_pct / 100.0)
    strikes = sorted((k for k in all_strikes if lo <= k <= hi), reverse=True)
    clipped_strikes = len(all_strikes) - len(strikes)

    cells: list[list[float | None]] = []
    vex_cells: list[list[float | None]] = []
    iv_cells: list[list[float | None]] = []
    cell_vex_clamped: list[list[bool]] = []
    cell_vol_fallback: list[list[bool]] = []
    row_totals: list[float | None] = []
    vex_row_totals: list[float | None] = []
    max_abs_cell = 0.0
    max_abs_row_total = 0.0
    max_abs_vex_cell = 0.0
    max_abs_vex_row_total = 0.0
    visible_volume_fallback_cells = 0

    for k in strikes:
        row: list[float | None] = []
        v_row: list[float | None] = []
        iv_row: list[float | None] = []
        vc_row: list[bool] = []
        fb_row: list[bool] = []
        total = 0.0
        v_total = 0.0
        has_any = False
        for exp in expirations:
            key = (k, exp)
            val = grid.get(key)
            row.append(val)
            is_fb = (
                volume_used
                and val is not None
                and raw_cell_oi.get(key, 0) == 0
                and raw_cell_vol_applied.get(key, 0) > 0
            )
            if is_fb:
                visible_volume_fallback_cells += 1
            fb_row.append(is_fb)
            if val is not None:
                v_val = float(vex_totals.get(key, 0.0))
                v_row.append(v_val)
                iv_row.append(iv_cells_map.get(key))
                vc_row.append(bool(vex_clamped_map.get(key, False)))
                has_any = True
                total += val
                v_total += v_val
                if abs(val) > max_abs_cell:
                    max_abs_cell = abs(val)
                if abs(v_val) > max_abs_vex_cell:
                    max_abs_vex_cell = abs(v_val)
            else:
                v_row.append(None)
                iv_row.append(None)
                vc_row.append(False)
        cells.append(row)
        vex_cells.append(v_row)
        iv_cells.append(iv_row)
        cell_vex_clamped.append(vc_row)
        cell_vol_fallback.append(fb_row)
        if has_any:
            row_totals.append(total)
            vex_row_totals.append(v_total)
            if abs(total) > max_abs_row_total:
                max_abs_row_total = abs(total)
            if abs(v_total) > max_abs_vex_row_total:
                max_abs_vex_row_total = abs(v_total)
        else:
            row_totals.append(None)
            vex_row_totals.append(None)

    gex_floor = max_abs_cell * ALIGN_REL_FLOOR
    vex_floor = max_abs_vex_cell * ALIGN_REL_FLOOR
    align_cells: list[list[str | None]] = []
    for row, v_row in zip(cells, vex_cells):
        a_row: list[str | None] = []
        for g_val, v_val in zip(row, v_row):
            if g_val is None or v_val is None:
                a_row.append(None)
            elif max_abs_cell <= 0 or max_abs_vex_cell <= 0 or abs(g_val) < gex_floor or abs(v_val) < vex_floor:
                a_row.append("neutral")
            elif g_val > 0 and v_val > 0:
                a_row.append("aligned_pos")
            elif g_val < 0 and v_val < 0:
                a_row.append("aligned_neg")
            else:
                a_row.append("diverged")
        align_cells.append(a_row)

    stats["visible_volume_fallback_cells"] = visible_volume_fallback_cells

    if expirations:
        min_exp = expirations[0]
        max_exp = expirations[-1]
        min_dte = (date.fromisoformat(min_exp) - session_date).days
        max_dte = (date.fromisoformat(max_exp) - session_date).days
    else:
        min_exp = max_exp = None
        min_dte = max_dte = None

    out: dict[str, Any] = {
        "ticker": data["ticker"],
        "session_date_et": session_str,
        "generated_at": generated_at,
        "spot": spot,
        "freshness": _compute_freshness(snapshot.get("_meta"), generated_at),
        "source": SOURCE_NAME,
        "positions": positions,
        "feed": chain.feed,
        "unit": GEX_UNIT,
        "range_pct": float(range_pct),
        "coverage_window": {
            "min_expiry": min_exp,
            "max_expiry": max_exp,
            "expiry_count": len(expirations),
            "min_dte": min_dte,
            "max_dte": max_dte,
            "clipped_strikes": clipped_strikes,
        },
        "expirations": expirations,
        "strikes": strikes,
        "cells": cells,
        "cell_vol_fallback": cell_vol_fallback,
        "row_totals": row_totals,
        "max_abs_cell": max_abs_cell,
        "max_abs_row_total": max_abs_row_total,
        "vex_unit": VEX_UNIT,
        "vex_min_t_hours": VEX_MIN_T_H,
        "vex_cells": vex_cells,
        "vex_row_totals": vex_row_totals,
        "max_abs_vex_cell": max_abs_vex_cell,
        "max_abs_vex_row_total": max_abs_vex_row_total,
        "align_cells": align_cells,
        "iv_cells": iv_cells,
        "cell_vex_clamped": cell_vex_clamped,
        "aggregation": stats,
    }
    if chain.session_mode is not None:
        out["session_mode"] = chain.session_mode
    if chain.eth_implied is not None:
        out["eth_implied"] = chain.eth_implied
    return out


def matrix_for_ticker(
    ticker: str,
    *,
    positions: str = "oi",
    range_pct: float = 5.0,
) -> dict[str, Any]:
    """Build a strike x expiry net GEX matrix using Edge GEX Lab's cached chain."""
    from gexlab import service

    chain, _slot, stale = service.cached_chain(ticker)
    result = matrix_from_chain(
        chain,
        positions=positions,
        range_pct=range_pct,
        allow_volume=_allow_volume_now(),
    )
    result["stale"] = stale
    return result
