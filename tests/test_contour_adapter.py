"""Unit tests for gexlab.contour_adapter (offline, demo/synthetic data only)."""
from __future__ import annotations

import math
from datetime import date, datetime, timezone

import pytest

from gexlab import contour_adapter, service
from gexlab.models import Chain, Contract, Spot

UTC = timezone.utc
AS_OF = datetime(2026, 10, 16, 14, 0, 0, tzinfo=UTC)  # 2026-10-16 10:00 ET


def _contract(
    symbol: str,
    strike: float,
    expiry: date,
    opt_type: str = "call",
    gex: float | None = 1_000_000.0,
    valid: bool = True,
    invalid_reason: str | None = None,
    root: str = "SPY",
    settlement: str = "PM",
) -> Contract:
    return Contract(
        symbol=symbol,
        root=root,
        expiry=expiry,
        settlement=settlement,
        strike=strike,
        type=opt_type,
        multiplier=100,
        oi=1000,
        iv=0.20,
        gex=gex,
        T=0.01,
        valid=valid,
        invalid_reason=invalid_reason,
    )


def _chain(contracts: list[Contract], spot: float = 100.0, ticker: str = "TEST") -> Chain:
    return Chain(
        ticker=ticker,
        as_of=AS_OF,
        spot=Spot(price=spot, ts=AS_OF, source="demo"),
        feed="demo",
        contracts=contracts,
        warnings=["Synthetic test chain"],
    )


def test_same_cell_sums_call_put_and_multiple_roots():
    exp = date(2026, 10, 23)
    chain = _chain(
        [
            _contract("SPX261023C00100000", 100.0, exp, "call", gex=500.0, root="SPX", settlement="AM"),
            _contract("SPX261023P00100000", 100.0, exp, "put", gex=-300.0, root="SPX", settlement="AM"),
            _contract("SPXW261023C00100000", 100.0, exp, "call", gex=120.0, root="SPXW", settlement="PM"),
            _contract("SPXW261023P00105000", 105.0, exp, "put", gex=-80.0, root="SPXW", settlement="PM"),
        ]
    )

    snap = contour_adapter.chain_to_snapshot(chain)
    cells = {(c["strike_usd"], c["expiration"]): c["net_dealer_gex_usd"] for c in snap["data"]["cells"]}
    assert cells == {
        (100.0, "2026-10-23"): pytest.approx(320.0),
        (105.0, "2026-10-23"): pytest.approx(-80.0),
    }

    result = contour_adapter.analyze_chain(chain)
    agg = result["aggregation"]
    assert agg["total_contracts"] == 4
    assert agg["valid_contracts"] == 4
    assert agg["cell_count"] == 2
    assert agg["merged_contracts"] == 2
    assert agg["duplicate_contracts"] == 0


def test_duplicate_symbols_are_deduplicated():
    exp = date(2026, 10, 23)
    chain = _chain(
        [
            _contract("SPY261023C00100000", 100.0, exp, "call", gex=250.0, valid=False, invalid_reason="no_iv"),
            _contract("SPY261023C00100000", 100.0, exp, "call", gex=250.0),
            _contract("SPY261023C00100000", 100.0, exp, "call", gex=999.0),
            _contract("SPY261023P00100000", 100.0, exp, "put", gex=-100.0),
        ]
    )

    snap = contour_adapter.chain_to_snapshot(chain)
    assert snap["data"]["cells"] == [
        {"strike_usd": 100.0, "expiration": "2026-10-23", "net_dealer_gex_usd": 150.0}
    ]

    result = contour_adapter.analyze_chain(chain)
    agg = result["aggregation"]
    assert agg["total_contracts"] == 4
    assert agg["valid_contracts"] == 2
    assert agg["skipped_invalid_contracts"] == 1
    assert agg["skip_reasons"] == {"no_iv": 1}
    assert agg["duplicate_contracts"] == 1


