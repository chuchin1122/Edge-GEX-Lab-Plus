// Local alert guard: a pure, DOM-free rules engine for intraday pacing alerts.
// Zero extra API calls: consumes GexMap, VolSurfaceView.sigma_today, and optional
// NodeDynamicsResponse (falling back to an in-memory rolling cache of recent map frames
// for approximate 5m / 15m velocity when outside the Split view).
// Context only, never auto-orders or sends external webhooks.

import type { GexMap, NodeDynamicsResponse, VolSurfaceView } from "../api/types";

export type GuardRuleId = "wall_proximity" | "velocity" | "sigma_breach";
export type GuardPreset = "conservative" | "standard" | "sensitive";
export type GuardSeverity = "info" | "warn" | "critical";

export interface GuardThresholds {
  wallNearPct: number; // fractional distance, e.g. 0.0015 = 0.15%
  wallRearmPct: number; // fractional distance to re-arm, e.g. 0.003 = 0.30%
  wallCooldownMs: number;
  velTriggerPct: number; // percentage points, e.g. 15 = 15%
  velRearmPct: number; // percentage points to re-arm, e.g. 8 = 8%
  velMinKingPct: number; // minimum node share of |KING| in %, e.g. 20
  velCooldownMs: number;
  sigmaWarn: number;
  sigmaWarnRearm: number;
  sigmaCrit: number;
  sigmaCritRearm: number;
  sigmaCooldownMs: number;
}

export const GUARD_PRESETS: Record<GuardPreset, { label: string; thresholds: GuardThresholds }> = {
  conservative: {
    label: "Conservative",
    thresholds: {
      wallNearPct: 0.001,
      wallRearmPct: 0.0025,
      wallCooldownMs: 15 * 60_000,
      velTriggerPct: 25,
      velRearmPct: 12,
      velMinKingPct: 25,
      velCooldownMs: 20 * 60_000,
      sigmaWarn: 1.75,
      sigmaWarnRearm: 1.45,
      sigmaCrit: 2.25,
      sigmaCritRearm: 1.95,
      sigmaCooldownMs: 20 * 60_000,
    },
  },
  standard: {
    label: "Standard",
    thresholds: {
      wallNearPct: 0.0015,
      wallRearmPct: 0.003,
      wallCooldownMs: 10 * 60_000,
      velTriggerPct: 15,
      velRearmPct: 8,
      velMinKingPct: 20,
      velCooldownMs: 15 * 60_000,
      sigmaWarn: 1.5,
      sigmaWarnRearm: 1.25,
      sigmaCrit: 2.0,
      sigmaCritRearm: 1.75,
      sigmaCooldownMs: 15 * 60_000,
    },
  },
  sensitive: {
    label: "Sensitive",
    thresholds: {
      wallNearPct: 0.0025,
      wallRearmPct: 0.0045,
      wallCooldownMs: 8 * 60_000,
      velTriggerPct: 10,
      velRearmPct: 5,
      velMinKingPct: 15,
      velCooldownMs: 10 * 60_000,
      sigmaWarn: 1.25,
      sigmaWarnRearm: 1.05,
      sigmaCrit: 1.75,
      sigmaCritRearm: 1.5,
      sigmaCooldownMs: 10 * 60_000,
    },
  },
};

export const GUARD_RULES_META: { id: GuardRuleId; label: string }[] = [
  { id: "wall_proximity", label: "Wall proximity" },
  { id: "velocity", label: "Velocity surge / decay" },
  { id: "sigma_breach", label: "Intraday sigma breach" },
];

export const GUARD_STORAGE_KEY = "gexlab.alertGuard";
export const GUARD_GAP_MS = 3 * 60_000;
export const ROLLING_MAX_MS = 20 * 60_000;
export const ROLLING_MAX_FRAMES = 32;
const ROLLING_5M_MIN_MS = 4 * 60_000;
const ROLLING_5M_MAX_MS = 7.5 * 60_000;
const ROLLING_15M_MIN_MS = 13 * 60_000;
const ROLLING_15M_MAX_MS = 19.5 * 60_000;

export interface GuardSettings {
  enabled: boolean;
  speak: boolean;
  preset: GuardPreset;
  rules: Record<GuardRuleId, boolean>;
  demoBypassGate: boolean;
}

