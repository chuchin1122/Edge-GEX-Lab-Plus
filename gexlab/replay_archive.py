"""Lightweight EOD single-frame snapshot archiver + 60-minute in-memory rolling ring.

Replaces the old per-minute ``<HHMM>.npz`` sidecar writes with:
1. A single atomic daily snapshot ``data/replay/<YYYY-MM-DD>/t_<TICKER>/eod.npz``.
2. A thread-safe in-memory 60-minute rolling snapshot ring (65-minute retention)
   strictly isolated by ``(ticker, day_iso)`` for intraday node velocity.

Keeps ``archive_column(ticker, day, col)`` signature compatible with
``gexlab.heatmap.observe()`` so ``heatmap.py`` requires zero edits.
All errors are caught and logged as warnings so live map refreshes are never affected.
"""
from __future__ import annotations

import io
import logging
import math
import os
import re
import shutil
import threading
from collections import OrderedDict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np

from gexlab import config
from gexlab.engine.calendar import NY
from gexlab.sources.base import atomic_write_bytes

log = logging.getLogger(__name__)

UTC = timezone.utc
_FILE_V = 2
_ARRAYS = ("K", "iv", "sign", "oi", "vol", "settle_s", "exp")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_FINAL_CLOSE_ET_MIN = 15 * 60 + 50  # 950 -> 15:50 ET

RING_WINDOW_MIN = 65
_MAX_RING_BUCKETS = 32

_PRUNE_LOCK = threading.Lock()
_PRUNED: set[tuple[str, str, int]] = set()
_RING_LOCK = threading.Lock()
_RING: "OrderedDict[tuple[str, str], dict[datetime, Any]]" = OrderedDict()
_EOD_LOCKS_GUARD = threading.Lock()
_EOD_LOCKS: dict[tuple[str, str, str], threading.Lock] = {}
_EOD_LAST_T: dict[tuple[str, str, str], datetime] = {}


def _eod_lock(key: tuple[str, str, str]) -> threading.Lock:
    with _EOD_LOCKS_GUARD:
        lk = _EOD_LOCKS.get(key)
        if lk is None:
            lk = threading.Lock()
            _EOD_LOCKS[key] = lk
        return lk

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


def _target_path(base_dir: Path, ticker: str, day: date, col_t: Any = None) -> Path:
    """Daily single-frame EOD snapshot path (ignores ``col_t``)."""
    del col_t
    return base_dir / day.isoformat() / _safe_ticker(ticker) / "eod.npz"


def _normalize_utc(t: datetime) -> datetime:
    if t.tzinfo is None:
        return t.replace(tzinfo=UTC)
    return t.astimezone(UTC)


def _et_minute_of_day(t_utc: datetime) -> int:
    t_et = t_utc.astimezone(NY)
    return t_et.hour * 60 + t_et.minute


def _is_live_rth_col(col: Any) -> bool:
    """Accept only real RTH live frames (never held, modeled, or ETH-implied)."""
    if getattr(col, "kind", None) != "live":
        return False
    if getattr(col, "session_mode", None) == "eth_es_implied":
        return False
    return True


def _record_ring(ticker: str, day: date, col: Any, t_utc: datetime) -> None:
    """Insert or update ``col`` in the isolated 65-minute rolling ring."""
    key = (ticker.upper(), day.isoformat())
    cutoff_window = timedelta(minutes=RING_WINDOW_MIN)
    with _RING_LOCK:
        bucket = _RING.get(key)
        if bucket is None:
            bucket = {}
            _RING[key] = bucket
        bucket[t_utc] = col
        _RING.move_to_end(key)
        latest_t = max(bucket)
        cutoff = latest_t - cutoff_window
        stale_keys = [k for k in bucket if k < cutoff]
        for k in stale_keys:
            del bucket[k]
        while len(_RING) > _MAX_RING_BUCKETS:
            _RING.popitem(last=False)


def get_live_ring(ticker: str, day: date) -> list[Any]:
    """Return real RTH live frames for ``(ticker, day)`` sorted ascending by timestamp."""
    key = (ticker.upper(), day.isoformat())
    with _RING_LOCK:
        bucket = _RING.get(key)
        if not bucket:
            return []
        return [bucket[k] for k in sorted(bucket)]


def reset_ring_cache() -> None:
    with _RING_LOCK:
        _RING.clear()
    with _EOD_LOCKS_GUARD:
        _EOD_LAST_T.clear()


def prune(base_dir: Path | None = None, day: date | None = None, max_days: int | None = None) -> list[Path]:
    """Keep only the newest ``max_days`` ``YYYY-MM-DD`` session folders under ``base_dir``.

    Returns the list of removed directory paths. If ``max_days <= 0``, pruning is skipped.
    """
    root = REPLAY_DIR if base_dir is None else base_dir
    limit = keep_days() if max_days is None else max_days
    if limit <= 0 or not root.exists():
        return []
    key = (str(root), day.isoformat() if day is not None else "", limit)
    with _PRUNE_LOCK:
        if day is not None and key in _PRUNED:
            return []
        date_dirs = sorted(
            (p for p in root.iterdir() if p.is_dir() and _DATE_RE.fullmatch(p.name)),
            key=lambda p: p.name,
        )
        overflow = len(date_dirs) - limit
        if overflow <= 0:
            if day is not None:
                _PRUNED.add(key)
            return []
        removed: list[Path] = []
        all_ok = True
        for old_dir in date_dirs[:overflow]:
            try:
                shutil.rmtree(old_dir)
                removed.append(old_dir)
            except OSError as exc:
                all_ok = False
                log.warning("replay archive prune failed for %s: %s", old_dir, exc)
        if day is not None and all_ok:
            _PRUNED.add(key)
        return removed


