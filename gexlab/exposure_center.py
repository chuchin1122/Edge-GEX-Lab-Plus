"""Intraday GEX Center and VEX Center trajectory tracker.

Isolated read-only analytics + lightweight daily sidecar (``centers.json``):
- Vectorized NumPy GEX/VEX calculation aligned with ``gex.py`` and ``bsm.vanna``
  (r = q = 0, T >= 0.5h for VEX, IV_MIN <= iv <= IV_MAX).
- Computes both ``top25`` (P75 non-zero threshold, keeping at least top 3 strikes
  when >= 3 non-zero strikes exist) and ``full`` exposure-weighted centers,
  weighted +/-1 sigma bands, and net bias ratio in [-1, 1].
- Tracks the 09:30-09:45 ET Opening Window Envelope (frozen after 09:45 ET when
  sample_count >= 3 real live RTH frames).
- Stores strictly deduplicated, ascending UTC minute-bucketed points in memory
  (max 420 minutes) and atomically persists ``data/replay/<day>/t_<TICKER>/centers.json``
  without touching ``eod.npz``, ``bsm.py``, ``gex.py``, ``store.py``, or ``gexlab.db``.
- Zero additional ``/chains`` requests.
"""
from __future__ import annotations

import json
import logging
import math
import re
import threading
from collections import OrderedDict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import APIRouter, HTTPException, Query

from gexlab import config, heatmap, replay_archive
from gexlab.engine.calendar import NY, SECONDS_PER_YEAR, iso_z, ny_today, utc_now
from gexlab.sources.base import SourceError, atomic_write_bytes

log = logging.getLogger(__name__)
router = APIRouter()

UTC = timezone.utc
_INV_SQRT_2PI = 1.0 / math.sqrt(2.0 * math.pi)
VEX_MIN_T_H = 0.5
VEX_MIN_T_YEARS = VEX_MIN_T_H / (365.0 * 24.0)

OPENING_START_ET_MIN = 9 * 60 + 30  # 570 -> 09:30 ET
OPENING_END_ET_MIN = 9 * 60 + 45    # 585 -> 09:45 ET
OPENING_MIN_SAMPLES = 3

DEFAULT_RANGE_PCT = 0.05
DEFAULT_MODE = "oi"
DEFAULT_WEIGHT = "top25"
WEIGHT_MODES: tuple[str, ...] = ("top25", "full")
POS_MODES: tuple[str, ...] = ("oi", "oi_vol")

MAX_POINTS = 420
_MAX_MEM_BUCKETS = 32
_SCHEMA_V = 1
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
CENTERS_FILENAME = "centers.json"

_MEM_LOCK = threading.Lock()
_MEM: "OrderedDict[tuple[str, str], dict[str, dict[str, Any]]]" = OrderedDict()
_FILE_LOCKS_GUARD = threading.Lock()
_FILE_LOCKS: dict[tuple[str, str], threading.Lock] = {}


def _bucket_lock(key: tuple[str, str]) -> threading.Lock:
    with _FILE_LOCKS_GUARD:
        lk = _FILE_LOCKS.get(key)
        if lk is None:
            lk = threading.Lock()
            _FILE_LOCKS[key] = lk
        return lk


def _safe_ticker(ticker: str) -> str:
    return "t_" + re.sub(r"[^A-Z0-9]", "_", ticker.upper())


def _normalize_utc(t: datetime) -> datetime:
    if t.tzinfo is None:
        return t.replace(tzinfo=UTC)
    return t.astimezone(UTC)


def _minute_utc(t: datetime) -> datetime:
    return _normalize_utc(t).replace(second=0, microsecond=0)


def _et_minute_of_day(t_utc: datetime) -> int:
    t_et = t_utc.astimezone(NY)
    return t_et.hour * 60 + t_et.minute


def _is_live_rth_col(col: Any) -> bool:
    if getattr(col, "kind", None) != "live":
        return False
    if getattr(col, "session_mode", None) == "eth_es_implied":
        return False
    return True


def _centers_path(base_dir: Path, ticker: str, day: date) -> Path:
    return base_dir / day.isoformat() / _safe_ticker(ticker) / CENTERS_FILENAME


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    data = json.dumps(payload, separators=(",", ":"), sort_keys=False).encode("utf-8")
    atomic_write_bytes(path, data)


