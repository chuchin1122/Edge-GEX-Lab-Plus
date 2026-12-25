# Changelog

All notable changes to **Edge Greeks Lab** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.0] - 2026-12-25

Feature release bundling Phase 2 (Forward Implied Probability Cone, Tempest-Lite `VolPanel` upgrades, and topbar `Sigma` daily move ruler) and Phase 3 (GEX/VEX exposure-weighted price center trajectory and lazy-loaded `Centers` tab).
Built cleanly on top of `v2.0.0` (`61a4963`) with 0 extra `/chains` requests and no changes to core GEX math, capture eligibility gates, or `gexlab.db` schema.

### Added
- **Phase 2 (`9e0ce68`): Forward Implied Probability Cone & Tempest-Lite Vol Upgrades**:
  - **Forward Implied Probability Cone (`gexlab/engine/prob_cone.py`, `ProbConeLayer.tsx`)**: Renders `P10-90 / P25-75` and `1sigma / 2sigma` forward bands using a Skew-Adjusted Lognormal model on the RTH trading-hour clock, with a `Cone` toggle in `SplitView` and EOD/ETH/terminal window safeguards.
  - **Tempest-Lite `VolPanel` Upgrade (`gexlab/engine/vol_surface.py`, `VolPanel.tsx`)**: Adds a `1D / 1W / 30D* / 3M*` horizon move strip with honest `proxy_scaled` labeling, Call/Put Tilt, and a Contango/Backwardation term-structure badge.
  - **Topbar `Sigma` Daily Move Ruler (`LiveMap.tsx`)**: Displays `Move: ±X.XXσ` vs `prev_close` by reusing the shared `volSurface` payload (0 extra `/chains` requests).
- **Phase 3 (`0757f70`): GEX/VEX Exposure-Weighted Price Center Trajectory**:
  - **Exposure Center Engine & Archive (`gexlab/exposure_center.py`, `gexlab/replay_archive.py`)**: Computes GEX/VEX exposure-weighted price center trajectories with `Top P25` default and `Full` toggle, weighted `±1σ` bands, `09:30-09:45 ET` Opening Window Envelope, and atomic daily `centers.json` persistence (0 extra `/chains` requests).
  - **Lazy-Loaded `Centers` Tab (`CentersChart.tsx`, `HeatViews.tsx`)**: Adds a code-split `Centers` tab powered by `lightweight-charts@^4.2.3` with `Futures Equivalent` support.

### Changed
- Bumped `APP_VERSION` in `gexlab/config.py` and `version` in `web/package.json` to `2.1.0` (leaving `MODEL_VERSION = "1.1"` and `GATE_VERSION = "1.3"` unchanged).

## [2.0.0] - 2026-12-24

First full major milestone release of **Edge Greeks Lab**, superseding `v1.7.2-plus.1`.
Built on upstream `simonro/Edge-GEX-Lab@v1.7.2` (`d606559`) while preserving core GEX math, capture eligibility gates, and `gexlab.db` schema.

### Added
- **Dynamic Nodes & Velocity Engine (`gexlab/node_dynamics.py`, `GET /api/nodes/dynamics`)**:
  - Window-scoped node classification: `KING ★`, `Gatekeeper` (`GK`, strictly between spot and King, `|GEX| >= 25% |King|`, max 3), `G+`, `G-`, and `ATM` with `% of King` and absolute rank.
  - Multi-window velocity (`Δ1m / 5m / 15m / 1h`) with tolerance-aware baseline matching, `building / fading / flip / flat` trends, multi-window `Halo` indicator, and top-3 `Building` / `Fading` `Movers` summary.
  - Pre-market, after-hours, and ETH EOD anchoring (`eod_snapshot → chain_fallback → none`) with `ATM` re-anchoring to live spot / implied spot and `spot_delta`.
  - Deterministic demo mode velocity and `preview_eod=1` URL/query preview support.
- **Single-Frame EOD Archive & 60m Rolling Ring (`gexlab/replay_archive.py`)**:
  - Replaced high-frequency per-minute `<HHMM>.npz` sidecar writes with atomic daily single-frame `data/replay/<YYYY-MM-DD>/t_<TICKER>/eod.npz` snapshots (`is_final_close` for `>= 15:50 ET`).
  - Added thread-safe 65-minute in-memory rolling ring strictly isolated by `(ticker, day_iso)` and `load_latest_eod()` lookup (keeping `gexlab/heatmap.py` untouched).
