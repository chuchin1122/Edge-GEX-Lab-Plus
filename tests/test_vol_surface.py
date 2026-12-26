"""Unit tests for gexlab.engine.vol_surface and gexlab.vol_archive."""
from __future__ import annotations

import math
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from gexlab.engine import bsm, vol_surface
from gexlab.models import Chain, Contract, Spot
from gexlab import vol_archive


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


def _mk_chain(contracts: list[Contract], spot: float = 100.0, val: datetime | None = None) -> Chain:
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
    )


def _find_strike_for_delta(spot: float, t_years: float, iv: float, opt_type: str, target_delta: float) -> float:
    best_k = spot
    best_err = 999.0
    for k in range(70, 131):
        d = bsm.delta(spot, float(k), t_years, 0.0, iv, opt_type, 0.0)
        err = abs(d - target_delta)
        if err < best_err:
            best_err = err
            best_k = float(k)
    return best_k


def test_term_structure_and_skew_filters_0dte(tmp_path: Path) -> None:
    val = datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    d0 = date(2026, 12, 23)  # 0DTE -> must be excluded from 25D skew
    d5 = date(2026, 12, 28)
    d30 = date(2027, 1, 22)

    t5 = 5.0 / 365.0
    t30 = 30.0 / 365.0
    p25_5 = _find_strike_for_delta(100.0, t5, 0.24, "put", -0.25)
    c25_5 = _find_strike_for_delta(100.0, t5, 0.16, "call", 0.25)
    p25_30 = _find_strike_for_delta(100.0, t30, 0.22, "put", -0.25)
    c25_30 = _find_strike_for_delta(100.0, t30, 0.17, "call", 0.25)

    contracts = [
        # 0DTE contracts (should be filtered from skew)
        _mk_contract("P0", 99.0, d0, "put", 0.45),
        _mk_contract("C0", 101.0, d0, "call", 0.30),
        # 5DTE contracts (99.5 / 100.5 bracket spot cleanly away from 25D wings)
        _mk_contract("P5A", 99.5, d5, "put", 0.20),
        _mk_contract("C5A", 100.5, d5, "call", 0.20),
        _mk_contract("P5S", p25_5, d5, "put", 0.24),
        _mk_contract("C5S", c25_5, d5, "call", 0.16),
        # 30DTE contracts
        _mk_contract("P30A", 99.5, d30, "put", 0.18),
        _mk_contract("C30A", 100.5, d30, "call", 0.18),
        _mk_contract("P30S", p25_30, d30, "put", 0.22),
        _mk_contract("C30S", c25_30, d30, "call", 0.17),
    ]
    chain = _mk_chain(contracts, spot=100.0, val=val)

    term = vol_surface.compute_term_structure(chain, cal=None)
    assert [p["expiry"] for p in term] == [d5.isoformat(), d30.isoformat()]
    assert term[0]["atm_iv_pct"] == 20.0
    assert term[1]["atm_iv_pct"] == 18.0

    skew = vol_surface.compute_skew_25d(chain, cal=None)
    assert d0.isoformat() not in [s["expiry"] for s in skew]
    assert len(skew) == 2
    assert skew[0]["skew_pts"] > 0  # Put IV richer than Call IV
    assert skew[0]["pc_ratio"] > 1.0


def test_rv20_and_vrp_calculation(tmp_path: Path) -> None:
    # Build 25 daily closes with alternating +-1% daily moves
    closes = [100.0]
    for i in range(24):
        closes.append(closes[-1] * (1.01 if i % 2 == 0 else 0.99))
    rv = vol_surface.compute_rv20_from_closes(closes)
    assert rv is not None
    assert 14.0 < rv < 19.0
    assert vol_surface.compute_rv20_from_closes(closes[:10]) is None

    val = datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    d30 = date(2027, 1, 22)
    chain = _mk_chain(
        [
            _mk_contract("P30A", 99.0, d30, "put", 0.20),
            _mk_contract("C30A", 101.0, d30, "call", 0.20),
        ],
        spot=100.0,
        val=val,
    )
    db = tmp_path / "vol_history.db"
    res = vol_surface.analyze_vol_surface(
        chain,
        cal=None,
        rv20_info={"available": True, "rv20_pct": 15.0, "source": "test", "as_of": "2026-12-22"},
        db_path=db,
        archive=True,
    )
    assert res["summary"]["atm_iv_pct"] == 20.0
    assert res["summary"]["rv20_pct"] == 15.0
    assert res["summary"]["vrp_pts"] == 5.0
    assert res["iv_rank"]["available"] is False
    assert res["iv_rank"]["label"] == "Insufficient history (1/252d)"