def test_invalid_and_missing_contracts_are_skipped():
    exp = date(2026, 10, 23)
    chain = _chain(
        [
            _contract("OK_C", 105.0, exp, "call", gex=400.0),
            _contract("NO_IV", 100.0, exp, "call", gex=None, valid=False, invalid_reason="no_iv"),
            _contract("NO_OI", 95.0, exp, "put", gex=None, valid=False, invalid_reason="no_oi"),
            _contract("NONE_GEX", 102.0, exp, "call", gex=None, valid=True),
            _contract("NAN_GEX", 103.0, exp, "call", gex=math.nan, valid=True),
            _contract("INF_GEX", 104.0, exp, "call", gex=math.inf, valid=True),
            _contract("BAD_STRIKE", -5.0, exp, "put", gex=-10.0, valid=True),
            _contract("BAD_EXP", 99.0, None, "put", gex=-10.0, valid=True),  # type: ignore[arg-type]
        ]
    )

    result = contour_adapter.analyze_chain(chain)
    agg = result["aggregation"]
    assert agg["total_contracts"] == 8
    assert agg["valid_contracts"] == 1
    assert agg["skipped_invalid_contracts"] == 7
    assert agg["cell_count"] == 1
    assert agg["skip_reasons"] == {
        "invalid_expiry": 1,
        "invalid_gex": 3,
        "invalid_strike": 1,
        "no_iv": 1,
        "no_oi": 1,
    }


def test_zero_dte_boundary():
    today = date(2026, 10, 16)
    chain = _chain(
        [
            _contract("C98", 98.0, today, "call", gex=1_000_000.0),
            _contract("C99", 99.0, today, "call", gex=1_000_000.0),
            _contract("C100", 100.0, today, "call", gex=1_000_000.0),
        ],
        spot=100.0,
    )

    # Formation includes 0DTE, while key_levels / path / 0DTE call score exclude it.
    result = contour_adapter.analyze_chain(
        chain,
        direction="call",
        strike=102.0,
        expiration="2026-10-16",
        include_score=True,
    )
    assert result["formation"] == "speed_bump"
    assert result["key_levels"] == {"dominant_wall": None, "peak_positive_gex": None}
    assert result["path"] is None
    assert result["structural_score"] is None


def test_default_omits_structural_score_and_includes_metadata():
    exp = date(2026, 10, 23)
    chain = _chain(
        [
            _contract("P95", 95.0, exp, "put", gex=-800.0),
            _contract("C105", 105.0, exp, "call", gex=800.0),
        ],
        spot=100.0,
    )

    default_res = contour_adapter.analyze_chain(chain, direction="call", strike=105.0, expiration="2026-10-23")
    assert "structural_score" not in default_res
    assert default_res["source"] == "nightwatch-contour"
    assert default_res["positions"] == "oi"
    assert default_res["feed"] == "demo"
    assert default_res["unit"] == "usd_per_1pct_move"

    scored_res = contour_adapter.analyze_chain(
        chain,
        direction="call",
        strike=105.0,
        expiration="2026-10-23",
        include_score=True,
    )
    assert "structural_score" in scored_res
    assert scored_res["structural_score"]["status"] in {"boost", "neutral", "penalty"}


def test_analyze_ticker_offline_demo_mode(monkeypatch):
    monkeypatch.setenv("GEXLAB_DEMO", "1")
    monkeypatch.setattr(service, "_CHAINS", {})

    res = contour_adapter.analyze_ticker("SPY")
    assert res["ticker"] == "SPY"
    assert res["feed"] == "demo"
    assert res["source"] == "nightwatch-contour"
    assert res["positions"] == "oi"
    assert res["unit"] == "usd_per_1pct_move"
    assert res["stale"] is False
    assert "structural_score" not in res
    assert res["aggregation"]["cell_count"] > 0

    res_vol = contour_adapter.analyze_ticker("SPY", positions="oi_vol")
    assert any("falling back to open-interest GEX" in w for w in res_vol["aggregation"]["warnings"])


def _demo_client(monkeypatch):
    from fastapi.testclient import TestClient
    from gexlab import api

    monkeypatch.setenv("GEXLAB_DEMO", "1")
    service._CHAINS.clear()
    service._LEVEL_CACHE.clear()
    return TestClient(api.app, base_url="http://127.0.0.1")


def test_api_contour_demo_shape_and_no_score(monkeypatch):
    client = _demo_client(monkeypatch)
    r = client.get("/api/contour", params={"ticker": "SPY"})
    assert r.status_code == 200
    body = r.json()
    assert body["available"] is True
    assert body["ticker"] == "SPY"
    assert body["positions"] == "oi"
    assert body["source"] == "nightwatch-contour"
    assert body["feed"] == "demo"
    assert body["unit"] == "usd_per_1pct_move"
    assert body["stale"] is False
    assert body["freshness"] == "stale"
    assert "Synthetic fixture" in body["aggregation"]["warnings"]
    assert "formation" in body and "key_levels" in body
    assert "dominant_wall" in body["key_levels"]
    assert "structural_score" not in body

    r_vol = client.get("/api/contour", params={"ticker": "SPY", "positions": "oi_vol"})
    assert r_vol.status_code == 200
    assert r_vol.json()["positions"] == "oi_vol"
    assert r_vol.json()["available"] is True

    assert client.get("/api/contour", params={"ticker": "SPY", "positions": "bad"}).status_code == 422
    assert client.get("/api/contour", params={"ticker": "ZZZZ"}).status_code == 404


