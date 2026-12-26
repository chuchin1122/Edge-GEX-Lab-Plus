// Typed shapes for the Edge GEX Lab API, contract v1.
// Times are ISO 8601 UTC strings. GEX values are dollars of delta change per 1% move.

export type FeedKind = "opra" | "indicative" | "cboe_delayed" | "schwab" | "demo";

// Data sources panel (GET /api/sources). state: connected | expiring (Schwab, under 2 days of sign-in left) |
// signed_out | no_keys | not_installed | off | error | standby | cooling (Cboe) | unused | demo.
export type SourceId = "alpaca" | "schwab" | "cboe" | "occ";
export interface DataSource {
  id: SourceId;
  name: string;
  required: boolean;
  state: string;
  tickers: string[];
  delay: string;
  detail: string;
  setup: string;
  hours_left?: number | null;
  last_error?: string | null;
}
export interface DataSources {
  sources: DataSource[];
  routes: Record<string, SourceId | "demo" | null>; // which source each pinned ticker uses right now
  // tickers whose source can be picked (SPX: auto, schwab, alpaca), with the saved choice; empty in demo mode
  choices?: Record<string, { value: "auto" | SourceId; options: ("auto" | SourceId)[] }>;
  schwab_signin: { available: boolean; local_only: boolean };
}
export type Regime = "positive" | "negative" | "neutral";
export type CaptureStatus = "eligible" | "late" | "invalid" | "missed" | "future";

// GET /api/update: is a newer release out? Checked at most once a day; enabled false in demo mode or when opted out.
export interface UpdateInfo {
  enabled: boolean;
  current: string;
  latest: string | null;
  available: boolean;
  url: string;
  title: string;
  checked_at: string | null;
  error: string | null;
}

export interface Health {
  status: string;
  demo: boolean;
  feeds: { alpaca_options: "opra" | "indicative" | null; stocks: "sip" | "iex" | null; cboe: boolean };
  market_open: boolean;
  last_frozen_capture: { ticker: string; date: string; status: CaptureStatus } | null;
  rate: { used_last_min: number; cap: number };
  // false when no Alpaca keys are set: SPY, QQQ and stocks cannot load, SPX and NDX still do
  keys_configured?: boolean;
  // Newest frozen capture per pinned ticker, with its stored invalid-contract counts by reason.
  latest_captures?: {
    ticker: string;
    date: string;
    status: CaptureStatus;
    reason: string | null;
    // gate that judged the capture: "1.2" reads gex_coverage_pct, "1.1" oi_coverage_pct, "1.0" (older rows) coverage_pct
    gate_version?: string | null;
    oi_coverage_pct?: number | null;
    gex_coverage_pct?: number | null;
    // contract count within 10% of spot: the 1.0 gate number, a diagnostic under 1.1
    coverage_pct: number | null;
    eligible_count: number | null;
    valid_count: number | null;
    invalid_counts: Record<string, number> | null;
  }[];
  calendar?: {
    source: "alpaca" | "alpaca_cache" | "weekday_fallback" | "demo" | string;
    fetched_at: string | null;
    covered: [string, string] | null;
    degraded: boolean;
    last_error: string | null;
  };
}

export interface Tickers {
  pinned: string[];
}

export interface SearchHit {
  symbol: string;
  name: string;
  source: string;
}

export interface Expiration {
  date: string;
  dte: number;
  settlement: "AM" | "PM";
  settlements?: ("AM" | "PM")[];
  kind: "daily" | "weekly" | "monthly" | string;
  /** Last settlement instant of the date (UTC ISO, early closes respected); absent from older payloads. */
  settles_at?: string;
}

export interface Expirations {
  ticker: string;
  window_days: number;
  expirations: Expiration[];
}

export interface StrikeRow {
  strike: number;
  call_gex: number;
  put_gex: number;
  net_gex: number;
  call_oi: number;
  put_oi: number;
}

export interface MapLevels {
  call_wall: number | null;
  put_wall: number | null;
  zero_gamma: number[];
  nearest_zero_gamma: number | null;
  /** null when the map has no usable quotes (`quotes.usable` false). */
  regime: Regime | null;
}

export interface FrozenToday {
  captured_at: string;
  status?: CaptureStatus;
  reason?: string | null;
  call_wall: number | null;
  put_wall: number | null;
  nearest_zero_gamma: number | null;
}

/** Net GEX next to what normally trades. Contract section "Net GEX magnitude". */
/** Net GEX for a typical day: the hedge for a 1-ATR move (linear). SPX/NDX use the ETF's ATR%. */
export interface MagnitudePerAtr {
  atr_pct: number | null;
  atr_usd: number | null;
  atr_symbol: string;
  atr_basis: "own" | "etf" | null;
  atr_pct_basis: "spot" | "etf_close" | "last_close" | null;
  atr_label: string | null;
  atr_note: string | null;
  atr_sessions: number | null;
  atr_window: { first: string | null; last: string | null } | null;
  atr_source: string | null;
  atr_reason: string | null;
  hedge_per_atr_usd: number | null;
  pct_of_adv_per_atr: number | null;
  method: string;
}

/** Gross GEX: abs(call GEX) + abs(put GEX), same expiries. net_to_gross is 0..1. */
export interface MagnitudeGross {
  per_1pct_usd: number;
  pct_of_adv: number | null;
  hedge_per_atr_usd: number | null;
  pct_of_adv_per_atr: number | null;
  net_to_gross: number | null;
  note: string;
}

