"""Unit tests for gexlab.replay_archive EOD single-frame snapshot and 60m rolling ring."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import numpy as np

from gexlab import replay_archive

UTC = timezone.utc


@dataclass
class _DummyBook:
    K: np.ndarray
    iv: np.ndarray
    sign: np.ndarray
    oi: np.ndarray
    vol: np.ndarray
    settle_s: np.ndarray
    exp: np.ndarray
    expiries: list[str]


@dataclass
class _DummyCol:
    t: datetime
    spot: float
    at_s: float
    book: _DummyBook
    kind: str = "live"
    session_mode: str | None = None


def _make_col(
    ts: datetime | None = None,
    *,
    spot: float = 5805.5,
    kind: str = "live",
    session_mode: str | None = None,
) -> _DummyCol:
    t = ts or datetime(2026, 12, 23, 15, 35, tzinfo=UTC)  # 10:35 ET (EST)
    book = _DummyBook(
        K=np.array([5800.0, 5810.0], dtype=np.float32),
        iv=np.array([0.15, 0.14], dtype=np.float32),
        sign=np.array([1, -1], dtype=np.int8),
        oi=np.array([10000.0, 20000.0], dtype=np.float32),
        vol=np.array([500.0, 800.0], dtype=np.float32),
        settle_s=np.array([t.timestamp() + 3600.0, t.timestamp() + 3600.0], dtype=np.float64),
        exp=np.array([0, 0], dtype=np.int16),
        expiries=["2026-12-23"],
    )
    return _DummyCol(t=t, spot=spot, at_s=t.timestamp(), book=book, kind=kind, session_mode=session_mode)


def test_archive_column_writes_single_eod_and_overwrites_atomically(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("GEXLAB_DEMO", raising=False)
    monkeypatch.delenv("GEXLAB_REPLAY_ARCHIVE", raising=False)
    monkeypatch.delenv("REPLAY_TICKERS", raising=False)
    replay_archive.reset_prune_cache()
    replay_archive.reset_ring_cache()

    day = date(2026, 12, 23)
    c1 = _make_col(datetime(2026, 12, 23, 15, 30, tzinfo=UTC), spot=5800.0)  # 10:30 ET
    c2 = _make_col(datetime(2026, 12, 23, 20, 49, tzinfo=UTC), spot=5812.0)  # 15:49 ET -> not final
    c3 = _make_col(datetime(2026, 12, 23, 20, 50, tzinfo=UTC), spot=5815.5)  # 15:50 ET -> final close

    assert replay_archive.archive_column("SPX", day, c1, base_dir=tmp_path, max_days=30) is True
    assert replay_archive.archive_column("SPX", day, c2, base_dir=tmp_path, max_days=30) is True

    # Only eod.npz exists (never <HHMM>.npz)
    files = sorted(p.name for p in (tmp_path / "2026-12-23" / "t_SPX").iterdir())
    assert files == ["eod.npz"]

    eod_mid = replay_archive.load_latest_eod("SPX", base_dir=tmp_path)
    assert eod_mid is not None
    assert eod_mid["day"] == day
    assert eod_mid["spot"] == 5812.0
    assert eod_mid["t_et_min"] == 949
    assert eod_mid["is_final_close"] is False

    # Final close (>= 15:50 ET) sets is_final_close = True and overwrites same file
    assert replay_archive.archive_column("SPX", day, c3, base_dir=tmp_path, max_days=30) is True
    files_after = sorted(p.name for p in (tmp_path / "2026-12-23" / "t_SPX").iterdir())
    assert files_after == ["eod.npz"]

    eod_final = replay_archive.load_latest_eod("SPX", base_dir=tmp_path)
    assert eod_final is not None
    assert eod_final["spot"] == 5815.5
    assert eod_final["t_et_min"] == 950
    assert eod_final["is_final_close"] is True
    assert np.allclose(eod_final["book"].K, c3.book.K)
    assert np.allclose(eod_final["book"].oi, c3.book.oi)


def test_archive_column_filters_demo_ticker_kind_and_eth(tmp_path: Path, monkeypatch) -> None:
    replay_archive.reset_prune_cache()
    replay_archive.reset_ring_cache()
    day = date(2026, 12, 23)
    col = _make_col()

    monkeypatch.setenv("GEXLAB_DEMO", "1")
    assert replay_archive.archive_column("SPX", day, col, base_dir=tmp_path) is False
    assert list(tmp_path.rglob("*.npz")) == []

    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.setenv("REPLAY_TICKERS", "SPX,SPY")
    assert replay_archive.archive_column("AAPL", day, col, base_dir=tmp_path) is False
    assert replay_archive.archive_column("SPY", day, _make_col(kind="held"), base_dir=tmp_path) is False
    assert replay_archive.archive_column("SPY", day, _make_col(kind="modeled"), base_dir=tmp_path) is False
    assert replay_archive.archive_column("SPY", day, _make_col(session_mode="eth_es_implied"), base_dir=tmp_path) is False
    assert list(tmp_path.rglob("*.npz")) == []
    assert replay_archive.get_live_ring("SPY", day) == []

    assert replay_archive.archive_column("SPY", day, col, base_dir=tmp_path) is True
    assert len(replay_archive.get_live_ring("SPY", day)) == 1


def test_rolling_ring_isolation_dedup_and_65m_trim(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.delenv("REPLAY_TICKERS", raising=False)
    replay_archive.reset_prune_cache()
    replay_archive.reset_ring_cache()

    day1 = date(2026, 12, 22)
    day2 = date(2026, 12, 23)
    t0 = datetime(2026, 12, 23, 15, 0, tzinfo=UTC)

    # Frame on day1 and another ticker must stay isolated
    replay_archive.archive_column("SPY", day1, _make_col(t0 - timedelta(days=1), spot=580.0), base_dir=tmp_path)
    replay_archive.archive_column("QQQ", day2, _make_col(t0, spot=510.0), base_dir=tmp_path)

    # Populate 80 minutes on SPY day2 + duplicate update on t0+70m
    for m in range(0, 81, 10):
        replay_archive.archive_column("SPY", day2, _make_col(t0 + timedelta(minutes=m), spot=580.0 + m), base_dir=tmp_path)
    replay_archive.archive_column("SPY", day2, _make_col(t0 + timedelta(minutes=70), spot=999.0), base_dir=tmp_path)

    ring_spy_d2 = replay_archive.get_live_ring("SPY", day2)
    ring_spy_d1 = replay_archive.get_live_ring("SPY", day1)
    ring_qqq_d2 = replay_archive.get_live_ring("QQQ", day2)

    assert len(ring_spy_d1) == 1
    assert len(ring_qqq_d2) == 1

    # Retention window is 65m from t0+80m => cutoff is t0+15m => keeps 20,30,40,50,60,70,80
    spots = [c.spot for c in ring_spy_d2]
    assert spots == [600.0, 610.0, 620.0, 630.0, 640.0, 999.0, 660.0]


def test_load_latest_eod_day_bounds_and_skips_legacy_hhmm(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.delenv("REPLAY_TICKERS", raising=False)
    replay_archive.reset_prune_cache()
    replay_archive.reset_ring_cache()

    d1 = date(2026, 12, 21)
    d2 = date(2026, 12, 22)
    d3 = date(2026, 12, 23)

    replay_archive.archive_column("SPX", d1, _make_col(datetime(2026, 12, 21, 20, 55, tzinfo=UTC), spot=5700.0), base_dir=tmp_path)
    replay_archive.archive_column("SPX", d2, _make_col(datetime(2026, 12, 22, 20, 55, tzinfo=UTC), spot=5750.0), base_dir=tmp_path)

    # Newer folder containing only legacy HHMM.npz must be skipped cleanly
    legacy_dir = tmp_path / d3.isoformat() / "t_SPX"
    legacy_dir.mkdir(parents=True)
    (legacy_dir / "1600.npz").write_bytes(b"legacy")

    assert replay_archive.load_latest_eod("SPX", before_day=d3, allow_same_day=True, base_dir=tmp_path)["day"] == d2
    assert replay_archive.load_latest_eod("SPX", before_day=d2, allow_same_day=False, base_dir=tmp_path)["day"] == d1
    assert replay_archive.load_latest_eod("SPX", before_day=d1, allow_same_day=False, base_dir=tmp_path) is None
    assert replay_archive.load_latest_eod("NDX", base_dir=tmp_path) is None


def test_archive_column_swallows_errors_and_warns(tmp_path: Path, monkeypatch, caplog) -> None:
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.delenv("REPLAY_TICKERS", raising=False)
    replay_archive.reset_prune_cache()
    replay_archive.reset_ring_cache()

    col = _make_col()
    day = date(2026, 12, 23)
    recorded: list[tuple[str, date]] = []
    with (
        patch.object(replay_archive, "atomic_write_bytes", side_effect=OSError("disk full")),
        patch("gexlab.exposure_center.record_column", side_effect=lambda s, d, c, base_dir=None: recorded.append((s, d)) or True),
    ):
        with caplog.at_level("WARNING", logger="gexlab.replay_archive"):
            ok = replay_archive.archive_column("SPX", day, col, base_dir=tmp_path)
    assert ok is False
    assert "disk full" in caplog.text
    assert recorded == [("SPX", day)]


def test_prune_keeps_only_newest_max_days(tmp_path: Path) -> None:
    replay_archive.reset_prune_cache()
    days = [f"2026-11-{d:02d}" for d in range(1, 36)]  # 35 session folders
    for d in days:
        (tmp_path / d / "t_SPX").mkdir(parents=True)
    keep_other = tmp_path / "notes"
    keep_other.mkdir()

    removed = replay_archive.prune(base_dir=tmp_path, day=date(2026, 11, 30), max_days=30)
    assert len(removed) == 5
    remaining = sorted(p.name for p in tmp_path.iterdir() if p.is_dir())
    assert remaining == days[5:] + ["notes"]
    assert keep_other.exists()


def test_archive_column_monotonic_early_close_and_non_finite(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.setenv("REPLAY_TICKERS", "SPX")
    replay_archive.reset_prune_cache()
    replay_archive.reset_ring_cache()
    day = date(2026, 12, 24)

    # Reject non-finite spot or at_s.
    bad_spot = _make_col(datetime(2026, 12, 24, 17, 50, tzinfo=UTC), spot=float("nan"))
    assert replay_archive.archive_column("SPX", day, bad_spot, base_dir=tmp_path) is False
    bad_inf = _make_col(datetime(2026, 12, 24, 17, 50, tzinfo=UTC), spot=float("inf"))
    assert replay_archive.archive_column("SPX", day, bad_inf, base_dir=tmp_path) is False
    assert replay_archive.load_latest_eod("SPX", base_dir=tmp_path) is None

    # Early close (13:00 ET = 780): 12:50 ET (770) marks is_final_close=True.
    newer = _make_col(datetime(2026, 12, 24, 17, 50, tzinfo=UTC), spot=5900.0)
    older = _make_col(datetime(2026, 12, 24, 17, 40, tzinfo=UTC), spot=5880.0)
    assert replay_archive.archive_column("SPX", day, newer, base_dir=tmp_path, close_et_min=780) is True
    assert replay_archive.archive_column("SPX", day, older, base_dir=tmp_path, close_et_min=780) is True

    loaded = replay_archive.load_latest_eod("SPX", base_dir=tmp_path)
    assert loaded is not None
    assert loaded["spot"] == 5900.0
    assert loaded["is_final_close"] is True

    # Corrupted eod.npz with NaN/Inf spot or at_s must be skipped by load_latest_eod.
    target = tmp_path / day.isoformat() / "t_SPX" / "eod.npz"
    np.savez_compressed(
        target,
        v=2,
        day=day.isoformat(),
        t=newer.t.timestamp(),
        t_et_min=770,
        spot=float("inf"),
        at_s=newer.at_s,
        is_final_close=True,
        expiries=np.array(newer.book.expiries, dtype="U10"),
        K=newer.book.K,
        iv=newer.book.iv,
        sign=newer.book.sign,
        oi=newer.book.oi,
        vol=newer.book.vol,
        settle_s=newer.book.settle_s,
        exp=newer.book.exp,
    )
    assert replay_archive.load_latest_eod("SPX", base_dir=tmp_path) is None


def test_prune_retries_after_oserror(tmp_path: Path) -> None:
    replay_archive.reset_prune_cache()
    days = ["2026-11-01", "2026-11-02", "2026-11-03"]
    for d in days:
        (tmp_path / d / "t_SPX").mkdir(parents=True)

    day = date(2026, 11, 3)
    with patch.object(replay_archive.shutil, "rmtree", side_effect=OSError("locked")):
        removed_fail = replay_archive.prune(base_dir=tmp_path, day=day, max_days=2)
    assert removed_fail == []
    assert (tmp_path / "2026-11-01").exists()

    removed_ok = replay_archive.prune(base_dir=tmp_path, day=day, max_days=2)
    assert len(removed_ok) == 1
    assert not (tmp_path / "2026-11-01").exists()
