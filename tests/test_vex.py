"""Unit tests for VEX (Vanna Exposure) Phase 1: bsm.vanna(), contour_adapter matrix, and ETH compatibility."""
from __future__ import annotations

import math
from datetime import date, datetime, timedelta, timezone

import pytest

from gexlab import config, contour_adapter, futures, service
from gexlab.engine import bsm
from gexlab.engine import gex as G
from gexlab.engine.calendar import TradingCalendar
from gexlab.models import Chain, Contract, Spot
from gexlab.sources import schwab

UTC = timezone.utc
CAL = TradingCalendar.weekdays(date(2026, 12, 1), date(2026, 12, 31))
AS_OF = datetime(2026, 12, 18, 15, 0, 0, tzinfo=UTC)  # 10:00 ET


def _contract(
    symbol: str,
    strike: float,
    expiry: date,
    opt_type: str = "call",
    oi: int = 1000,
    volume: int = 0,
    iv: float = 0.20,
    T: float = 0.02,
    gamma: float | None = None,
    gex: float | None = None,
    valid: bool = True,
) -> Contract:
    g = bsm.gamma(100.0, strike, T, 0.0, iv) if (gamma is None and valid and T > 0 and iv > 0) else gamma
    gx = (
        G.contract_gex(g, oi, 100, 100.0, G.sign_of(opt_type))
        if (gex is None and g is not None and valid)
        else gex
    )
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
        T=T,
        gamma=g,
        gex=gx,
        valid=valid,
    )


def _chain(contracts: list[Contract], spot: float = 100.0, as_of: datetime = AS_OF) -> Chain:
    return Chain(
        ticker="SPX",
        as_of=as_of,
        spot=Spot(price=spot, ts=as_of, source="schwab", basis="last_trade"),
        feed="schwab",
        contracts=contracts,
        valuation_ts=as_of,
        oi_source="schwab",
    )


def test_bsm_vanna_matches_finite_difference_delta_wrt_sigma():
    S, K, T, r, sigma, q = 6000.0, 6050.0, 14.0 / 365.0, 0.0, 0.18, 0.0
    eps = 1e-5
    d_up = bsm.delta(S, K, T, r, sigma + eps, "call", q)
    d_dn = bsm.delta(S, K, T, r, sigma - eps, "call", q)
    fd = (d_up - d_dn) / (2.0 * eps)
    ana = bsm.vanna(S, K, T, r, sigma, q)
    assert math.isfinite(ana)
    assert ana == pytest.approx(fd, rel=1e-6, abs=1e-6)

    # Identical for put delta w.r.t. sigma as well.
    p_up = bsm.delta(S, K, T, r, sigma + eps, "put", q)
    p_dn = bsm.delta(S, K, T, r, sigma - eps, "put", q)
    assert ana == pytest.approx((p_up - p_dn) / (2.0 * eps), rel=1e-6, abs=1e-6)


def test_bsm_vanna_boundary_guards():
    min_t = 0.5 / (365.0 * 24.0)
    assert bsm.vanna(0.0, 100.0, 0.05, 0.0, 0.2) == 0.0
    assert bsm.vanna(-100.0, 100.0, 0.05, 0.0, 0.2) == 0.0
    assert bsm.vanna(100.0, 0.0, 0.05, 0.0, 0.2) == 0.0
    assert bsm.vanna(100.0, 100.0, 0.0, 0.0, 0.2) == 0.0
    assert bsm.vanna(100.0, 100.0, -0.01, 0.0, 0.2) == 0.0
    # 0DTE T < 0.5h guardrail returns 0.0.
    assert bsm.vanna(100.0, 100.0, min_t * 0.5, 0.0, 0.2) == 0.0
    assert bsm.vanna(100.0, 100.0, min_t * 1.1, 0.0, 0.2) != 0.0
    # IV <= 0 or outside [IV_MIN, IV_MAX] returns 0.0.
    assert bsm.vanna(100.0, 100.0, 0.05, 0.0, 0.0) == 0.0
    assert bsm.vanna(100.0, 100.0, 0.05, 0.0, -0.2) == 0.0
    assert bsm.vanna(100.0, 100.0, 0.05, 0.0, config.IV_MIN * 0.5) == 0.0
    assert bsm.vanna(100.0, 100.0, 0.05, 0.0, config.IV_MAX * 1.5) == 0.0
    # Non-finite inputs return 0.0.
    assert bsm.vanna(math.nan, 100.0, 0.05, 0.0, 0.2) == 0.0
    assert bsm.vanna(100.0, 100.0, math.inf, 0.0, 0.2) == 0.0