export interface Magnitude {
  adv_usd: number | null;
  adv_basis: "own" | "none" | null;
  adv_label: string | null;
  adv_sessions: number | null;
  adv_window: { first: string | null; last: string | null } | null;
  adv_source: string | null;
  adv_reason: string | null;
  hedge_per_1pct_usd: number;
  pct_of_adv: number | null;
  hedge_for_move: { move_pct: number; usd: number }[];
  hedge_for_move_method: string;
  percentile: number | null;
  /** why there is no percentile (volume on) */
  percentile_note?: string;
  percentile_value: number;
  percentile_basis: string;
  history_n: number;
  history_min: number;
  ticks_pct: number[];
  explainer: string;
  per_atr?: MagnitudePerAtr | null;
  gross?: MagnitudeGross | null;
  index_note?: string;
}

/** Vol Drift: ATM IV of the nearest expiry with three full trading days left, against the session's first reading.
 *  Contract section "Vol Drift and DEX". Display only. */
export interface VolDrift {
  available: boolean;
  reason: string | null;
  expiry: string | null;
  settlement: "AM" | "PM" | null;
  session: string;
  current: { iv_pct: number; ts: string; spot: number; k_lo: number; k_hi: number; iv_lo_pct: number; iv_hi_pct: number; usable: number } | null;
  /** source: recorder (first stored capture of the session), app (first value this app computed), demo (fixture). */
  reference: { iv_pct: number; ts: string; data_ts: string | null; source: "recorder" | "app" | "demo"; kind: "snapshot" | "frozen" | null } | null;
  reference_reason: string | null;
  /** current minus reference, vol points, rounded to 0.1: the number the label reads */
  change_pts: number | null;
  label: "rising" | "falling" | "flat" | null;
  /** half width of the flat band, vol points: max(flat_min_pts, flat_rel x reference IV); null without a reference */
  threshold_pts: number | null;
  flat_min_pts: number;
  flat_rel: number;
  regime: "positive" | "negative" | "neutral" | null;
  pairing: string | null;
  tested: boolean;
  chip: string;
  method: string;
  reference_method: string;
  clock_note: string;
}

/** DEX: delta * OI * 100 * spot over the selected expiries. net = calls minus puts (put delta is negative), plus unsigned sides. */
export interface Dex {
  available: boolean;
  reason: string | null;
  net_usd: number | null;
  call_usd: number | null;
  put_usd: number | null;
  contracts: number;
  oi_date: string | null;
  caveat: string;
  method: string;
}

export interface OiSource {
  kind: "occ" | "cboe" | "alpaca" | "schwab" | null;
  label: string | null;
  /** inferred: Cboe date inferred as the prior session; matches_alpaca: Cboe numbers equal Alpaca's dated OI; reported: Alpaca. */
  basis: "inferred" | "matches_alpaca" | "reported" | null;
  oi_date: string | null;
  alpaca_oi_date: string | null;
  /** set when Cboe OI was wanted but not used, with the reason */
  fallback_reason: string | null;
  matched: number | null;
  total: number | null;
  differ_frac: number | null;
  payload_ts: string | null;
}

export interface EthImpliedInfo {
  futures_symbol: string;
  futures_price: number;
  basis: number;
  basis_source: string;
  implied_spot: number;
  quote_ts: string;
}

export interface GexMap {
  ticker: string;
  /** the positions switch: asked for, and really used ("oi" when there is no volume for today yet) */
  positions?: HeatPositions;
  positions_used?: HeatPositions;
  volume_available?: boolean;
  as_of: string;
  model_version: string;
  /** basis: last_trade (in session), regular_close (market closed: official session close), payload (Cboe),
   *  prior_close (Cboe with the market open but the index value from before today's open; ts is the index's own time),
   *  eth_es_implied (non-RTH ETH derived from live /ES minus basis). */
  spot: { price: number; ts: string; source: string; basis?: "last_trade" | "regular_close" | "payload" | "prior_close" | "parity" | "eth_es_implied" };
  /** The one clock T is measured from. label is set only when the market is closed. */
  valuation?: { ts: string; basis: "quote_time" | "session_close" | "eth_es_implied"; label: string | null };
  feed: {
    kind: FeedKind;
    label: string;
    stale: boolean;
    market_open: boolean;
    session_mode?: "rth" | "eth_es_implied" | "closed";
    eth_implied?: EthImpliedInfo | null;
    last_success: string | null;
    data_ts?: string | null;
  };
  oi_date: string | null;
  /** Open interest vendor (model 1.1). kind cboe for SPX/NDX and, unless Cboe failed, for SPY, QQQ and stocks; label is
   *  "OI: Cboe (prior session, inferred)", "OI: Cboe (matches Alpaca, Oct 15)" or "OI: Alpaca (Oct 15)". null in demo. */
  oi_source?: OiSource | null;
  /** eligible/valid/pct: contract count within 10% (diagnostic). oi_pct: share of the OI within oi_band_pct of spot on valid contracts (gate 1.1, diagnostic).
   *  gex_pct: share of the estimated |GEX| within oi_band_pct on valid contracts, the gate 1.2 number; gate_pct: its threshold (98). */
  coverage: {
    eligible: number;
    valid: number;
    pct: number;
    oi_pct?: number | null;
    gex_pct?: number | null;
    oi_band_pct?: number;
    gate_version?: string;
    gate_pct?: number;
  };
  signed: boolean;
  strikes: StrikeRow[];
  by_expiry: { expiry: string; contracts: number; valid?: number; valid_pct: number; net_gex: number }[];
  totals: { call_gex: number; put_gex: number; net_gex: number };
  /** null when the reference could not be built; absent from older payloads. */
  magnitude?: Magnitude | null;
  /** null only when the block could not be built; absent from older payloads. */
  vol_drift?: VolDrift | null;
  dex?: Dex | null;
  /** The day's 0DTE straddle move band (display only). Absent from older payloads. */
  straddle_move?: StraddleMove | null;
  /** usable false: no valid contract within 10% of spot, so the levels are unavailable, not neutral or zero.
   *  reason "no_live_quotes": no bid, ask or IV anywhere in the selection (Cboe's first minutes after the open). */
  quotes?: { usable: boolean; reason: "no_live_quotes" | "no_usable_contracts" | null; live: number };
  levels: MapLevels;
  profile_curve: { spot: number; net_gex: number }[];
  frozen_today: FrozenToday | null;
  /** SPX/NDX only (null otherwise): the index now, estimated from the live SPY/QQQ trade, because Cboe's value runs
   *  about 15 minutes behind. The readings (regime ... at_flip) are present only when available and quotes are usable. */
  live_spot?: LiveSpot | null;
  /** Today's 10:00 frozen capture is missing, late or invalid: the reason in plain words. Null or absent when fine. */
  capture_alert?: { kind: "missing" | "late" | "invalid"; text: string } | null;
  lead: string;
  warnings: string[];
}

