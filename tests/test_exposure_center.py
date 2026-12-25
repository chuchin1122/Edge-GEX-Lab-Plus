"""Tests for gexlab.exposure_center and GET /api/centers/trajectory."""
from __future__ import annotations

import json
import math
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi.testclient import TestClient

from gexlab import config, exposure_center, heatmap, replay_archive
from gexlab.api import app
from gexlab.engine import bsm, gex as G
from gexlab.engine.calendar import NY, SECONDS_PER_YEAR
from gexlab.models import Chain, Contract, Spot

UTC = timezone.utc


def _make_book(
    strikes: list[float],
    ivs: list[float] | None = None,
    signs: list[int] | None = None,
    ois: list[float] | None = None,
    vols: list[float] | None = None,
    t_years: list[float] | None = None,
    at_s: float = 1_800_000_000.0,
) -> heatmap.Book:
    n = len(strikes)
    ivs = ivs or [0.20] * n
    signs = signs or [1] * n
    ois = ois or [1000.0] * n
    vols = vols or [0.0] * n
    t_years = t_years or [5.0 / 365.0] * n
    return heatmap.Book(
        K=np.array(strikes, dtype=np.float32),
        iv=np.array(ivs, dtype=np.float32),
        sign=np.array(signs, dtype=np.int8),
        oi=np.array(ois, dtype=np.float32),
        vol=np.array(vols, dtype=np.float32),
        settle_s=np.array([at_s + t * SECONDS_PER_YEAR for t in t_years], dtype=float),
        exp=np.zeros(n, dtype=np.int16),
        expiries=["2026-12-31"],
    )


def _et_dt(day: date, hour: int, minute: int) -> datetime:
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=NY).astimezone(UTC)


def _make_col(t_utc: datetime, spot: float, book: heatmap.Book, kind: str = "live", session_mode: str | None = None):
    return SimpleNamespace(
        t=t_utc,
        spot=spot,
        at_s=t_utc.timestamp(),
        book=book,
        kind=kind,
        session_mode=session_mode,
    )


@pytest.fixture(autouse=True)
def _clean_state(monkeypatch, tmp_path):
    exposure_center.reset_cache()
    replay_archive.reset_ring_cache()
    replay_archive.reset_prune_cache()
    heatmap.reset()
    monkeypatch.setattr(replay_archive, "REPLAY_DIR", tmp_path / "replay")
    monkeypatch.setenv("GEXLAB_REPLAY_ARCHIVE", "1")
    monkeypatch.setenv("REPLAY_TICKERS", "SPY,QQQ,SPX,NDX")
    yield
    exposure_center.reset_cache()
    replay_archive.reset_ring_cache()
    replay_archive.reset_prune_cache()
    heatmap.reset()


def test_vectorized_gex_vex_parity_with_bsm_and_gex_engine():
    at_s = 1_800_000_000.0
    spot = 500.0
    strikes = [490.0, 495.0, 500.0, 505.0, 510.0, 500.0]
    ivs = [0.24, 0.21, 0.19, 0.18, 0.22, 0.20]
    signs = [-1, -1, 1, 1, 1, -1]
    ois = [1500.0, 2200.0, 3000.0, 2500.0, 1200.0, 800.0]
    # Last contract has T = 0.25h (< 0.5h guardrail) so VEX must be 0 while GEX remains non-zero.
    t_years = [7.0 / 365.0, 7.0 / 365.0, 3.0 / 365.0, 3.0 / 365.0, 10.0 / 365.0, 0.25 / (365.0 * 24.0)]

    book = _make_book(strikes, ivs=ivs, signs=signs, ois=ois, t_years=t_years, at_s=at_s)
    got_gex, got_vex = exposure_center.compute_contract_exposures(book, spot, at_s, mode="oi")

    for i in range(len(book)):
        k = float(book.K[i])
        iv = float(book.iv[i])
        sgn = int(book.sign[i])
        pos = float(book.oi[i])
        t = (float(book.settle_s[i]) - at_s) / SECONDS_PER_YEAR
        exp_g = G.contract_gex(bsm.gamma(spot, k, t, 0.0, iv), pos, 1.0, spot, sgn)
        exp_v = sgn * bsm.vanna(spot, k, t, 0.0, iv, 0.0, min_t_years=exposure_center.VEX_MIN_T_YEARS) * pos * spot * 0.01
        assert got_gex[i] == pytest.approx(exp_g, rel=1e-6, abs=1e-6)
        assert got_vex[i] == pytest.approx(exp_v, rel=1e-6, abs=1e-6)

    # Guardrail check: ultra-short T contract has 0 VEX
    assert got_vex[-1] == 0.0
    assert got_gex[-1] < 0.0

    # IV outside [IV_MIN, IV_MAX] must yield zero for both
    bad_iv_book = _make_book([500.0, 500.0], ivs=[config.IV_MIN * 0.5, config.IV_MAX * 1.2], at_s=at_s)
    bad_g, bad_v = exposure_center.compute_contract_exposures(bad_iv_book, spot, at_s)
    assert np.all(bad_g == 0.0)
    assert np.all(bad_v == 0.0)