export function defaultGuardSettings(): GuardSettings {
  return {
    enabled: false,
    speak: false,
    preset: "standard",
    rules: {
      wall_proximity: true,
      velocity: true,
      sigma_breach: true,
    },
    demoBypassGate: false,
  };
}

export function readGuardSettings(): GuardSettings {
  const def = defaultGuardSettings();
  if (typeof window === "undefined") return def;
  try {
    const raw = window.localStorage.getItem(GUARD_STORAGE_KEY);
    if (!raw) return def;
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object") return def;
    const preset: GuardPreset =
      v.preset === "conservative" || v.preset === "standard" || v.preset === "sensitive"
        ? v.preset
        : "standard";
    const rules: Record<GuardRuleId, boolean> = { ...def.rules };
    for (const r of GUARD_RULES_META) {
      if (typeof v.rules?.[r.id] === "boolean") rules[r.id] = v.rules[r.id];
    }
    return {
      enabled: v.enabled === true,
      speak: v.speak === true,
      preset,
      rules,
      demoBypassGate: false, // always start off on reload
    };
  } catch {
    return def;
  }
}

export function writeGuardSettings(s: GuardSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      GUARD_STORAGE_KEY,
      JSON.stringify({
        enabled: s.enabled,
        speak: s.speak,
        preset: s.preset,
        rules: s.rules,
      }),
    );
  } catch {
    /* storage blocked */
  }
}

export function ruleHint(id: GuardRuleId, preset: GuardPreset): string {
  const th = GUARD_PRESETS[preset].thresholds;
  if (id === "wall_proximity") {
    return `Within ${(th.wallNearPct * 100).toFixed(2)}% of key wall (re-arm ${(th.wallRearmPct * 100).toFixed(2)}%, ${Math.round(th.wallCooldownMs / 60_000)}m cooldown).`;
  }
  if (id === "velocity") {
    return `|delta| >= ${th.velTriggerPct}% on >= ${th.velMinKingPct}% King nodes (re-arm < ${th.velRearmPct}%, ${Math.round(th.velCooldownMs / 60_000)}m cooldown).`;
  }
  return `Move beyond +/-${th.sigmaWarn.toFixed(2)}s or +/-${th.sigmaCrit.toFixed(2)}s vs 1D IV (re-arm ${(th.sigmaWarn - th.sigmaWarnRearm).toFixed(2)}s back, ${Math.round(th.sigmaCooldownMs / 60_000)}m cooldown).`;
}

export type SuppressionCode =
  | "none"
  | "no_data"
  | "closed"
  | "eth"
  | "stale"
  | "unusable_quotes"
  | "prior_close"
  | "regular_close"
  | "eod_anchor"
  | "eod_frozen";

export interface SuppressionStatus {
  suppressed: boolean;
  code: SuppressionCode;
  reason: string | null;
}

export interface GuardEvent {
  id: string;
  key: string;
  ruleId: GuardRuleId;
  severity: GuardSeverity;
  t: number;
  ticker: string;
  roleOrLevel: string;
  dir: string;
  price: number | null; // strike or spot in map units
  spot: number;
  metricValue: number | null; // distPct (%) or deltaPct (%) or moveSigma
  windowLabel?: string; // "5m" | "15m" | nd.window
  source?: "nd" | "cache" | "map" | "sigma" | "demo";
  simulated?: boolean;
}

export interface RollingFrame {
  t: number;
  spot: number;
  strikes: { strike: number; net_gex: number }[];
}

export interface RuleTrack {
  armed: boolean;
  lastFiredAt: number;
  anchorStrike?: number | null;
}

export interface VelocitySourceStatus {
  mode: "nd" | "cache_ready" | "cache_warming" | "none";
  label: string;
  elapsedSec: number;
}

export interface GuardState {
  key: string;
  day: string | null;
  lastT: number;
  tracks: Record<string, RuleTrack>;
  frames: RollingFrame[];
  velocityStatus: VelocitySourceStatus;
}

export interface GuardSample {
  t: number;
  day: string;
  ticker: string;
  resetKey: string;
  spot: number;
  hasLiveSpot: boolean;
  map: GexMap | null;
  volSurface: VolSurfaceView | null;
  nodeDynamics: NodeDynamicsResponse | null;
  preset: GuardPreset;
  isDemo?: boolean;
  demoBypassGate?: boolean;
}