export interface StraddleBand {
  move: number;
  spot: number;
  upper: number;
  lower: number;
  expiry: string;
  strikes: number[];
  straddles: number[];
  feed: string;
  /** ISO time the band was frozen (the first valid straddle at or after 10:00 ET); null before 10:00 (live band). */
  anchored_at: string | null;
}

/** phase anchored: band is the day's band. pre_anchor: band is live until 10:00. pending: open, nothing valid yet.
 *  none: closed with no band today. live.move is what the straddle charges now ("left"). */
export interface StraddleMove {
  phase: "anchored" | "pre_anchor" | "pending" | "none";
  band: StraddleBand | null;
  live: { move: number | null; at: string | null; reason: string | null } | null;
  reason: string | null;
  reason_text: string | null;
  demo?: boolean;
}

export interface LiveSpot {
  available: boolean;
  reason: string | null;
  etf: string;
  delayed_price: number;
  delayed_time: string | null;
  price?: number;
  ts?: string;
  age_s?: number;
  diff?: number;
  diff_pct?: number | null;
  method?: string | null;
  regime?: "positive" | "negative" | "neutral";
  call_gex?: number;
  put_gex?: number;
  net_gex?: number;
  nearest_zero_gamma?: number | null;
  at_flip?: boolean;
  flip_band?: number;
}

export interface CaptureRow {
  date: string;
  ticker: string;
  status: CaptureStatus;
  captured_at: string | null;
  contracts: number | null;
  // contract count within 10% of spot: the 1.0 gate number, a diagnostic under 1.1
  coverage_pct: number | null;
  // gate that judged the capture ("1.0" for rows before protocol v1.1). Each gate reads its own number:
  // 1.2 gex_coverage_pct (share of estimated |GEX| within 5% held by valid contracts), 1.1 oi_coverage_pct
  // (share of OI within 5%), 1.0 coverage_pct. The others are stored diagnostics.
  gate_version?: string | null;
  oi_coverage_pct?: number | null;
  gex_coverage_pct?: number | null;
  hash: string | null;
  input_digest?: string | null;
  reason?: string | null;
  valid?: number | null;
  // contracts inside the coverage band that were not usable, by reason (stored per capture)
  invalid_counts?: Record<string, number> | null;
  // the after-close processing step (16:20 ET) has run for this session
  processed?: boolean;
  // its outcome for the studies (SPY, QQQ): complete = analyzed AND counted by the cohort, excluded = left out
  // for study_reason (analysis reasons and cohort reasons, comma separated)
  study_status?: "complete" | "excluded" | null;
  study_reason?: string | null;
}

export type LevelFamily =
  | "call_wall"
  | "put_wall"
  | "zero_gamma"
  | "round"
  | "prior_high"
  | "prior_low"
  | "prior_close"
  | "pm_high"
  | "pm_low"
  // display only, never sent by the API: a call wall and a put wall on the same strike, drawn once
  | "call_put_wall";

export interface Bar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Comparator {
  family: LevelFamily;
  price: number;
  label: string;
}

export interface Touch {
  family: LevelFamily;
  price: number;
  time: string;
  approach: "from_below" | "from_above";
  gap_through: boolean;
  reaction_atr: number | null;
  counted?: boolean;
  excluded_reason?: "gap_through" | "horizon_incomplete" | null;
}

export interface Behavior {
  regime: Regime | null;
  trend_efficiency: number | null;
  range_atr: number | null;
  realized_vol: number | null;
  vwap_crosses: number | null;
  close_location: number | null;
  variance_ratio: number | null;
  atr: number | null;
  baseline_prior_range_atr?: number | null;
  baseline_open_vol?: number | null;
  spot_vs_flip?: "above" | "below" | "at" | "no_flip";
  missing_minutes?: number | null;
}

