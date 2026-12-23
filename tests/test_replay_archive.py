"""Unit tests for gexlab.replay_archive sidecar .npz archiver."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timezone
from pathlib import Path
from unittest.mock import patch

import numpy as np

from gexlab import config, replay_archive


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


def _make_col(ts: datetime | None = None) -> _DummyCol:
    t = ts or datetime(2026, 12, 23, 14, 35, tzinfo=timezone.utc)
    book = _DummyBook(
        K=np.array([5800.0, 5810.0], dtype=np.float64),
        iv=np.array([0.15, 0.14], dtype=np.float64),
        sign=np.array([1.0, -1.0], dtype=np.float64),
        oi=np.array([10000.0, 20000.0], dtype=np.float64),
        vol=np.array([500.0, 800.0], dtype=np.float64),
        settle_s=np.array([t.timestamp() + 3600.0, t.timestamp() + 3600.0], dtype=np.float64),
        exp=np.array([0, 0], dtype=np.int32),
        expiries=["2026-12-23"],
    )
    return _DummyCol(t=t, spot=5805.5, at_s=t.timestamp(), book=book)


def test_archive_column_writes_valid_npz(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("GEXLAB_DEMO", raising=False)
    monkeypatch.delenv("GEXLAB_REPLAY_ARCHIVE", raising=False)
    monkeypatch.delenv("REPLAY_TICKERS", raising=False)
    replay_archive.reset_prune_cache()

    col = _make_col()
    day = date(2026, 12, 23)
    ok = replay_archive.archive_column("SPX", day, col, base_dir=tmp_path, max_days=30)
    assert ok is True

    out = tmp_path / "2026-12-23" / "t_SPX" / "1435.npz"
    assert out.exists()
    with np.load(out, allow_pickle=False) as z:
        assert int(z["v"]) == 1
        assert float(z["spot"]) == 5805.5
        assert [str(e) for e in z["expiries"]] == ["2026-12-23"]
        assert np.allclose(z["K"], col.book.K)
        assert np.allclose(z["oi"], col.book.oi)


def test_archive_column_skips_demo_and_unlisted_ticker(tmp_path: Path, monkeypatch) -> None:
    replay_archive.reset_prune_cache()
    col = _make_col()
    day = date(2026, 12, 23)

    monkeypatch.setenv("GEXLAB_DEMO", "1")
    assert replay_archive.archive_column("SPX", day, col, base_dir=tmp_path) is False
    assert list(tmp_path.rglob("*.npz")) == []

    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.setenv("REPLAY_TICKERS", "SPX,SPY")
    assert replay_archive.archive_column("AAPL", day, col, base_dir=tmp_path) is False
    assert replay_archive.archive_column("SPY", day, col, base_dir=tmp_path) is True


def test_archive_column_swallows_errors_and_warns(tmp_path: Path, monkeypatch, caplog) -> None:
    monkeypatch.setenv("GEXLAB_DEMO", "0")
    monkeypatch.delenv("REPLAY_TICKERS", raising=False)
    replay_archive.reset_prune_cache()

    col = _make_col()
    day = date(2026, 12, 23)
    with patch.object(replay_archive, "_atomic_write_bytes", side_effect=OSError("disk full")):
        with caplog.at_level("WARNING", logger="gexlab.replay_archive"):
            ok = replay_archive.archive_column("SPX", day, col, base_dir=tmp_path)
    assert ok is False
    assert "disk full" in caplog.text


def test_prune_keeps_only_newest_max_days(tmp_path: Path) -> None:
    replay_archive.reset_prune_cache()
    days = [f"2026-11-{d:02d}" for d in range(1, 36)]  # 35 session folders
    for d in days:
        (tmp_path / d / "t_SPX").mkdir(parents=True)
    # Non-date directory must never be touched
    keep_other = tmp_path / "notes"
    keep_other.mkdir()

    removed = replay_archive.prune(base_dir=tmp_path, day=date(2026, 11, 30), max_days=30)
    assert len(removed) == 5
    remaining = sorted(p.name for p in tmp_path.iterdir() if p.is_dir())
    assert remaining == days[5:] + ["notes"]
    assert keep_other.exists()
