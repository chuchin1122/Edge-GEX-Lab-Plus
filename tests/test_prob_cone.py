"""Unit and API tests for gexlab.engine.prob_cone and vol_surface extensions."""
from __future__ import annotations

import json
import math
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from gexlab.engine import prob_cone, vol_surface
from gexlab.engine.calendar import NY, Session, TradingCalendar
from gexlab.models import Chain, Contract, Spot


def _mk_contract(
    symbol: str,
    strike: float,
    expiry: date,
    opt_type: str,
    iv: float,
    *,
    settlement: str = "PM",
) -> Contract:
    return Contract(
        symbol=symbol,
        root="SPXW" if settlement == "PM" else "SPX",
        expiry=expiry,
        strike=strike,
        type=opt_type,
        settlement=settlement,
        oi=1000,
        volume=100,
        bid=5.0,
        ask=5.2,
        iv=iv,
        iv_source="vendor",
        iv_own=iv,
        iv_own_source="vendor",
        iv_shared=False,
        gamma=0.01,
        gex=1000.0,
        valid=True,
    )


def _mk_chain(
    contracts: list[Contract],
    spot: float = 5000.0,
    val: datetime | None = None,
    *,
    session_mode: str | None = None,
) -> Chain:
    ts = val or datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    return Chain(
        ticker="SPX",
        spot=Spot(price=spot, ts=ts, source="schwab", basis="live"),
        as_of=ts,
        valuation_ts=ts,
        feed="schwab",
        oi_date="2026-12-22",
        oi_source="schwab",
        contracts=contracts,
        warnings=[],
        session_mode=session_mode,
    )


def _mk_calendar_with_early_close() -> TradingCalendar:
    # Wed Dec 23 full session, Thu Dec 24 early close 13:00 ET, Mon Dec 28 full session
    sessions = {
        date(2026, 12, 23): Session(date(2026, 12, 23), time(9, 30), time(16, 0)),
        date(2026, 12, 24): Session(date(2026, 12, 24), time(9, 30), time(13, 0)),
        date(2026, 12, 28): Session(date(2026, 12, 28), time(9, 30), time(16, 0)),
        date(2026, 12, 29): Session(date(2026, 12, 29), time(9, 30), time(16, 0)),
    }
    return TradingCalendar(
        sessions=sessions,
        source="alpaca",
        covered=(date(2026, 12, 23), date(2026, 12, 29)),
    )


def test_symmetric_lognormal_fallback_matches_hand_calc() -> None:
    spot = 5000.0
    t_y = 1.0 / 252.0
    iv_pct = 20.0
    sigma = 0.20

    band = prob_cone.compute_quantile_band(spot, t_y, iv_pct)
    assert band is not None
    assert band["method"] == "lognormal_fallback"
    assert band["skew_expiry"] is None

    expected_p10 = spot * math.exp(-0.5 * sigma * sigma * t_y + sigma * math.sqrt(t_y) * (-1.2816))
    expected_p25 = spot * math.exp(-0.5 * sigma * sigma * t_y + sigma * math.sqrt(t_y) * (-0.6745))
    expected_p75 = spot * math.exp(-0.5 * sigma * sigma * t_y + sigma * math.sqrt(t_y) * 0.6745)
    expected_p90 = spot * math.exp(-0.5 * sigma * sigma * t_y + sigma * math.sqrt(t_y) * 1.2816)
    expected_s1_lo = spot * math.exp(-0.5 * sigma * sigma * t_y - sigma * math.sqrt(t_y))
    expected_s1_hi = spot * math.exp(-0.5 * sigma * sigma * t_y + sigma * math.sqrt(t_y))
    expected_s2_lo = spot * math.exp(-0.5 * sigma * sigma * t_y - 2.0 * sigma * math.sqrt(t_y))
    expected_s2_hi = spot * math.exp(-0.5 * sigma * sigma * t_y + 2.0 * sigma * math.sqrt(t_y))

    assert math.isclose(band["p10"], expected_p10, abs_tol=1e-3)
    assert math.isclose(band["p25"], expected_p25, abs_tol=1e-3)
    assert math.isclose(band["p75"], expected_p75, abs_tol=1e-3)
    assert math.isclose(band["p90"], expected_p90, abs_tol=1e-3)
    assert math.isclose(band["sigma1_low"], expected_s1_lo, abs_tol=1e-3)
    assert math.isclose(band["sigma1_high"], expected_s1_hi, abs_tol=1e-3)
    assert math.isclose(band["sigma2_low"], expected_s2_lo, abs_tol=1e-3)
    assert math.isclose(band["sigma2_high"], expected_s2_hi, abs_tol=1e-3)