export type StudyStatus = "complete" | "excluded" | "pending" | "not_applicable";

export interface ReplayStudy {
  status: StudyStatus;
  eligible: boolean;
  reasons: string[];
  capture_status: CaptureStatus | null;
  missing_minutes: number | null;
  bars_through: string | null;
  prepared_at: string | null;
}

export interface ReplaySnapshot {
  time: string;
  spot?: number;
  call_wall: number | null;
  put_wall: number | null;
  nearest_zero_gamma: number | null;
  net_gex: number;
  status?: CaptureStatus;
  status_reason?: string | null;
  spot_ts?: string | null;
  index_ts?: string | null;   // SPX/NDX: the index value's own time (Cboe last_trade_time)
  used?: boolean;
}

export interface ReplayDates {
  ticker: string;
  dates: string[];
  processed?: string[];
}

export interface Replay {
  ticker: string;
  date: string;
  resolution: "1m" | "15m";
  // History audit-fix: GET /api/replay is a pure reader. processed:false means the after-close
  // processing step has not stored this session yet.
  processed?: boolean;
  processed_at?: string | null;
  session?: { date: string; is_session: boolean; open: string; close: string; early_close: boolean; calendar_source: string; completed: boolean } | null;
  window?: { start: string; end: string } | null;
  study?: ReplayStudy | null;
  levels_tested?: { family: LevelFamily; price: number; status: "touched" | "gap_through" | "not_touched" | "excluded_inside_band" | "no_data"; excluded_reason: string | null }[];
  inputs?: Record<string, unknown> | null;
  atr_source?: Record<string, unknown> | null;
  vwap_source?: "provider_vw" | "typical_price_fallback" | null;
  bars: Bar[];
  // every regular minute from 09:30 to the exchange close is present (only then is the last bar the close)
  bars_complete?: boolean;
  vwap: { t: string; v: number }[];
  frozen: {
    captured_at: string;
    status: CaptureStatus;
    spot: number;
    call_wall: number | null;
    put_wall: number | null;
    zero_gamma: number[];
    net_gex: number;
    gross_gex?: number | null;
    regime: Regime | null;
    status_reason?: string | null;
    spot_ts?: string | null;
  } | null;
  comparators: Comparator[];
  touches: Touch[];
  behavior: Behavior | null;
  snapshots: ReplaySnapshot[];
  lead: string;
  notes: string[];
}

// The facts sent to the AI (RECAP_VERSION 2.1). Map and replay keep nearest_zero_gamma; the recap payload says gamma flip.
export interface RecapPayload {
  ticker: string;
  date: string;
  weekday: string;
  date_label: string;
  freeze_time: string;
  measured_from: string;
  measured_to: string;
  window: string;
  early_close: boolean;
  capture_status: CaptureStatus | null;
  eligible: boolean;
  exclusion_reasons: string[];
  regime_at_10: Regime | null;
  spot_at_10: number | null;
  call_wall: number | null;
  put_wall: number | null;
  nearest_gamma_flip: number | null;
  gex_levels: { level: string; price: number; status: string }[];
  gex_levels_not_touched: string[];
  notes: string[];
  [key: string]: unknown;
}

export interface Recap {
  ticker: string;
  date: string;
  // processed:false: nothing stored for this session yet; payload is null and source is "none".
  processed?: boolean;
  eligible?: boolean | null;
  reason?: string | null;
  payload: RecapPayload | null;
  text: string;
  source: "ai" | "template" | "none";
  model: string | null;
  validated: boolean;
  rejected: string[];
}

// Results shapes per the contract's "/api/scorecard results" (null until a gate passes).
export type Interval = [number, number];

export interface Study1FamilyResult {
  family: LevelFamily | string;
  gex: boolean;
  first_touches: number;
  sessions_with_touch: number;
  touch_rate: number | null;
  median_reaction_atr: number | null;
  ci90: Interval | null;
  placebo: { events: number; touch_rate: number | null; median_reaction_atr: number | null; ci90: Interval | null } | null;
}

export interface Study1Results {
  sessions: number;
  lead?: string;
  method?: string;
  families: Study1FamilyResult[];
}

export interface Study2SignResult {
  sessions: number;
  median_trend_efficiency: number | null;
  ci90: Interval | null;
  secondary_medians?: Partial<Record<"range_atr" | "realized_vol" | "vwap_crosses" | "close_location" | "variance_ratio", number | null>>;
}

export interface Study2Results {
  lead?: string;
  by_sign: { positive: Study2SignResult; negative: Study2SignResult };
  oos: {
    target: string;
    method: string;
    n_predictions: number;
    mae_baseline: number;
    mae_with_gex: number;
    mae_change_pct: number;
  } | null;
}

// Study 2's primary test since amendment A1 (2026-11-28): trend efficiency against the 10:00 GEX tilt (net / gross).
export interface Study2Tilt {
  role: "primary";
  amendment: string;
  amended_at: string;
  measure: string;
  expected_slope: "negative" | "positive";
  sessions: number;
  gate: number;
  passed: boolean;
  results: {
    sessions: number;
    slope: number | null;
    ci90: [number, number] | null;
    tilt_min: number;
    tilt_max: number;
    oos: Study2Results["oos"];
    lead: string;
    method: string;
  } | null;
}

