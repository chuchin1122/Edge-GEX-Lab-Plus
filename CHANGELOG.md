# Changelog

All notable changes to **Edge Greeks Lab** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.3.2] - 2026-12-26

Patch release `v2.3.2` adds an integrated, zero-API bilingual module guide and trading playbook drawer (`PlaybookDrawer`) on top of `v2.3.1` (`f90f090`).
Zero backend changes and minimal upstream glue (only 2 lines added in `web/src/screens/LiveMap.tsx`).

### Added
- **Bilingual `PlaybookDrawer` Guide (`12319a2`)**: Added `web/src/lib/playbook.ts`, `web/src/components/PlaybookDrawer.tsx`, and `web/src/components/PlaybookDrawer.css`, reusing the existing `<Drawer>` portal. Includes concise 6-field cards for 11 modules (`Live Map`, `Contour Matrix`, `Split & Dealer Chart`, `Dynamic Nodes`, `Charm Basins`, `Exposure Centers`, `Probability Cone`, `Volatility Panel`, `VarSwap (~XD) & Skew Prem`, `Topbar Sigma Ruler`, and `Guard`), a methodology tier disclaimer (Class 4 OI + optional `+Vol` + assumption-free pricing), and a 3-step live routine.
- **Toolbar `? Guide` & Language Toggle (`12319a2`)**: Added a compact `? Guide` button beside `<AlertGuard />` in `LiveMap.tsx`, automatic context focus matching the active view (`map`, `board`, `split`, `centers`, `vol`, `session`, `profiles`, `pane`), and a persisted `EN | 中文` toggle (`gexlab.playbookLang`, defaulting to `en` with `EN` on the left).

### Changed
- Bumped `APP_VERSION` in `gexlab/config.py` and `version` in `web/package.json` to `2.3.2` (leaving `MODEL_VERSION = "1.1"` and `GATE_VERSION = "1.3"` unchanged).

## [2.3.1] - 2026-12-26

Patch release `v2.3.1` adds a standalone cyan brand interaction theme layer (`web/src/styles/brand-theme.css`) and polishes `Data sources` status states and top alert banner spacing on top of `v2.3.0` (`6e31a0f`).
Zero backend changes and zero edits to upstream `.css` or `.tsx` files (only 1 import line added in `web/src/main.tsx`); financial semantic `--green` / `--green-dim` / `--green-deep` tokens remain untouched.

### Added
- **Standalone Cyan Brand Accent Layer (`1ba2635`)**: Added `web/src/styles/brand-theme.css` imported from `web/src/main.tsx` with decoupled `--brand-accent` tokens (`#22d3ee`, hover `#67e8f9`, dim `#0e7490`, deep `#083344`, dark ink `#050a0f`) covering `:focus-visible`, `.topbar-progress`, active navigation, `.update-banner`, `.chip`/`.seg`/`.btn.primary`, table row highlights, `VoiceAlerts`, `AlertGuard` (with `:root` specificity and `:not(.sev-warn):not(.sev-critical)` guards), the active `Countdown` progress ring, and normal online `.dot` indicators.

### Fixed
- **`Data sources` Status State Specificity (`5f67dea`)**: Tightened `.dot` override to `.dot:where(:not(.stale):not(.closed):not(.eth))` so `Sign-in ending` (amber) and `Standby` (gray) dots retain their semantic colors, and added `.source-state.ok` cyan styling for `Connected` text and dot.
- **Top Alert Banner Bottom Spacing (`b67632b`)**: Restored `margin-bottom: 14px` on `.update-banner.warn` inside `brand-theme.css` so warning banners no longer touch the ticker bar below.

### Changed
- Bumped `APP_VERSION` in `gexlab/config.py` and `version` in `web/package.json` to `2.3.1` (leaving `MODEL_VERSION = "1.1"` and `GATE_VERSION = "1.3"` unchanged).

## [2.3.0] - 2026-12-26

Release `v2.3.0` introduces **Charm Basins** potential field analytics, near-term **`1/K^2` VarSwap IV & Skew Premium**, a **55s SWR memory query cache** for instant tab switching, and unified **`Dealer Chart`** candle colors on top of `v2.2.1` (`45ca03a`).
Zero extra `/chains` requests and zero changes to core GEX math (`bsm.py`, `gex.py`), `service.py`, `futures.py`, `heatmap.py`, `store.py`, or `gexlab.db` schema.