- **Split / Matrix Node Dynamics UI (`web/src/components/NodeDynamicsBar.tsx`, `ContourMatrix.tsx`, `SplitView.tsx`)**:
  - `EodAnchorBanner` (`Final Close` / `Intraday EOD` / `Chain Fallback`) with futures-equivalent conversion.
  - Collapsible horizontally scrollable `Movers` chip strip with click-to-pin bidirectional linking.
  - Compact role pills (`★ / G+ / G- / GK / ATM`), `All | Top 20 | Key` focus filter (always preserves `SPOT`/`ATM` without shifting heatmap normalization), `Δ 1m | 5m | 15m | 1h` selector, and rightmost `Δ` column with `Halo` micro-indicator.
- **Split Dealer View (`SplitView.tsx`)**:
  - Viewport-fitted side-by-side layout pairing `Contour Matrix` with the interactive `Dealer Chart · PULSE` SVG panel, bidirectional hover/pin linking, and deduplicated level labels.
- **Volatility Surface Panel (`VolPanel`, `gexlab/vol_api.py`)**:
  - Term structure (ATM IV by expiry), 25Δ skew, RV20 vs IV / VRP, and IV Rank / Percentile backed by a local daily SQLite archive (`data/vol_history.db`).
- **VEX & GEX-VEX Alignment**:
  - Pure Black-Scholes `vanna()` (`gexlab/engine/bsm.py`) with 0DTE `T < 0.5h` clamp guardrail, `GEX | VEX | Align` 3-state matrix toggle, live `Vol drift` context badge, `?` reading guide, and `vex_peak` on `ContourCard`.
- **SPX ETH / `/ES`-Implied Non-RTH Refresh**:
  - Non-RTH SPX valuation driven by front `/ES` quotes and persisted base-chain fallback (`data/cache/eth_base_SPX.json`) without polluting live recorder/evolution buffers.
- **OI=0 · Volume Fallback (M1)**:
  - Cell-level volume fallback indicators and visible fallback counts when live open interest reports `0` post-open.
- **Futures Equivalent Conversion**:
  - Wired `FutConv` across `ContourMatrix`, `ContourCard`, `SplitView`, and `EodAnchorBanner`.

### Changed
- **Rebranding & Version Identity**:
  - Rebranded logo, favicon, HTML title, README header, and `UpdateBanner` copy to **Edge Greeks Lab**.
  - Bumped `APP_VERSION` in `gexlab/config.py` and `version` in `web/package.json` to `2.0.0` (leaving `MODEL_VERSION = "1.1"` and `GATE_VERSION = "1.3"` unchanged).
  - Pointed `UPDATE_REPO` to `chuchin1122/Edge-Greeks-Lab` so release update checks track this repository using semver-compatible tags (`v2.0.0`).
- **ContourMatrix UX & Refresh Motion**:
  - Compacted header to 2 rows with a slim dark scrollbar, unified explanatory tooltips with portal-based `<DarkTip>`, and kept subtle SWR refresh motion enabled by default (`prefers-reduced-motion` aware).
  - Kept `ContourCard` expanded by default and refined single-line lead formatting.

### Fixed
- Hardened 0DTE evolution and M1 volume-fallback boundaries across live frames and prevented prior-session evolution leaks via strict `session_date` matching.
- Clarified expiry scope in `ContourMatrix` and highlighted selected expiry columns.
- Replaced residual non-English 0DTE tooltip labels in `ContourMatrix` with 100% English copy.
- Removed duplicate native `title` tooltips where portal `<DarkTip>` is rendered.

### Summary vs Upstream `v1.7.2`
Across 30+ commits since `d606559`, Edge Greeks Lab adds multi-Greeks matrix analytics (`VEX`/`Align`), intraday evolution & velocity rings, node tiering (`KING`/`GK`/`G+`/`G-`/`ATM`), EOD anchoring, Split dealer view, Volatility surface panel, ETH `/ES`-implied SPX refresh, Futures-equivalent display wiring, and unified dark terminal UX on top of the untouched upstream GEX engine.

## [1.7.2-plus.1] - 2026-12-22

Initial community fork baseline on top of `simonro/Edge-GEX-Lab@v1.7.2` (`d606559`).

### Added
- `nightwatch-contour` adapter (`/api/contour`, `/api/contour/matrix`) and `ContourCard` structure diagnostics.
- Magma & Diverging `Contour Matrix` view under **Board** (`Classic / Matrix` toggle).
- Intraday 0DTE evolution (`/api/contour/evolution`) with inline `Δ%` pills from live `.npz` snapshots.
- Wheelhouse offline fallback documentation for pinned `nightwatch-contour`.

---

Upstream base: `simonro/Edge-GEX-Lab@v1.7.2` (`d606559`)