export interface Scorecard {
  /** capture_gate: the gate new captures are judged by; capture_gates: text of each gate by version. */
  protocol: {
    version: string;
    locked_at: string | null;
    capture_gate?: string;
    capture_gates?: Record<string, string>;
    /** model/input version new captures are computed with, and the OI vendor policy (model 1.1: cboe) */
    model_version?: string;
    oi_source?: string;
    oi_source_note?: string;
    /** true when the Study 1 sample mixes Alpaca-OI and Cboe-OI sessions */
    mixed_oi_sources?: boolean;
  };
  study1: {
    ticker: string;
    sessions: number;
    /** eligible sessions by the gate that judged them, e.g. {"1.0": 1, "1.1": 2} */
    sessions_by_gate?: Record<string, number>;
    /** eligible sessions by open interest vendor, e.g. {"alpaca": 1, "cboe": 4}; rows before the switch are read by feed */
    sessions_by_oi_source?: Record<string, number>;
    gate_sessions: number;
    families: { family: LevelFamily | string; gex?: boolean; first_touches: number; sessions_with_touch: number; gate: number | null; gate_sessions?: number | null }[];
    passed: boolean;
    results: Study1Results | null;
  };
  study2: {
    positive: { sessions: number; after_lock: number; gate: number; gate_after_lock?: number; sessions_by_gate?: Record<string, number>; sessions_by_oi_source?: Record<string, number> };
    negative: { sessions: number; after_lock: number; gate: number; gate_after_lock?: number; sessions_by_gate?: Record<string, number>; sessions_by_oi_source?: Record<string, number> };
    excluded_neutral?: number;
    passed: boolean;
    results: Study2Results | null;
    role?: "secondary";
    tilt?: Study2Tilt;
  };
  lead: string;
  notes?: string[];
}

// ---------- GET /api/tos: the day's 0DTE walls and flip as a thinkScript study (display only) ----------
export interface TosScript {
  ticker: string;
  target: "index" | "futures";
  contract: string | null;
  date: string;
  /** level positions logged today (one when the market is closed) */
  positions: number;
  first_at: string | null;
  script: string;
}

// ---------- GET /api/futures: the Futures view conversion (display only; the map is unchanged) ----------
export interface FuturesContract {
  index: "SPX" | "NDX";
  symbol: string; // "/ESZ26"
  also: string[]; // ["/MESZ26"]: same index, same price
  month: string; // "2026-12"
  label: string; // "Dec 2026"
  expiry: string;
  roll_date: string;
  code: string; // "Z26"
  settlement: string;
  next?: FuturesContract;
}
export interface FuturesParity {
  available: boolean;
  reason: string | null;
  /** True while Cboe's index value is the prior close (before about 09:45 ET): no basis is computed. */
  prior_close?: boolean;
  forward: number | null;
  index_spot: number;
  /** median of basis_raw over the payloads of the last few minutes (basis_window) */
  basis: number | null;
  /** this payload's F - index */
  basis_raw: number | null;
  basis_window: { payloads: number; seconds: number } | null;
  rate: number;
  rate_source: string;
  t_years: number | null;
  strikes: { strike: number; call_mid: number; put_mid: number; forward: number }[];
  usable_pairs: number;
  spread: number | null;
  option_root: string;
  /** alpaca: live parity spot and Alpaca quotes (SPX since 2026-11-20); cboe: the delayed Cboe file. */
  source?: "alpaca" | "cboe" | "schwab";
  option_expiry: string | null;
  settlement: "AM";
  as_of: string | null;
  index_time: string | null;
}
export interface FuturesRatio {
  value: number;
  index_price: number;
  index_time: string;
  etf: string;
  etf_price: number;
  etf_time: string | null;
  lag_s: number | null;
  source: string;
  note: string;
}
export interface FuturesOverride {
  price: number;
  index_value: number;
  index_source: "live_etf_ratio" | "cboe_delayed" | "alpaca_parity" | "schwab" | "demo";
  index_time: string | null;
  delayed: boolean;
  basis: number;
  at: string | null;
  label: string;
}
export interface FuturesView {
  ticker: string;
  index: "SPX" | "NDX";
  etf: string | null;
  available: boolean;
  reason: string | null;
  contract: FuturesContract;
  parity: FuturesParity | null;
  ratio: FuturesRatio | null;
  override: FuturesOverride | null;
  check: { diff: number | null; tolerance: number; warning: boolean } | null;
  basis: { value: number; source: "parity" | "override"; label: string } | null;
  /** futures = round to tick (level * ratio + basis). ratio is 1 for SPX and NDX. */
  convert: { ratio: number; basis: number; tick: number } | null;
  tick: number;
  tolerance: number;
  label: string;
  warnings: string[];
  as_of: string;
  demo: boolean;
}

// ---------- heatmap views (/api/heatmap, display only)
export type HeatView = "board" | "session" | "profiles" | "pane";
export type HeatPositions = "oi" | "oi_vol";