def test_full_vs_top25_weighted_stats_and_zero_guard():
    strikes = np.array([100.0, 102.0, 104.0, 106.0, 108.0, 110.0, 112.0, 114.0])
    # Two dominant strikes near 102/104, third at 106, tiny dust on wings
    net = np.array([1.0, 100.0, -80.0, 50.0, 2.0, 1.0, 1.0, 1.0])

    st_full = exposure_center._weighted_stats(strikes, net, "full")
    st_top = exposure_center._weighted_stats(strikes, net, "top25")

    w_full = np.abs(net)
    exp_c_full = float(np.sum(strikes * w_full) / np.sum(w_full))
    exp_std_full = math.sqrt(float(np.sum(w_full * (strikes - exp_c_full) ** 2) / np.sum(w_full)))
    assert st_full["strikes"] == 8
    assert st_full["center"] == pytest.approx(exp_c_full, abs=1e-4)
    assert st_full["upper"] == pytest.approx(exp_c_full + exp_std_full, abs=1e-4)
    assert st_full["lower"] == pytest.approx(exp_c_full - exp_std_full, abs=1e-4)
    assert -1.0 <= st_full["net_bias"] <= 1.0

    # Top P25 keeps at least top 3 strikes: 102 (100), 104 (80), 106 (50)
    assert st_top["strikes"] == 3
    top_k = np.array([102.0, 104.0, 106.0])
    top_w = np.array([100.0, 80.0, 50.0])
    exp_c_top = float(np.sum(top_k * top_w) / np.sum(top_w))
    exp_std_top = math.sqrt(float(np.sum(top_w * (top_k - exp_c_top) ** 2) / np.sum(top_w)))
    assert st_top["center"] == pytest.approx(exp_c_top, abs=1e-4)
    assert st_top["upper"] == pytest.approx(exp_c_top + exp_std_top, abs=1e-4)
    assert st_top["lower"] == pytest.approx(exp_c_top - exp_std_top, abs=1e-4)
    assert st_top["net_bias"] == pytest.approx((100.0 - 80.0 + 50.0) / 230.0, abs=1e-4)

    # Zero denominator guard
    st_zero = exposure_center._weighted_stats(strikes, np.zeros_like(strikes), "top25")
    assert st_zero["center"] is None
    assert st_zero["upper"] is None
    assert st_zero["lower"] is None
    assert st_zero["net_bias"] is None
    assert st_zero["strikes"] == 0


