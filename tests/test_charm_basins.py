"""Unit tests for gexlab.charm_basins and GET /api/charm/basins."""
from __future__ import annotations

import math
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pytest
from fastapi.testclient import TestClient

from gexlab import charm_basins
from gexlab.api import app
from gexlab.models import Chain, Contract, Spot
from gexlab.sources.base import SourceError

UTC = timezone.utc


def _mk_contract(
    symbol: str,
    strike: float,
    opt_type: str,
    *,
    oi: int = 1000,
    volume: int = 0,
    iv: float = 0.20,
    t_years: float = 5.0 / 365.0,
    expiry: date = date(2026, 12, 31),
    valid: bool = True,
) -> Contract:
    return Contract(
        symbol=symbol,
        root="SPXW",
        expiry=expiry,
        settlement="PM",
        strike=strike,
        type=opt_type,
        multiplier=100,
        oi=oi,
        volume=volume,
        iv=iv,
        T=t_years,
        valid=valid,
    )


def _mk_chain(
    contracts: list[Contract],
    spot: float = 100.0,
    as_of: datetime | None = None,
    session_mode: str | None = None,
    eth_implied: dict | None = None,
) -> Chain:
    ts = as_of or datetime(2026, 12, 23, 15, 0, tzinfo=UTC)
    return Chain(
        ticker="SPX",
        spot=Spot(price=spot, ts=ts, source="schwab", basis="last_trade"),
        as_of=ts,
        valuation_ts=ts,
        feed="schwab",
        oi_date="2026-12-22",
        oi_source="schwab",
        contracts=contracts,
        warnings=[],
        session_mode=session_mode,
        eth_implied=eth_implied,
    )