def test_vol_archive_insufficient_then_rank(tmp_path: Path) -> None:
    db = tmp_path / "vol_history.db"
    base = date(2026, 11, 1)

    for i in range(10):
        assert vol_archive.record_daily("SPX", base + timedelta(days=i), 15.0 + i * 0.2, db_path=db)
    low = vol_archive.iv_rank_stats("SPX", 16.0, db_path=db)
    assert low["available"] is False
    assert low["label"] == "Insufficient history (10/252d)"

    # Add 15 more days (total 25 >= 20 min_samples) spanning 15.0 .. 25.0
    for i in range(10, 25):
        iv = 15.0 + (i / 24.0) * 10.0
        vol_archive.record_daily("SPX", base + timedelta(days=i), iv, db_path=db)
    # Upsert last day explicitly to 25.0
    vol_archive.record_daily("SPX", base + timedelta(days=24), 25.0, db_path=db)

    stats = vol_archive.iv_rank_stats("SPX", 20.0, db_path=db)
    assert stats["available"] is True
    assert stats["samples"] == 25
    assert math.isclose(stats["iv_rank"], 50.0, abs_tol=0.5)
    assert stats["iv_percentile"] is not None


def test_analyze_vol_surface_rejects_eth_and_closed_rth(tmp_path: Path) -> None:
    val = datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    d30 = date(2027, 1, 22)
    contracts = [
        _mk_contract("P30A", 99.0, d30, "put", 0.20),
        _mk_contract("C30A", 101.0, d30, "call", 0.20),
    ]
    rv_info = {"available": True, "rv20_pct": 15.0, "source": "test", "as_of": "2026-12-22"}

    class _Cal:
        def __init__(self, is_open: bool):
            self.is_open = is_open
            self.sessions = {}
            self.covered = None

        def market_open(self, _dt):
            return self.is_open

        def is_trading_day(self, _d):
            return True

        def is_session(self, _d):
            return True

        def close_dt(self, d):
            return datetime(d.year, d.month, d.day, 21, 0, tzinfo=timezone.utc)

        def open_dt(self, d):
            return datetime(d.year, d.month, d.day, 14, 30, tzinfo=timezone.utc)

        def latest_session_on_or_before(self, d):
            return d

        def close_time(self, _d):
            return datetime(2026, 12, 23, 16, 0).time()

    db = tmp_path / "vol_history.db"
    eth_chain = _mk_chain(contracts, spot=100.0, val=val)
    eth_chain.session_mode = "eth_es_implied"
    vol_surface.analyze_vol_surface(eth_chain, cal=_Cal(True), rv20_info=rv_info, db_path=db, archive=True)
    assert vol_archive.iv_rank_stats("SPX", 20.0, db_path=db)["samples"] == 0

    rth_chain = _mk_chain(contracts, spot=100.0, val=val)
    vol_surface.analyze_vol_surface(rth_chain, cal=_Cal(False), rv20_info=rv_info, db_path=db, archive=True)
    assert vol_archive.iv_rank_stats("SPX", 20.0, db_path=db)["samples"] == 0

    vol_surface.analyze_vol_surface(rth_chain, cal=_Cal(True), rv20_info=rv_info, db_path=db, archive=True)
    assert vol_archive.iv_rank_stats("SPX", 20.0, db_path=db)["samples"] == 1