def test_opening_window_states_collecting_frozen_partial_and_late_start():
    def _pt(day: date, h: int, m: int, spot: float, gc: float, vc: float):
        t_utc = _et_dt(day, h, m)
        return {
            "t": t_utc.strftime("%Y-%m-%dT%H:%M:00Z"),
            "t_et_min": h * 60 + m,
            "spot": spot,
            "top25": {"gex_center": gc, "vex_center": vc},
            "full": {"gex_center": gc + 1.0, "vex_center": vc - 1.0},
        }

    day = date(2026, 12, 24)
    # Collecting (inside 09:30-09:45 ET)
    ow_col = exposure_center.compute_opening_window([_pt(day, 9, 31, 500, 501, 499), _pt(day, 9, 35, 502, 503, 500)], "top25")
    assert ow_col["status"] == "collecting"
    assert ow_col["frozen"] is False
    assert ow_col["sample_count"] == 2

    # Frozen (>= 3 samples inside window AND frames past 09:45 ET)
    frozen_pts = [
        _pt(day, 9, 30, 500, 501, 498),
        _pt(day, 9, 38, 503, 504, 500),
        _pt(day, 9, 45, 502, 502, 499),
        _pt(day, 10, 15, 520, 530, 540),  # must NOT widen frozen envelope
    ]
    ow_frz = exposure_center.compute_opening_window(frozen_pts, "top25")
    assert ow_frz["status"] == "frozen"
    assert ow_frz["frozen"] is True
    assert ow_frz["sample_count"] == 3
    assert ow_frz["ow_gex"] == [501.0, 504.0]
    assert ow_frz["ow_vex"] == [498.0, 500.0]
    assert ow_frz["ow_spot"] == [500.0, 503.0]
    assert ow_frz["envelope"] == [498.0, 504.0]

    # Partial (1-2 samples inside window, past 09:45 ET)
    ow_part = exposure_center.compute_opening_window([_pt(day, 9, 40, 500, 501, 499), _pt(day, 10, 0, 505, 506, 504)], "top25")
    assert ow_part["status"] == "partial"
    assert ow_part["frozen"] is False
    assert ow_part["sample_count"] == 1

    # Late start (0 samples inside 09:30-09:45 ET)
    ow_late = exposure_center.compute_opening_window([_pt(day, 10, 5, 505, 506, 504), _pt(day, 10, 10, 506, 507, 505)], "top25")
    assert ow_late["status"] == "unavailable_late_start"
    assert ow_late["frozen"] is False
    assert ow_late["sample_count"] == 0
    assert ow_late["envelope"] is None


def test_dedup_ascending_atomic_persist_and_archive_hook(tmp_path):
    day = date(2026, 12, 24)
    base = tmp_path / "replay"
    t1 = _et_dt(day, 9, 32)
    t2 = _et_dt(day, 9, 30)
    t1_dup = t1 + timedelta(seconds=35)
    book1 = _make_book([495.0, 500.0, 505.0, 510.0], ois=[800, 1500, 1200, 600], at_s=t1.timestamp())
    book2 = _make_book([495.0, 500.0, 505.0, 510.0], ois=[800, 1500, 1200, 600], at_s=t2.timestamp())

    # Out-of-order + same-minute overwrite via replay_archive.archive_column()
    assert replay_archive.archive_column("SPY", day, _make_col(t1, 500.0, book1), base_dir=base) is True
    assert replay_archive.archive_column("SPY", day, _make_col(t2, 499.0, book2), base_dir=base) is True
    assert replay_archive.archive_column("SPY", day, _make_col(t1_dup, 501.5, book1), base_dir=base) is True

    # Both eod.npz and centers.json exist independently
    eod_path = base / day.isoformat() / "t_SPY" / "eod.npz"
    centers_path = base / day.isoformat() / "t_SPY" / "centers.json"
    assert eod_path.is_file()
    assert centers_path.is_file()

    # Clear memory and reload from disk
    exposure_center.reset_cache()
    pts = exposure_center.load_centers("SPY", day, base_dir=base)
    assert len(pts) == 2
    assert pts[0]["t"] < pts[1]["t"]
    assert pts[0]["spot"] == pytest.approx(499.0)
    assert pts[1]["spot"] == pytest.approx(501.5)

    # Confirm no leftover temp files
    assert list(centers_path.parent.glob(".centers_*.tmp")) == []
    assert list(centers_path.parent.glob("*.part")) == []
    raw = json.loads(centers_path.read_text(encoding="utf-8"))
    assert raw["version"] == 1
    assert raw["range_pct"] == pytest.approx(0.05)


