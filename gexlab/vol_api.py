"""Read-only FastAPI router for the Volatility panel (``/api/vol/surface``).

Strictly reuses ``service.cached_chain(ticker)`` (0 new ``/chains`` requests).
"""
from __future__ import annotations

import logging

from fastapi import APIRouter, HTTPException

from gexlab.engine import vol_surface
from gexlab.sources.base import SourceError

log = logging.getLogger(__name__)
router = APIRouter()


@router.get("/api/vol/surface")
def vol_surface_view(ticker: str):
    """Return IV term structure, 25-delta skew (0DTE excluded), RV20/VRP, and IV Rank."""
    t = ticker.strip().upper()
    if not t:
        raise HTTPException(400, "ticker is required")
    try:
        from gexlab import service
        chain, _slot, stale = service.cached_chain(t)
        cal = service.get_calendar(chain.valuation)
        result = vol_surface.analyze_vol_surface(chain, cal)
        result["stale"] = bool(stale)
        return result
    except SourceError as exc:
        if exc.status == 404:
            raise HTTPException(404, str(exc))
        return {
            "available": False,
            "ticker": t,
            "reason": "source_error",
            "message": str(exc),
        }
    except Exception as exc:  # noqa: BLE001 - optional panel must never break core API
        log.warning("vol surface analysis failed for %s: %s", t, exc)
        return {
            "available": False,
            "ticker": t,
            "reason": "analysis_error",
            "message": str(exc),
        }