def test_vol_api_gates_archive_and_error_payload_contract(monkeypatch) -> None:
    from types import SimpleNamespace
    from fastapi.testclient import TestClient
    from gexlab import api, service, vol_api
    from gexlab.sources.base import SourceError

    val = datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    d30 = date(2027, 1, 22)
    contracts = [
        _mk_contract("P30A", 99.0, d30, "put", 0.20),
        _mk_contract("C30A", 101.0, d30, "call", 0.20),
    ]
    archive_calls: list[bool] = []

    def _fake_analyze(_chain, _cal, *, archive=True, **_kw):
        archive_calls.append(archive)
        return {"available": True, "ticker": "SPX"}

    class _Cal:
        def __init__(self, is_open: bool):
            self.is_open = is_open

        def market_open(self, _dt):
            return self.is_open

    monkeypatch.setattr(vol_api, "utc_now", lambda: val)
    monkeypatch.setattr(vol_surface, "analyze_vol_surface", _fake_analyze)
    client = TestClient(api.app, base_url="http://127.0.0.1")

    for stale, session_mode, is_open, expected in [
        (True, None, True, False),
        (False, "eth_es_implied", True, False),
        (False, None, False, False),
        (False, None, True, True),
    ]:
        ch = _mk_chain(contracts, spot=100.0, val=val)
        ch.session_mode = session_mode
        monkeypatch.setattr(service, "cached_chain", lambda _t, _c=ch, _s=stale: (_c, SimpleNamespace(fetched=0.0), _s))
        monkeypatch.setattr(service, "get_calendar", lambda _dt=None, _o=is_open: _Cal(_o))
        archive_calls.clear()
        r = client.get("/api/vol/surface?ticker=SPX")
        assert r.status_code == 200
        assert r.json()["stale"] is stale
        assert archive_calls == [expected]

    def _raise_src(_t):
        raise SourceError("upstream down", status=502)

    def _raise_boom(_t):
        raise RuntimeError("boom")

    for fn, reason in [(_raise_src, "source_error"), (_raise_boom, "analysis_error")]:
        monkeypatch.setattr(service, "cached_chain", fn)
        r = client.get("/api/vol/surface?ticker=SPX")
        assert r.status_code == 200
        body = r.json()
        assert body["available"] is False
        assert body["ticker"] == "SPX"
        assert body["reason"] == reason
        for key in ("summary", "term_structure", "skew_25d", "rv", "iv_rank", "warnings"):
            assert key in body


def test_rv20_disk_cache_concurrent_atomic_write(monkeypatch, tmp_path: Path) -> None:
    import json
    import threading
    import time

    cache_file = tmp_path / "rv20_cache.json"
    monkeypatch.setattr(vol_surface, "_RV_CACHE_FILE", cache_file)
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    with vol_surface._RV_LOCK:
        vol_surface._RV_MEM.clear()

    atomic_calls: list[Path] = []
    real_atomic = vol_surface.atomic_write_bytes

    def _spy_atomic(dest: Path | str, data: bytes) -> None:
        atomic_calls.append(Path(dest))
        time.sleep(0.02)
        real_atomic(dest, data)

    closes = [100.0 * (1.01 if i % 2 == 0 else 0.99) for i in range(25)]
    monkeypatch.setattr(vol_surface, "atomic_write_bytes", _spy_atomic)
    monkeypatch.setattr(vol_surface, "_fetch_daily_closes_default", lambda sym, d: (closes, f"mock:{sym}"))

    day = date(2026, 12, 22)
    t1 = threading.Thread(target=vol_surface.get_rv20, args=("SPX", day), kwargs={"clock": lambda: 1000.0})
    t2 = threading.Thread(target=vol_surface.get_rv20, args=("SPY", day), kwargs={"clock": lambda: 1000.0})
    t1.start()
    t2.start()
    t1.join()
    t2.join()

    assert len(atomic_calls) == 2
    saved = json.loads(cache_file.read_text(encoding="utf-8"))
    assert "SPX:2026-12-22" in saved
    assert "SPY:2026-12-22" in saved


def test_rv20_disk_cache_ignores_non_dict_and_bad_ts(monkeypatch, tmp_path: Path) -> None:
    import json

    cache_file = tmp_path / "rv20_cache.json"
    monkeypatch.setattr(vol_surface, "_RV_CACHE_FILE", cache_file)
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    closes = [100.0 * (1.01 if i % 2 == 0 else 0.99) for i in range(25)]
    monkeypatch.setattr(vol_surface, "_fetch_daily_closes_default", lambda sym, d: (closes, "mock"))
    day = date(2026, 12, 22)

    for payload in ("[]", "null", json.dumps({"SPX:2026-12-22": {"_ts": None, "rv20_pct": 99.0}}), json.dumps({"SPX:2026-12-22": {"_ts": True, "rv20_pct": 99.0}})):
        with vol_surface._RV_LOCK:
            vol_surface._RV_MEM.clear()
        cache_file.write_text(payload, encoding="utf-8")
        res = vol_surface.get_rv20("SPX", day, clock=lambda: 1000.0)
        assert res["available"] is True
        assert res["source"] == "mock"
        assert res["rv20_pct"] != 99.0