def reset_prune_cache() -> None:
    with _PRUNE_LOCK:
        _PRUNED.clear()


def load_latest_eod(
    ticker: str,
    *,
    before_day: date | None = None,
    allow_same_day: bool = True,
    base_dir: Path | None = None,
) -> dict[str, Any] | None:
    """Scan session folders in reverse date order and return the newest valid ``eod.npz``.

    Returns ``None`` if no matching EOD snapshot exists.
    """
    root = REPLAY_DIR if base_dir is None else base_dir
    if not root.exists():
        return None
    from gexlab.heatmap import Book

    t_dir_name = _safe_ticker(ticker)
    date_dirs = sorted(
        (p for p in root.iterdir() if p.is_dir() and _DATE_RE.fullmatch(p.name)),
        key=lambda p: p.name,
        reverse=True,
    )
    for d_dir in date_dirs:
        try:
            dir_day = date.fromisoformat(d_dir.name)
        except ValueError:
            continue
        if before_day is not None:
            if allow_same_day and dir_day > before_day:
                continue
            if not allow_same_day and dir_day >= before_day:
                continue
        path = d_dir / t_dir_name / "eod.npz"
        if not path.is_file():
            continue
        try:
            with np.load(path, allow_pickle=False) as z:
                if int(z["v"]) != _FILE_V:
                    continue
                arrays = {k: z[k] for k in _ARRAYS}
                expiries = [str(e) for e in z["expiries"]]
                t_utc = datetime.fromtimestamp(float(z["t"]), UTC)
                spot = float(z["spot"])
                at_s = float(z["at_s"])
                t_et_min = int(z["t_et_min"]) if "t_et_min" in z.files else _et_minute_of_day(t_utc)
                is_final_close = (
                    bool(z["is_final_close"])
                    if "is_final_close" in z.files
                    else (t_et_min >= _FINAL_CLOSE_ET_MIN)
                )
            n = arrays["K"].size
            if (
                not n
                or not math.isfinite(spot)
                or spot <= 0
                or not math.isfinite(at_s)
                or any(arr.shape != (n,) for arr in arrays.values())
                or arrays["exp"].min() < 0
                or arrays["exp"].max() >= len(expiries)
            ):
                continue
            return {
                "day": dir_day,
                "t": t_utc,
                "t_et_min": t_et_min,
                "spot": spot,
                "at_s": at_s,
                "is_final_close": is_final_close,
                "book": Book(**arrays, expiries=expiries),
            }
        except Exception as exc:  # noqa: BLE001 - damaged file must fall back to older session
            log.warning("eod snapshot load failed for %s: %s", path, exc)
            continue
    return None


def archive_column(
    ticker: str,
    day: date,
    col: Any,
    *,
    base_dir: Path | None = None,
    max_days: int | None = None,
    close_et_min: int | None = None,
) -> bool:
    """Update the 60m rolling ring and atomically overwrite today's single ``eod.npz``.

    Only accepts ``kind == "live"`` real RTH frames. Never raises: logs a warning
    and returns ``False`` on any error. ``close_et_min`` is the session close minute
    in New York time (e.g. 780 for a 13:00 ET early close); defaults to 960 (cutoff 950).
    """
    try:
        if config.is_demo() or not enabled():
            return False
        if not _is_live_rth_col(col):
            return False
        spot_f = float(col.spot)
        at_s_f = float(col.at_s)
        if not math.isfinite(spot_f) or spot_f <= 0 or not math.isfinite(at_s_f):
            return False
        sym = ticker.upper()
        allow = allowed_tickers()
        if allow is not None and sym not in allow:
            return False
        t_utc = _normalize_utc(col.t)
        t_et_min = _et_minute_of_day(t_utc)
        final_cutoff = _FINAL_CLOSE_ET_MIN if close_et_min is None else (int(close_et_min) - 10)
        is_final_close = t_et_min >= final_cutoff
        _record_ring(sym, day, col, t_utc)

        root = REPLAY_DIR if base_dir is None else base_dir
        eod_key = (str(root), sym, day.isoformat())
        eod_ok = True
        try:
            with _eod_lock(eod_key):
                last_t = _EOD_LAST_T.get(eod_key)
                if last_t is None or t_utc >= last_t:
                    buf = io.BytesIO()
                    np.savez_compressed(
                        buf,
                        v=_FILE_V,
                        day=day.isoformat(),
                        t=t_utc.timestamp(),
                        t_et_min=t_et_min,
                        spot=spot_f,
                        at_s=at_s_f,
                        is_final_close=is_final_close,
                        expiries=np.array(col.book.expiries, dtype="U10"),
                        **{k: getattr(col.book, k) for k in _ARRAYS},
                    )
                    atomic_write_bytes(_target_path(root, sym, day), buf.getvalue())
                    _EOD_LAST_T[eod_key] = t_utc
            prune(root, day, max_days=max_days)
        except Exception as exc:  # noqa: BLE001 - eod write failure must not block center tracking
            eod_ok = False
            log.warning("replay archive failed for %s %s: %s", sym, day, exc)

        try:
            from gexlab import exposure_center
            exposure_center.record_column(sym, day, col, base_dir=root)
        except Exception as exc:  # noqa: BLE001 - sidecar tracker must never break archive
            log.warning("exposure center record failed for %s %s: %s", sym, day, exc)
        return eod_ok
    except Exception as exc:  # noqa: BLE001 - sidecar archive must never break live map
        log.warning("replay archive failed for %s %s: %s", ticker, day, exc)
        return False