def test_single_long_call_creates_attractor_at_strike():
    # Dealer assumed long call (+1): S < K => buy (F > 0), S > K => sell (F < 0).
    # Zero crossing near K * exp(+0.5 * sigma^2 * T) is a stable attractor (local min of U).
    chain = _mk_chain([_mk_contract("C100", 100.0, "call", oi=5000, iv=0.20, t_years=5.0 / 365.0)], spot=100.0)
    res = charm_basins.compute_charm_basins(chain, cal=None, range_pct=6.0)

    assert res["available"] is True
    assert res["clamped_0dte"] is False
    assert len(res["attractors"]) == 1
    assert len(res["repellers"]) == 0

    att = res["attractors"][0]
    assert att["kind"] == "attractor"
    assert abs(att["price"] - 100.0) < 0.25
    assert att["prominence"] >= charm_basins.MIN_PROMINENCE

    # Verify force sign left/right of K and local minimum of U around the crossing.
    grid = np.array(res["grid_prices"], dtype=float)
    force = np.array(res["force_curve"], dtype=float)
    pot = np.array(res["potential_curve"], dtype=float)
    assert force[grid < 99.0].min() > 0.0
    assert force[grid > 101.0].max() < 0.0
    idx_min = int(np.argmin(pot))
    assert abs(grid[idx_min] - att["price"]) < 0.25
    # U(spot) must be shifted to 0.
    assert abs(float(np.interp(100.0, grid, pot))) < 1e-1 or abs(pot[len(pot) // 2]) < 1.0


def test_single_short_put_creates_repeller_at_strike():
    # Dealer assumed short put (-1): S < K => sell (F < 0), S > K => buy (F > 0).
    # Zero crossing near K is an unstable repeller (local max of U).
    chain = _mk_chain([_mk_contract("P100", 100.0, "put", oi=5000, iv=0.20, t_years=5.0 / 365.0)], spot=100.0)
    res = charm_basins.compute_charm_basins(chain, cal=None, range_pct=6.0)

    assert res["available"] is True
    assert len(res["repellers"]) == 1
    assert len(res["attractors"]) == 0

    rep = res["repellers"][0]
    assert rep["kind"] == "repeller"
    assert abs(rep["price"] - 100.0) < 0.25
    assert rep["prominence"] >= charm_basins.MIN_PROMINENCE

    grid = np.array(res["grid_prices"], dtype=float)
    force = np.array(res["force_curve"], dtype=float)
    pot = np.array(res["potential_curve"], dtype=float)
    assert force[grid < 99.0].max() < 0.0
    assert force[grid > 101.0].min() > 0.0
    idx_max = int(np.argmax(pot))
    assert abs(grid[idx_max] - rep["price"]) < 0.25


def test_multi_leg_cancellation_lowers_net_to_gross_ratio():
    # Equal call (+1) and put (-1) at identical strike cancel charm exactly under r = q = 0.
    single = _mk_chain([_mk_contract("C102", 102.0, "call", oi=2000, iv=0.20, t_years=5.0 / 365.0)], spot=100.0)
    balanced = _mk_chain(
        [
            _mk_contract("C102", 102.0, "call", oi=2000, iv=0.20, t_years=5.0 / 365.0),
            _mk_contract("P102", 102.0, "put", oi=2000, iv=0.20, t_years=5.0 / 365.0),
        ],
        spot=100.0,
    )
    r_single = charm_basins.compute_charm_basins(single, cal=None, range_pct=5.0)
    r_bal = charm_basins.compute_charm_basins(balanced, cal=None, range_pct=5.0)

    assert r_single["net_to_gross_ratio"] == pytest.approx(1.0, abs=1e-4)
    assert r_bal["gross_charm_usd_per_h"] > r_single["gross_charm_usd_per_h"]
    assert abs(r_bal["spot_force_usd_per_h"]) == 0.0
    assert r_bal["net_to_gross_ratio"] == 0.0
    assert r_bal["field_state"] == "neutral"

    # Iron-condor-style multi-leg with slight imbalance: net << gross.
    condor = _mk_chain(
        [
            _mk_contract("P95", 95.0, "put", oi=2000, iv=0.22, t_years=3.0 / 365.0),
            _mk_contract("C95", 95.0, "call", oi=1800, iv=0.22, t_years=3.0 / 365.0),
            _mk_contract("C105", 105.0, "call", oi=2000, iv=0.18, t_years=3.0 / 365.0),
            _mk_contract("P105", 105.0, "put", oi=1900, iv=0.18, t_years=3.0 / 365.0),
        ],
        spot=100.0,
    )
    r_ic = charm_basins.compute_charm_basins(condor, cal=None, range_pct=8.0)
    assert r_ic["available"] is True
    assert r_ic["net_to_gross_ratio"] < 0.15
    assert r_ic["gross_charm_usd_per_h"] > 0.0


def test_0dte_clamp_and_edge_guardrails():
    # T = 0.25h < CHARM_MIN_T_H (0.5h) must set clamped_0dte = True with finite output.
    t_short = 0.25 / charm_basins.HOURS_PER_YEAR
    chain_0dte = _mk_chain(
        [_mk_contract("C100_0D", 100.0, "call", oi=3000, iv=0.25, t_years=t_short, expiry=date(2026, 12, 23))],
        spot=100.0,
    )
    res_0dte = charm_basins.compute_charm_basins(chain_0dte, cal=None, range_pct=3.0, expiries="0dte")
    assert res_0dte["available"] is True
    assert res_0dte["clamped_0dte"] is True
    assert math.isfinite(res_0dte["spot_force_usd_per_h"])
    assert all(v is not None and math.isfinite(v) for v in res_0dte["force_curve"])
    assert all(v is not None and math.isfinite(v) for v in res_0dte["potential_curve"])

    # Empty chain and invalid IV must return available=False cleanly.
    res_empty = charm_basins.compute_charm_basins(_mk_chain([]), cal=None)
    assert res_empty["available"] is False
    assert res_empty["reason"] == "no_eligible_contracts"

    res_bad_iv = _mk_chain([_mk_contract("C_BAD", 100.0, "call", oi=1000, iv=float("nan"))])
    assert charm_basins.compute_charm_basins(res_bad_iv, cal=None)["available"] is False

    # Non-finite spot returns invalid_spot cleanly.
    res_bad_spot = _mk_chain([_mk_contract("C100", 100.0, "call")], spot=float("inf"))
    assert charm_basins.compute_charm_basins(res_bad_spot, cal=None)["reason"] == "invalid_spot"

    # range_pct validation rejects out-of-bounds and non-finite inputs.
    for bad_r in (0.1, 20.0, float("nan"), float("inf")):
        with pytest.raises(ValueError):
            charm_basins.compute_charm_basins(chain_0dte, cal=None, range_pct=bad_r)


def test_positions_oi_vol_and_endpoint_smoke(monkeypatch):
    from gexlab import service

    chain = _mk_chain(
        [
            _mk_contract("C100", 100.0, "call", oi=1000, volume=500, iv=0.20, t_years=5.0 / 365.0),
            _mk_contract("P97", 97.0, "put", oi=800, volume=200, iv=0.22, t_years=5.0 / 365.0),
        ],
        spot=100.0,
        session_mode="eth_es_implied",
        eth_implied={"active": True},
    )
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.setattr(service, "cached_chain", lambda _t: (chain, None, True))
    monkeypatch.setattr(service, "get_calendar", lambda _dt=None: None)

    client = TestClient(app, base_url="http://127.0.0.1")

    r_ok = client.get("/api/charm/basins?ticker=SPX&positions=oi_vol&range_pct=5&expiries=all")
    assert r_ok.status_code == 200
    body = r_ok.json()
    assert body["available"] is True
    assert body["ticker"] == "SPX"
    assert body["positions"] == "oi_vol"
    assert body["positions_used"] == "oi_vol"
    assert body["volume_available"] is True
    assert body["stale"] is True
    assert body["session_mode"] == "eth_es_implied"
    assert body["eth_implied"] == {"active": True}
    assert len(body["grid_prices"]) == charm_basins.GRID_POINTS
    assert len(body["force_curve"]) == charm_basins.GRID_POINTS
    assert len(body["potential_curve"]) == charm_basins.GRID_POINTS

    # Input validation
    assert client.get("/api/charm/basins?ticker=BAD$$").status_code == 400
    assert client.get("/api/charm/basins?ticker=SPX&expiries=2026-99-99").status_code == 400
    assert client.get("/api/charm/basins?ticker=SPX&range_pct=0.1").status_code == 422
    assert client.get("/api/charm/basins?ticker=SPX&positions=bad").status_code == 422

    # Source error degrades gracefully to available=False (HTTP 200), 404 propagates.
    monkeypatch.setattr(service, "cached_chain", lambda _t: (_ for _ in ()).throw(SourceError("down", status=503)))
    r_err = client.get("/api/charm/basins?ticker=SPX")
    assert r_err.status_code == 200
    assert r_err.json()["available"] is False
    assert r_err.json()["reason"] == "source_error"

    monkeypatch.setattr(service, "cached_chain", lambda _t: (_ for _ in ()).throw(SourceError("missing", status=404)))
    assert client.get("/api/charm/basins?ticker=SPX").status_code == 404