def test_vol_archive_wal_readonly_and_finite_guards(tmp_path: Path) -> None:
    import sqlite3

    db = tmp_path / "vol_history.db"
    # Non-finite and boolean values must be rejected before DB creation.
    assert vol_archive.record_daily("SPX", date(2026, 12, 1), float("nan"), db_path=db) is False
    assert vol_archive.record_daily("SPX", date(2026, 12, 1), float("inf"), db_path=db) is False
    assert vol_archive.record_daily("SPX", date(2026, 12, 1), float("-inf"), db_path=db) is False
    assert vol_archive.record_daily("SPX", date(2026, 12, 1), True, db_path=db) is False
    assert not db.exists()

    # Empty DB file without vol_daily table: read-only iv_rank_stats must not run DDL.
    sqlite3.connect(str(db)).close()
    empty_stats = vol_archive.iv_rank_stats("SPX", 20.0, db_path=db, min_samples=1)
    assert empty_stats["available"] is False
    assert empty_stats["samples"] == 0
    conn_check = sqlite3.connect(str(db))
    try:
        tables = conn_check.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        assert tables == []
    finally:
        conn_check.close()

    # Seed valid rows and confirm WAL mode.
    for i in range(5):
        assert vol_archive.record_daily(
            "SPX",
            date(2026, 12, 1) + timedelta(days=i),
            15.0 + i,
            spot=float("nan"),
            rv20=float("inf"),
            db_path=db,
        ) is True
    conn_wal = sqlite3.connect(str(db))
    try:
        mode = conn_wal.execute("PRAGMA journal_mode").fetchone()[0]
        assert str(mode).lower() == "wal"
        row = conn_wal.execute("SELECT spot, rv20 FROM vol_daily LIMIT 1").fetchone()
        assert row == (None, None)
    finally:
        conn_wal.close()

    # NaN / Inf current_iv must never clamp to 100.0.
    for bad_iv in (float("nan"), float("inf"), float("-inf"), 0.0, -5.0):
        st = vol_archive.iv_rank_stats("SPX", bad_iv, db_path=db, min_samples=3)
        assert st["available"] is False
        assert st["iv_rank"] is None
    good = vol_archive.iv_rank_stats("SPX", 17.0, db_path=db, min_samples=3)
    assert good["available"] is True
    assert good["iv_rank"] == 50.0


def _mk_varswap_chain(
    spot: float,
    expiry: date,
    strikes: list[float],
    iv_fn,
    *,
    val: datetime | None = None,
    bid_override: dict[tuple[str, float], tuple[float, float]] | None = None,
) -> Chain:
    ts = val or datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    dte = (expiry - ts.date()).days
    t_years = max(dte / 365.0, 1e-6)
    contracts: list[Contract] = []
    for k in strikes:
        iv = float(iv_fn(k))
        for opt_type in ("put", "call"):
            px = bsm.option_price(spot, k, t_years, 0.0, iv, opt_type, 0.0)
            half_sp = max(0.01, px * 0.01)
            bid = max(0.01, px - half_sp) if px > 0.01 else 0.0
            ask = max(bid + 0.01, px + half_sp)
            if bid_override and (opt_type, k) in bid_override:
                bid, ask = bid_override[(opt_type, k)]
            c = _mk_contract(f"{opt_type[0].upper()}{int(k)}", k, expiry, opt_type, iv)
            c.bid = bid
            c.ask = ask
            contracts.append(c)
    return _mk_chain(contracts, spot=spot, val=ts)


def test_varswap_flat_iv_matches_atm():
    val = datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    exp = date(2026, 12, 30)  # 7 DTE
    strikes = [float(k) for k in range(80, 121, 1)]
    chain = _mk_varswap_chain(100.0, exp, strikes, lambda _k: 0.20, val=val)
    ref_pt = {"expiry": exp.isoformat(), "settlement": "PM", "dte_days": 7.0, "atm_iv_pct": 20.0}

    vs = vol_surface.compute_varswap_iv(chain, cal=None, ref_pt=ref_pt)
    assert vs["available"] is True
    assert vs["r_assumed"] == 0.0
    assert vs["put_wing_count"] >= 4
    assert vs["call_wing_count"] >= 4
    assert abs(vs["skew_prem_pts"]) < 1.5
    assert vs["varswap_iv_pct"] == vs["atm_iv_pct"] + vs["skew_prem_pts"] or abs(vs["varswap_iv_pct"] - (vs["atm_iv_pct"] + vs["skew_prem_pts"])) < 0.02


