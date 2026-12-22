"""Unit tests for gexlab.contour_evolution and GET /api/contour/evolution."""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import numpy as np
import pytest
from fastapi.testclient import TestClient

from gexlab import contour_evolution as CE
from gexlab import heatmap
from gexlab.engine.calendar import TradingCalendar, settlement_dt

UTC = timezone.utc
DAY = date(2026, 12, 18)
CAL = TradingCalendar.weekdays(date(2026, 12, 1), date(2026, 12, 31))


def _col(minute_offset: int, spot: float, strikes: list[float], ivs: list[float], ois: list[float], signs: list[int], vols: list[float] | None = None, expiry: date = date(2026, 12, 22)) -> heatmap.Column:
    t = datetime(2026, 12, 18, 15, 0, 0, tzinfo=UTC) + timedelta(minutes=minute_offset)
    settle_s = settlement_dt(expiry, "PM", CAL).timestamp()
    n = len(strikes)
    vol_arr = np.array(vols if vols is not None else [0.0] * n, dtype=np.float32)
    book = heatmap.Book(
        K=np.array(strikes, dtype=np.float32),
        iv=np.array(ivs, dtype=np.float32),
        sign=np.array(signs, dtype=np.int8),
        oi=np.array(ois, dtype=np.float32),
        vol=vol_arr,
        settle_s=np.full(n, settle_s, dtype=float),
        exp=np.zeros(n, dtype=np.int16),
        expiries=[expiry.isoformat()],
    )
    return heatmap.Column(t=t, spot=spot, at_s=t.timestamp(), book=book, kind="live")


def test_no_frames_and_single_frame_return_unavailable():
    r0 = CE.compute_from_columns("SPY", [])
    assert r0["available"] is False and r0["reason"] == "no_live_frames"

    c0 = _col(0, 100.0, [100.0], [0.20], [1000.0], [1])
    r1 = CE.compute_from_columns("SPY", [c0])
    assert r1["available"] is False and r1["reason"] == "single_frame" and r1["frame_count"] == 1


def test_insufficient_history_and_modeled_ignored():
    c0 = _col(0, 100.0, [100.0], [0.20], [1000.0], [1])
    c1 = _col(5, 100.0, [100.0], [0.20], [1200.0], [1])
    # A fake modeled frame 30 minutes earlier MUST be ignored.
    fake = heatmap.Column(t=c0.t - timedelta(minutes=30), spot=c0.spot, at_s=c0.at_s, book=c0.book, kind="modeled")

    r = CE.compute_from_columns("SPY", [fake, c0, c1], baseline="15m")
    assert r["available"] is False
    assert r["reason"] == "insufficient_history"
    assert r["frame_count"] == 2
    assert r["available_span_min"] == 5.0


def test_magnitude_delta_pct_flip_new_gone_and_small_base():
    # Strike 100 (call): OI 1000 -> 1250 => positive GEX grows +25%
    # Strike 98  (put):  OI 1000 -> 1200 => negative GEX magnitude grows +20% (delta_pct_abs > 0)
    # Strike 99  (call/put flip): call 500 -> put 500 => flipped
    # Strike 101 (call): only in now => new
    # Strike 102 (put):  only in base => gone
    # Strike 103 (call): tiny base (1) -> 10 => small_base (no exploding %)
    base = _col(
        0,
        100.0,
        [100.0, 98.0, 99.0, 102.0, 103.0],
        [0.20, 0.20, 0.20, 0.20, 0.20],
        [100_000.0, 100_000.0, 50_000.0, 100_000.0, 10.0],
        [1, -1, 1, -1, 1],
    )
    now = _col(
        15,
        100.0,
        [100.0, 98.0, 99.0, 101.0, 103.0],
        [0.20, 0.20, 0.20, 0.20, 0.20],
        [125_000.0, 120_000.0, 50_000.0, 100_000.0, 50.0],
        [1, -1, -1, 1, 1],
    )

    res = CE.compute_from_columns("SPY", [base, now], baseline="15m", range_pct=5.0)
    assert res["available"] is True
    assert res["elapsed_min"] == 15.0
    assert res["pct_basis"] == "magnitude_abs"
    assert "structural_score" not in res

    by_k = {r["strike"]: r for r in res["rows"]}
    assert by_k[100.0]["status"] == "changed"
    assert by_k[100.0]["delta_pct_abs"] > 0
    assert by_k[100.0]["delta_gex"] > 0

    # Negative wall thickening shows POSITIVE delta_pct_abs while delta_gex is NEGATIVE.
    assert by_k[98.0]["status"] == "changed"
    assert by_k[98.0]["now_gex"] < by_k[98.0]["base_gex"] < 0
    assert by_k[98.0]["delta_gex"] < 0
    assert by_k[98.0]["delta_pct_abs"] > 0

    assert by_k[99.0]["status"] == "flipped"
    assert by_k[99.0]["delta_pct_abs"] is None

    assert by_k[101.0]["status"] == "new"
    assert by_k[102.0]["status"] == "gone"
    assert by_k[103.0]["status"] == "small_base"
    assert by_k[103.0]["delta_pct_abs"] is None