def test_concurrent_record_and_backfill_merge_without_clobber(monkeypatch, tmp_path):
    import threading
    import time

    monkeypatch.setenv("GEXLAB_DEMO", "0")
    day = date(2026, 12, 24)
    base = tmp_path / "replay"

    # 1) Simulate concurrent record_column writes with staggered atomic write delay.
    real_atomic = exposure_center.atomic_write_bytes

    def _staggered_write(dest, data):
        if b'"spot":500.0' in data:
            time.sleep(0.05)
        return real_atomic(dest, data)

    monkeypatch.setattr(exposure_center, "atomic_write_bytes", _staggered_write)

    errors: list[Exception] = []

    def _worker(minute_offset: int, spot_val: float):
        try:
            t_u = _et_dt(day, 9, 30) + timedelta(minutes=minute_offset)
            bk = _make_book([495.0, 500.0, 505.0, 510.0], at_s=t_u.timestamp())
            assert exposure_center.record_column("SPY", day, _make_col(t_u, spot_val, bk), base_dir=base) is True
        except Exception as exc:  # pragma: no cover
            errors.append(exc)

    threads = [threading.Thread(target=_worker, args=(i, 500.0 + i)) for i in range(6)]
    for th in threads:
        th.start()
    for th in threads:
        th.join()

    assert errors == []
    monkeypatch.setattr(exposure_center, "atomic_write_bytes", real_atomic)

    centers_path = base / day.isoformat() / "t_SPY" / "centers.json"
    disk_pts = json.loads(centers_path.read_text(encoding="utf-8"))["points"]
    assert len(disk_pts) == 6
    assert [p["spot"] for p in disk_pts] == [500.0 + i for i in range(6)]
    assert list(centers_path.parent.glob("*.part")) == []

    # 2) Backfill must merge into _MEM[key] without replacing newer live points.
    t_same = _et_dt(day, 9, 31)
    t_missing = _et_dt(day, 9, 40)
    bk_same = _make_book([495.0, 500.0, 505.0, 510.0], at_s=t_same.timestamp())
    bk_missing = _make_book([495.0, 500.0, 505.0, 510.0], at_s=t_missing.timestamp())

    monkeypatch.setattr(
        heatmap,
        "live_columns",
        lambda _t, _d: [
            _make_col(t_same, 444.0, bk_same, kind="live"),  # older value for minute already in _MEM
            _make_col(t_missing, 510.5, bk_missing, kind="live"),
        ],
    )
    merged = exposure_center._backfill_from_heatmap("SPY", day, existing_points=[], base_dir=base)
    by_t = {p["t"]: p for p in merged}
    assert len(by_t) == 7
    assert by_t[t_same.strftime("%Y-%m-%dT%H:%M:00Z")]["spot"] == pytest.approx(501.0)
    assert by_t[t_missing.strftime("%Y-%m-%dT%H:%M:00Z")]["spot"] == pytest.approx(510.5)
    assert len(exposure_center.load_centers("SPY", day, base_dir=base)) == 7