export interface GuardStepResult {
  events: GuardEvent[];
  suppression: SuppressionStatus;
  velocityStatus: VelocitySourceStatus;
  reset: boolean;
}

export function newGuardState(): GuardState {
  return {
    key: "",
    day: null,
    lastT: -Infinity,
    tracks: {},
    frames: [],
    velocityStatus: { mode: "none", label: "Velocity: idle", elapsedSec: 0 },
  };
}

export function evaluateSuppression(
  sample: Pick<GuardSample, "map" | "hasLiveSpot" | "nodeDynamics" | "isDemo" | "demoBypassGate">,
): SuppressionStatus {
  const { map, hasLiveSpot, nodeDynamics, isDemo, demoBypassGate } = sample;
  if (!map) {
    return { suppressed: true, code: "no_data", reason: "Waiting for market data" };
  }
  // EOD anchor always suppresses alerts (including ?preview_eod=1 verification in demo).
  if (nodeDynamics?.eod_anchor?.active) {
    return { suppressed: true, code: "eod_anchor", reason: "EOD snapshot anchored" };
  }
  if (nodeDynamics?.velocity_reason === "eod_frozen") {
    return { suppressed: true, code: "eod_frozen", reason: "EOD velocity frozen" };
  }
  if (isDemo && demoBypassGate) {
    return { suppressed: false, code: "none", reason: null };
  }
  if (map.feed.session_mode === "eth_es_implied") {
    return { suppressed: true, code: "eth", reason: "ETH implied mode active" };
  }
  if (map.feed.session_mode && map.feed.session_mode !== "rth") {
    return { suppressed: true, code: "closed", reason: "Non-RTH session" };
  }
  if (!map.feed.market_open) {
    return { suppressed: true, code: "closed", reason: "Market closed" };
  }
  if (map.feed.stale) {
    return { suppressed: true, code: "stale", reason: "Feed stale" };
  }
  if (map.quotes?.usable === false) {
    return { suppressed: true, code: "unusable_quotes", reason: "Option quotes unusable" };
  }
  if (!hasLiveSpot && map.spot.basis === "prior_close") {
    return { suppressed: true, code: "prior_close", reason: "Prior close spot basis" };
  }
  if (!hasLiveSpot && map.spot.basis === "regular_close") {
    return { suppressed: true, code: "regular_close", reason: "Regular close spot basis" };
  }
  return { suppressed: false, code: "none", reason: null };
}

function trackKey(ticker: string, ruleId: GuardRuleId, roleOrLevel: string, dir: string): string {
  return `${ticker}|${ruleId}|${roleOrLevel}|${dir}`;
}

function getTrack(st: GuardState, key: string): RuleTrack {
  let tr = st.tracks[key];
  if (!tr) {
    tr = { armed: true, lastFiredAt: -Infinity };
    st.tracks[key] = tr;
  }
  return tr;
}

interface WallTarget {
  role: string;
  strike: number;
  source: "nd" | "map";
}

function collectWallTargets(
  map: GexMap,
  nd: NodeDynamicsResponse | null,
): WallTarget[] {
  const out: WallTarget[] = [];
  const seenRole = new Set<string>();
  const add = (role: string, strike: number | null | undefined, source: "nd" | "map") => {
    if (strike == null || !Number.isFinite(strike) || strike <= 0 || seenRole.has(role)) return;
    seenRole.add(role);
    out.push({ role, strike, source });
  };

  if (nd && nd.ticker === map.ticker) {
    add("KING", nd.summary.king_strike, "nd");
    add("G+", nd.summary.g_plus_strike, "nd");
    add("G-", nd.summary.g_minus_strike, "nd");
    if (nd.summary.gatekeeper_strikes.length > 0) {
      let bestGk = nd.summary.gatekeeper_strikes[0];
      let bestD = Math.abs(bestGk - nd.live_spot);
      for (const k of nd.summary.gatekeeper_strikes) {
        const d = Math.abs(k - nd.live_spot);
        if (d < bestD) {
          bestD = d;
          bestGk = k;
        }
      }
      add("GK", bestGk, "nd");
    }
    return out;
  }

  // Fallback from map when NodeDynamics is not loaded (e.g. Map view).
  add("Call Wall", map.levels.call_wall, "map");
  add("Put Wall", map.levels.put_wall, "map");
  add("Flip", map.levels.nearest_zero_gamma, "map");

  if (map.strikes.length > 0) {
    let kingStrike: number | null = null;
    let kingAbs = 0;
    for (const row of map.strikes) {
      const a = Math.abs(row.net_gex);
      if (Number.isFinite(a) && a > kingAbs) {
        kingAbs = a;
        kingStrike = row.strike;
      }
    }
    if (kingStrike !== null && kingAbs > 0) {
      add("KING", kingStrike, "map");
    }
  }
  return out;
}