export interface HeatCandle {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface HeatLevels {
  call_wall: number | null;
  put_wall: number | null;
  flip: number | null;
  /** board only: summed call GEX at the call wall and put GEX at the put wall, selected expiries */
  call_wall_gex?: number | null;
  put_wall_gex?: number | null;
}

export interface HeatCandles {
  bars: HeatCandle[];
  source: string | null;
  label: string | null;
  reason: string | null;
  open: string | null;
  close: string | null;
}

export interface HeatSnapshot {
  t: string;
  kind: "live" | "held" | "modeled";
  gex: (number | null)[];
  charm: (number | null)[] | null;
}

export interface HeatMap {
  ticker: string;
  view: HeatView;
  positions: HeatPositions;
  as_of: string;
  spot: number;
  feed: string;
  stale: boolean;
  volume_available: boolean;
  range_pct: number;
  notes: string[];
  /** the positions really shown: "oi" when volume was asked for before the open */
  positions_used?: "oi" | "oi_vol";
  /** session views: false when the session shown is not the chain's own day, so no minute is modeled */
  modeled_allowed?: boolean;
  /** Strikes, highest first. */
  strikes: number[];
  levels: HeatLevels;
  /** board */
  expiries?: { expiry: string; call: (number | null)[]; put: (number | null)[] }[];
  /** session, profiles, pane */
  candles?: HeatCandles;
  now?: { gex: (number | null)[]; charm: (number | null)[] };
  /** profiles: "15", "30", "60"; pane: "15" */
  ago?: Record<string, HeatSnapshot | null>;
  /** with volume on: the minutes ago left out because the lab has no volume saved from then */
  ago_no_volume?: number[];
  /** after the close: the bars, levels and marks come from this saved live minute, not the fresh chain */
  now_from?: { t: string; reason: string };
  /** before today's session: the bars use the latest chain and the saved minutes belong to the last session */
  marks_other_session?: boolean;
  session?: {
    times: string[];
    kind: ("live" | "held" | "modeled")[];
    spot: number[];
    /** net[column][strike] */
    net: (number | null)[][];
    call_wall: (number | null)[];
    put_wall: (number | null)[];
    flip: (number | null)[];
    coverage: number[];
    coverage_min: number;
  };
}

// GET /api/contour: read-only structural annotation (no structural_score, no trade advice).
export interface ContourLevel {
  strike: number;
  net_gex: number;
  position: "above" | "below" | "at_spot" | string;
}

export interface ContourView {
  available: boolean;
  ticker: string;
  positions: HeatPositions;
  source: string;
  reason?: string;
  message?: string;
  formation?: string;
  formation_position?: string | null;
  key_levels?: {
    dominant_wall: ContourLevel | null;
  };
  freshness?: "fresh" | "stale" | "unknown" | string;
  stale?: boolean;
  session_mode?: string;
  eth_implied?: EthImpliedInfo | null;
  unit?: string;
  vex_unit?: string;
  net_gex_total?: number;
  net_vex_total?: number;
  gex_vex_align?: "aligned_pos" | "aligned_neg" | "diverged" | "neutral" | null;
  vex_peak_strike?: number | null;
  vex_peak_net_vex?: number | null;
  aggregation?: {
    warnings?: string[];
    oi_total?: number;
    oi_zero_contracts?: number;
    volume_total?: number;
    oi_all_zero?: boolean;
    volume_fallback?: boolean;
    volume_fallback_cells?: number;
    visible_volume_fallback_cells?: number;
  };
}

// GET /api/contour/matrix: read-only strike x expiry net GEX matrix (same aggregation as /api/contour).
export interface ContourMatrixData {
  available: boolean;
  ticker: string;
  positions: HeatPositions;
  source: string;
  reason?: string;
  message?: string;
  session_date_et?: string;
  generated_at?: string | null;
  spot?: number;
  freshness?: "fresh" | "stale" | "unknown" | string;
  stale?: boolean;
  session_mode?: string;
  eth_implied?: EthImpliedInfo | null;
  feed?: FeedKind | string;
  unit?: string;
  range_pct?: number;
  coverage_window?: {
    min_expiry: string | null;
    max_expiry: string | null;
    expiry_count: number;
    min_dte: number | null;
    max_dte: number | null;
    clipped_strikes: number;
  };
  expirations?: string[];
  strikes?: number[];
  cells?: (number | null)[][];
  cell_vol_fallback?: boolean[][];
  row_totals?: (number | null)[];
  max_abs_cell?: number;
  max_abs_row_total?: number;
  vex_unit?: string;
  vex_min_t_hours?: number;
  vex_cells?: (number | null)[][];
  vex_row_totals?: (number | null)[];
  max_abs_vex_cell?: number;
  max_abs_vex_row_total?: number;
  align_cells?: ("aligned_pos" | "aligned_neg" | "diverged" | "neutral" | null)[][];
  iv_cells?: (number | null)[][];
  cell_vex_clamped?: boolean[][];
  aggregation?: {
    total_contracts?: number;
    valid_contracts?: number;
    skipped_invalid_contracts?: number;
    duplicate_contracts?: number;
    cell_count?: number;
    merged_contracts?: number;
    skip_reasons?: Record<string, number>;
    warnings?: string[];
    oi_total?: number;
    oi_zero_contracts?: number;
    volume_total?: number;
    oi_all_zero?: boolean;
    volume_fallback?: boolean;
    volume_fallback_cells?: number;
    visible_volume_fallback_cells?: number;
  };
}

// GET /api/contour/evolution: read-only intraday evolution from real live snapshots only.
export type ContourBaseline = "5m" | "15m" | "30m" | "60m" | "first";
export type ContourEvolutionStatus =
  | "changed"
  | "quiet"
  | "flipped"
  | "new"
  | "gone"
  | "small_base"
  | "missing";

export interface ContourEvolutionRow {
  strike: number;
  base_gex: number | null;
  now_gex: number | null;
  delta_gex: number | null;
  delta_pct_abs: number | null;
  status: ContourEvolutionStatus;
}

export interface ContourEvolution {
  available: boolean;
  ticker: string;
  positions: HeatPositions;
  baseline_mode: ContourBaseline;
  range_pct: number;
  expiry?: string;
  session_date?: string;
  source: string;
  unit?: string;
  pct_basis?: "magnitude_abs" | string;
  reason?: string;
  message?: string;
  frame_count?: number;
  latest_at?: string;
  baseline_at?: string;
  elapsed_min?: number;
  available_span_min?: number;
  latest_spot?: number;
  baseline_spot?: number;
  rows?: ContourEvolutionRow[];
}

export interface VolSurfacePoint {
  expiry: string;
  settlement: string;
  dte_days: number;
  atm_iv_pct: number;
  usable: number;
}

export interface VolSkewPoint {
  expiry: string;
  settlement: string;
  dte_days: number;
  put_25d_iv_pct: number;
  call_25d_iv_pct: number;
  put_strike: number;
  call_strike: number;
  put_delta: number;
  call_delta: number;
  skew_pts: number;
  pc_ratio: number | null;
}

export interface VolRvInfo {
  available: boolean;
  rv20_pct: number | null;
  source: string;
  as_of: string;
}

export interface VolIvRank {
  available: boolean;
  samples: number;
  window: number;
  min_samples: number;
  iv_rank: number | null;
  iv_percentile: number | null;
  iv_low: number | null;
  iv_high: number | null;
  label: string;
}

export interface ProbConeBand {
  label?: string;
  available: boolean;
  status: string;
  method?: string;
  spot?: number;
  t_trading_years?: number;
  remaining_min?: number | null;
  iv_atm_pct?: number;
  iv_expiry?: string | null;
  skew_expiry?: string | null;
  put_25d_iv_pct?: number | null;
  call_25d_iv_pct?: number | null;
  p10?: number;
  p25?: number;
  p75?: number;
  p90?: number;
  sigma1_low?: number;
  sigma1_high?: number;
  sigma2_low?: number;
  sigma2_high?: number;
  frozen_iv?: boolean;
  terminal_window?: boolean;
}

export interface ProbConeData {
  available: boolean;
  mode: "live" | "market_closed" | "eth_frozen_iv" | string;
  spot: number | null;
  method: string | null;
  iv_atm_pct: number | null;
  iv_expiry: string | null;
  skew_expiry: string | null;
  put_25d_iv_pct: number | null;
  call_25d_iv_pct: number | null;
  remaining_min: number | null;
  terminal_window: boolean;
  iv_clamped_from_0dte: boolean;
  frozen_iv: boolean;
  clock_basis: string;
  horizons: Record<string, ProbConeBand>;
  next_session_1d: ProbConeBand | null;
  reason?: string;
  note?: string;
}

export interface VolHorizonMove {
  horizon: "1D" | "1W" | "30D" | "3M" | string;
  iv_pct: number;
  move_pct: number;
  move_abs: number;
  expiry: string;
  proxy_scaled: boolean;
  trading_dte_days: number;
  target_trading_days: number;
}

export interface VolSkewTilt {
  available: boolean;
  expiry: string | null;
  settlement: string | null;
  dte_days: number | null;
  atm_iv_pct: number | null;
  put_wing_pts: number | null;
  call_wing_pts: number | null;
  tilt_pts: number | null;
  tilt_norm: number | null;
}

export interface VolSigmaToday {
  available: boolean;
  prev_close?: number;
  prev_close_date?: string;
  spot?: number;
  move_abs?: number;
  move_pct?: number;
  sigma_1d_abs?: number;
  move_sigma?: number;
  iv_atm_pct?: number;
  iv_source_expiry?: string | null;
  eth: boolean;
  reason?: string;
}

export interface VolSurfaceView {
  available: boolean;
  ticker: string;
  spot?: number;
  session_date_et?: string;
  valuation?: string;
  session_mode?: string | null;
  stale?: boolean;
  reason?: string;
  message?: string;
  summary: {
    atm_iv_pct: number | null;
    ref_expiry: string | null;
    ref_dte_days: number | null;
    rv20_pct: number | null;
    vrp_pts: number | null;
    skew_25d_pts: number | null;
    skew_pc_ratio: number | null;
    skew_ref_expiry: string | null;
    skew_ref_dte_days: number | null;
  };
  term_structure: VolSurfacePoint[];
  skew_25d: VolSkewPoint[];
  rv: VolRvInfo;
  iv_rank: VolIvRank;
  warnings?: string[];
  prob_cone?: ProbConeData;
  horizon_moves?: VolHorizonMove[];
  skew_tilt?: VolSkewTilt;
  sigma_today?: VolSigmaToday;
  varswap?: VolVarSwap | null;
}

export interface VolVarSwap {
  available: boolean;
  varswap_iv_pct: number | null;
  atm_iv_pct: number | null;
  skew_prem_pts: number | null;
  dte_days: number | null;
  expiry: string | null;
  put_wing_count: number;
  call_wing_count: number;
  wing_truncated: boolean;
  r_assumed: number;
  reason: string | null;
}

// ---------- dynamic nodes (/api/nodes/dynamics, read-only)
export type NodeWindow = "1m" | "5m" | "15m" | "1h";
export type NodeFilterMode = "all" | "top20" | "key";
export type NodeRole = "KING" | "G+" | "G-" | "GK" | "ATM";
export type NodeTrend = "building" | "fading" | "flip" | "flat";
export type NodeHalo = "up" | "down" | null;

export interface NodeWindowMeta {
  available: boolean;
  actual_elapsed_s: number | null;
  baseline_t: string | null;
}

export interface EodAnchor {
  active: boolean;
  source: "eod_snapshot" | "chain_fallback" | "none" | null;
  snapshot_date: string | null;
  snapshot_time: string | null;
  snapshot_spot: number | null;
  live_spot: number;
  spot_delta: number | null;
  is_final_close: boolean;
}

export interface NodeDynamicsSummary {
  king_strike: number | null;
  king_gex: number | null;
  g_plus_strike: number | null;
  g_minus_strike: number | null;
  atm_strike: number | null;
  gatekeeper_strikes: number[];
  total_strikes: number;
}

export interface NodeMover {
  strike: number;
  delta_gex: number | null;
  delta_pct_abs: number | null;
  strength_delta: number;
  net_gex: number;
  trend: NodeTrend;
  primary_role: NodeRole | null;
}

export interface NodeDynamicsRow {
  strike: number;
  net_gex: number;
  pct_of_king: number;
  rank_abs: number;
  roles: NodeRole[];
  primary_role: NodeRole | null;
  delta_gex: number | null;
  delta_pct_abs: number | null;
  trend: NodeTrend;
  halo: NodeHalo;
}

export interface NodeDynamicsResponse {
  ticker: string;
  as_of: string;
  session_mode: "rth" | "eth_es_implied" | "closed" | string;
  live_spot: number;
  window: NodeWindow;
  windows_meta: Record<NodeWindow, NodeWindowMeta>;
  velocity_available: boolean;
  velocity_reason: string | null;
  eod_anchor: EodAnchor;
  summary: NodeDynamicsSummary;
  movers: {
    building: NodeMover[];
    fading: NodeMover[];
  };
  rows: NodeDynamicsRow[];
}

// ---------- exposure centers trajectory (/api/centers/trajectory, read-only)
export type CentersWeightMode = "top25" | "full";

export type OpeningWindowStatus =
  | "collecting"
  | "frozen"
  | "partial"
  | "unavailable_late_start"
  | "unavailable";

export interface CentersBandMetrics {
  gex_center: number | null;
  gex_upper: number | null;
  gex_lower: number | null;
  gex_std: number | null;
  net_bias_g: number | null;
  gex_strikes: number;
  vex_center: number | null;
  vex_upper: number | null;
  vex_lower: number | null;
  vex_std: number | null;
  net_bias_v: number | null;
  vex_strikes: number;
}

export interface CentersPoint {
  t: string;
  t_et_min: number;
  spot: number;
  top25: CentersBandMetrics;
  full: CentersBandMetrics;
}

export interface OpeningWindow {
  status: OpeningWindowStatus;
  frozen: boolean;
  start_et: string;
  end_et: string;
  sample_count: number;
  ow_gex: [number, number] | null;
  ow_vex: [number, number] | null;
  ow_spot: [number, number] | null;
  envelope: [number, number] | null;
}

export interface CentersTrajectoryResponse {
  available: boolean;
  ticker: string;
  day?: string;
  as_of?: string;
  session_mode?: "rth" | "pre_market" | "closed" | "eth_es_implied" | string;
  status: "ok" | "eod_single_point" | "unavailable" | string;
  source: string;
  frozen?: boolean;
  range_pct?: number;
  mode?: HeatPositions;
  weight?: CentersWeightMode;
  live_spot?: number;
  eod_spot?: number;
  message?: string;
  opening_window?: OpeningWindow;
  opening_windows?: Record<CentersWeightMode, OpeningWindow>;
  points: CentersPoint[];
}

export type CharmBasinKind = "attractor" | "repeller";
export type CharmBasinFieldState = "attracting" | "repelling" | "neutral";

export interface CharmBasinLevel {
  price: number;
  kind: CharmBasinKind;
  prominence: number;
  delta_u: number | null;
  slope_usd_per_hr_pt: number | null;
  distance_pct: number | null;
  potential: number | null;
}

export interface CharmBasinsData {
  available: boolean;
  ticker: string;
  reason?: string;
  message?: string;
  as_of?: string | null;
  spot: number | null;
  positions: HeatPositions;
  positions_used: HeatPositions;
  volume_available: boolean;
  range_pct: number;
  expiries_requested: string;
  expiries_used: string[];
  session_date_et?: string | null;
  session_mode?: string | null;
  eth_implied?: Record<string, unknown> | null;
  stale: boolean;
  clamped_0dte: boolean;
  charm_min_t_h: number;
  contracts_used: number;
  spot_force_usd_per_h: number | null;
  gross_charm_usd_per_h: number | null;
  net_to_gross_ratio: number | null;
  field_state: CharmBasinFieldState;
  attractors: CharmBasinLevel[];
  repellers: CharmBasinLevel[];
  levels: CharmBasinLevel[];
  grid_prices: (number | null)[];
  force_curve: (number | null)[];
  potential_curve: (number | null)[];
}
