"""Read-only FastAPI router for the Volatility panel (``/api/vol/surface``).

Strictly reuses ``service.cached_chain(ticker)`` (0 new ``/chains`` requests).
"""
from __future__ import annotations

import logging

from fastapi import APIRouter, HTTPException

from gexlab import vol_archive
from gexlab.engine import vol_surface
from gexlab.engine.calendar import utc_now
from gexlab.sources.base import SourceError

log = logging.getLogger(__name__)
router = APIRouter()


def _error_payload(ticker: str, reason: str, message: str) -> dict:
    return {
        "available": False,
        "ticker": ticker,
        "reason": reason,
        "message": message,
        "summary": {
            "atm_iv_pct": None,
            "ref_expiry": None,
            "ref_dte_days": None,
            "rv20_pct": None,
            "vrp_pts": None,
            "skew_25d_pts": None,
            "skew_pc_ratio": None,
            "skew_ref_expiry": None,
            "skew_ref_dte_days": None,
        },
        "term_structure": [],
        "skew_25d": [],
        "rv": {
            "available": False,
            "rv20_pct": None,
            "source": reason,
            "as_of": "",
        },
        "iv_rank": {
            "available": False,
            "samples": 0,
            "window": vol_archive.RANK_WINDOW_DAYS,
            "min_samples": vol_archive.MIN_RANK_SAMPLES,
            "iv_rank": None,
            "iv_percentile": None,
            "iv_low": None,
            "iv_high": None,
            "label": "Unavailable",
        },
        "warnings": [],
        "varswap": {
            "available": False,
            "varswap_iv_pct": None,
            "atm_iv_pct": None,
            "skew_prem_pts": None,
            "dte_days": None,
            "expiry": None,
            "put_wing_count": 0,
            "call_wing_count": 0,
            "wing_truncated": False,
            "r_assumed": 0.0,
            "reason": reason,
        },
    }


@router.get("/api/vol/surface")
def vol_surface_view(ticker: str):
    """Return IV term structure, 25-delta skew (0DTE excluded), RV20/VRP, and IV Rank."""
    t = ticker.strip().upper()
    if not t:
        raise HTTPException(400, "ticker is required")
    try:
        from gexlab import service
        chain, _slot, stale = service.cached_chain(t)
        now = utc_now()
        cal = service.get_calendar(now)
        is_eth = getattr(chain, "session_mode", None) == "eth_es_implied"
        rth_open = (
            bool(cal.market_open(now) and cal.market_open(chain.valuation))
            if cal is not None
            else False
        )
        should_archive = (not stale) and (not is_eth) and rth_open
        result = vol_surface.analyze_vol_surface(chain, cal, archive=should_archive)
        result["stale"] = bool(stale)
        return result
    except SourceError as exc:
        if exc.status == 404:
            raise HTTPException(404, str(exc))
        return _error_payload(t, "source_error", str(exc))
    except Exception as exc:  # noqa: BLE001 - optional panel must never break core API
        log.warning("vol surface analysis failed for %s: %s", t, exc)
        return _error_payload(t, "analysis_error", str(exc))