def reset_cache() -> None:
    with _MEM_LOCK:
        _MEM.clear()


# ---------------------------------------------------------------- vectorized math

def compute_contract_exposures(
    book: heatmap.Book,
    spot: float,
    at_s: float,
    mode: str = DEFAULT_MODE,
) -> tuple[np.ndarray, np.ndarray]:
    """Return vectorized per-contract ``(gex, vex)`` arrays aligned with ``gex.py`` and ``bsm.vanna``.

    Uses r = q = 0, ``T >= VEX_MIN_T_YEARS`` guardrail for VEX, and ``IV_MIN <= iv <= IV_MAX``.
    """
    n = len(book)
    if n == 0 or not math.isfinite(spot) or spot <= 0.0 or not math.isfinite(at_s):
        return np.zeros(n, dtype=float), np.zeros(n, dtype=float)

    spot_f = float(spot)
    K = np.asarray(book.K, dtype=float)
    iv = np.asarray(book.iv, dtype=float)
    sign = np.asarray(book.sign, dtype=float)
    pos = np.asarray(book.positions(mode), dtype=float)
    T = (np.asarray(book.settle_s, dtype=float) - float(at_s)) / SECONDS_PER_YEAR

    valid_g = (
        np.isfinite(K)
        & np.isfinite(iv)
        & np.isfinite(T)
        & np.isfinite(pos)
        & (K > 0.0)
        & (pos > 0.0)
        & (T > 1e-9)
        & (iv >= config.IV_MIN)
        & (iv <= config.IV_MAX)
    )
    if not np.any(valid_g):
        return np.zeros(n, dtype=float), np.zeros(n, dtype=float)

    Ks = np.where(valid_g, K, spot_f)
    ivs = np.where(valid_g, iv, 0.2)
    Ts = np.where(valid_g, T, 1.0)
    sst = ivs * np.sqrt(Ts)
    d1 = (math.log(spot_f) - np.log(Ks) + 0.5 * ivs * ivs * Ts) / sst
    d2 = d1 - sst
    pdf = _INV_SQRT_2PI * np.exp(-0.5 * d1 * d1)

    gamma = np.where(valid_g, pdf / (spot_f * sst), 0.0)
    gex = sign * gamma * pos * spot_f * spot_f * 0.01

    valid_v = valid_g & (T >= VEX_MIN_T_YEARS)
    vanna = np.where(valid_v, -pdf * (d2 / ivs), 0.0)
    vex = sign * vanna * pos * spot_f * 0.01

    gex = np.where(np.isfinite(gex), gex, 0.0)
    vex = np.where(np.isfinite(vex), vex, 0.0)
    return gex, vex


