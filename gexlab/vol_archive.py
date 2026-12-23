"""Local daily ATM IV archive for IV Rank / IV Percentile (isolated SQLite DB).

Writes to ``data/vol_history.db`` (gitignored via ``data/``). Never touches
``gexlab/store.py`` or ``gexlab.db``. All errors are caught and logged as warnings
so the Volatility panel can degrade gracefully.
"""
from __future__ import annotations

import logging
import sqlite3
import threading
from datetime import date, datetime, timezone
from pathlib import Path

from gexlab import config

log = logging.getLogger(__name__)

VOL_DB_DEFAULT: Path = config.ROOT / "data" / "vol_history.db"
MIN_RANK_SAMPLES = 20
RANK_WINDOW_DAYS = 252

_LOCK = threading.Lock()

_SCHEMA = """
CREATE TABLE IF NOT EXISTS vol_daily (
    ticker TEXT NOT NULL,
    session_date TEXT NOT NULL,
    atm_iv REAL NOT NULL,
    dte_days REAL,
    expiry TEXT,
    spot REAL,
    rv20 REAL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY (ticker, session_date)
)
"""


def _connect(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=5.0)
    conn.execute(_SCHEMA)
    return conn


def record_daily(
    ticker: str,
    session_date: date | str,
    atm_iv: float,
    *,
    dte_days: float | None = None,
    expiry: str | None = None,
    spot: float | None = None,
    rv20: float | None = None,
    db_path: Path | None = None,
) -> bool:
    """Upsert one daily ATM IV snapshot row (``atm_iv`` in percent, e.g. 16.4)."""
    if db_path is None and config.is_demo():
        return False
    if atm_iv is None or atm_iv <= 0:
        return False
    day_str = session_date.isoformat() if isinstance(session_date, date) else str(session_date)
    sym = ticker.upper()
    path = VOL_DB_DEFAULT if db_path is None else db_path
    now_iso = datetime.now(timezone.utc).isoformat()
    try:
        with _LOCK:
            conn = _connect(path)
            try:
                conn.execute(
                    """
                    INSERT INTO vol_daily (ticker, session_date, atm_iv, dte_days, expiry, spot, rv20, recorded_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(ticker, session_date) DO UPDATE SET
                        atm_iv = excluded.atm_iv,
                        dte_days = excluded.dte_days,
                        expiry = excluded.expiry,
                        spot = excluded.spot,
                        rv20 = COALESCE(excluded.rv20, vol_daily.rv20),
                        recorded_at = excluded.recorded_at
                    """,
                    (sym, day_str, float(atm_iv), dte_days, expiry, spot, rv20, now_iso),
                )
                conn.commit()
            finally:
                conn.close()
        return True
    except Exception as exc:  # noqa: BLE001 - optional archive must never break API
        log.warning("vol_archive record_daily failed for %s %s: %s", sym, day_str, exc)
        return False


def iv_rank_stats(
    ticker: str,
    current_iv: float | None,
    *,
    db_path: Path | None = None,
    min_samples: int = MIN_RANK_SAMPLES,
    window: int = RANK_WINDOW_DAYS,
) -> dict:
    """Compute IV Rank and IV Percentile from archived daily ATM IV rows.

    Returns ``available: False`` with ``label: "Insufficient history (N/252d)"``
    when fewer than ``min_samples`` valid sessions exist. Never fabricates values.
    """
    sym = ticker.upper()
    path = VOL_DB_DEFAULT if db_path is None else db_path
    history: list[float] = []
    if path.exists():
        try:
            with _LOCK:
                conn = _connect(path)
                try:
                    rows = conn.execute(
                        """
                        SELECT atm_iv FROM vol_daily
                        WHERE ticker = ? AND atm_iv > 0
                        ORDER BY session_date DESC
                        LIMIT ?
                        """,
                        (sym, int(window)),
                    ).fetchall()
                finally:
                    conn.close()
            history = [float(r[0]) for r in rows if r[0] is not None and r[0] > 0]
        except Exception as exc:  # noqa: BLE001
            log.warning("vol_archive read failed for %s: %s", sym, exc)
            history = []

    n = len(history)
    if n < min_samples or current_iv is None or current_iv <= 0:
        return {
            "available": False,
            "samples": n,
            "window": window,
            "min_samples": min_samples,
            "iv_rank": None,
            "iv_percentile": None,
            "iv_low": min(history) if history else None,
            "iv_high": max(history) if history else None,
            "label": f"Insufficient history ({n}/{window}d)",
        }

    lo = min(history)
    hi = max(history)
    if hi - lo <= 1e-9:
        rank = 50.0
    else:
        rank = max(0.0, min(100.0, (current_iv - lo) / (hi - lo) * 100.0))
    pct = sum(1 for v in history if v <= current_iv) / n * 100.0
    return {
        "available": True,
        "samples": n,
        "window": window,
        "min_samples": min_samples,
        "iv_rank": round(rank, 1),
        "iv_percentile": round(pct, 1),
        "iv_low": round(lo, 2),
        "iv_high": round(hi, 2),
        "label": f"IVR {rank:.0f} ({n}/{window}d)",
    }