def test_api_contour_degrades_gracefully_without_breaking_core(monkeypatch):
    from gexlab.sources.base import SourceError

    client = _demo_client(monkeypatch)

    def _raise_import(*args, **kwargs):
        raise ImportError("nightwatch-contour missing")

    monkeypatch.setattr(contour_adapter, "analyze_ticker", _raise_import)
    r = client.get("/api/contour", params={"ticker": "SPY"})
    assert r.status_code == 200
    body = r.json()
    assert body["available"] is False and body["reason"] == "unavailable"
    assert "structural_score" not in body

    def _raise_source(*args, **kwargs):
        raise SourceError("upstream down", status=503)

    monkeypatch.setattr(contour_adapter, "analyze_ticker", _raise_source)
    r2 = client.get("/api/contour", params={"ticker": "SPY"})
    assert r2.status_code == 200
    assert r2.json()["available"] is False and r2.json()["reason"] == "source_error"

    def _raise_boom(*args, **kwargs):
        raise RuntimeError("unexpected")

    monkeypatch.setattr(contour_adapter, "analyze_ticker", _raise_boom)
    r3 = client.get("/api/contour", params={"ticker": "SPY"})
    assert r3.status_code == 200
    assert r3.json()["available"] is False and r3.json()["reason"] == "analysis_error"

    # Existing core endpoints stay unaffected.
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/map", params={"ticker": "SPY"}).status_code == 200


def test_matrix_from_chain_preserves_missing_null_and_actual_window():
    d0 = date(2026, 10, 16)
    d1 = date(2026, 10, 19)
    chain = _chain(
        [
            _contract("C100_0", 100.0, d0, "call", gex=0.0),      # explicit zero stays 0.0
            _contract("C102_1", 102.0, d1, "call", gex=300.0),
            _contract("P102_1", 102.0, d1, "put", gex=-100.0),    # same-cell sum -> 200.0
            _contract("FAR_120", 120.0, d1, "call", gex=999.0),   # clipped at +-5%
            _contract("BAD_98", 98.0, d0, "put", gex=None, valid=False, invalid_reason="no_iv"),
        ],
        spot=100.0,
    )

    m = contour_adapter.matrix_from_chain(chain, range_pct=5.0)
    assert m["expirations"] == ["2026-10-16", "2026-10-19"]
    assert m["strikes"] == [102.0, 100.0]  # descending; 120 clipped; 98 skipped as invalid
    assert m["cells"] == [
        [None, pytest.approx(200.0)],      # missing (102, d0) is None, never 0
        [pytest.approx(0.0), None],        # explicit 0.0 stays 0.0; missing (100, d1) is None
    ]
    assert m["row_totals"] == [pytest.approx(200.0), pytest.approx(0.0)]
    assert m["max_abs_cell"] == pytest.approx(200.0)
    assert m["coverage_window"] == {
        "min_expiry": "2026-10-16",
        "max_expiry": "2026-10-19",
        "expiry_count": 2,
        "min_dte": 0,
        "max_dte": 3,
        "clipped_strikes": 1,
    }
    assert "structural_score" not in m
    assert m["unit"] == "usd_per_1pct_move"
    assert m["aggregation"]["skipped_invalid_contracts"] == 1