def test_oi_vol_without_baseline_volume_returns_unavailable():
    base = _col(0, 100.0, [100.0], [0.20], [1000.0], [1], vols=[0.0])
    now = _col(15, 100.0, [100.0], [0.20], [1000.0], [1], vols=[500.0])
    r = CE.compute_from_columns("SPY", [base, now], positions="oi_vol", baseline="15m")
    assert r["available"] is False and r["reason"] == "no_volume_baseline"


def test_api_contour_evolution_demo_degrades_honestly(monkeypatch):
    from gexlab import api, service

    monkeypatch.setenv("GEXLAB_DEMO", "1")
    service._CHAINS.clear()
    client = TestClient(api.app, base_url="http://127.0.0.1")

    r = client.get("/api/contour/evolution", params={"ticker": "SPY"})
    assert r.status_code == 200
    body = r.json()
    assert body["available"] is False
    assert body["reason"] == "demo_mode"
    assert body["frame_count"] == 0
    assert "structural_score" not in body

    assert client.get("/api/contour/evolution", params={"ticker": "SPY", "baseline": "bad"}).status_code == 422
    assert client.get("/api/contour/evolution", params={"ticker": "SPY", "range": 15}).status_code == 422

    # Unexpected failure still degrades without breaking core endpoints.
    def _boom(*args, **kwargs):
        raise RuntimeError("boom")

    monkeypatch.setattr(CE, "evolution_for_ticker", _boom)
    r_err = client.get("/api/contour/evolution", params={"ticker": "SPY"})
    assert r_err.status_code == 200
    assert r_err.json()["available"] is False and r_err.json()["reason"] == "evolution_error"
    assert client.get("/api/health").status_code == 200


def _multi_exp_col(
    minute_offset: int,
    spot: float,
    rows: list[tuple[float, float, float, int, date]],
) -> heatmap.Column:
    """rows: [(strike, iv, oi, sign, expiry), ...]"""
    t = datetime(2026, 12, 18, 15, 0, 0, tzinfo=UTC) + timedelta(minutes=minute_offset)
    exps = sorted({r[4].isoformat() for r in rows})
    exp_idx = {e: i for i, e in enumerate(exps)}
    book = heatmap.Book(
        K=np.array([r[0] for r in rows], dtype=np.float32),
        iv=np.array([r[1] for r in rows], dtype=np.float32),
        sign=np.array([r[3] for r in rows], dtype=np.int8),
        oi=np.array([r[2] for r in rows], dtype=np.float32),
        vol=np.zeros(len(rows), dtype=np.float32),
        settle_s=np.array([settlement_dt(r[4], "PM", CAL).timestamp() for r in rows], dtype=float),
        exp=np.array([exp_idx[r[4].isoformat()] for r in rows], dtype=np.int16),
        expiries=exps,
    )
    return heatmap.Column(t=t, spot=spot, at_s=t.timestamp(), book=book, kind="live")


def test_single_expiry_filter_isolates_0dte_from_future_expiry():
    d0 = date(2026, 12, 18)
    d1 = date(2026, 12, 22)
    # 0DTE strike 100 grows +20% (100k -> 120k), while future expiry d1 collapses -90% (500k -> 50k).
    base = _multi_exp_col(0, 100.0, [(100.0, 0.20, 100_000.0, 1, d0), (100.0, 0.20, 500_000.0, 1, d1)])
    now = _multi_exp_col(15, 100.0, [(100.0, 0.20, 120_000.0, 1, d0), (100.0, 0.20, 50_000.0, 1, d1)])

    res_0dte = CE.compute_from_columns("SPY", [base, now], baseline="15m", expiry=d0.isoformat())
    assert res_0dte["available"] is True
    assert res_0dte["expiry"] == d0.isoformat()
    row = res_0dte["rows"][0]
    assert row["status"] == "changed"
    # Only 0DTE contributes: must be positive growth (~+20%), never dragged negative by d1!
    assert row["delta_gex"] > 0
    assert row["delta_pct_abs"] > 15.0

    res_missing = CE.compute_from_columns("SPY", [base, now], baseline="15m", expiry="2026-12-29")
    assert res_missing["available"] is False
    assert res_missing["reason"] == "expiry_missing"
    assert res_missing["expiry"] == "2026-12-29"