def test_negative_skew_widens_downside_and_extreme_skew_falls_back() -> None:
    spot = 5000.0
    t_y = 1.0 / 252.0
    sym = prob_cone.compute_quantile_band(spot, t_y, 20.0)
    skewed = prob_cone.compute_quantile_band(
        spot, t_y, 20.0, put_25d_iv_pct=26.0, call_25d_iv_pct=17.0, skew_expiry="2026-12-28"
    )
    assert sym is not None and skewed is not None
    assert skewed["method"] == "skew_lognormal"
    assert skewed["skew_expiry"] == "2026-12-28"
    # Negative skew (richer put IV) widens downside relative to symmetric lognormal
    assert (spot - skewed["p10"]) > (spot - sym["p10"])
    assert (spot - skewed["sigma1_low"]) > (spot - sym["sigma1_low"])
    # Monotonicity holds strictly
    assert skewed["sigma2_low"] <= skewed["sigma1_low"] <= spot <= skewed["sigma1_high"] <= skewed["sigma2_high"]
    assert skewed["p10"] <= skewed["p25"] <= spot <= skewed["p75"] <= skewed["p90"]

    # Extreme skew where drift term pushes p75 below spot must fall back to symmetric lognormal
    extreme = prob_cone.compute_quantile_band(
        spot, 1.0, 20.0, put_25d_iv_pct=25.0, call_25d_iv_pct=500.0, skew_expiry="2027-12-23"
    )
    assert extreme is not None
    assert extreme["method"] == "lognormal_fallback"
    assert extreme["skew_expiry"] is None


def test_rth_trading_hours_weekend_and_early_close() -> None:
    cal = _mk_calendar_with_early_close()

    # Early close day Thu Dec 24: 10:00 ET to 16:00 ET must truncate at 13:00 ET (3h = 10800s)
    start_early = datetime(2026, 12, 24, 10, 0, tzinfo=NY)
    end_early = datetime(2026, 12, 24, 16, 0, tzinfo=NY)
    assert math.isclose(prob_cone.rth_seconds_between(start_early, end_early, cal), 3.0 * 3600.0, abs_tol=1e-6)

    # Full close Thu Dec 24 13:00 ET across holiday/weekend to Mon Dec 28 09:30 ET = 0 RTH seconds
    thu_close = datetime(2026, 12, 24, 13, 0, tzinfo=NY)
    mon_open = datetime(2026, 12, 28, 9, 30, tzinfo=NY)
    assert prob_cone.rth_seconds_between(thu_close, mon_open, cal) == 0.0

    # Wed 15:00 ET to Mon 10:30 ET = 1h (Wed) + 3.5h (Thu early close) + 1h (Mon) = 5.5h
    wed_15 = datetime(2026, 12, 23, 15, 0, tzinfo=NY)
    mon_1030 = datetime(2026, 12, 28, 10, 30, tzinfo=NY)
    assert math.isclose(prob_cone.rth_seconds_between(wed_15, mon_1030, cal), 5.5 * 3600.0, abs_tol=1e-6)