### Added
- **Charm Basins Potential Field (`3de1f0a`, `747d340`)**: Added isolated vectorized engine `gexlab/charm_basins.py` and read-only route `GET /api/charm/basins` (0 extra `/chains` requests, `0.5h` 0DTE clamp guardrail, multi-leg `net_to_gross_ratio` cancellation transparency, and prominence-filtered attractors/repellers). Added persistent `Basins` toggle in `SplitView` `Dealer Chart` overlaying top 2 `MAG` / `REP` levels (Futures Equivalent aware) and an aligned ultra-narrow `U(S)` potential strip with `Cone` breathing gap.
- **Near-Term `1/K^2` VarSwap IV & Skew Premium (`a82c25c`)**: Added `compute_varswap_iv()` in `gexlab/engine/vol_surface.py` on the same expiry as `ref_pt` (Cboe double-zero-bid truncation, `>= 4` valid wings per side, `r = 0.0`, `wing_truncated` flag) and expanded `VolPanel` to a 5-column KPI row with honest `VarSwap (~XD)` naming and `Skew Prem` readout.
- **55s SWR Memory Query Cache (`590fdea`)**: Added `web/src/lib/queryCache.ts` and shared `apiKeys` in `web/src/api/client.ts` for read-only GET endpoints (`/api/contour/matrix`, `/api/contour/evolution`, `/api/nodes/dynamics`, `/api/heatmap`, `/api/centers/trajectory`, `/api/vol/surface`, `/api/futures`, and `/api/charm/basins`), delivering 0ms tab switches, shared `Board`/`Split` matrix cache, background revalidation, and cache-bypassing manual `Refresh`.

### Changed
- **Unified `Dealer Chart` Candle Palette (`4dedec2`)**: Reused `CANDLE_UP` and `CANDLE_DOWN` exported from `HeatViews.tsx` inside `SplitView.tsx` so `Dealer Chart` matches the global `Session` candle style.
- Bumped `APP_VERSION` in `gexlab/config.py` and `version` in `web/package.json` to `2.3.0` (leaving `MODEL_VERSION = "1.1"` and `GATE_VERSION = "1.3"` unchanged).

## [2.2.1] - 2026-12-26

Patch release `v2.2.1` applies 9 targeted frontend and backend P1 hardening fixes (`7ff8e0e`) on top of `v2.2.0` (`2fe77d3`) with zero upstream core intrusion and zero changes to `bsm.py`, `gex.py`, `store.py`, or `gexlab.db` schema.

### Fixed
- **`LiveMap` 4Hz Rerender (`web/src/screens/LiveMap.tsx`)**: Switched `useNow` to `useNow(!paused && fetchedAt !== null, 1000)` and aligned countdown progress dependencies and SVG ring transition to 1s.
- **Sticky Panel Topbar Offset (`SplitView.css`, `VolPanel.css`)**: Updated `.sv-sticky-panel` and `.vp-sticky-panel` to `top: calc(var(--topbar) + 12px)` and tied viewport height deductions to `var(--topbar)` so sticky panels clear the 54px topbar.
- **Stale Response Guards (`SplitView.tsx`, `ContourMatrix.tsx`)**: Added `positions` and optional-safe `range_pct` guards on `mx`/`d`, and `window` guards on `nd`, eliminating brief cross-parameter mismatches during switches.
- **`Guard` Timers, Eval Key & Sign-Flip Alerts (`AlertGuard.tsx`, `alertGuard.ts`)**: Moved toast timer scheduling/clearing outside the `setToasts` state updater via `toastsRef` (StrictMode-safe), added suppression/feed/sigma/velocity flags to `evalKey`, and added explicit `trend === "flip"` detection with `FLIP` badge and `"flipped"` copy.
- **`AbortError` Passthrough (`web/src/api/client.ts`)**: Rethrew aborted fetch errors instead of masking them as `ApiError(0, OFFLINE)`.
- **RV20 Disk Cache Validation (`gexlab/engine/vol_surface.py`)**: Validated JSON root `dict` type and finite non-bool `_ts` in `_read_rv_disk()` and `get_rv20()`, falling back cleanly on corrupt cache files.
- **`vol_archive` WAL, Read-Only Queries & Finite Guards (`gexlab/vol_archive.py`)**: Enabled `PRAGMA journal_mode=WAL` with `timeout=15.0` on writes, switched `iv_rank_stats()` to read-only URI mode without DDL, and rejected non-finite/bool IV inputs (never clamping `NaN` to `100.0`).
- **Exposure Center Backfill Gating & Spot Guard (`gexlab/exposure_center.py`)**: Gated `_backfill_from_heatmap()` persistence on `not config.is_demo()`, `replay_archive.enabled()`, and `allowed_tickers()`, and guarded `build_trajectory()` against non-finite/non-positive `live_spot`.
- **Replay Archive Monotonic Writes, Early Close & Prune Locking (`gexlab/replay_archive.py`)**: Added per-`(root, sym, day)` locking and monotonic `t_utc >= last_t` guard for `eod.npz`, optional `close_et_min` for early-close sessions, `_PRUNE_LOCK` with mark-on-success semantics, and `math.isfinite()` checks for `spot`/`at_s`.