def aggregate_strike_exposures(
    book: heatmap.Book,
    spot: float,
    at_s: float,
    *,
    mode: str = DEFAULT_MODE,
    range_pct: float = DEFAULT_RANGE_PCT,
    exp_set: set[str] | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Aggregate contract GEX and VEX by strike within ``spot * (1 +/- range_pct)``."""
    sub = book.only(exp_set) if exp_set is not None else book
    if len(sub) == 0 or not math.isfinite(spot) or spot <= 0.0:
        empty = np.zeros(0, dtype=float)
        return empty, empty, empty

    lo = float(spot) * (1.0 - float(range_pct))
    hi = float(spot) * (1.0 + float(range_pct))
    gex_c, vex_c = compute_contract_exposures(sub, spot, at_s, mode=mode)
    ks_raw = np.round(np.asarray(sub.K, dtype=float), 4)
    in_rng = np.isfinite(ks_raw) & (ks_raw >= lo) & (ks_raw <= hi)
    if not np.any(in_rng):
        empty = np.zeros(0, dtype=float)
        return empty, empty, empty

    ks_in = ks_raw[in_rng]
    strikes, inv = np.unique(ks_in, return_inverse=True)
    net_gex = np.bincount(inv, weights=gex_c[in_rng], minlength=strikes.size).astype(float)
    net_vex = np.bincount(inv, weights=vex_c[in_rng], minlength=strikes.size).astype(float)
    return strikes, net_gex, net_vex


def _weighted_stats(
    strikes: np.ndarray,
    net_vals: np.ndarray,
    weight_mode: str,
) -> dict[str, Any]:
    """Compute exposure-weighted center, +/-1 sigma band, and net bias ratio."""
    empty = {
        "center": None,
        "upper": None,
        "lower": None,
        "std": None,
        "net_bias": None,
        "strikes": 0,
    }
    if strikes.size == 0 or net_vals.size == 0:
        return empty

    abs_w = np.abs(net_vals)
    nz = np.isfinite(strikes) & np.isfinite(net_vals) & np.isfinite(abs_w) & (abs_w > 0.0)
    if not np.any(nz):
        return empty

    ks = strikes[nz]
    ns = net_vals[nz]
    ws = abs_w[nz]

    if weight_mode == "top25" and ks.size > 3:
        thresh = float(np.percentile(ws, 75))
        sel = ws >= thresh
        if int(np.sum(sel)) < 3:
            idx = np.argsort(-ws, kind="mergesort")[:3]
            ks, ns, ws = ks[idx], ns[idx], ws[idx]
        else:
            ks, ns, ws = ks[sel], ns[sel], ws[sel]

    w_sum = float(np.sum(ws))
    if not math.isfinite(w_sum) or w_sum <= 0.0:
        return empty

    center = float(np.sum(ks * ws) / w_sum)
    var = float(np.sum(ws * (ks - center) ** 2) / w_sum)
    std = math.sqrt(max(0.0, var))
    net_bias = float(np.sum(ns) / w_sum)
    net_bias = max(-1.0, min(1.0, net_bias))

    if not (math.isfinite(center) and math.isfinite(std) and math.isfinite(net_bias)):
        return empty

    return {
        "center": round(center, 4),
        "upper": round(center + std, 4),
        "lower": round(center - std, 4),
        "std": round(std, 4),
        "net_bias": round(net_bias, 4),
        "strikes": int(ks.size),
    }


def _pack_stats(g_stats: dict[str, Any], v_stats: dict[str, Any]) -> dict[str, Any]:
    return {
        "gex_center": g_stats["center"],
        "gex_upper": g_stats["upper"],
        "gex_lower": g_stats["lower"],
        "gex_std": g_stats["std"],
        "net_bias_g": g_stats["net_bias"],
        "gex_strikes": g_stats["strikes"],
        "vex_center": v_stats["center"],
        "vex_upper": v_stats["upper"],
        "vex_lower": v_stats["lower"],
        "vex_std": v_stats["std"],
        "net_bias_v": v_stats["net_bias"],
        "vex_strikes": v_stats["strikes"],
    }


def compute_frame_centers(
    book: heatmap.Book,
    spot: float,
    at_s: float,
    *,
    mode: str = DEFAULT_MODE,
    range_pct: float = DEFAULT_RANGE_PCT,
    exp_set: set[str] | None = None,
) -> dict[str, dict[str, Any]]:
    """Compute both ``top25`` and ``full`` GEX/VEX center stats for one frame."""
    strikes, net_gex, net_vex = aggregate_strike_exposures(
        book, spot, at_s, mode=mode, range_pct=range_pct, exp_set=exp_set
    )
    return {
        wm: _pack_stats(
            _weighted_stats(strikes, net_gex, wm),
            _weighted_stats(strikes, net_vex, wm),
        )
        for wm in WEIGHT_MODES
    }


def _build_point(
    t_utc: datetime,
    spot: float,
    book: heatmap.Book,
    at_s: float,
    *,
    mode: str = DEFAULT_MODE,
    range_pct: float = DEFAULT_RANGE_PCT,
    exp_set: set[str] | None = None,
) -> dict[str, Any]:
    t_min = _minute_utc(t_utc)
    stats = compute_frame_centers(book, spot, at_s, mode=mode, range_pct=range_pct, exp_set=exp_set)
    return {
        "t": iso_z(t_min),
        "t_et_min": _et_minute_of_day(t_min),
        "spot": round(float(spot), 4),
        "top25": stats["top25"],
        "full": stats["full"],
    }


# ---------------------------------------------------------------- opening window

def compute_opening_window(
    points: list[dict[str, Any]],
    weight_mode: str = DEFAULT_WEIGHT,
) -> dict[str, Any]:
    """Compute the 09:30-09:45 ET Opening Window Envelope from ascending RTH points."""
    ow_pts = [
        p for p in points
        if OPENING_START_ET_MIN <= int(p.get("t_et_min", -1)) <= OPENING_END_ET_MIN
    ]
    sample_count = len(ow_pts)
    past_window = any(int(p.get("t_et_min", -1)) > OPENING_END_ET_MIN for p in points)

    gs: list[float] = []
    vs: list[float] = []
    ss: list[float] = []
    for p in ow_pts:
        sub = p.get(weight_mode) or {}
        gc = sub.get("gex_center")
        vc = sub.get("vex_center")
        sp = p.get("spot")
        if isinstance(gc, (int, float)) and math.isfinite(gc):
            gs.append(float(gc))
        if isinstance(vc, (int, float)) and math.isfinite(vc):
            vs.append(float(vc))
        if isinstance(sp, (int, float)) and math.isfinite(sp):
            ss.append(float(sp))

    ow_gex = [round(min(gs), 4), round(max(gs), 4)] if gs else None
    ow_vex = [round(min(vs), 4), round(max(vs), 4)] if vs else None
    ow_spot = [round(min(ss), 4), round(max(ss), 4)] if ss else None
    comb = gs + vs
    envelope = [round(min(comb), 4), round(max(comb), 4)] if comb else None

    if not points:
        status = "unavailable"
    elif sample_count == 0:
        status = "unavailable_late_start"
    elif past_window:
        status = "frozen" if sample_count >= OPENING_MIN_SAMPLES else "partial"
    else:
        status = "collecting"

    return {
        "status": status,
        "frozen": status == "frozen",
        "start_et": "09:30",
        "end_et": "09:45",
        "sample_count": sample_count,
        "ow_gex": ow_gex,
        "ow_vex": ow_vex,
        "ow_spot": ow_spot,
        "envelope": envelope,
    }


def _sorted_dedup_points(points: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deduplicate by canonical UTC minute ISO key and return strictly ascending points."""
    by_t: dict[str, dict[str, Any]] = {}
    for p in points:
        t_key = p.get("t")
        if not isinstance(t_key, str) or not t_key:
            continue
        by_t[t_key] = p
    keys = sorted(by_t)
    if len(keys) > MAX_POINTS:
        keys = keys[-MAX_POINTS:]
    return [by_t[k] for k in keys]


# ---------------------------------------------------------------- memory & disk sidecar

def _load_file(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if int(raw.get("version", 0)) != _SCHEMA_V:
            return []
        pts = raw.get("points")
        if not isinstance(pts, list):
            return []
        return _sorted_dedup_points([p for p in pts if isinstance(p, dict)])
    except Exception as exc:  # noqa: BLE001 - corrupted sidecar must never break API
        log.warning("centers sidecar load failed for %s: %s", path, exc)
        return []


def _upsert_mem_and_persist(
    ticker: str,
    day: date,
    point: dict[str, Any],
    *,
    base_dir: Path | None = None,
    persist: bool = True,
) -> list[dict[str, Any]]:
    sym = ticker.upper()
    day_iso = day.isoformat()
    key = (sym, day_iso)
    root = replay_archive.REPLAY_DIR if base_dir is None else base_dir
    path = _centers_path(root, sym, day)

    with _bucket_lock(key):
        with _MEM_LOCK:
            bucket = _MEM.get(key)
            if bucket is None:
                loaded = _load_file(path)
                bucket = {p["t"]: p for p in loaded}
                _MEM[key] = bucket
            bucket[point["t"]] = point
            _MEM.move_to_end(key)
            if len(bucket) > MAX_POINTS:
                for stale_k in sorted(bucket)[: len(bucket) - MAX_POINTS]:
                    del bucket[stale_k]
            while len(_MEM) > _MAX_MEM_BUCKETS:
                _MEM.popitem(last=False)
            ordered = [bucket[k] for k in sorted(bucket)]

        if persist:
            payload = {
                "version": _SCHEMA_V,
                "ticker": sym,
                "day": day_iso,
                "range_pct": DEFAULT_RANGE_PCT,
                "mode": DEFAULT_MODE,
                "points": ordered,
            }
            _atomic_write_json(path, payload)
    return ordered


def load_centers(
    ticker: str,
    day: date,
    *,
    base_dir: Path | None = None,
) -> list[dict[str, Any]]:
    """Return strictly ascending deduplicated points for ``(ticker, day)`` from memory or disk."""
    sym = ticker.upper()
    day_iso = day.isoformat()
    key = (sym, day_iso)
    root = replay_archive.REPLAY_DIR if base_dir is None else base_dir
    path = _centers_path(root, sym, day)

    with _MEM_LOCK:
        bucket = _MEM.get(key)
        if bucket is not None:
            return [bucket[k] for k in sorted(bucket)]
    loaded = _load_file(path)
    if loaded:
        with _MEM_LOCK:
            existing = _MEM.get(key)
            merged = {p["t"]: p for p in loaded}
            if existing is not None:
                merged.update(existing)
            _MEM[key] = merged
            _MEM.move_to_end(key)
            while len(_MEM) > _MAX_MEM_BUCKETS:
                _MEM.popitem(last=False)
            return [merged[k] for k in sorted(merged)]
    return []


def load_latest_centers(
    ticker: str,
    *,
    before_day: date | None = None,
    allow_same_day: bool = True,
    base_dir: Path | None = None,
) -> tuple[date, list[dict[str, Any]]] | None:
    """Scan session folders in reverse date order and return newest valid ``centers.json``."""
    root = replay_archive.REPLAY_DIR if base_dir is None else base_dir
    if not root.exists():
        return None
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
        path = d_dir / t_dir_name / CENTERS_FILENAME
        if not path.is_file():
            continue
        pts = _load_file(path)
        if pts:
            return dir_day, pts
    return None


def record_column(
    ticker: str,
    day: date,
    col: Any,
    *,
    base_dir: Path | None = None,
) -> bool:
    """Sidecar hook called by ``replay_archive.archive_column()``. Never raises."""
    try:
        if config.is_demo() or not replay_archive.enabled():
            return False
        if not _is_live_rth_col(col):
            return False
        sym = ticker.upper()
        allow = replay_archive.allowed_tickers()
        if allow is not None and sym not in allow:
            return False
        t_utc = _normalize_utc(col.t)
        point = _build_point(
            t_utc,
            float(col.spot),
            col.book,
            float(col.at_s),
            mode=DEFAULT_MODE,
            range_pct=DEFAULT_RANGE_PCT,
        )
        _upsert_mem_and_persist(sym, day, point, base_dir=base_dir, persist=True)
        return True
    except Exception as exc:  # noqa: BLE001 - sidecar tracker must never break live refresh
        log.warning("exposure center record failed for %s %s: %s", ticker, day, exc)
        return False


def _backfill_from_heatmap(
    ticker: str,
    day: date,
    *,
    existing_points: list[dict[str, Any]],
    mode: str = DEFAULT_MODE,
    range_pct: float = DEFAULT_RANGE_PCT,
    base_dir: Path | None = None,
) -> list[dict[str, Any]]:
    """Backfill real live RTH frames from ``heatmap.live_columns()`` (never modeled frames)."""
    cols = [c for c in heatmap.live_columns(ticker, day) if _is_live_rth_col(c)]
    if not cols:
        return existing_points

    by_t: dict[str, dict[str, Any]] = {p["t"]: p for p in existing_points if isinstance(p.get("t"), str)}
    is_default = abs(range_pct - DEFAULT_RANGE_PCT) < 1e-9 and mode == DEFAULT_MODE
    added = False
    for c in cols:
        t_key = iso_z(_minute_utc(c.t))
        if t_key in by_t:
            continue
        pt = _build_point(c.t, float(c.spot), c.book, float(c.at_s), mode=mode, range_pct=range_pct)
        by_t[t_key] = pt
        added = True

    ordered = _sorted_dedup_points(list(by_t.values()))
    sym = ticker.upper()
    allow = replay_archive.allowed_tickers()
    can_persist = (
        not config.is_demo()
        and replay_archive.enabled()
        and (allow is None or sym in allow)
    )
    if added and is_default and ordered and can_persist:
        day_iso = day.isoformat()
        key = (sym, day_iso)
        root = replay_archive.REPLAY_DIR if base_dir is None else base_dir
        path = _centers_path(root, sym, day)
        with _bucket_lock(key):
            with _MEM_LOCK:
                existing = _MEM.get(key)
                if existing is None:
                    loaded = _load_file(path)
                    merged = {p["t"]: p for p in loaded}
                else:
                    merged = dict(existing)
                # Merge without overwriting newer live points already recorded in memory.
                for pt in ordered:
                    merged.setdefault(pt["t"], pt)
                if len(merged) > MAX_POINTS:
                    for stale_k in sorted(merged)[: len(merged) - MAX_POINTS]:
                        del merged[stale_k]
                _MEM[key] = merged
                _MEM.move_to_end(key)
                while len(_MEM) > _MAX_MEM_BUCKETS:
                    _MEM.popitem(last=False)
                ordered = [merged[k] for k in sorted(merged)]
            try:
                _atomic_write_json(
                    path,
                    {
                        "version": _SCHEMA_V,
                        "ticker": sym,
                        "day": day_iso,
                        "range_pct": DEFAULT_RANGE_PCT,
                        "mode": DEFAULT_MODE,
                        "points": ordered,
                    },
                )
            except Exception as exc:  # noqa: BLE001
                log.warning("centers backfill persist failed for %s %s: %s", sym, day, exc)
    return ordered


# ---------------------------------------------------------------- demo & builder

def _demo_trajectory(
    ticker: str,
    *,
    weight: str,
    range_pct: float,
    mode: str,
) -> dict[str, Any]:
    """Deterministic synthetic RTH trajectory for ``GEXLAB_DEMO=1`` (0 network calls)."""
    from gexlab import service

    chain, _, _ = service.cached_chain(ticker)
    spot_now = float(chain.spot.price)
    day = ny_today(chain.as_of)
    open_utc = datetime(day.year, day.month, day.day, 9, 30, tzinfo=NY).astimezone(UTC)

    n_pts = 75
    step_scale = max(0.05, spot_now * 0.0008)
    seed = sum(ord(ch) for ch in ticker.upper())
    points: list[dict[str, Any]] = []
    for i in range(n_pts):
        t_utc = open_utc + timedelta(minutes=i)
        phase = (i + (seed % 11)) / 9.0
        spot_i = spot_now + step_scale * (1.8 * math.sin(phase) + 0.03 * (i - n_pts))
        g_center = spot_i + step_scale * (0.9 * math.cos(phase * 0.8) - 0.25)
        v_center = spot_i - step_scale * (1.1 * math.sin(phase * 0.6) + 0.2)
        g_std = max(0.5, spot_now * range_pct * 0.24)
        v_std = max(0.5, spot_now * range_pct * 0.30)
        g_std_full = g_std * 1.45
        v_std_full = v_std * 1.40
        g_bias = round(max(-1.0, min(1.0, 0.35 * math.cos(phase * 0.5))), 4)
        v_bias = round(max(-1.0, min(1.0, -0.25 * math.sin(phase * 0.7))), 4)

        points.append({
            "t": iso_z(t_utc),
            "t_et_min": _et_minute_of_day(t_utc),
            "spot": round(spot_i, 4),
            "top25": {
                "gex_center": round(g_center, 4),
                "gex_upper": round(g_center + g_std, 4),
                "gex_lower": round(g_center - g_std, 4),
                "gex_std": round(g_std, 4),
                "net_bias_g": g_bias,
                "gex_strikes": 8,
                "vex_center": round(v_center, 4),
                "vex_upper": round(v_center + v_std, 4),
                "vex_lower": round(v_center - v_std, 4),
                "vex_std": round(v_std, 4),
                "net_bias_v": v_bias,
                "vex_strikes": 8,
            },
            "full": {
                "gex_center": round(g_center + step_scale * 0.25, 4),
                "gex_upper": round(g_center + step_scale * 0.25 + g_std_full, 4),
                "gex_lower": round(g_center + step_scale * 0.25 - g_std_full, 4),
                "gex_std": round(g_std_full, 4),
                "net_bias_g": round(g_bias * 0.8, 4),
                "gex_strikes": 28,
                "vex_center": round(v_center - step_scale * 0.2, 4),
                "vex_upper": round(v_center - step_scale * 0.2 + v_std_full, 4),
                "vex_lower": round(v_center - step_scale * 0.2 - v_std_full, 4),
                "vex_std": round(v_std_full, 4),
                "net_bias_v": round(v_bias * 0.8, 4),
                "vex_strikes": 28,
            },
        })

    ow_by_w = {wm: compute_opening_window(points, wm) for wm in WEIGHT_MODES}
    return {
        "available": True,
        "ticker": ticker.upper(),
        "day": day.isoformat(),
        "as_of": iso_z(chain.as_of),
        "session_mode": "rth",
        "status": "ok",
        "source": "demo",
        "frozen": False,
        "range_pct": range_pct,
        "mode": mode,
        "weight": weight,
        "live_spot": round(spot_now, 4),
        "opening_window": ow_by_w[weight],
        "opening_windows": ow_by_w,
        "points": points,
    }


def _empty_opening_windows() -> dict[str, dict[str, Any]]:
    return {wm: compute_opening_window([], wm) for wm in WEIGHT_MODES}


def build_trajectory(
    ticker: str,
    *,
    range_pct: float = DEFAULT_RANGE_PCT,
    weight: str = DEFAULT_WEIGHT,
    mode: str = DEFAULT_MODE,
    base_dir: Path | None = None,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Build ``GET /api/centers/trajectory`` payload reusing cached chains only."""
    sym = ticker.upper()
    if weight not in WEIGHT_MODES:
        raise ValueError(f"weight must be one of {', '.join(WEIGHT_MODES)}")
    if mode not in POS_MODES:
        raise ValueError(f"mode must be one of {', '.join(POS_MODES)}")
    if isinstance(range_pct, bool) or not math.isfinite(range_pct) or range_pct <= 0 or range_pct > 0.10:
        raise ValueError("range_pct must be > 0 and <= 0.10")

    if config.is_demo():
        return _demo_trajectory(sym, weight=weight, range_pct=float(range_pct), mode=mode)

    from gexlab import service

    chain, _, _ = service.cached_chain(sym)
    now = utc_now() if now_utc is None else _normalize_utc(now_utc)
    cal = service.get_calendar(now)
    today = ny_today(now)
    market_open = cal.market_open(now) if cal is not None else False
    before_open = heatmap.before_open(cal, now) if cal is not None else False
    is_eth = getattr(chain, "session_mode", None) == "eth_es_implied" and getattr(chain, "eth_implied", None) is not None
    session_mode = "eth_es_implied" if is_eth else ("rth" if market_open else ("pre_market" if before_open else "closed"))
    live_spot = float(chain.spot.price)
    if not math.isfinite(live_spot) or live_spot <= 0:
        ow_by_w = _empty_opening_windows()
        return {
            "available": False,
            "ticker": sym,
            "day": today.isoformat(),
            "as_of": iso_z(chain.as_of),
            "session_mode": session_mode,
            "status": "unavailable",
            "source": "invalid_spot",
            "frozen": session_mode != "rth",
            "range_pct": float(range_pct),
            "mode": mode,
            "weight": weight,
            "live_spot": None,
            "opening_window": ow_by_w[weight],
            "opening_windows": ow_by_w,
            "points": [],
        }
    is_default = abs(float(range_pct) - DEFAULT_RANGE_PCT) < 1e-9 and mode == DEFAULT_MODE

    if session_mode == "rth":
        if is_default:
            pts = load_centers(sym, today, base_dir=base_dir)
            pts = _backfill_from_heatmap(
                sym,
                today,
                existing_points=pts,
                mode=mode,
                range_pct=float(range_pct),
                base_dir=base_dir,
            )
            source = "centers_live" if pts else "chain_single_point"
        else:
            pts = _backfill_from_heatmap(
                sym,
                today,
                existing_points=[],
                mode=mode,
                range_pct=float(range_pct),
                base_dir=base_dir,
            )
            source = "heatmap_live" if pts else "chain_single_point"

        if not pts:
            book = heatmap.Book.from_contracts(chain.contracts, cal)
            if len(book):
                pts = [_build_point(chain.valuation, live_spot, book, chain.valuation.timestamp(), mode=mode, range_pct=float(range_pct))]

        if not pts:
            ow_by_w = _empty_opening_windows()
            return {
                "available": False,
                "ticker": sym,
                "day": today.isoformat(),
                "as_of": iso_z(chain.as_of),
                "session_mode": session_mode,
                "status": "unavailable",
                "source": "none",
                "frozen": False,
                "range_pct": float(range_pct),
                "mode": mode,
                "weight": weight,
                "live_spot": round(live_spot, 4),
                "opening_window": ow_by_w[weight],
                "opening_windows": ow_by_w,
                "points": [],
            }

        pts = _sorted_dedup_points(pts)
        ow_by_w = {wm: compute_opening_window(pts, wm) for wm in WEIGHT_MODES}
        return {
            "available": True,
            "ticker": sym,
            "day": today.isoformat(),
            "as_of": iso_z(chain.as_of),
            "session_mode": session_mode,
            "status": "ok",
            "source": source,
            "frozen": False,
            "range_pct": float(range_pct),
            "mode": mode,
            "weight": weight,
            "live_spot": round(live_spot, 4),
            "opening_window": ow_by_w[weight],
            "opening_windows": ow_by_w,
            "points": pts,
        }

    # Non-RTH (pre_market / closed / eth_es_implied): never record ETH frames.
    latest_saved = load_latest_centers(
        sym,
        before_day=today,
        allow_same_day=not before_open,
        base_dir=base_dir,
    )
    if latest_saved is not None:
        saved_day, pts = latest_saved
        pts = _sorted_dedup_points(pts)
        ow_by_w = {wm: compute_opening_window(pts, wm) for wm in WEIGHT_MODES}
        return {
            "available": True,
            "ticker": sym,
            "day": saved_day.isoformat(),
            "as_of": iso_z(chain.as_of),
            "session_mode": session_mode,
            "status": "ok",
            "source": "centers_file",
            "frozen": True,
            "range_pct": DEFAULT_RANGE_PCT,
            "mode": DEFAULT_MODE,
            "weight": weight,
            "live_spot": round(live_spot, 4),
            "opening_window": ow_by_w[weight],
            "opening_windows": ow_by_w,
            "points": pts,
        }

    eod = replay_archive.load_latest_eod(
        sym,
        before_day=today,
        allow_same_day=not before_open,
        base_dir=base_dir,
    )
    if eod is not None:
        pt = _build_point(
            eod["t"],
            float(eod["spot"]),
            eod["book"],
            float(eod["at_s"]),
            mode=DEFAULT_MODE,
            range_pct=float(range_pct),
        )
        pts = [pt]
        ow_by_w = {wm: compute_opening_window(pts, wm) for wm in WEIGHT_MODES}
        return {
            "available": True,
            "ticker": sym,
            "day": eod["day"].isoformat(),
            "as_of": iso_z(chain.as_of),
            "session_mode": session_mode,
            "status": "eod_single_point",
            "source": "eod_snapshot",
            "frozen": True,
            "range_pct": float(range_pct),
            "mode": DEFAULT_MODE,
            "weight": weight,
            "live_spot": round(live_spot, 4),
            "eod_spot": round(float(eod["spot"]), 4),
            "opening_window": ow_by_w[weight],
            "opening_windows": ow_by_w,
            "points": pts,
        }

    ow_by_w = _empty_opening_windows()
    return {
        "available": False,
        "ticker": sym,
        "day": today.isoformat(),
        "as_of": iso_z(chain.as_of),
        "session_mode": session_mode,
        "status": "unavailable",
        "source": "none",
        "frozen": True,
        "range_pct": float(range_pct),
        "mode": mode,
        "weight": weight,
        "live_spot": round(live_spot, 4),
        "opening_window": ow_by_w[weight],
        "opening_windows": ow_by_w,
        "points": [],
    }


@router.get("/api/centers/trajectory")
def centers_trajectory(
    ticker: str,
    range_pct: float = Query(DEFAULT_RANGE_PCT, gt=0, le=0.10),
    weight: str = Query(DEFAULT_WEIGHT, pattern="^(top25|full)$"),
    mode: str = Query(DEFAULT_MODE, pattern="^(oi|oi_vol)$"),
):
    """Read-only GEX/VEX exposure-weighted price center trajectory."""
    sym = (ticker or "").strip().upper()
    if not sym or len(sym) > 10 or not sym.replace(".", "").isalnum():
        raise HTTPException(400, "invalid ticker")
    try:
        return build_trajectory(sym, range_pct=range_pct, weight=weight, mode=mode)
    except SourceError as exc:
        if exc.status == 404:
            raise HTTPException(404, str(exc))
        return {
            "available": False,
            "ticker": sym,
            "status": "unavailable",
            "source": "source_error",
            "message": str(exc),
            "points": [],
        }
    except Exception as exc:  # noqa: BLE001 - optional endpoint must never break core API
        log.warning("centers trajectory failed for %s: %s", sym, exc)
        return {
            "available": False,
            "ticker": sym,
            "status": "unavailable",
            "source": "analysis_error",
            "message": str(exc),
            "points": [],
        }
