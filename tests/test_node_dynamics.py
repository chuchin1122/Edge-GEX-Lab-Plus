"""Unit tests for gexlab.node_dynamics and GET /api/nodes/dynamics."""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pytest
from fastapi.testclient import TestClient

from gexlab import heatmap, node_dynamics as ND, replay_archive
from gexlab.engine.calendar import TradingCalendar, settlement_dt
from gexlab.models import Chain, Contract, Spot

UTC = timezone.utc
DAY = date(2026, 12, 23)
EXP = date(2026, 12, 24)
CAL = TradingCalendar.weekdays(date(2026, 12, 1), date(2026, 12, 31))


def _col(
    t_utc: datetime,
    spot: float,
    strikes: list[float],
    ois: list[float],
    signs: list[int],
    *,
    ivs: list[float] | None = None,
    vols: list[float] | None = None,
    kind: str = "live",
    session_mode: str | None = None,
) -> heatmap.Column:
    n = len(strikes)
    settle_s = settlement_dt(EXP, "PM", CAL).timestamp()
    book = heatmap.Book(
        K=np.array(strikes, dtype=np.float32),
        iv=np.array(ivs if ivs is not None else [0.20] * n, dtype=np.float32),
        sign=np.array(signs, dtype=np.int8),
        oi=np.array(ois, dtype=np.float32),
        vol=np.array(vols if vols is not None else [0.0] * n, dtype=np.float32),
        settle_s=np.full(n, settle_s, dtype=float),
        exp=np.zeros(n, dtype=np.int16),
        expiries=[EXP.isoformat()],
    )
    col = heatmap.Column(t=t_utc, spot=spot, at_s=t_utc.timestamp(), book=book, kind=kind)
    if session_mode is not None:
        col.session_mode = session_mode  # type: ignore[attr-defined]
    return col


def _chain(
    ts: datetime,
    spot: float,
    *,
    strikes: list[tuple[float, str, int, float]] | None = None,
    session_mode: str | None = None,
    eth_implied: dict | None = None,
) -> Chain:
    items = strikes if strikes is not None else [
        (5780.0, "put", 15000, 0.22),
        (5800.0, "call", 10000, 0.20),
        (5820.0, "call", 25000, 0.19),
    ]
    contracts = [
        Contract(
            symbol=f"SPX_{k}_{t}",
            root="SPX",
            expiry=EXP,
            strike=k,
            type=t,
            multiplier=100,
            oi=oi,
            oi_date=date(2026, 12, 22).isoformat(),
            bid=10.0,
            ask=10.5,
            iv=iv,
            T=1.0 / 365.0,
            gamma=0.01,
            gex=(1.0 if t == "call" else -1.0) * oi * 100.0 * 0.01 * spot * spot * 0.01,
            valid=True,
            settlement="PM",
            volume=500,
        )
        for k, t, oi, iv in items
    ]
    return Chain(
        ticker="SPX",
        as_of=ts,
        feed="schwab",
        spot=Spot(price=spot, ts=ts, source="schwab", basis="last"),
        contracts=contracts,
        valuation_ts=ts,
        session_mode=session_mode,
        eth_implied=eth_implied,
    )


# ---------------------------------------------------------------- classify_nodes

def test_classify_nodes_empty_and_normal_roles():
    rows_empty, sum_empty = ND.classify_nodes([], 5800.0)
    assert rows_empty == []
    assert sum_empty["king_strike"] is None
    assert sum_empty["gatekeeper_strikes"] == []
    assert sum_empty["total_strikes"] == 0

    strike_rows = [
        {"strike": 5780.0, "net_gex": -600_000.0},   # G-
        {"strike": 5800.0, "net_gex": 100_000.0},    # ATM
        {"strike": 5805.0, "net_gex": 300_000.0},    # GK #1 (30% of King)
        {"strike": 5810.0, "net_gex": 260_000.0},    # GK #2 (26% of King)
        {"strike": 5812.0, "net_gex": 250_000.0},    # GK #3 (25% of King)
        {"strike": 5815.0, "net_gex": 255_000.0},    # Also >=25%, pushes 5812 out (max 3)
        {"strike": 5818.0, "net_gex": 100_000.0},    # <25%, not GK
        {"strike": 5820.0, "net_gex": 1_000_000.0},  # KING & G+
        {"strike": 5830.0, "net_gex": 500_000.0},    # outside (spot, king) -> NOT GK
    ]
    out, summary = ND.classify_nodes(strike_rows, 5800.0)
    by_k = {r["strike"]: r for r in out}

    assert summary["king_strike"] == 5820.0
    assert summary["g_plus_strike"] == 5820.0
    assert summary["g_minus_strike"] == 5780.0
    assert summary["atm_strike"] == 5800.0
    assert summary["gatekeeper_strikes"] == [5805.0, 5810.0, 5815.0]
    assert summary["total_strikes"] == 9

    assert by_k[5820.0]["roles"] == ["KING", "G+"]
    assert by_k[5820.0]["primary_role"] == "KING"
    assert by_k[5820.0]["pct_of_king"] == 100.0
    assert by_k[5820.0]["rank_abs"] == 1

    assert by_k[5800.0]["roles"] == ["ATM"]
    assert by_k[5800.0]["primary_role"] == "ATM"
    assert by_k[5805.0]["roles"] == ["GK"]
    assert by_k[5812.0]["roles"] == []
    assert by_k[5830.0]["roles"] == []