def test_eth_rejection_and_closed_eod_fallbacks(monkeypatch, tmp_path):
    from gexlab import service

    day = date(2026, 12, 24)
    base = tmp_path / "replay"
    t_eth = _et_dt(day, 18, 0)
    book = _make_book([495.0, 500.0, 505.0, 510.0], ois=[500, 1000, 900, 400], at_s=t_eth.timestamp())

    # ETH-implied and non-live frames must be rejected
    assert exposure_center.record_column("SPX", day, _make_col(t_eth, 5000.0, book, kind="live", session_mode="eth_es_implied"), base_dir=base) is False
    assert exposure_center.record_column("SPX", day, _make_col(t_eth, 5000.0, book, kind="modeled"), base_dir=base) is False
    assert exposure_center.load_centers("SPX", day, base_dir=base) == []

    # Prepare closed-market fake chain + calendar
    fake_chain = Chain(
        ticker="SPY",
        as_of=_et_dt(day, 17, 0),
        spot=Spot(price=502.0, source="alpaca", ts=_et_dt(day, 17, 0)),
        contracts=[],
        feed="indicative",
        valuation_ts=_et_dt(day, 17, 0),
    )

    class _ClosedCal:
        def market_open(self, _dt):
            return False

        def open_dt(self, _d):
            return _et_dt(_d, 9, 30)

    monkeypatch.setattr(service, "cached_chain", lambda _t: (fake_chain, SimpleNamespace(fetched=0.0), False))
    monkeypatch.setattr(service, "get_calendar", lambda _dt=None: _ClosedCal())
    monkeypatch.setenv("GEXLAB_DEMO", "0")

    # 1) No centers.json and no eod.npz -> unavailable
    res_none = exposure_center.build_trajectory("SPY", base_dir=base, now_utc=_et_dt(day, 17, 0))
    assert res_none["available"] is False
    assert res_none["status"] == "unavailable"
    assert res_none["frozen"] is True

    # 2) Only eod.npz present -> eod_single_point
    t_rth = _et_dt(day, 15, 58)
    eod_book = _make_book([495.0, 500.0, 505.0, 510.0], ois=[800, 1500, 1200, 600], at_s=t_rth.timestamp())
    assert replay_archive.archive_column("SPY", day, _make_col(t_rth, 501.0, eod_book), base_dir=base) is True
    # Remove centers.json to simulate EOD-only fallback
    (base / day.isoformat() / "t_SPY" / "centers.json").unlink()
    exposure_center.reset_cache()

    res_eod = exposure_center.build_trajectory("SPY", base_dir=base, now_utc=_et_dt(day, 17, 0))
    assert res_eod["available"] is True
    assert res_eod["status"] == "eod_single_point"
    assert res_eod["source"] == "eod_snapshot"
    assert res_eod["frozen"] is True
    assert len(res_eod["points"]) == 1

    # 3) centers.json present -> frozen full trajectory
    assert exposure_center.record_column("SPY", day, _make_col(t_rth, 501.0, eod_book), base_dir=base) is True
    exposure_center.reset_cache()
    res_saved = exposure_center.build_trajectory("SPY", base_dir=base, now_utc=_et_dt(day, 17, 0))
    assert res_saved["available"] is True
    assert res_saved["status"] == "ok"
    assert res_saved["source"] == "centers_file"
    assert res_saved["frozen"] is True
    assert len(res_saved["points"]) == 1


def test_backfill_skips_modeled_frames(monkeypatch, tmp_path):
    day = date(2026, 12, 24)
    base = tmp_path / "replay"
    t_ow = _et_dt(day, 9, 35)
    t_live = _et_dt(day, 10, 5)
    book_ow = _make_book([495.0, 500.0, 505.0, 510.0], at_s=t_ow.timestamp())
    book_live = _make_book([495.0, 500.0, 505.0, 510.0], at_s=t_live.timestamp())

    monkeypatch.setattr(
        heatmap,
        "live_columns",
        lambda _t, _d: [
            _make_col(t_ow, 500.0, book_ow, kind="modeled"),
            _make_col(t_live, 504.0, book_live, kind="live"),
        ],
    )
    pts = exposure_center._backfill_from_heatmap("SPY", day, existing_points=[], base_dir=base)
    assert len(pts) == 1
    assert pts[0]["spot"] == pytest.approx(504.0)
    ow = exposure_center.compute_opening_window(pts, "top25")
    assert ow["status"] == "unavailable_late_start"