interface VelocityReading {
  role: string;
  strike: number;
  deltaPct: number;
  trend: "building" | "fading" | "flip" | "flat";
  windowLabel: string;
  source: "nd" | "cache";
}

function findBaselineFrame(
  frames: RollingFrame[],
  nowT: number,
  minAgeMs: number,
  maxAgeMs: number,
  targetAgeMs: number,
): RollingFrame | null {
  let best: RollingFrame | null = null;
  let bestErr = Infinity;
  for (const f of frames) {
    const age = nowT - f.t;
    if (age < minAgeMs || age > maxAgeMs) continue;
    const err = Math.abs(age - targetAgeMs);
    if (err < bestErr) {
      bestErr = err;
      best = f;
    }
  }
  return best;
}

function computeCacheVelocity(
  st: GuardState,
  map: GexMap,
  nowT: number,
  minKingPct: number,
): { readings: VelocityReading[]; status: VelocitySourceStatus } {
  const strikes = map.strikes
    .filter((r) => Number.isFinite(r.strike) && Number.isFinite(r.net_gex))
    .map((r) => ({ strike: r.strike, net_gex: r.net_gex }));

  const last = st.frames[st.frames.length - 1];
  if (!last || nowT - last.t >= 15_000) {
    st.frames.push({ t: nowT, spot: map.spot.price, strikes });
  }
  const cutoff = nowT - ROLLING_MAX_MS;
  while (st.frames.length > 0 && st.frames[0].t < cutoff) st.frames.shift();
  while (st.frames.length > ROLLING_MAX_FRAMES) st.frames.shift();

  const oldest = st.frames[0];
  const elapsedSec = oldest ? Math.max(0, Math.round((nowT - oldest.t) / 1000)) : 0;

  const base5 = findBaselineFrame(st.frames, nowT, ROLLING_5M_MIN_MS, ROLLING_5M_MAX_MS, 5 * 60_000);
  const base15 = findBaselineFrame(st.frames, nowT, ROLLING_15M_MIN_MS, ROLLING_15M_MAX_MS, 15 * 60_000);

  if (!base5 && !base15) {
    const mins = (elapsedSec / 60).toFixed(1);
    return {
      readings: [],
      status: {
        mode: "cache_warming",
        label: `Velocity: warming (${mins}m / 5m)`,
        elapsedSec,
      },
    };
  }

  let kingRow: { strike: number; net_gex: number } | null = null;
  let posRow: { strike: number; net_gex: number } | null = null;
  let negRow: { strike: number; net_gex: number } | null = null;
  for (const r of strikes) {
    if (!kingRow || Math.abs(r.net_gex) > Math.abs(kingRow.net_gex)) kingRow = r;
    if (r.net_gex > 0 && (!posRow || r.net_gex > posRow.net_gex)) posRow = r;
    if (r.net_gex < 0 && (!negRow || r.net_gex < negRow.net_gex)) negRow = r;
  }

  const absKing = kingRow ? Math.abs(kingRow.net_gex) : 0;
  const targets: { role: string; row: { strike: number; net_gex: number } }[] = [];
  if (kingRow && absKing > 0) targets.push({ role: "KING", row: kingRow });
  if (posRow && posRow.strike !== kingRow?.strike) targets.push({ role: "G+", row: posRow });
  if (negRow && negRow.strike !== kingRow?.strike) targets.push({ role: "G-", row: negRow });

  const chosenBase = base5 ?? base15!;
  const chosenLabel = base5 ? "5m" : "15m";
  const baseByStrike = new Map<number, number>();
  for (const r of chosenBase.strikes) baseByStrike.set(Math.round(r.strike * 10000) / 10000, r.net_gex);

  const readings: VelocityReading[] = [];
  const baseFloor = Math.max(1, 0.05 * absKing);
  for (const item of targets) {
    const nowAbs = Math.abs(item.row.net_gex);
    if (absKing <= 0 || (nowAbs / absKing) * 100 < minKingPct) continue;

    // Pick stronger delta between 5m and 15m when both exist, keeping 1 reading per role.
    let bestReading: VelocityReading | null = null;
    const candidates: { base: RollingFrame; label: string }[] = [];
    if (base5) candidates.push({ base: base5, label: "5m" });
    if (base15) candidates.push({ base: base15, label: "15m" });

    for (const c of candidates) {
      const lookup = c.base === chosenBase ? baseByStrike : null;
      const key = Math.round(item.row.strike * 10000) / 10000;
      let baseVal: number | undefined;
      if (lookup) {
        baseVal = lookup.get(key);
      } else {
        const hit = c.base.strikes.find((s) => Math.abs(s.strike - item.row.strike) < 1e-4);
        baseVal = hit?.net_gex;
      }
      if (baseVal === undefined || Math.abs(baseVal) < baseFloor) continue;
      const flipped = item.row.net_gex * baseVal < 0;
      const deltaPct = ((nowAbs - Math.abs(baseVal)) / Math.abs(baseVal)) * 100;
      const trend: VelocityReading["trend"] = flipped
        ? "flip"
        : deltaPct >= 1
          ? "building"
          : deltaPct <= -1
            ? "fading"
            : "flat";
      const r: VelocityReading = {
        role: item.role,
        strike: item.row.strike,
        deltaPct,
        trend,
        windowLabel: c.label,
        source: "cache",
      };
      if (!bestReading || Math.abs(r.deltaPct) > Math.abs(bestReading.deltaPct)) {
        bestReading = r;
      }
    }

    if (bestReading) readings.push(bestReading);
  }

  return {
    readings,
    status: {
      mode: "cache_ready",
      label: base15 ? "Velocity: local cache (5m/15m)" : `Velocity: local cache (${chosenLabel})`,
      elapsedSec,
    },
  };
}