### Changed
- Bumped `APP_VERSION` in `gexlab/config.py` and `version` in `web/package.json` to `2.2.1` (leaving `MODEL_VERSION = "1.1"` and `GATE_VERSION = "1.3"` unchanged).

## [2.2.0] - 2026-12-25

Release `v2.2.0` adds Phase 4 local guardrails (`Guard`), Matrix/Split UX polish (compact `OI | +Vol` toggle in `Split`, converged time selector, and index/futures tooltip conversion), and backend/frontend P1 hardening on top of `v2.1.0` (`b12b7dc`).
Zero extra `/chains` requests and zero changes to core GEX math (`bsm.py`, `gex.py`), `store.py`, or `gexlab.db` schema.

### Added
- **Phase 4 Local Guardrails (`Guard`, `53c1922`)**: Pure frontend `alertGuard` engine, topbar shield chip + popover, non-blocking toast stack, Wall Proximity / Velocity / Sigma Breach rules with cooldown and hysteresis, ETH/EOD suppression gates, optional `voice.ts` TTS reuse, and demo self-test controls.
- **`Split` View `OI | +Vol` Toggle (`5cb4c76`)**: Added a compact `OI | +Vol` position-basis switch in the `Split` toolbar left of `GEX | VEX | Align` (rendered only in `Split` view to avoid duplicating `Board` controls).
- **`Matrix` Tooltip Equivalents (`c38101d`, `506aee4`)**: Added real-time `~SPX / ~NDX` equivalent prices in `SPY / QQQ` Index mode tooltips and explicit underlying ticker labels in Futures mode tooltips.

### Changed
- **Converged Matrix / Split Time Selector (`05a1997`)**: Unified controls around a single primary `Δ 1m | 5m | 15m | 1h` selector; `0DTE` evolution baseline follows automatically (`Auto`: `1m -> 5m`, `5m -> 5m`, `15m -> 15m`, `1h -> 60m`) and shows a compact `0DTE Auto | 30m | Open` override only when `0DTE` is active and non-ETH.
- Bumped `APP_VERSION` in `gexlab/config.py` and `version` in `web/package.json` to `2.2.0` (leaving `MODEL_VERSION = "1.1"` and `GATE_VERSION = "1.3"` unchanged).

### Fixed
- **Backend Concurrency & Archive Hardening (`05a1997`)**: Added per-`(ticker, day)` bucket locking and merge-on-backfill for `centers.json`; reused `atomic_write_bytes` for `eod.npz` and `rv20_cache.json` (under `_RV_LOCK`); blocked ETH, non-RTH, and `stale` chains from overwriting `vol_history.db`; decoupled `exposure_center.record_column()` from `eod.npz` write errors; and aligned `/api/vol/surface` error fallback payloads with `VolSurfaceView`.
- **Frontend Races & UX Fixes (`05a1997`)**: Eliminated duplicate `/api/contour/matrix` requests in `SplitView` via controlled `matrixData`; incremented `seq.current` in `useAsync` disabled/cleanup paths and guarded `LiveMap` `fetchedAt` updates by ticker; fixed cross-ticker futures conversion and transient `live` reset-key clearing in `AlertGuard`; and bound `CentersChart` responses to request params before updating `fitKeyRef` and calling `fitContent()`.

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