def test_classify_nodes_all_positive_all_negative_and_king_atm_overlap():
    pos_only = [
        {"strike": 100.0, "call_gex": 500_000.0, "put_gex": 0.0},
        {"strike": 105.0, "call_gex": 200_000.0, "put_gex": 0.0},
    ]
    out_pos, sum_pos = ND.classify_nodes(pos_only, 100.2)
    by_k = {r["strike"]: r for r in out_pos}
    assert sum_pos["g_minus_strike"] is None
    assert sum_pos["king_strike"] == 100.0
    assert sum_pos["atm_strike"] == 100.0
    assert by_k[100.0]["roles"] == ["KING", "G+", "ATM"]
    assert by_k[100.0]["primary_role"] == "KING"

    neg_only = [
        {"strike": 100.0, "net_gex": -400_000.0},
        {"strike": 95.0, "net_gex": -100_000.0},
    ]
    _, sum_neg = ND.classify_nodes(neg_only, 98.0)
    assert sum_neg["g_plus_strike"] is None
    assert sum_neg["g_minus_strike"] == 100.0
    assert sum_neg["king_strike"] == 100.0


# ---------------------------------------------------------------- compute_velocity

def test_velocity_1m_tolerance_and_minimum_spans():
    t_now = datetime(2026, 12, 23, 16, 0, 0, tzinfo=UTC)
    strikes = [5800.0, 5810.0]

    # Case 1: previous frame only 20s ago -> 1m unavailable
    c_20s = _col(t_now - timedelta(seconds=20), 5805.0, strikes, [10000, 10000], [1, -1])
    c_now = _col(t_now, 5805.0, strikes, [12000, 10000], [1, -1])
    now_map = ND._aggregate_book(c_now.book, c_now.spot, c_now.at_s)
    rows, summary = ND.classify_nodes([{"strike": k, "net_gex": v} for k, v in now_map.items()], 5805.0)
    v_short = ND.compute_velocity(
        "SPX", DAY, rows, king_gex=summary["king_gex"], selected_window="1m", cols_override=[c_20s, c_now]
    )
    assert v_short["velocity_available"] is False
    assert v_short["windows_meta"]["1m"]["available"] is False

    # Case 2: previous frame 50s ago -> matches 1m primary window (>= 45s)
    c_50s = _col(t_now - timedelta(seconds=50), 5805.0, strikes, [10000, 10000], [1, -1])
    v_50 = ND.compute_velocity(
        "SPX", DAY, rows, king_gex=summary["king_gex"], selected_window="1m", cols_override=[c_50s, c_now]
    )
    assert v_50["velocity_available"] is True
    assert v_50["windows_meta"]["1m"]["actual_elapsed_s"] == 50.0
    assert v_50["windows_meta"]["5m"]["available"] is False

    # Case 3: previous frame 35s ago -> matches 1m fallback window (>= 30s)
    c_35s = _col(t_now - timedelta(seconds=35), 5805.0, strikes, [10000, 10000], [1, -1])
    v_35 = ND.compute_velocity(
        "SPX", DAY, rows, king_gex=summary["king_gex"], selected_window="1m", cols_override=[c_35s, c_now]
    )
    assert v_35["velocity_available"] is True
    assert v_35["windows_meta"]["1m"]["actual_elapsed_s"] == 35.0

    # Case 4: frames at 65s, 220s, 750s, 2800s -> all 4 windows hit exact minimum tolerances
    cols_all = [
        _col(t_now - timedelta(seconds=2800), 5805.0, strikes, [8000, 12000], [1, -1]),
        _col(t_now - timedelta(seconds=750), 5805.0, strikes, [9000, 11000], [1, -1]),
        _col(t_now - timedelta(seconds=220), 5805.0, strikes, [10000, 10500], [1, -1]),
        _col(t_now - timedelta(seconds=65), 5805.0, strikes, [11000, 10200], [1, -1]),
        c_now,
    ]
    v_all = ND.compute_velocity(
        "SPX", DAY, rows, king_gex=summary["king_gex"], selected_window="5m", cols_override=cols_all
    )
    assert v_all["velocity_available"] is True
    for w, expected_s in (("1m", 65.0), ("5m", 220.0), ("15m", 750.0), ("1h", 2800.0)):
        assert v_all["windows_meta"][w]["available"] is True
        assert v_all["windows_meta"][w]["actual_elapsed_s"] == expected_s