def test_api_contour_matrix_demo_and_degraded(monkeypatch):
    client = _demo_client(monkeypatch)
    r = client.get("/api/contour/matrix", params={"ticker": "SPY", "range": 5})
    assert r.status_code == 200
    body = r.json()
    assert body["available"] is True
    assert body["ticker"] == "SPY"
    assert body["positions"] == "oi"
    assert body["feed"] == "demo"
    assert body["unit"] == "usd_per_1pct_move"
    assert body["stale"] is False
    assert body["freshness"] == "stale"
    assert "Synthetic fixture" in body["aggregation"]["warnings"]
    assert "structural_score" not in body
    assert len(body["cells"]) == len(body["strikes"])
    assert all(len(row) == len(body["expirations"]) for row in body["cells"])
    win = body["coverage_window"]
    assert win["expiry_count"] == len(body["expirations"])
    assert 0 <= win["min_dte"] <= win["max_dte"] <= 7

    assert client.get("/api/contour/matrix", params={"ticker": "SPY", "range": 0}).status_code == 422
    assert client.get("/api/contour/matrix", params={"ticker": "SPY", "range": 15}).status_code == 422
    assert client.get("/api/contour/matrix", params={"ticker": "ZZZZ"}).status_code == 404

    def _boom(*args, **kwargs):
        raise RuntimeError("matrix boom")

    monkeypatch.setattr(contour_adapter, "matrix_for_ticker", _boom)
    r_err = client.get("/api/contour/matrix", params={"ticker": "SPY"})
    assert r_err.status_code == 200
    assert r_err.json()["available"] is False and r_err.json()["reason"] == "matrix_error"


def test_oi_zero_and_volume_fallback_metadata_and_matrix_flags():
    d0 = date(2026, 10, 16)
    d1 = date(2026, 10, 19)

    def _c(sym: str, strike: float, exp: date, opt_type: str, oi: int, vol: int, gamma: float = 0.02, gex: float = 0.0):
        return Contract(
            symbol=sym,
            root="SPXW",
            expiry=exp,
            settlement="PM",
            strike=strike,
            type=opt_type,
            multiplier=100,
            oi=oi,
            volume=vol,
            gamma=gamma,
            iv=0.20,
            gex=gex,
            T=0.01,
            valid=True,
        )

    # 1. All-zero OI + positive volume with gamma -> pure OI mode sets oi_all_zero=True, volume_fallback=False.
    zero_oi_chain = _chain(
        [
            _c("C100_0", 100.0, d0, "call", oi=0, vol=500, gamma=0.02, gex=0.0),
            _c("P100_0", 100.0, d0, "put", oi=0, vol=200, gamma=0.02, gex=0.0),
            _c("C102_1", 102.0, d1, "call", oi=0, vol=300, gamma=0.01, gex=0.0),
        ],
        spot=100.0,
    )
    m_oi = contour_adapter.matrix_from_chain(zero_oi_chain, positions="oi", range_pct=5.0)
    assert m_oi["aggregation"]["oi_total"] == 0
    assert m_oi["aggregation"]["oi_zero_contracts"] == 3
    assert m_oi["aggregation"]["volume_total"] == 1000
    assert m_oi["aggregation"]["oi_all_zero"] is True
    assert m_oi["aggregation"]["volume_fallback"] is False
    assert m_oi["aggregation"]["volume_fallback_cells"] == 0
    assert m_oi["cell_vol_fallback"] == [[False, False], [False, False]]

    # 2. Same all-zero OI chain in oi_vol mode -> volume_fallback=True and cells marked True where data exists.
    m_vol = contour_adapter.matrix_from_chain(zero_oi_chain, positions="oi_vol", range_pct=5.0)
    assert m_vol["aggregation"]["oi_total"] == 0
    assert m_vol["aggregation"]["oi_zero_contracts"] == 3
    assert m_vol["aggregation"]["volume_total"] == 1000
    assert m_vol["aggregation"]["oi_all_zero"] is True
    assert m_vol["aggregation"]["volume_fallback"] is True
    assert m_vol["aggregation"]["volume_fallback_cells"] == 2
    # strikes=[102, 100], expirations=[d0, d1]
    assert m_vol["cell_vol_fallback"] == [[False, True], [True, False]]

    # 3. Normal chain with positive OI -> oi_all_zero=False, volume_fallback=False.
    normal_chain = _chain(
        [
            _c("C100_0", 100.0, d0, "call", oi=400, vol=100, gamma=0.02, gex=800.0),
            _c("C102_1", 102.0, d1, "call", oi=250, vol=50, gamma=0.01, gex=250.0),
        ],
        spot=100.0,
    )
    m_norm = contour_adapter.matrix_from_chain(normal_chain, positions="oi_vol", range_pct=5.0)
    assert m_norm["aggregation"]["oi_total"] == 650
    assert m_norm["aggregation"]["oi_zero_contracts"] == 0
    assert m_norm["aggregation"]["oi_all_zero"] is False
    assert m_norm["aggregation"]["volume_fallback"] is False
    assert m_norm["aggregation"]["volume_fallback_cells"] == 0
    assert m_norm["cell_vol_fallback"] == [[False, False], [False, False]]

    # 4. Mixed chain (one cell OI=0 + vol>0, another cell OI>0) -> only the OI=0 cell is flagged.
    mixed_chain = _chain(
        [
            _c("C100_0", 100.0, d0, "call", oi=0, vol=120, gamma=0.02, gex=0.0),
            _c("C102_1", 102.0, d1, "call", oi=300, vol=80, gamma=0.01, gex=300.0),
        ],
        spot=100.0,
    )
    m_mix = contour_adapter.matrix_from_chain(mixed_chain, positions="oi_vol", range_pct=5.0)
    assert m_mix["aggregation"]["oi_total"] == 300
    assert m_mix["aggregation"]["oi_all_zero"] is False
    assert m_mix["aggregation"]["volume_fallback"] is False
    assert m_mix["aggregation"]["volume_fallback_cells"] == 1
    assert m_mix["aggregation"]["visible_volume_fallback_cells"] == 1
    assert m_mix["cell_vol_fallback"] == [[False, False], [True, False]]