def test_varswap_negative_skew_raises_skew_premium():
    val = datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    exp = date(2026, 12, 30)  # 7 DTE
    strikes = [float(k) for k in range(80, 121, 1)]

    def _skew_iv(k: float) -> float:
        m = (k - 100.0) / 100.0
        # Steeper downside put wing IV, mildly declining upside call wing.
        return max(0.14, 0.20 - 0.9 * m + (1.5 * m * m if m < 0 else 0.0))

    chain = _mk_varswap_chain(100.0, exp, strikes, _skew_iv, val=val)
    ref_pt = {"expiry": exp.isoformat(), "settlement": "PM", "dte_days": 7.0, "atm_iv_pct": 20.0}

    vs = vol_surface.compute_varswap_iv(chain, cal=None, ref_pt=ref_pt)
    assert vs["available"] is True
    assert vs["varswap_iv_pct"] > vs["atm_iv_pct"]
    assert vs["skew_prem_pts"] > 0.5


def test_varswap_double_zero_bid_truncation_and_min_wings():
    val = datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    exp = date(2026, 12, 30)
    strikes = [float(k) for k in range(85, 116, 1)]

    # Force two consecutive zero-bid puts at 98 and 97 -> only 2 puts (99) before cut (< 4 wings).
    overrides = {
        ("put", 98.0): (0.0, 0.05),
        ("put", 97.0): (0.0, 0.05),
    }
    # Use higher IV so strikes 99..88 all carry positive theoretical bids unless overridden.
    chain = _mk_varswap_chain(100.0, exp, strikes, lambda _k: 0.35, val=val, bid_override=overrides)
    ref_pt = {"expiry": exp.isoformat(), "settlement": "PM", "dte_days": 7.0, "atm_iv_pct": 35.0}

    vs = vol_surface.compute_varswap_iv(chain, cal=None, ref_pt=ref_pt)
    assert vs["available"] is False
    assert vs["reason"] == "insufficient_wings"
    assert vs["put_wing_count"] < 4

    # Single zero-bid put does NOT stop scan; two consecutive stops cleanly further out.
    overrides_ok = {
        ("put", 94.0): (0.0, 0.05),  # single gap allowed
        ("put", 91.0): (0.0, 0.05),
        ("put", 90.0): (0.0, 0.05),  # double zero truncates here
    }
    chain_ok = _mk_varswap_chain(100.0, exp, strikes, lambda _k: 0.35, val=val, bid_override=overrides_ok)
    vs_ok = vol_surface.compute_varswap_iv(chain_ok, cal=None, ref_pt=ref_pt)
    assert vs_ok["available"] is True
    assert vs_ok["put_wing_count"] == 7  # 99,98,97,96,95,93,92


def test_varswap_edge_guardrails():
    val = datetime(2026, 12, 23, 15, 0, tzinfo=timezone.utc)
    # 0DTE and 1DTE rejected (< 2.0 days).
    for dte in (0, 1):
        exp = val.date() + timedelta(days=dte)
        ch = _mk_varswap_chain(100.0, exp, [float(k) for k in range(90, 111)], lambda _k: 0.20, val=val)
        ref = {"expiry": exp.isoformat(), "settlement": "PM", "dte_days": float(dte), "atm_iv_pct": 20.0}
        res = vol_surface.compute_varswap_iv(ch, cal=None, ref_pt=ref)
        assert res["available"] is False
        assert res["reason"] == "dte_too_short"

    # Empty chain.
    exp7 = date(2026, 12, 30)
    ref7 = {"expiry": exp7.isoformat(), "settlement": "PM", "dte_days": 7.0, "atm_iv_pct": 20.0}
    res_empty = vol_surface.compute_varswap_iv(_mk_chain([], spot=100.0, val=val), cal=None, ref_pt=ref7)
    assert res_empty["available"] is False
    assert res_empty["reason"] == "no_quotes"

    # Non-finite quotes ignored gracefully.
    bad_ch = _mk_varswap_chain(100.0, exp7, [float(k) for k in range(90, 111)], lambda _k: 0.20, val=val)
    for c in bad_ch.contracts:
        c.bid = float("nan")
        c.ask = float("inf")
    res_bad = vol_surface.compute_varswap_iv(bad_ch, cal=None, ref_pt=ref7)
    assert res_bad["available"] is False
    assert res_bad["reason"] == "no_quotes"