def test_intraday_cone_normal_short_and_terminal_guards() -> None:
    cal = _mk_calendar_with_early_close()
    term = [
        {"expiry": "2026-12-23", "settlement": "PM", "dte_days": 0.2, "atm_iv_pct": 18.0, "usable": 4},
        {"expiry": "2026-12-24", "settlement": "PM", "dte_days": 1.1, "atm_iv_pct": 15.0, "usable": 4},
    ]
    skew = [
        {
            "expiry": "2026-12-24",
            "settlement": "PM",
            "dte_days": 1.1,
            "put_25d_iv_pct": 18.0,
            "call_25d_iv_pct": 13.5,
            "skew_pts": 4.5,
            "pc_ratio": 1.333,
        }
    ]

    # 1. Normal RTH: 11:00 ET (5h remaining) -> uses 0DTE IV, all three horizons ok
    ts_norm = datetime(2026, 12, 23, 11, 0, tzinfo=NY)
    chain_norm = _mk_chain([], spot=5000.0, val=ts_norm.astimezone(timezone.utc))
    c_norm = prob_cone.build_prob_cone(chain_norm, cal, term=term, skew=skew)
    assert c_norm["mode"] == "live"
    assert c_norm["iv_expiry"] == "2026-12-23"
    assert c_norm["iv_atm_pct"] == 18.0
    assert c_norm["method"] == "skew_lognormal"
    assert c_norm["terminal_window"] is False
    assert c_norm["iv_clamped_from_0dte"] is False
    for h in ("+30m", "+1h", "to_close"):
        assert c_norm["horizons"][h]["available"] is True
        assert c_norm["horizons"][h]["status"] == "ok"

    # 2. remaining_min < 30 (15:35 ET, 25m left): +30m and +1h exceed close, falls back to next expiry
    ts_short = datetime(2026, 12, 23, 15, 35, tzinfo=NY)
    chain_short = _mk_chain([], spot=5000.0, val=ts_short.astimezone(timezone.utc))
    c_short = prob_cone.build_prob_cone(chain_short, cal, term=term, skew=skew)
    assert c_short["mode"] == "live"
    assert c_short["horizons"]["+30m"]["status"] == "exceeds_close"
    assert c_short["horizons"]["+1h"]["status"] == "exceeds_close"
    assert c_short["horizons"]["to_close"]["available"] is True
    assert c_short["iv_expiry"] == "2026-12-24"
    assert c_short["terminal_window"] is False

    # 3. remaining_min < 10 (15:53 ET, 7m left) with spiked 0DTE IV (> 2x next) -> clamps to next expiry
    term_spike = [
        {"expiry": "2026-12-23", "settlement": "PM", "dte_days": 0.01, "atm_iv_pct": 42.0, "usable": 4},
        {"expiry": "2026-12-24", "settlement": "PM", "dte_days": 0.9, "atm_iv_pct": 15.0, "usable": 4},
    ]
    ts_term = datetime(2026, 12, 23, 15, 53, tzinfo=NY)
    chain_term = _mk_chain([], spot=5000.0, val=ts_term.astimezone(timezone.utc))
    c_term = prob_cone.build_prob_cone(chain_term, cal, term=term_spike, skew=skew)
    assert c_term["terminal_window"] is True
    assert c_term["iv_clamped_from_0dte"] is True
    assert c_term["iv_expiry"] == "2026-12-24"
    assert c_term["iv_atm_pct"] == 15.0
    assert c_term["horizons"]["to_close"]["terminal_window"] is True


def test_market_closed_and_eth_degraded_modes() -> None:
    cal = _mk_calendar_with_early_close()
    term = [
        {"expiry": "2026-12-24", "settlement": "PM", "dte_days": 1.0, "atm_iv_pct": 16.0, "usable": 4},
    ]
    skew = [
        {"expiry": "2026-12-24", "settlement": "PM", "dte_days": 1.0, "put_25d_iv_pct": 19.0, "call_25d_iv_pct": 14.0},
    ]

    # After hours Wed 18:00 ET
    ts_closed = datetime(2026, 12, 23, 18, 0, tzinfo=NY)
    chain_closed = _mk_chain([], spot=5000.0, val=ts_closed.astimezone(timezone.utc))
    c_closed = prob_cone.build_prob_cone(chain_closed, cal, term=term, skew=skew)
    assert c_closed["mode"] == "market_closed"
    assert c_closed["frozen_iv"] is True
    assert c_closed["horizons"]["to_close"]["available"] is False
    assert c_closed["horizons"]["to_close"]["status"] == "market_closed"
    assert c_closed["next_session_1d"] is not None
    assert c_closed["next_session_1d"]["frozen_iv"] is True

    # ETH ES-implied mode
    chain_eth = _mk_chain([], spot=5012.5, val=ts_closed.astimezone(timezone.utc), session_mode="eth_es_implied")
    c_eth = prob_cone.build_prob_cone(chain_eth, cal, term=term, skew=skew)
    assert c_eth["mode"] == "eth_frozen_iv"
    assert c_eth["frozen_iv"] is True
    assert c_eth["spot"] == 5012.5
    assert c_eth["horizons"]["to_close"]["available"] is False
    assert c_eth["horizons"]["to_close"]["status"] == "eth_frozen_iv"
    assert c_eth["next_session_1d"]["spot"] == 5012.5