def test_preopen_disables_volume_fallback_and_visible_fallback_excludes_clipped(monkeypatch):
    d0 = date(2026, 10, 16)

    def _c(sym: str, strike: float, oi: int, vol: int, gamma: float = 0.02, gex: float = 0.0):
        return Contract(
            symbol=sym,
            root="SPXW",
            expiry=d0,
            settlement="PM",
            strike=strike,
            type="call",
            multiplier=100,
            oi=oi,
            volume=vol,
            gamma=gamma,
            iv=0.20,
            gex=gex,
            T=0.01,
            valid=True,
        )

    # 1. Clipped far strike (120) has OI=0 + vol>0; visible strike (100) has real OI>0.
    clipped_fb_chain = _chain(
        [
            _c("C100_0", 100.0, oi=300, vol=50, gex=600.0),
            _c("C120_0", 120.0, oi=0, vol=400, gex=0.0),
        ],
        spot=100.0,
    )
    scan_calls = {"n": 0}
    orig_scan = contour_adapter._scan_raw_oi_vol

    def _counted_scan(contracts):
        scan_calls["n"] += 1
        return orig_scan(contracts)

    monkeypatch.setattr(contour_adapter, "_scan_raw_oi_vol", _counted_scan)
    m_vis = contour_adapter.matrix_from_chain(clipped_fb_chain, positions="oi_vol", range_pct=5.0)
    assert scan_calls["n"] == 1
    assert m_vis["strikes"] == [100.0]
    assert m_vis["aggregation"]["volume_fallback_cells"] == 1
    assert m_vis["aggregation"]["visible_volume_fallback_cells"] == 0
    assert m_vis["cell_vol_fallback"] == [[False]]

    # 2. Before market open (allow_volume=False): never applies with_volume() or Vol fallback flags.
    zero_oi_chain = _chain([_c("C100_0", 100.0, oi=0, vol=500, gex=0.0)], spot=100.0)
    m_pre = contour_adapter.matrix_from_chain(
        zero_oi_chain, positions="oi_vol", range_pct=5.0, allow_volume=False
    )
    assert m_pre["aggregation"]["oi_all_zero"] is True
    assert m_pre["aggregation"]["volume_fallback"] is False
    assert m_pre["aggregation"]["volume_fallback_cells"] == 0
    assert m_pre["aggregation"]["visible_volume_fallback_cells"] == 0
    assert m_pre["cell_vol_fallback"] == [[False]]
    assert m_pre["cells"] == [[pytest.approx(0.0)]]
    assert any("Before market open" in w for w in m_pre["aggregation"]["warnings"])

    # 3. matrix_for_ticker aligns with heatmap.before_open.
    monkeypatch.setattr(contour_adapter, "_allow_volume_now", lambda: False)
    monkeypatch.setattr(service, "cached_chain", lambda _ticker: (zero_oi_chain, None, False))
    m_live_pre = contour_adapter.matrix_for_ticker("SPY", positions="oi_vol", range_pct=5.0)
    assert m_live_pre["aggregation"]["volume_fallback"] is False
    assert m_live_pre["aggregation"]["visible_volume_fallback_cells"] == 0
    assert m_live_pre["cell_vol_fallback"] == [[False]]
