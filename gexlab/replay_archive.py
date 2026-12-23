"""Sidecar daily .npz snapshot archiver for Replay Lab.

Copies live heatmap columns into ``data/replay/<YYYY-MM-DD>/t_<TICKER>/<HHMM>.npz``
without touching ``heatmap._prune()`` or the core GEX pipeline.
All errors are caught and logged as warnings so live map refreshes are never affected.
"""
from __future__ import annotations

import io
import logging
import os
import re
import shutil
import tempfile
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np

from gexlab import config

log = logging.getLogger(__name__)

_FILE_V = 1
_ARRAYS = ("K", "iv", "sign", "oi", "vol", "settle_s", "exp")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_PRUNED: set[tuple[str, str, int]] = set()

REPLAY_DIR: Path = config.ROOT / "data" / "replay"


def enabled() -> bool:
    return os.getenv("GEXLAB_REPLAY_ARCHIVE", "1").strip().lower() not in ("0", "false", "no", "off")


def keep_days() -> int:
    raw = os.getenv("REPLAY_KEEP_DAYS", "30").strip()
    try:
        return max(0, int(raw))
    except ValueError:
        return 30


def allowed_tickers() -> set[str] | None:
    """Return uppercased ticker filter set, or None to archive all tickers."""
    raw = os.getenv("REPLAY_TICKERS", "").strip().upper()
    if not raw:
        return {t.upper() for t in config.PINNED_TICKERS}
    if raw in ("*", "ALL"):
        return None
    return {t.strip() for t in raw.split(",") if t.strip()}


def _safe_ticker(ticker: str) -> str:
    return "t_" + re.sub(r"[^A-Z0-9]", "_", ticker.upper())


def _target_path(base_dir: Path, ticker: str, day: date, col_t: Any) -> Path:
    return base_dir / day.isoformat() / _safe_ticker(ticker) / f"{col_t:%H%M}.npz"


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".replay_", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def prune(base_dir: Path | None = None, day: date | None = None, max_days: int | None = None) -> list[Path]:
    """Keep only the newest ``max_days`` ``YYYY-MM-DD`` session folders under ``base_dir``.

    Returns the list of removed directory paths. If ``max_days <= 0``, pruning is skipped.
    """
    root = REPLAY_DIR if base_dir is None else base_dir
    limit = keep_days() if max_days is None else max_days
    if limit <= 0 or not root.exists():
        return []
    key = (str(root), day.isoformat() if day is not None else "", limit)
    if day is not None and key in _PRUNED:
        return []
    if day is not None:
        _PRUNED.add(key)
    date_dirs = sorted(
        (p for p in root.iterdir() if p.is_dir() and _DATE_RE.fullmatch(p.name)),
        key=lambda p: p.name,
    )
    overflow = len(date_dirs) - limit
    if overflow <= 0:
        return []
    removed: list[Path] = []
    for old_dir in date_dirs[:overflow]:
        try:
            shutil.rmtree(old_dir)
            removed.append(old_dir)
        except OSError as exc:
            log.warning("replay archive prune failed for %s: %s", old_dir, exc)
    return removed


def reset_prune_cache() -> None:
    _PRUNED.clear()


def archive_column(
    ticker: str,
    day: date,
    col: Any,
    *,
    base_dir: Path | None = None,
    max_days: int | None = None,
) -> bool:
    """Best-effort sidecar write of one live ``heatmap.Column`` into ``data/replay/``.

    Never raises: logs a warning and returns ``False`` on any error.
    """
    try:
        if config.is_demo() or not enabled():
            return False
        sym = ticker.upper()
        allow = allowed_tickers()
        if allow is not None and sym not in allow:
            return False
        root = REPLAY_DIR if base_dir is None else base_dir
        buf = io.BytesIO()
        np.savez_compressed(
            buf,
            v=_FILE_V,
            t=col.t.timestamp(),
            spot=col.spot,
            at_s=col.at_s,
            expiries=np.array(col.book.expiries, dtype="U10"),
            **{k: getattr(col.book, k) for k in _ARRAYS},
        )
        _atomic_write_bytes(_target_path(root, sym, day, col.t), buf.getvalue())
        prune(root, day, max_days=max_days)
        return True
    except Exception as exc:  # noqa: BLE001 - sidecar archive must never break live map
        log.warning("replay archive failed for %s %s: %s", ticker, day, exc)
        return False