def test_velocity_halo_movers_and_restart_merge(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.delenv("REPLAY_TICKERS", raising=False)
    replay_archive.reset_ring_cache()
    replay_archive.reset_prune_cache()
    heatmap.reset()

    t_now = datetime(2026, 12, 23, 16, 0, 0, tzinfo=UTC)
    strikes = [5790.0, 5800.0, 5810.0, 5820.0]

    # 5810 builds strongly across 1m/5m/15m -> Halo "up" + top building mover
    # 5790 fades strongly -> top fading mover
    # 5820 flips negative -> positive (or stays small)
    c_15m = _col(t_now - timedelta(minutes=15), 5805.0, strikes, [20000, 5000, 10000, 6000], [1, 1, 1, -1])
    c_5m = _col(t_now - timedelta(minutes=5), 5805.0, strikes, [16000, 5000, 13000, 5000], [1, 1, 1, -1])
    c_1m = _col(t_now - timedelta(seconds=62), 5805.0, strikes, [13000, 5000, 16000, 4000], [1, 1, 1, -1])
    c_now = _col(t_now, 5805.0, strikes, [10000, 5000, 20000, 6000], [1, 1, 1, 1])

    # Cross-day & ETH frame MUST be excluded
    c_prev_day = _col(t_now - timedelta(days=1), 5805.0, strikes, [99999, 1, 1, 1], [1, 1, 1, 1])
    c_eth = _col(t_now - timedelta(minutes=10), 5805.0, strikes, [99999, 1, 1, 1], [1, 1, 1, 1], session_mode="eth_es_implied")

    # Simulate mid-session restart: ring only has latest frame, heatmap.live_columns has full day
    replay_archive.archive_column("SPX", DAY, c_now, base_dir=tmp_path)
    with patch.object(heatmap, "live_columns", return_value=[c_prev_day, c_15m, c_eth, c_5m, c_1m, c_now]):
        now_map = ND._aggregate_book(c_now.book, c_now.spot, c_now.at_s)
        rows, summary = ND.classify_nodes([{"strike": k, "net_gex": v} for k, v in now_map.items()], 5805.0)
        res = ND.compute_velocity("SPX", DAY, rows, king_gex=summary["king_gex"], selected_window="5m")

    assert res["velocity_available"] is True
    by_k = {r["strike"]: r for r in res["rows"]}
    assert by_k[5810.0]["trend"] == "building"
    assert by_k[5810.0]["halo"] == "up"
    assert by_k[5790.0]["trend"] == "fading"
    assert by_k[5790.0]["halo"] == "down"
    assert by_k[5820.0]["trend"] == "flip"
    assert res["movers"]["building"][0]["strike"] == 5810.0
    assert res["movers"]["fading"][0]["strike"] == 5790.0


# ---------------------------------------------------------------- EOD anchor & API

def test_build_node_dynamics_eod_anchor_fallback_and_atm_reanchor(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.delenv("REPLAY_TICKERS", raising=False)
    replay_archive.reset_ring_cache()
    replay_archive.reset_prune_cache()

    # Save an EOD snapshot for 2026-12-22 at spot 5800.0
    eod_day = date(2026, 12, 22)
    eod_col = _col(
        datetime(2026, 12, 22, 20, 58, tzinfo=UTC),
        5800.0,
        [5790.0, 5800.0, 5810.0, 5820.0],
        [8000, 12000, 15000, 25000],
        [-1, 1, 1, 1],
    )
    replay_archive.archive_column("SPX", eod_day, eod_col, base_dir=tmp_path)

    # Pre-market on 2026-12-23 with ETH implied spot moved up to 5811.0 -> ATM re-anchors to 5810.0
    now_pre = datetime(2026, 12, 23, 12, 30, tzinfo=UTC)  # 07:30 ET
    ch = _chain(
        now_pre,
        5811.0,
        session_mode="eth_es_implied",
        eth_implied={"futures_symbol": "/ES", "futures_price": 5841.0, "basis": 30.0, "implied_spot": 5811.0},
    )

    from gexlab import service

    orig_loader = replay_archive.load_latest_eod

    def _patched_load(ticker: str, **kwargs):
        return orig_loader(ticker, base_dir=tmp_path, **kwargs)

    with (
        patch.object(service, "cached_chain", return_value=(ch, object(), False)),
        patch.object(service, "get_calendar", return_value=CAL),
        patch.object(ND, "utc_now", return_value=now_pre),
        patch.object(replay_archive, "load_latest_eod", side_effect=_patched_load),
    ):
        res = ND.build_node_dynamics("SPX", window="5m", range_pct=5.0)

    assert res["session_mode"] == "eth_es_implied"
    assert res["velocity_available"] is False
    assert res["velocity_reason"] == "eod_frozen"
    assert res["eod_anchor"]["active"] is True
    assert res["eod_anchor"]["source"] == "eod_snapshot"
    assert res["eod_anchor"]["snapshot_date"] == "2026-12-22"
    assert res["eod_anchor"]["snapshot_spot"] == 5800.0
    assert res["eod_anchor"]["live_spot"] == 5811.0
    assert res["eod_anchor"]["spot_delta"] == 11.0
    assert res["eod_anchor"]["is_final_close"] is True
    assert res["summary"]["atm_strike"] == 5810.0

    # When no EOD snapshot exists -> falls back to chain_fallback
    with (
        patch.object(service, "cached_chain", return_value=(ch, object(), False)),
        patch.object(service, "get_calendar", return_value=CAL),
        patch.object(ND, "utc_now", return_value=now_pre),
        patch.object(replay_archive, "load_latest_eod", return_value=None),
    ):
        res_fb = ND.build_node_dynamics("SPX", window="5m", range_pct=5.0)
    assert res_fb["eod_anchor"]["active"] is True
    assert res_fb["eod_anchor"]["source"] == "chain_fallback"


def test_api_nodes_dynamics_demo_and_preview_eod(monkeypatch):
    from gexlab import api, service

    monkeypatch.setenv("GEXLAB_DEMO", "1")
    service._CHAINS.clear()
    client = TestClient(api.app, base_url="http://127.0.0.1")

    r_live = client.get("/api/nodes/dynamics", params={"ticker": "SPX", "window": "5m", "range_pct": 5.0})
    assert r_live.status_code == 200
    d = r_live.json()
    for key in (
        "ticker",
        "as_of",
        "session_mode",
        "live_spot",
        "window",
        "windows_meta",
        "velocity_available",
        "velocity_reason",
        "eod_anchor",
        "summary",
        "movers",
        "rows",
    ):
        assert key in d
    assert d["velocity_available"] is True
    assert d["eod_anchor"]["active"] is False
    assert set(d["windows_meta"]) == {"1m", "5m", "15m", "1h"}
    assert len(d["rows"]) > 0
    assert d["summary"]["king_strike"] is not None

    r_eod = client.get("/api/nodes/dynamics", params={"ticker": "SPX", "window": "15m", "preview_eod": "true"})
    assert r_eod.status_code == 200
    de = r_eod.json()
    assert de["session_mode"] == "closed"
    assert de["velocity_available"] is False
    assert de["velocity_reason"] == "eod_frozen"
    assert de["eod_anchor"]["active"] is True
    assert de["eod_anchor"]["source"] == "eod_snapshot"
    assert de["eod_anchor"]["is_final_close"] is True
    assert de["eod_anchor"]["spot_delta"] != 0

    r_bad = client.get("/api/nodes/dynamics", params={"ticker": "SPX", "window": "3m"})
    assert r_bad.status_code == 422