function extractNdVelocity(
  nd: NodeDynamicsResponse,
  minKingPct: number,
): VelocityReading[] {
  if (!nd.velocity_available) return [];
  const out: VelocityReading[] = [];
  const keyRoles = new Set(["KING", "G+", "G-"]);
  for (const row of nd.rows) {
    if (row.pct_of_king < minKingPct) continue;
    const role = row.roles.find((r) => keyRoles.has(r));
    const isFlip = row.trend === "flip";
    if (!role || (!isFlip && (row.delta_pct_abs === null || !Number.isFinite(row.delta_pct_abs)))) continue;
    out.push({
      role,
      strike: row.strike,
      deltaPct: row.delta_pct_abs !== null && Number.isFinite(row.delta_pct_abs) ? row.delta_pct_abs : 0,
      trend: row.trend,
      windowLabel: nd.window,
      source: "nd",
    });
  }
  return out;
}

/** Feed one polling snapshot into the guard state machine.
 *  Always updates baselines and rolling frames even when suppressed or disabled so
 *  re-enabling alerts never replays stale moves. */
export function stepGuard(st: GuardState, sample: GuardSample): GuardStepResult {
  const th = GUARD_PRESETS[sample.preset].thresholds;
  const suppression = evaluateSuppression(sample);
  const keyChanged = st.key !== sample.resetKey;
  const dayChanged = st.day !== sample.day;
  const gapExceeded = Number.isFinite(st.lastT) && sample.t - st.lastT > GUARD_GAP_MS;
  const first = keyChanged || dayChanged || gapExceeded;

  if (first) {
    st.key = sample.resetKey;
    st.day = sample.day;
    st.tracks = {};
    st.frames = [];
  }
  st.lastT = sample.t;

  const events: GuardEvent[] = [];
  const map = sample.map;
  if (!map || !Number.isFinite(sample.spot) || sample.spot <= 0) {
    st.velocityStatus = { mode: "none", label: "Velocity: waiting for map", elapsedSec: 0 };
    return { events, suppression, velocityStatus: st.velocityStatus, reset: first };
  }

  const nd = sample.nodeDynamics && sample.nodeDynamics.ticker === sample.ticker ? sample.nodeDynamics : null;

  // Update velocity readings regardless of suppression so cache stays warm during brief stalls.
  let velReadings: VelocityReading[] = [];
  if (nd && nd.velocity_available) {
    velReadings = extractNdVelocity(nd, th.velMinKingPct);
    st.velocityStatus = {
      mode: "nd",
      label: `Velocity: live ND (${nd.window})`,
      elapsedSec: nd.windows_meta[nd.window]?.actual_elapsed_s ?? 0,
    };
  } else if (!suppression.suppressed) {
    const cache = computeCacheVelocity(st, map, sample.t, th.velMinKingPct);
    velReadings = cache.readings;
    st.velocityStatus = cache.status;
  } else {
    st.velocityStatus = {
      mode: "none",
      label: `Velocity: paused (${suppression.code})`,
      elapsedSec: 0,
    };
  }

  // When suppressed, do not emit events; silently keep armed flags aligned on first sight.
  const canEmit = !suppression.suppressed;

  // 1. Wall proximity
  const walls = collectWallTargets(map, nd);
  for (const w of walls) {
    const distFrac = Math.abs(sample.spot - w.strike) / w.strike;
    const distPct = distFrac * 100;
    const key = trackKey(sample.ticker, "wall_proximity", w.role, "near");
    const tr = getTrack(st, key);

    if (first || tr.anchorStrike !== w.strike) {
      tr.anchorStrike = w.strike;
      tr.armed = distFrac > th.wallNearPct;
      continue;
    }

    if (distFrac <= th.wallNearPct) {
      if (tr.armed && canEmit && sample.t - tr.lastFiredAt >= th.wallCooldownMs) {
        events.push({
          id: `${sample.t}-${key}`,
          key,
          ruleId: "wall_proximity",
          severity: w.role === "KING" || w.role === "GK" ? "warn" : "info",
          t: sample.t,
          ticker: sample.ticker,
          roleOrLevel: w.role,
          dir: sample.spot < w.strike ? "from_below" : "from_above",
          price: w.strike,
          spot: sample.spot,
          metricValue: distPct,
          source: w.source,
        });
        tr.lastFiredAt = sample.t;
        tr.armed = false;
      } else if (!canEmit) {
        tr.armed = false;
      }
    } else if (!tr.armed && distFrac >= th.wallRearmPct) {
      tr.armed = true;
    }
  }

  // 2. Velocity flip / surge / decay
  for (const v of velReadings) {
    const absD = Math.abs(v.deltaPct);
    const flipKey = trackKey(sample.ticker, "velocity", v.role, "flip");
    const surgeKey = trackKey(sample.ticker, "velocity", v.role, "surge");
    const decayKey = trackKey(sample.ticker, "velocity", v.role, "decay");
    const flipTr = getTrack(st, flipKey);
    const surgeTr = getTrack(st, surgeKey);
    const decayTr = getTrack(st, decayKey);

    if (first) {
      flipTr.armed = v.trend !== "flip";
      surgeTr.armed = !(v.deltaPct >= th.velTriggerPct && v.trend !== "flat");
      decayTr.armed = !(v.deltaPct <= -th.velTriggerPct && v.trend !== "flat");
      continue;
    }

    if (v.trend === "flip") {
      if (flipTr.armed && canEmit && sample.t - flipTr.lastFiredAt >= th.velCooldownMs) {
        events.push({
          id: `${sample.t}-${flipKey}`,
          key: flipKey,
          ruleId: "velocity",
          severity: v.role === "KING" ? "warn" : "info",
          t: sample.t,
          ticker: sample.ticker,
          roleOrLevel: v.role,
          dir: "flip",
          price: v.strike,
          spot: sample.spot,
          metricValue: v.deltaPct,
          windowLabel: v.windowLabel,
          source: v.source,
        });
        flipTr.lastFiredAt = sample.t;
        flipTr.armed = false;
      } else if (!canEmit) {
        flipTr.armed = false;
      }
      continue;
    }

    flipTr.armed = true;

    if (v.trend === "flat" || absD < th.velRearmPct) {
      surgeTr.armed = true;
      decayTr.armed = true;
      continue;
    }

    if (v.deltaPct >= th.velTriggerPct) {
      if (surgeTr.armed && canEmit && sample.t - surgeTr.lastFiredAt >= th.velCooldownMs) {
        events.push({
          id: `${sample.t}-${surgeKey}`,
          key: surgeKey,
          ruleId: "velocity",
          severity: v.role === "KING" ? "warn" : "info",
          t: sample.t,
          ticker: sample.ticker,
          roleOrLevel: v.role,
          dir: "surge",
          price: v.strike,
          spot: sample.spot,
          metricValue: v.deltaPct,
          windowLabel: v.windowLabel,
          source: v.source,
        });
        surgeTr.lastFiredAt = sample.t;
        surgeTr.armed = false;
      } else if (!canEmit) {
        surgeTr.armed = false;
      }
    } else if (v.deltaPct <= -th.velTriggerPct) {
      if (decayTr.armed && canEmit && sample.t - decayTr.lastFiredAt >= th.velCooldownMs) {
        events.push({
          id: `${sample.t}-${decayKey}`,
          key: decayKey,
          ruleId: "velocity",
          severity: v.role === "KING" ? "warn" : "info",
          t: sample.t,
          ticker: sample.ticker,
          roleOrLevel: v.role,
          dir: "decay",
          price: v.strike,
          spot: sample.spot,
          metricValue: v.deltaPct,
          windowLabel: v.windowLabel,
          source: v.source,
        });
        decayTr.lastFiredAt = sample.t;
        decayTr.armed = false;
      } else if (!canEmit) {
        decayTr.armed = false;
      }
    }
  }

  // 3. Intraday sigma breach (skip sigma_today.eth === true)
  const stoday = sample.volSurface?.ticker === sample.ticker ? sample.volSurface.sigma_today : undefined;
  if (stoday?.available && !stoday.eth && stoday.move_sigma != null && Number.isFinite(stoday.move_sigma)) {
    const ms = stoday.move_sigma;
    const tiers: {
      level: string;
      thresh: number;
      rearm: number;
      sev: GuardSeverity;
      dir: "up" | "down";
      hit: boolean;
      rearmed: boolean;
    }[] = [
      {
        level: "1.5s",
        thresh: th.sigmaWarn,
        rearm: th.sigmaWarnRearm,
        sev: "warn",
        dir: "up",
        hit: ms >= th.sigmaWarn,
        rearmed: ms < th.sigmaWarnRearm,
      },
      {
        level: "1.5s",
        thresh: th.sigmaWarn,
        rearm: th.sigmaWarnRearm,
        sev: "warn",
        dir: "down",
        hit: ms <= -th.sigmaWarn,
        rearmed: ms > -th.sigmaWarnRearm,
      },
      {
        level: "2.0s",
        thresh: th.sigmaCrit,
        rearm: th.sigmaCritRearm,
        sev: "critical",
        dir: "up",
        hit: ms >= th.sigmaCrit,
        rearmed: ms < th.sigmaCritRearm,
      },
      {
        level: "2.0s",
        thresh: th.sigmaCrit,
        rearm: th.sigmaCritRearm,
        sev: "critical",
        dir: "down",
        hit: ms <= -th.sigmaCrit,
        rearmed: ms > -th.sigmaCritRearm,
      },
    ];

    for (const tier of tiers) {
      const key = trackKey(sample.ticker, "sigma_breach", tier.level, tier.dir);
      const tr = getTrack(st, key);
      if (first) {
        tr.armed = !tier.hit;
        continue;
      }
      if (tier.hit) {
        if (tr.armed && canEmit && sample.t - tr.lastFiredAt >= th.sigmaCooldownMs) {
          events.push({
            id: `${sample.t}-${key}`,
            key,
            ruleId: "sigma_breach",
            severity: tier.sev,
            t: sample.t,
            ticker: sample.ticker,
            roleOrLevel: `${tier.dir === "up" ? "+" : "-"}${tier.thresh.toFixed(2)}s`,
            dir: tier.dir,
            price: sample.spot,
            spot: sample.spot,
            metricValue: ms,
            source: "sigma",
          });
          tr.lastFiredAt = sample.t;
          tr.armed = false;
        } else if (!canEmit) {
          tr.armed = false;
        }
      } else if (!tr.armed && tier.rearmed) {
        tr.armed = true;
      }
    }
  }

  return { events, suppression, velocityStatus: st.velocityStatus, reset: first };
}