def test_endpoint_demo_mode(monkeypatch):
    monkeypatch.setenv("GEXLAB_DEMO", "1")
    client = TestClient(app, base_url="http://127.0.0.1")

    r = client.get("/api/centers/trajectory?ticker=SPY&range_pct=0.05&weight=top25")
    assert r.status_code == 200
    body = r.json()
    assert body["available"] is True
    assert body["ticker"] == "SPY"
    assert body["source"] == "demo"
    assert body["weight"] == "top25"
    assert body["opening_window"]["status"] == "frozen"
    assert body["opening_window"]["frozen"] is True
    assert "top25" in body["opening_windows"]
    assert "full" in body["opening_windows"]

    pts = body["points"]
    assert len(pts) >= 60
    ts = [p["t"] for p in pts]
    assert ts == sorted(set(ts))
    p0 = pts[0]
    for wm in ("top25", "full"):
        sub = p0[wm]
        for key in ("gex_center", "gex_upper", "gex_lower", "net_bias_g", "vex_center", "vex_upper", "vex_lower", "net_bias_v"):
            assert key in sub
        assert sub["gex_lower"] <= sub["gex_center"] <= sub["gex_upper"]
        assert sub["vex_lower"] <= sub["vex_center"] <= sub["vex_upper"]

    # Validation checks
    assert client.get("/api/centers/trajectory?ticker=BAD$$").status_code == 400
    assert client.get("/api/centers/trajectory?ticker=SPY&range_pct=0.5").status_code == 422
    assert client.get("/api/centers/trajectory?ticker=SPY&weight=invalid").status_code == 422


def test_backfill_respects_archive_gating_and_allowlist(monkeypatch, tmp_path):
    base = tmp_path / "replay"
    day = date(2026, 12, 23)
    t_live = _et_dt(day, 10, 5)
    book_live = _make_book([495.0, 500.0, 505.0, 510.0], at_s=t_live.timestamp())
    monkeypatch.setattr(heatmap, "live_columns", lambda _t, _d: [_make_col(t_live, 504.0, book_live, kind="live")])

    # Disabled archive flag
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.setenv("GEXLAB_REPLAY_ARCHIVE", "0")
    pts = exposure_center._backfill_from_heatmap("SPY", day, existing_points=[], base_dir=base)
    assert len(pts) == 1
    assert not (base / day.isoformat() / "t_SPY" / "centers.json").exists()

    # Non-allowlisted ticker
    monkeypatch.setenv("GEXLAB_REPLAY_ARCHIVE", "1")
    monkeypatch.setenv("REPLAY_TICKERS", "SPY")
    pts_aapl = exposure_center._backfill_from_heatmap("AAPL", day, existing_points=[], base_dir=base)
    assert len(pts_aapl) == 1
    assert not (base / day.isoformat() / "t_AAPL" / "centers.json").exists()

    # Allowlisted ticker persists
    pts_spy = exposure_center._backfill_from_heatmap("SPY", day, existing_points=[], base_dir=base)
    assert len(pts_spy) == 1
    assert (base / day.isoformat() / "t_SPY" / "centers.json").exists()


def test_build_trajectory_rejects_non_finite_spot(monkeypatch, tmp_path):
    from gexlab import service

    monkeypatch.setenv("GEXLAB_DEMO", "0")
    ts = datetime(2026, 12, 23, 15, 0, tzinfo=UTC)
    for bad_spot in (float("nan"), float("inf"), 0.0):
        chain = Chain(
            ticker="SPY",
            spot=Spot(price=bad_spot, ts=ts, source="schwab", basis="live"),
            as_of=ts,
            valuation_ts=ts,
            feed="schwab",
            oi_date="2026-12-22",
            oi_source="schwab",
            contracts=[],
            warnings=[],
        )
        monkeypatch.setattr(service, "cached_chain", lambda _t, _c=chain: (_c, None, False))
        monkeypatch.setattr(service, "get_calendar", lambda _dt=None: None)
        res = exposure_center.build_trajectory("SPY", base_dir=tmp_path / "replay", now_utc=ts)
        assert res["available"] is False
        assert res["source"] == "invalid_spot"
        assert res["live_spot"] is None