def test_matrix_vex_aggregation_clamped_flag_align_and_nulls():
    d0 = date(2026, 12, 18)
    d1 = date(2026, 12, 21)
    short_t = 0.25 / (365.0 * 24.0)  # 15 minutes (< 0.5h guardrail)
    normal_t = 3.0 / 365.0

    chain = _chain(
        [
            # Short 0DTE call -> VEX clamped to 0, cell_vex_clamped=True
            _contract("C100_0", 100.0, d0, "call", oi=100, iv=0.20, T=short_t),
            # Normal expiry OTM call (K > S => d2 < 0 => vanna > 0 => call VEX > 0, GEX > 0 -> aligned_pos)
            _contract("C104_1", 104.0, d1, "call", oi=5000, iv=0.20, T=normal_t),
            # Normal expiry OTM put (K < S => d2 > 0 => vanna < 0 => put VEX > 0, GEX < 0 -> diverged)
            _contract("P96_1", 96.0, d1, "put", oi=5000, iv=0.22, T=normal_t),
        ],
        spot=100.0,
    )

    m = contour_adapter.matrix_from_chain(chain, positions="oi", range_pct=5.0)
    assert m["vex_unit"] == "usd_per_1vol_pt"
    assert m["vex_min_t_hours"] == 0.5
    # strikes = [104, 100, 96], expirations = [d0, d1]
    assert m["strikes"] == [104.0, 100.0, 96.0]
    assert m["expirations"] == ["2026-12-18", "2026-12-21"]

    # Missing entries stay None, never 0.
    assert m["vex_cells"][0][0] is None
    assert m["vex_cells"][1][1] is None
    assert m["vex_cells"][2][0] is None

    # Clamped 0DTE cell has VEX == 0.0 and cell_vex_clamped == True.
    assert m["vex_cells"][1][0] == pytest.approx(0.0)
    assert m["cell_vex_clamped"][1][0] is True

    # Non-clamped OTM call (104, d1): GEX > 0, VEX > 0 -> aligned_pos.
    assert m["cells"][0][1] > 0
    assert m["vex_cells"][0][1] > 0
    assert m["align_cells"][0][1] == "aligned_pos"
    assert m["iv_cells"][0][1] == pytest.approx(0.20)

    # Non-clamped OTM put (96, d1): GEX < 0, VEX > 0 -> diverged.
    assert m["cells"][2][1] < 0
    assert m["vex_cells"][2][1] > 0
    assert m["align_cells"][2][1] == "diverged"
    assert m["iv_cells"][2][1] == pytest.approx(0.22)

    assert m["max_abs_vex_cell"] > 0
    assert m["max_abs_vex_row_total"] > 0


def test_matrix_vex_reuses_oi_zero_volume_fallback_weights():
    d1 = date(2026, 12, 21)
    t_val = 3.0 / 365.0
    chain = _chain(
        [
            _contract("C104_1", 104.0, d1, "call", oi=0, volume=800, iv=0.20, T=t_val),
        ],
        spot=100.0,
    )

    m_oi = contour_adapter.matrix_from_chain(chain, positions="oi", range_pct=5.0)
    assert m_oi["vex_cells"] == [[0.0]]
    assert m_oi["aggregation"]["volume_fallback"] is False

    m_vol = contour_adapter.matrix_from_chain(chain, positions="oi_vol", range_pct=5.0)
    expected_vanna = bsm.vanna(100.0, 104.0, t_val, 0.0, 0.20, 0.0)
    expected_vex = expected_vanna * 800 * 100 * 100.0 * 0.01
    assert m_vol["aggregation"]["volume_fallback"] is True
    assert m_vol["vex_cells"][0][0] == pytest.approx(expected_vex, rel=1e-6)
    assert m_vol["vex_cells"][0][0] > 0


def test_eth_implied_vex_recomputes_with_spot_without_writing_base_file(monkeypatch, tmp_path):
    service._ETH_BASIS.clear()
    service._ETH_CHAINS.clear()
    service._CHAINS.clear()
    monkeypatch.setattr(config, "CACHE_DIR", tmp_path)
    monkeypatch.setattr(config, "ETH_IMPLIED_ENABLED", True)
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.setattr(schwab, "connected", lambda: True)

    close_ts = datetime(2026, 12, 18, 20, 59, 0, tzinfo=UTC)
    eth_now = datetime(2026, 12, 19, 0, 0, 0, tzinfo=UTC)
    d1 = date(2026, 12, 21)
    contracts = [
        Contract(
            symbol="SPXW261221C06050000",
            root="SPXW",
            expiry=d1,
            settlement="PM",
            strike=6050.0,
            type="call",
            multiplier=100,
            oi=2000,
            iv=0.18,
            valid=True,
        ),
    ]
    base = Chain(
        ticker="SPX",
        as_of=close_ts,
        spot=Spot(price=6000.0, ts=close_ts, source="schwab", basis="regular_close"),
        feed="schwab",
        contracts=G.finalize(contracts, 6000.0, close_ts, CAL),
        raw_hash="eth-vex-base",
        valuation_ts=close_ts,
        oi_source="schwab",
    )
    front = futures.front_contract("SPX", date(2026, 12, 18))
    service._record_eth_basis("SPX", front.symbol, 20.0, source="rth_close_anchor", as_of=close_ts, persist=False)

    base_file = service._eth_base_path("SPX")
    assert not base_file.exists()

    # First implied SPX = 6000 (/ES = 6020)
    monkeypatch.setattr(
        schwab,
        "futures_quote",
        lambda sym, fallback="/ES", scope="ES_ETH": (sym, Spot(price=6020.0, ts=eth_now - timedelta(seconds=5), source="schwab_es_eth", basis="eth_es_implied")),
    )
    d_a = service._derive_eth_chain(base, CAL, eth_now)
    assert d_a is not None
    m_a = contour_adapter.matrix_from_chain(d_a, positions="oi", range_pct=5.0)

    # Second implied SPX = 6030 (/ES = 6050)
    monkeypatch.setattr(
        schwab,
        "futures_quote",
        lambda sym, fallback="/ES", scope="ES_ETH": (sym, Spot(price=6050.0, ts=eth_now - timedelta(seconds=5), source="schwab_es_eth", basis="eth_es_implied")),
    )
    d_b = service._derive_eth_chain(base, CAL, eth_now)
    assert d_b is not None
    m_b = contour_adapter.matrix_from_chain(d_b, positions="oi", range_pct=5.0)

    assert m_a["vex_cells"][0][0] != pytest.approx(m_b["vex_cells"][0][0])
    assert m_b["session_mode"] == "eth_es_implied"
    assert not base_file.exists()