export function formatGuardEvent(
  ev: GuardEvent,
  displaySymbol: string,
  fmtPrice: (v: number) => string,
  spelledSymbol?: string,
): { badge: string; title: string; detail: string; speech: string } {
  const sp = spelledSymbol ?? displaySymbol.replace(/^\//, "").split("").join(" ");
  const simPrefix = ev.simulated ? "[DEMO] " : "";

  if (ev.ruleId === "wall_proximity") {
    const pTxt = ev.price !== null ? fmtPrice(ev.price) : "n/a";
    const dTxt = ev.metricValue !== null ? `${ev.metricValue.toFixed(2)}%` : "n/a";
    return {
      badge: "WALL",
      title: `${simPrefix}${displaySymbol} near ${ev.roleOrLevel} (${pTxt})`,
      detail: `Distance ${dTxt} | spot ${fmtPrice(ev.spot)}`,
      speech: `${sp} is ${dTxt} from ${ev.roleOrLevel} at ${pTxt}.`,
    };
  }

  if (ev.ruleId === "velocity") {
    const win = ev.windowLabel ?? "5m";
    const sign = ev.metricValue !== null && ev.metricValue > 0 ? "+" : "";
    const dTxt = ev.metricValue !== null ? `${sign}${ev.metricValue.toFixed(1)}%` : "n/a";
    const pTxt = ev.price !== null ? fmtPrice(ev.price) : "n/a";
    const isFlip = ev.dir === "flip";
    const verb = isFlip ? "flipped" : ev.dir === "surge" ? "surging" : "fading";
    const srcTag = ev.source === "cache" ? "local cache" : ev.source === "demo" ? "simulated" : "ND";
    return {
      badge: isFlip ? "FLIP" : ev.dir === "surge" ? "VEL+" : "VEL-",
      title: isFlip
        ? `${simPrefix}${displaySymbol} ${ev.roleOrLevel} flipped (${dTxt})`
        : `${simPrefix}${displaySymbol} ${ev.roleOrLevel} ${verb} (${dTxt})`,
      detail: `Strike ${pTxt} | d${win} via ${srcTag}`,
      speech: isFlip
        ? `${sp} ${ev.roleOrLevel} at ${pTxt} flipped sign over ${win}.`
        : `${sp} ${ev.roleOrLevel} at ${pTxt} is ${verb} ${dTxt} over ${win}.`,
    };
  }

  const sVal = ev.metricValue !== null ? `${ev.metricValue >= 0 ? "+" : ""}${ev.metricValue.toFixed(2)} sigma` : "n/a";
  const pTxt = fmtPrice(ev.spot);
  return {
    badge: ev.severity === "critical" ? "SIGMA!" : "SIGMA",
    title: `${simPrefix}${displaySymbol} reached ${sVal}`,
    detail: `Spot ${pTxt} | vs 1D implied move`,
    speech: `${sp} reached ${sVal} at ${pTxt}.`,
  };
}

export function createSimulatedEvent(
  ruleId: GuardRuleId,
  ticker: string,
  spot: number,
  nowMs = Date.now(),
): GuardEvent {
  if (ruleId === "wall_proximity") {
    const strike = Math.round(spot * 1.0012 * 100) / 100;
    return {
      id: `sim-${nowMs}-wall`,
      key: `${ticker}|wall_proximity|KING|near`,
      ruleId,
      severity: "warn",
      t: nowMs,
      ticker,
      roleOrLevel: "KING",
      dir: "from_below",
      price: strike,
      spot,
      metricValue: 0.12,
      source: "demo",
      simulated: true,
    };
  }
  if (ruleId === "velocity") {
    return {
      id: `sim-${nowMs}-vel`,
      key: `${ticker}|velocity|KING|decay`,
      ruleId,
      severity: "warn",
      t: nowMs,
      ticker,
      roleOrLevel: "KING",
      dir: "decay",
      price: spot,
      spot,
      metricValue: -18.4,
      windowLabel: "5m",
      source: "demo",
      simulated: true,
    };
  }
  return {
    id: `sim-${nowMs}-sigma`,
    key: `${ticker}|sigma_breach|1.5s|up`,
    ruleId,
    severity: "critical",
    t: nowMs,
    ticker,
    roleOrLevel: "+1.50s",
    dir: "up",
    price: spot,
    spot,
    metricValue: 2.04,
    source: "demo",
    simulated: true,
  };
}