def test_horizon_moves_skew_tilt_and_sigma_today() -> None:
    cal = _mk_calendar_with_early_close()
    ts = datetime(2026, 12, 23, 10, 0, tzinfo=NY)
    term = [
        {"expiry": "2026-12-24", "settlement": "PM", "dte_days": 1.1, "atm_iv_pct": 16.0, "usable": 4},
        {"expiry": "2026-12-29", "settlement": "PM", "dte_days": 6.1, "atm_iv_pct": 18.0, "usable": 4},
    ]
    skew = [
        {
            "expiry": "2026-12-29",
            "settlement": "PM",
            "dte_days": 6.1,
            "put_25d_iv_pct": 21.0,
            "call_25d_iv_pct": 15.5,
            "skew_pts": 5.5,
            "pc_ratio": 1.355,
        }
    ]
    moves = prob_cone.compute_horizon_moves(5000.0, term, ts.astimezone(timezone.utc), cal)
    by_h = {m["horizon"]: m for m in moves}
    assert set(by_h) == {"1D", "1W", "30D", "3M"}
    assert by_h["1D"]["proxy_scaled"] is False
    assert by_h["30D"]["proxy_scaled"] is True
    assert by_h["3M"]["proxy_scaled"] is True
    assert by_h["3M"]["move_abs"] > by_h["30D"]["move_abs"] > by_h["1D"]["move_abs"]

    tilt = prob_cone.compute_skew_tilt(skew, term)
    assert tilt["available"] is True
    assert math.isclose(tilt["put_wing_pts"], 3.0, abs_tol=1e-6)
    assert math.isclose(tilt["call_wing_pts"], -2.5, abs_tol=1e-6)
    assert math.isclose(tilt["tilt_pts"], 5.5, abs_tol=1e-6)
    assert math.isclose(tilt["tilt_norm"], 5.5 / 18.0, abs_tol=1e-4)

    sigma_t = prob_cone.compute_sigma_today(5050.0, 5000.0, "2026-12-22", term, is_eth=False)
    expected_sig_1d = 5000.0 * 0.16 / math.sqrt(252.0)
    assert sigma_t["available"] is True
    assert math.isclose(sigma_t["sigma_1d_abs"], expected_sig_1d, abs_tol=1e-3)
    assert math.isclose(sigma_t["move_sigma"], 50.0 / expected_sig_1d, abs_tol=0.01)
    assert sigma_t["iv_source_expiry"] == "2026-12-24"
    assert sigma_t["eth"] is False


def test_rv20_cache_old_entry_without_prev_close(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("GEXLAB_DEMO", raising=False)
    cache_file = tmp_path / "rv20_cache.json"
    day = date(2026, 12, 22)
    now_s = 1_700_000_000.0
    cache_file.write_text(
        json.dumps({
            "SPX:2026-12-22": {
                "available": True,
                "rv20_pct": 14.5,
                "source": "legacy_cache",
                "as_of": "2026-12-22",
                "_ts": now_s - 60.0,
            }
        }),
        encoding="utf-8",
    )
    monkeypatch.setattr(vol_surface, "_RV_CACHE_FILE", cache_file)
    vol_surface._RV_MEM.clear()

    info = vol_surface.get_rv20("SPX", day, clock=lambda: now_s)
    assert info["available"] is True
    assert info["rv20_pct"] == 14.5
    assert info["prev_close"] is None
    assert info["prev_close_date"] is None

    # Fresh fetch populates prev_close and prev_close_date
    vol_surface._RV_MEM.clear()
    closes = [5000.0 + i for i in range(25)]
    fresh = vol_surface.get_rv20(
        "SPY",
        day,
        fetch_closes=lambda sym, d: (closes, "unit_test"),
        clock=lambda: now_s,
    )
    assert fresh["available"] is True
    assert fresh["prev_close"] == 5024.0
    assert fresh["prev_close_date"] == "2026-12-22"


def test_analyze_vol_surface_and_api_endpoint_demo(monkeypatch, tmp_path: Path) -> None:
    # 1. Existing fields preserved + new fields present via analyze_vol_surface
    val = datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    d1 = date(2026, 12, 24)
    d5 = date(2026, 12, 28)
    contracts = [
        _mk_contract("P1", 99.0, d1, "put", 0.16),
        _mk_contract("C1", 101.0, d1, "call", 0.16),
        _mk_contract("P5", 99.0, d5, "put", 0.18),
        _mk_contract("C5", 101.0, d5, "call", 0.18),
    ]
    chain = _mk_chain(contracts, spot=100.0, val=val)
    res = vol_surface.analyze_vol_surface(
        chain,
        cal=None,
        rv20_info={
            "available": True,
            "rv20_pct": 14.0,
            "source": "test",
            "as_of": "2026-12-22",
            "prev_close": 99.5,
            "prev_close_date": "2026-12-22",
        },
        db_path=tmp_path / "vol_history.db",
        archive=True,
    )
    for key in ("available", "ticker", "spot", "summary", "term_structure", "skew_25d", "rv", "iv_rank"):
        assert key in res
    for key in ("prob_cone", "horizon_moves", "skew_tilt", "sigma_today"):
        assert key in res
    assert res["sigma_today"]["available"] is True

    # 2. FastAPI TestClient in demo mode
    monkeypatch.setenv("GEXLAB_DEMO", "1")
    from gexlab import api, service
    service._CHAINS.clear()
    service._LEVEL_CACHE.clear()
    client = TestClient(api.app, base_url="http://127.0.0.1")
    resp = client.get("/api/vol/surface", params={"ticker": "SPY"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ticker"] == "SPY"
    assert "prob_cone" in body
    assert "horizon_moves" in body
    assert "skew_tilt" in body
    assert "sigma_today" in body
    assert "term_structure" in body
    assert "summary" in body