def test_api_contour_evolution_expiry_validation(monkeypatch):
    from gexlab import api, service

    monkeypatch.setenv("GEXLAB_DEMO", "1")
    service._CHAINS.clear()
    client = TestClient(api.app, base_url="http://127.0.0.1")

    r = client.get("/api/contour/evolution", params={"ticker": "SPY", "expiry": "2026-10-16"})
    assert r.status_code == 200
    body = r.json()
    assert body["available"] is False and body["reason"] == "demo_mode" and body["expiry"] == "2026-10-16"

    assert client.get("/api/contour/evolution", params={"ticker": "SPY", "expiry": "not-a-date"}).status_code == 400


def test_single_expiry_oi_vol_checks_target_expiry_volume_only():
    d0 = date(2026, 12, 18)
    d1 = date(2026, 12, 22)

    def _col_with_vols(minute_offset: int, vol_d0: float, vol_d1: float) -> heatmap.Column:
        t = datetime(2026, 12, 18, 15, 0, 0, tzinfo=UTC) + timedelta(minutes=minute_offset)
        exps = [d0.isoformat(), d1.isoformat()]
        book = heatmap.Book(
            K=np.array([100.0, 100.0], dtype=np.float32),
            iv=np.array([0.20, 0.20], dtype=np.float32),
            sign=np.array([1, 1], dtype=np.int8),
            oi=np.array([100_000.0, 100_000.0], dtype=np.float32),
            vol=np.array([vol_d0, vol_d1], dtype=np.float32),
            settle_s=np.array(
                [settlement_dt(d0, "PM", CAL).timestamp(), settlement_dt(d1, "PM", CAL).timestamp()],
                dtype=float,
            ),
            exp=np.array([0, 1], dtype=np.int16),
            expiries=exps,
        )
        return heatmap.Column(t=t, spot=100.0, at_s=t.timestamp(), book=book, kind="live")

    # Base frame has volume ONLY on future expiry d1, NOT on 0DTE d0.
    base = _col_with_vols(0, vol_d0=0.0, vol_d1=500.0)
    now = _col_with_vols(15, vol_d0=800.0, vol_d1=900.0)

    res_d0 = CE.compute_from_columns("SPY", [base, now], positions="oi_vol", baseline="15m", expiry=d0.isoformat())
    assert res_d0["available"] is False
    assert res_d0["reason"] == "no_volume_baseline"
    assert res_d0["session_date"] == "2026-12-18"

    # Missing expiry still reports expiry_missing before volume checks.
    res_missing = CE.compute_from_columns("SPY", [base, now], positions="oi_vol", baseline="15m", expiry="2026-12-29")
    assert res_missing["available"] is False
    assert res_missing["reason"] == "expiry_missing"
    assert res_missing["session_date"] == "2026-12-18"

    # When target expiry d0 has volume in both frames, computation succeeds and exposes session_date.
    base_ok = _col_with_vols(0, vol_d0=400.0, vol_d1=0.0)
    res_ok = CE.compute_from_columns("SPY", [base_ok, now], positions="oi_vol", baseline="15m", expiry=d0.isoformat())
    assert res_ok["available"] is True
    assert res_ok["session_date"] == "2026-12-18"


def test_evolution_for_ticker_rejects_preopen_previous_session_for_today_0dte(monkeypatch):
    from gexlab import config, service

    # 2026-12-18 08:30 ET (13:30 UTC): before regular open, so session_window falls back to 2026-12-17.
    pre_open_now = datetime(2026, 12, 18, 13, 30, 0, tzinfo=UTC)
    monkeypatch.setattr(config, "is_demo", lambda: False)
    monkeypatch.setattr(CE, "utc_now", lambda: pre_open_now)
    monkeypatch.setattr(service, "get_calendar", lambda _now=None: CAL)

    called = {"live_columns": False}

    def _fail_if_called(*args, **kwargs):
        called["live_columns"] = True
        return []

    monkeypatch.setattr(heatmap, "live_columns", _fail_if_called)

    res = CE.evolution_for_ticker("SPY", positions="oi", baseline="15m", range_pct=5.0, expiry="2026-12-18")
    assert res["available"] is False
    assert res["reason"] == "session_date_mismatch"
    assert res["session_date"] == "2026-12-17"
    assert res["expiry"] == "2026-12-18"
    assert called["live_columns"] is False