def test_analyze_chain_align_states_and_vex_peak():
    d1 = date(2026, 12, 21)
    d2 = date(2026, 12, 22)
    t1 = 3.0 / 365.0
    t2 = 4.0 / 365.0

    # 1. aligned_pos: OTM call (K > S => GEX > 0, VEX > 0)
    c_pos = _chain([_contract("C104", 104.0, d1, "call", oi=5000, iv=0.20, T=t1)], spot=100.0)
    r_pos = contour_adapter.analyze_chain(c_pos)
    assert r_pos["net_gex_total"] > 0
    assert r_pos["net_vex_total"] > 0
    assert r_pos["gex_vex_align"] == "aligned_pos"
    assert r_pos["vex_peak_strike"] == pytest.approx(104.0)
    assert r_pos["vex_peak_net_vex"] == pytest.approx(r_pos["net_vex_total"])

    # 2. aligned_neg: ITM put (K > S => GEX < 0, d2 < 0 => vanna > 0 => put VEX < 0)
    c_neg = _chain([_contract("P104", 104.0, d1, "put", oi=5000, iv=0.20, T=t1)], spot=100.0)
    r_neg = contour_adapter.analyze_chain(c_neg)
    assert r_neg["net_gex_total"] < 0
    assert r_neg["net_vex_total"] < 0
    assert r_neg["gex_vex_align"] == "aligned_neg"
    assert r_neg["vex_peak_strike"] == pytest.approx(104.0)
    assert r_neg["vex_peak_net_vex"] < 0

    # 3. diverged: OTM put (K < S => GEX < 0, d2 > 0 => vanna < 0 => put VEX > 0)
    c_div = _chain([_contract("P96", 96.0, d1, "put", oi=5000, iv=0.22, T=t1)], spot=100.0)
    r_div = contour_adapter.analyze_chain(c_div)
    assert r_div["net_gex_total"] < 0
    assert r_div["net_vex_total"] > 0
    assert r_div["gex_vex_align"] == "diverged"
    assert r_div["vex_peak_strike"] == pytest.approx(96.0)
    assert r_div["vex_peak_net_vex"] > 0

    # 4. neutral boundary: call at 104 + put at 102 keep gross > 0 while net GEX < 2% of gross
    c_neu = _chain(
        [
            _contract("C104", 104.0, d1, "call", oi=5000, iv=0.20, T=t1),
            _contract("P104", 104.0, d2, "put", oi=5000, iv=0.20, T=t1),
        ],
        spot=100.0,
    )
    r_neu = contour_adapter.analyze_chain(c_neu)
    assert r_neu["gex_vex_align"] == "neutral"

    # 5. vex_peak aggregates across expiries and selects strike with largest |net_vex| even when negative
    c_peak = _chain(
        [
            _contract("C104_1", 104.0, d1, "call", oi=1000, iv=0.20, T=t1),
            _contract("P105_1", 105.0, d1, "put", oi=3000, iv=0.20, T=t1),
            _contract("P105_2", 105.0, d2, "put", oi=3000, iv=0.20, T=t2),
        ],
        spot=100.0,
    )
    r_peak = contour_adapter.analyze_chain(c_peak)
    assert r_peak["vex_peak_strike"] == pytest.approx(105.0)
    assert r_peak["vex_peak_net_vex"] < 0

    # 6. Clamped-only chain returns None for vex_peak and gex_vex_align; empty chain raises ValueError from Contour
    short_t = 0.25 / (365.0 * 24.0)
    c_clamped = _chain([_contract("C100_0", 100.0, d1, "call", oi=100, iv=0.20, T=short_t)], spot=100.0)
    r_clamped = contour_adapter.analyze_chain(c_clamped)
    assert r_clamped["gex_vex_align"] is None
    assert r_clamped["vex_peak_strike"] is None
    assert r_clamped["vex_peak_net_vex"] is None

    with pytest.raises(ValueError):
        contour_adapter.analyze_chain(_chain([], spot=100.0))

