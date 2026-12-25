import { useEffect, useMemo, useRef, useState } from "react";
import { api, apiKeys } from "../api/client";
import type {
  ContourBaseline,
  ContourEvolution,
  ContourEvolutionRow,
  ContourMatrixData,
  HeatPositions,
  NodeDynamicsResponse,
  NodeDynamicsRow,
  NodeFilterMode,
  NodeWindow,
  VolDrift,
} from "../api/types";
import { strike as fmtStrike } from "../lib/format";
import { futPx, toFut, type FutConv } from "../lib/futures";
import { useAsync, usePrefersReducedMotion } from "../lib/hooks";
import {
  EodAnchorBanner,
  formatDeltaGex,
  HaloDot,
  MoversStrip,
  NODE_WINDOWS,
  NodeRoleStack,
  readPreviewEodFromUrl,
  velocityReasonLabel,
} from "./NodeDynamicsBar";
import { DarkTip } from "./ui";
import "./ContourMatrix.css";

type ScaleMode = "magma" | "diverging";
type MetricMode = "gex" | "vex" | "align";
type AlignState = "aligned_pos" | "aligned_neg" | "diverged" | "neutral" | null;

function alignPairToken(gVal: number | null, vVal: number | null, state: AlignState): string {
  if (state === null || gVal === null || vVal === null) return "—";
  if (state === "neutral") return "·";
  const gs = gVal >= 0 ? "+" : "-";
  const vs = vVal >= 0 ? "+" : "-";
  return `${gs}/${vs}`;
}

function alignClassOf(state: AlignState): string {
  if (state === "aligned_pos") return "cm-align-pos";
  if (state === "aligned_neg") return "cm-align-neg";
  if (state === "diverged") return "cm-align-div";
  return "cm-align-neu";
}

interface HoverState {
  strike: number;
  expiry: string;
  gexValue: number | null;
  vexValue: number | null;
  align?: AlignState;
  iv?: number | null;
  vexClamped?: boolean;
  isMaxPos: boolean;
  isMaxAbs: boolean;
  volFallback?: boolean;
  evo?: ContourEvolutionRow;
  x: number;
  y: number;
  flipX: boolean;
  flipY: boolean;
}

const METRIC_KEY = "gexlab.contourMetric";
function readMetric(): MetricMode {
  try {
    const v = window.localStorage.getItem(METRIC_KEY);
    if (v === "vex" || v === "align") return v;
  } catch {
    /* ignore */
  }
  return "gex";
}

type EvoOverride = "auto" | "30m" | "first";
const EVO_OVERRIDE_KEY = "gexlab.contourEvoOverride";
function readEvoOverride(): EvoOverride {
  try {
    const v = window.localStorage.getItem(EVO_OVERRIDE_KEY);
    if (v === "30m" || v === "first") return v;
  } catch {
    /* ignore */
  }
  return "auto";
}

function autoBaselineForWindow(w: NodeWindow): ContourBaseline {
  switch (w) {
    case "1m":
      return "5m";
    case "5m":
      return "5m";
    case "15m":
      return "15m";
    case "1h":
      return "60m";
  }
}

const SCALE_KEY = "gexlab.contourScale";
function readScale(): ScaleMode {
  try {
    return window.localStorage.getItem(SCALE_KEY) === "diverging" ? "diverging" : "magma";
  } catch {
    return "magma";
  }
}

// Magma perceptual ramp: min = deep purple (#0b071e), mid = magenta/orange, max = bright yellow (#fcfdbf).
const MAGMA_STOPS: readonly (readonly [number, number, number])[] = [
  [11, 7, 30],     // 0.00 deep purple
  [45, 17, 95],    // 0.17 dark indigo-purple
  [114, 31, 129],  // 0.33 purple-magenta
  [182, 54, 121],  // 0.50 magenta
  [241, 96, 93],   // 0.67 coral-orange
  [254, 159, 109], // 0.83 warm orange
  [252, 253, 191], // 1.00 bright yellow
];

const MAGMA_GRADIENT = `linear-gradient(90deg, ${MAGMA_STOPS.map((c) => `rgb(${c[0]},${c[1]},${c[2]})`).join(", ")})`;

function sampleMagma(tRaw: number): { bg: string; fg: string } {
  const t = Math.max(0, Math.min(1, Number.isFinite(tRaw) ? tRaw : 0));
  const scaled = t * (MAGMA_STOPS.length - 1);
  const idx = Math.min(MAGMA_STOPS.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = MAGMA_STOPS[idx];
  const b = MAGMA_STOPS[idx + 1];
  const r = Math.round(a[0] + (b[0] - a[0]) * frac);
  const g = Math.round(a[1] + (b[1] - a[1]) * frac);
  const bl = Math.round(a[2] + (b[2] - a[2]) * frac);
  // Relative luminance for readable contrast on orange/yellow high stops.
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * bl) / 255;
  return { bg: `rgb(${r},${g},${bl})`, fg: lum > 0.55 ? "#120c1c" : "#f3f0f8" };
}

function sampleDiverging(v: number, maxAbs: number, alphaMax = 0.85): { bg: string; fg: string } {
  if (!Number.isFinite(v) || maxAbs <= 0) return { bg: "transparent", fg: "#e8e6ee" };
  const t = Math.min(1, Math.abs(v) / maxAbs);
  const a = alphaMax * Math.pow(t, 0.7);
  const bg = v >= 0 ? `rgba(120,210,2,${a.toFixed(3)})` : `rgba(155,75,232,${a.toFixed(3)})`;
  return { bg, fg: v >= 0 && a > 0.62 ? "#0d1202" : "#f0edf6" };
}

function compactGex(v: number): string {
  if (!Number.isFinite(v)) return "n/a";
  const abs = Math.abs(v);
  if (abs < 0.5) return "$0";
  const sign = v < 0 ? "-" : "+";
  if (abs >= 1e9) {
    const val = abs / 1e9;
    return `${sign}$${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)}B`;
  }
  if (abs >= 1e6) {
    const val = abs / 1e6;
    return `${sign}$${val >= 100 ? val.toFixed(0) : val.toFixed(1)}M`;
  }
  if (abs >= 1e3) {
    const val = abs / 1e3;
    return `${sign}$${val >= 100 ? val.toFixed(0) : val.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return `${sign}$${Math.round(abs)}`;
}

function dteLabel(expiry: string, sessionDate: string | undefined): string {
  if (!sessionDate) return "";
  const days = Math.round((Date.parse(`${expiry}T00:00:00Z`) - Date.parse(`${sessionDate}T00:00:00Z`)) / 86400000);
  if (!Number.isFinite(days)) return "";
  return days <= 0 ? "0DTE" : `+${days}d`;
}

function shortDate(iso: string): string {
  return iso.length >= 10 ? iso.slice(5, 10).replace("-", "/") : iso;
}

const CELL_INTERP_COMPACT_THRESHOLD = 320;
const CELL_INTERP_OFF_THRESHOLD = 600;
const PULSE_DURATION_MS = 550;
const PULSE_ABS_FLOOR_USD = 10_000;
const PULSE_REL_CHANGE_MIN = 0.12;
const PULSE_MAX_ABS_SHARE = 0.04;

type PulseKind = "up" | "dn";

export interface IndexEq {
  index: "SPX" | "NDX";
  ratio: number;
}

export default function ContourMatrix({
  ticker,
  positions,
  onPositions,
  rangePct,
  selectedExpiries = [],
  fut,
  indexEq = null,
  height,
  refreshKey,
  volDrift = null,
  highlightedStrike = null,
  onStrikeHover,
  onStrikeClick,
  matrixData,
  matrixLoading,
  matrixError,
  nodeDynamics,
  nodeDynamicsLoading,
  nodeWindow,
  onNodeWindowChange,
  nodeFilter,
  onNodeFilterChange,
}: {
  ticker: string;
  positions: HeatPositions;
  onPositions?: (p: HeatPositions) => void;
  rangePct: number;
  selectedExpiries?: string[];
  fut?: FutConv | null;
  indexEq?: IndexEq | null;
  height: number;
  refreshKey: string | null;
  volDrift?: VolDrift | null;
  highlightedStrike?: number | null;
  onStrikeHover?: (strike: number | null) => void;
  onStrikeClick?: (strike: number) => void;
  matrixData?: ContourMatrixData | null;
  matrixLoading?: boolean;
  matrixError?: Error | null;
  nodeDynamics?: NodeDynamicsResponse | null;
  nodeDynamicsLoading?: boolean;
  nodeWindow?: NodeWindow;
  onNodeWindowChange?: (w: NodeWindow) => void;
  nodeFilter?: NodeFilterMode;
  onNodeFilterChange?: (f: NodeFilterMode) => void;
}) {
  const [metric, setMetricState] = useState<MetricMode>(readMetric);
  const [scale, setScaleState] = useState<ScaleMode>(() => (readMetric() === "vex" ? "diverging" : readScale()));
  const [evoOverride, setEvoOverrideState] = useState<EvoOverride>(readEvoOverride);
  const [localNodeWindow, setLocalNodeWindow] = useState<NodeWindow>("5m");
  const [localNodeFilter, setLocalNodeFilter] = useState<NodeFilterMode>("all");
  const [helpOpen, setHelpOpen] = useState(false);
  const previewEod = useMemo(() => readPreviewEodFromUrl(), []);
  const isMatrixControlled = matrixData !== undefined;
  const isNdControlled = nodeDynamics !== undefined;
  const activeNodeWindow: NodeWindow = nodeWindow ?? localNodeWindow;
  const activeNodeFilter: NodeFilterMode = nodeFilter ?? localNodeFilter;
  const baseline: ContourBaseline =
    evoOverride === "auto" ? autoBaselineForWindow(activeNodeWindow) : evoOverride;
  const setActiveNodeWindow = (w: NodeWindow) => {
    if (onNodeWindowChange) onNodeWindowChange(w);
    else setLocalNodeWindow(w);
  };
  const setActiveNodeFilter = (f: NodeFilterMode) => {
    if (onNodeFilterChange) onNodeFilterChange(f);
    else setLocalNodeFilter(f);
  };
  const prefersReducedMotion = usePrefersReducedMotion();
  const motionEnabled = !prefersReducedMotion;
  const [pulsingCells, setPulsingCells] = useState<Record<string, PulseKind>>({});
  const prevFrameRef = useRef<{
    scope: string;
    generatedAt: string | null;
    values: Map<string, number>;
  } | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const setMetric = (m: MetricMode) => {
    setMetricState(m);
    if (m === "vex") setScaleState("diverging");
    else if (m === "gex") setScaleState(readScale());
    try {
      window.localStorage.setItem(METRIC_KEY, m);
    } catch {
      /* ignore */
    }
  };
  const setScale = (m: ScaleMode) => {
    setScaleState(m);
    if (metric === "gex") {
      try {
        window.localStorage.setItem(SCALE_KEY, m);
      } catch {
        /* ignore */
      }
    }
  };
  const setEvoOverride = (o: EvoOverride) => {
    setEvoOverrideState(o);
    try {
      window.localStorage.setItem(EVO_OVERRIDE_KEY, o);
    } catch {
      /* ignore */
    }
  };

  const res = useAsync<ContourMatrixData>(
    () => api.contourMatrix(ticker, positions, rangePct),
    [ticker, positions, rangePct, refreshKey],
    !isMatrixControlled,
    apiKeys.contourMatrix(ticker, positions, rangePct),
  );
  const rawMatrix = isMatrixControlled ? matrixData : res.data;
  const d =
    rawMatrix &&
    rawMatrix.ticker === ticker &&
    rawMatrix.positions === positions &&
    rawMatrix.range_pct !== undefined &&
    Math.abs(rawMatrix.range_pct - rangePct) < 1e-9
      ? rawMatrix
      : null;
  const matrixIsLoading = isMatrixControlled ? Boolean(matrixLoading) : res.loading;
  const matrixErr = isMatrixControlled ? (matrixError ?? null) : res.error;

  const [hover, setHover] = useState<HoverState | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const centeredRef = useRef<string>("");

  const strikes = d?.strikes ?? [];
  const expirations = d?.expirations ?? [];
  const gexCells = d?.cells ?? [];
  const vexCells = d?.vex_cells ?? [];
  const gexRowTotals = d?.row_totals ?? [];
  const vexRowTotals = d?.vex_row_totals ?? [];
  const alignCells = d?.align_cells ?? [];
  const ivCells = d?.iv_cells ?? [];
  const cellVexClamped = d?.cell_vex_clamped ?? [];
  const cells = metric === "vex" ? vexCells : gexCells;
  const cellVolFallback = d?.cell_vol_fallback ?? [];
  const rowTotals = metric === "vex" ? vexRowTotals : gexRowTotals;
  const spot = d?.spot;
  const ethImplied = d?.session_mode === "eth_es_implied" ? (d.eth_implied ?? null) : null;
  const isEthImplied = Boolean(ethImplied);
  const zeroDteExpiry =
    d?.session_date_et && expirations.includes(d.session_date_et) ? d.session_date_et : null;

  const evoRes = useAsync<ContourEvolution>(
    () => api.contourEvolution(ticker, positions, baseline, rangePct, zeroDteExpiry ?? undefined),
    [ticker, positions, baseline, rangePct, zeroDteExpiry, refreshKey],
    Boolean(metric === "gex" && zeroDteExpiry && !isEthImplied),
    apiKeys.contourEvolution(ticker, positions, baseline, rangePct, zeroDteExpiry ?? undefined),
  );
  const evoMatched =
    metric === "gex" &&
    !isEthImplied &&
    zeroDteExpiry &&
    evoRes.data &&
    evoRes.data.ticker === ticker &&
    evoRes.data.positions === positions &&
    evoRes.data.baseline_mode === baseline &&
    evoRes.data.range_pct === rangePct &&
    evoRes.data.expiry === zeroDteExpiry
      ? evoRes.data
      : null;
  const evoSessionMatches = Boolean(
    evoMatched && d?.session_date_et && evoMatched.session_date === d.session_date_et,
  );
  const evo = evoMatched && (!evoMatched.available || evoSessionMatches) ? evoMatched : null;
  const evoActive = Boolean(metric === "gex" && !isEthImplied && evo?.available && evoSessionMatches);
  const evoSessionMismatch = Boolean(evoMatched?.available && !evoSessionMatches);
  const evoByStrike = useMemo(() => {
    const map = new Map<number, ContourEvolutionRow>();
    if (evoActive && evo?.rows) {
      for (const r of evo.rows) map.set(Math.round(r.strike * 10000) / 10000, r);
    }
    return map;
  }, [evoActive, evo]);
  const selExpKey = selectedExpiries.join(",");
  const ndLocalRes = useAsync<NodeDynamicsResponse>(
    () =>
      api.fetchNodeDynamics(ticker, {
        window: activeNodeWindow,
        rangePct,
        expiries: selectedExpiries,
        previewEod,
      }),
    [ticker, activeNodeWindow, rangePct, selExpKey, refreshKey, previewEod],
    !isNdControlled,
    apiKeys.nodeDynamics(ticker, {
      window: activeNodeWindow,
      rangePct,
      expiries: selectedExpiries,
      previewEod,
    }),
  );
  const ndRaw = isNdControlled ? nodeDynamics : ndLocalRes.data;
  const nd =
    ndRaw &&
    ndRaw.ticker === ticker &&
    ndRaw.window === activeNodeWindow
      ? ndRaw
      : null;
  const ndLoading = isNdControlled ? Boolean(nodeDynamicsLoading) : ndLocalRes.loading;
  const ndByStrike = useMemo(() => {
    const map = new Map<number, NodeDynamicsRow>();
    if (nd?.rows) {
      for (const r of nd.rows) map.set(Math.round(r.strike * 10000) / 10000, r);
    }
    return map;
  }, [nd]);

  const spotIdx = spot !== undefined ? strikes.findIndex((k) => k <= spot) : -1;
  const visibleStrikeIndices = useMemo(() => {
    if (activeNodeFilter === "all" || !nd || ndByStrike.size === 0) {
      return strikes.map((_, i) => i);
    }
    return strikes
      .map((k, i) => ({ k, i }))
      .filter(({ k, i }) => {
        if (i === spotIdx) return true;
        const nr = ndByStrike.get(Math.round(k * 10000) / 10000);
        if (!nr) return false;
        if (nr.roles.includes("ATM")) return true;
        if (activeNodeFilter === "top20") return nr.rank_abs <= 20;
        return nr.roles.length > 0;
      })
      .map(({ i }) => i);
  }, [strikes, spotIdx, activeNodeFilter, nd, ndByStrike]);
  const spotOutOfRange =
    spot !== undefined && strikes.length > 0 && (spot > strikes[0] || spot < strikes[strikes.length - 1]);
  const selectedSet = useMemo(() => new Set(selectedExpiries), [selectedExpiries]);
  const matchedSelected = useMemo(
    () => expirations.filter((exp) => selectedSet.has(exp)),
    [expirations, selectedSet],
  );
  const isSubsetSelection = matchedSelected.length > 0 && matchedSelected.length < expirations.length;

  const stats = useMemo(() => {
    let minVal = Infinity;
    let maxVal = -Infinity;
    let maxPos = -Infinity;
    let maxAbs = 0;
    let hasValue = false;
    let rowMin = Infinity;
    let rowMax = -Infinity;
    let hasRow = false;

    for (const row of cells) {
      for (const v of row) {
        if (v === null || !Number.isFinite(v)) continue;
        hasValue = true;
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
        if (v > 0 && v > maxPos) maxPos = v;
        if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
      }
    }
    for (const rv of rowTotals) {
      if (rv === null || !Number.isFinite(rv)) continue;
      hasRow = true;
      if (rv < rowMin) rowMin = rv;
      if (rv > rowMax) rowMax = rv;
    }

    return {
      hasValue,
      minVal: hasValue ? minVal : 0,
      maxVal: hasValue ? maxVal : 0,
      maxPos: maxPos > 0 ? maxPos : null,
      maxAbs,
      hasRow,
      rowMin: hasRow ? rowMin : 0,
      rowMax: hasRow ? rowMax : 0,
    };
  }, [cells, rowTotals]);

  useEffect(() => {
    setHover(null);
  }, [ticker, positions, rangePct, baseline, zeroDteExpiry, metric]);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!d?.available || !strikes.length || !expirations.length) {
      prevFrameRef.current = null;
      setPulsingCells({});
      return;
    }
    const scope = `${d.ticker}|${d.positions}|${d.range_pct}|${metric}`;
    const nextValues = new Map<string, number>();
    for (let i = 0; i < strikes.length; i++) {
      const k = strikes[i];
      const row = cells[i];
      if (!row) continue;
      for (let j = 0; j < expirations.length; j++) {
        const v = row[j];
        if (v !== null && Number.isFinite(v)) nextValues.set(`${k}|${expirations[j]}`, v);
      }
    }
    const prev = prevFrameRef.current;
    const gen = d.generated_at ?? null;
    prevFrameRef.current = { scope, generatedAt: gen, values: nextValues };

    if (!motionEnabled || !prev || prev.scope !== scope) {
      setPulsingCells({});
      return;
    }
    if (gen !== null && prev.generatedAt === gen) return;

    const absThreshold = Math.max(PULSE_ABS_FLOOR_USD, stats.maxAbs * PULSE_MAX_ABS_SHARE);
    const relFloor = Math.max(PULSE_ABS_FLOOR_USD, stats.maxAbs * 0.02);
    const nextPulse: Record<string, PulseKind> = {};

    for (const [cellKey, curVal] of nextValues) {
      const prevVal = prev.values.get(cellKey);
      if (prevVal === undefined) continue;
      const diff = Math.abs(curVal - prevVal);
      if (diff < absThreshold) continue;
      const flipped = prevVal * curVal < 0 && Math.max(Math.abs(prevVal), Math.abs(curVal)) >= absThreshold;
      const rel = diff / Math.max(Math.abs(prevVal), relFloor);
      if (flipped || rel >= PULSE_REL_CHANGE_MIN) {
        nextPulse[cellKey] = Math.abs(curVal) >= Math.abs(prevVal) ? "up" : "dn";
      }
    }

    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = null;
    }
    if (Object.keys(nextPulse).length > 0) {
      setPulsingCells(nextPulse);
      pulseTimerRef.current = window.setTimeout(() => {
        setPulsingCells({});
        pulseTimerRef.current = null;
      }, PULSE_DURATION_MS);
    } else {
      setPulsingCells({});
    }
  }, [d, strikes, expirations, cells, stats.maxAbs, motionEnabled]);

  useEffect(() => {
    const box = boxRef.current;
    if (!box || !d?.available || !strikes.length) return;
    const key = `${d.ticker}|${d.range_pct}|${d.positions}`;
    if (centeredRef.current === key) return;
    const row = box.querySelector("tr.cm-spot") as HTMLElement | null;
    if (row) box.scrollTop = Math.max(0, row.offsetTop - box.clientHeight / 2);
    centeredRef.current = key;
  }, [d, strikes.length]);

  if (matrixIsLoading && !d) {
    return <div className="cm-empty" style={{ height }}>Loading matrix...</div>;
  }
  if (matrixErr && !d) {
    return <div className="cm-empty cm-warn" style={{ height }}>Matrix unavailable: {matrixErr.message}</div>;
  }
  if (!d) {
    return <div className="cm-empty" style={{ height }} />;
  }
  if (!d.available) {
    return (
      <div className="cm-empty cm-warn" style={{ height }}>
        Matrix unavailable ({d.reason ?? "error"}): {d.message ?? "No matrix data returned."}
      </div>
    );
  }
  if (!strikes.length || !expirations.length) {
    return <div className="cm-empty" style={{ height }}>No valid contracts inside +-{rangePct}% of spot.</div>;
  }

  const maxRowAbs = metric === "vex" ? (d.max_abs_vex_row_total ?? 0) : (d.max_abs_row_total ?? 0);
  const win = d.coverage_window;
  const isFixture = Boolean(d.aggregation?.warnings?.includes("Synthetic fixture"));
  const isVolFallback = Boolean(d.aggregation?.volume_fallback);
  const isOiZeroSource = Boolean(!isVolFallback && d.positions === "oi" && d.aggregation?.oi_all_zero);
  const fallbackCellCount =
    d.aggregation?.visible_volume_fallback_cells ?? d.aggregation?.volume_fallback_cells ?? 0;
  const hasAnyCellFallback =
    isVolFallback || fallbackCellCount > 0 || cellVolFallback.some((row) => row.some(Boolean));
  const unit = d.unit ?? "usd_per_1pct_move";
  const vexUnit = d.vex_unit ?? "usd_per_1vol_pt";
  const vexMinTH = d.vex_min_t_hours ?? 0.5;
  const activeUnit = metric === "vex" ? vexUnit : unit;
  const spotText =
    spot !== undefined
      ? fut
        ? futPx(toFut(spot, fut))
        : spot.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : "n/a";

  const cellPaint = (v: number): { bg: string; fg: string } => {
    if (scale === "magma") {
      const span = stats.maxVal - stats.minVal;
      const t = span > 0 ? (v - stats.minVal) / span : 0.5;
      return sampleMagma(t);
    }
    return sampleDiverging(v, stats.maxAbs, 0.85);
  };

  const rowPaint = (v: number): { bg: string; fg: string } => {
    if (scale === "magma") {
      const span = stats.rowMax - stats.rowMin;
      const t = span > 0 ? (v - stats.rowMin) / span : 0.5;
      return sampleMagma(t);
    }
    return sampleDiverging(v, maxRowAbs, 0.85);
  };

  const zeroMarkerPct =
    scale === "magma" && stats.hasValue && stats.maxVal > stats.minVal && stats.minVal < 0 && stats.maxVal > 0
      ? ((0 - stats.minVal) / (stats.maxVal - stats.minVal)) * 100
      : null;

  const onMove = (
    e: React.MouseEvent<HTMLTableCellElement>,
    strike: number,
    expiry: string,
    gexValue: number | null,
    vexValue: number | null,
    align: AlignState,
    iv: number | null,
    vexClamped: boolean,
    isMaxPos: boolean,
    isMaxAbs: boolean,
    evoRow?: ContourEvolutionRow,
    volFallback?: boolean,
  ) => {
    const box = boxRef.current;
    if (!box) return;
    const r = box.getBoundingClientRect();
    const relX = e.clientX - r.left;
    const relY = e.clientY - r.top;
    const flipX = relX > box.clientWidth * 0.55;
    const flipY = relY > box.clientHeight * 0.65;
    setHover({
      strike,
      expiry,
      gexValue,
      vexValue,
      align,
      iv,
      vexClamped,
      isMaxPos,
      isMaxAbs,
      volFallback,
      evo: evoRow,
      x: relX + box.scrollLeft + (flipX ? -12 : 12),
      y: relY + box.scrollTop + (flipY ? -12 : 12),
      flipX,
      flipY,
    });
  };

  const renderDeltaPill = (er: ContourEvolutionRow | undefined, cellValue: number | null) => {
    if (!evoActive || !er) return null;
    if (cellValue === null) {
      return er.status === "gone" ? <span className="cm-pill-none">—</span> : null;
    }
    if (er.status === "changed" && er.delta_pct_abs !== null) {
      return (
        <span className={`cm-pill ${er.delta_pct_abs >= 0 ? "up" : "dn"}`}>
          {er.delta_pct_abs >= 0 ? "+" : ""}
          {Math.round(er.delta_pct_abs)}%
        </span>
      );
    }
    if (er.status === "flipped") return <span className="cm-pill flip">FLIP</span>;
    if (er.status === "new") return <span className="cm-pill new">NEW</span>;
    return null;
  };

  const visibleCellCount = strikes.length * expirations.length;
  const cellInterpOn = metric !== "align" && motionEnabled && visibleCellCount <= CELL_INTERP_OFF_THRESHOLD;
  const cellInterpCompact = cellInterpOn && visibleCellCount > CELL_INTERP_COMPACT_THRESHOLD;
  const isRefreshing = Boolean(matrixIsLoading || ndLoading || (metric === "gex" && zeroDteExpiry && !isEthImplied && evoRes.loading));
  const wrapCls = `cm-wrap${cellInterpOn ? " cm-motion" : ""}${cellInterpCompact ? " cm-motion-compact" : ""}`;
  const metricLabel = metric === "vex" ? "net_vex" : "net_gex";
  const scaleHelpText =
    metric === "align"
      ? `Align reading guide (0DTE T < ${vexMinTH}h clamps vanna to 0).`
      : scale === "magma"
        ? `Magma maps visible cell ${metricLabel} monotonically across [min, max] (deep purple = min, bright yellow = max${
            zeroMarkerPct !== null ? `; $0 sits at ${zeroMarkerPct.toFixed(0)}% of the ramp` : ""
          }). Net column uses its own [min, max].${metric === "vex" ? ` 0DTE contracts with T < ${vexMinTH}h clamp vanna to 0.` : ""} Color = relative extremes; sign = number; do not compare colors across tickers or timestamps.`
        : `Diverging scale centers at $0 using visible max |${metricLabel}| = ${compactGex(stats.maxAbs)}. Net column uses max |row| = ${compactGex(maxRowAbs)}.${metric === "vex" ? ` 0DTE contracts with T < ${vexMinTH}h clamp vanna to 0.` : ""} Do not compare colors across tickers or timestamps.`;
  const ivLabel =
    volDrift?.available && volDrift.label
      ? `IV: ${volDrift.label === "falling" ? "Falling" : volDrift.label === "rising" ? "Rising" : "Flat"}${
          volDrift.change_pts !== null
            ? ` (${volDrift.change_pts >= 0 ? "+" : ""}${volDrift.change_pts.toFixed(1)} pts)`
            : ""
        }`
      : "IV: —";
  const ivCls =
    volDrift?.available && volDrift.label === "falling"
      ? "iv-falling"
      : volDrift?.available && volDrift.label === "rising"
        ? "iv-rising"
        : "iv-flat";
  const ivTip =
    volDrift?.available && volDrift.current
      ? `ATM IV ${volDrift.current.iv_pct.toFixed(1)}% now${
          volDrift.reference ? ` vs ${volDrift.reference.iv_pct.toFixed(1)}% baseline` : ""
        }${volDrift.change_pts !== null ? ` (${volDrift.change_pts >= 0 ? "+" : ""}${volDrift.change_pts.toFixed(1)} vol pts)` : ""}.${
          volDrift.expiry ? ` Expiry: ${volDrift.expiry} (never 0DTE).` : ""
        } ${volDrift.chip ? `Status: ${volDrift.chip}.` : ""}`
      : volDrift?.reason ?? "Vol drift unavailable for this selection.";
  const shortWindowText =
    win?.min_expiry && win?.max_expiry
      ? `${win.min_expiry === win.max_expiry ? shortDate(win.min_expiry) : `${shortDate(win.min_expiry)}–${shortDate(win.max_expiry)}`} · ${win.expiry_count}d`
      : null;
  const fullWindowTitle =
    win?.min_expiry && win?.max_expiry
      ? `Matrix window: ${win.min_expiry} to ${win.max_expiry} (${win.min_dte === 0 ? "0DTE" : `+${win.min_dte}d`} to +${win.max_dte}d, ${win.expiry_count} expiries). Always shows full cached window.`
      : "";
  const evoBaselineLabel = evo?.baseline_mode === "first" ? "Open" : (evo?.baseline_mode ?? baseline);
  const evoIsSessionMismatch = evoSessionMismatch || evo?.reason === "session_date_mismatch";

  return (
    <div className={wrapCls}>
      <div className="cm-status">
        <div className="cm-status-left">
          {onPositions && (
            <div className="seg" role="group" aria-label="Position basis">
              <button
                type="button"
                aria-pressed={positions === "oi"}
                onClick={() => onPositions("oi")}
                title="Open interest only"
              >
                OI
              </button>
              <button
                type="button"
                aria-pressed={positions === "oi_vol"}
                onClick={() => onPositions("oi_vol")}
                title="Open interest + today's volume"
              >
                +Vol
              </button>
            </div>
          )}

          <div className="seg" role="group" aria-label="Matrix metric">
            <button type="button" aria-pressed={metric === "gex"} onClick={() => setMetric("gex")}>
              GEX
            </button>
            <button type="button" aria-pressed={metric === "vex"} onClick={() => setMetric("vex")}>
              VEX
            </button>
            <button type="button" aria-pressed={metric === "align"} onClick={() => setMetric("align")}>
              Align
            </button>
          </div>

          {metric !== "align" && (
            <div className="seg" role="group" aria-label="Matrix color scale">
              <button type="button" aria-pressed={scale === "magma"} onClick={() => setScale("magma")}>
                Magma
              </button>
              <button type="button" aria-pressed={scale === "diverging"} onClick={() => setScale("diverging")}>
                Diverging
              </button>
            </div>
          )}

          <div className="seg cm-nd-win-seg" role="group" aria-label="Node velocity window">
            <span className="cm-seg-prefix">Δ</span>
            {NODE_WINDOWS.map((w) => {
              const wm = nd?.windows_meta?.[w];
              const avail = wm ? wm.available : true;
              const mappedEvo = autoBaselineForWindow(w);
              const tip = wm
                ? wm.available
                  ? `Δ${w} velocity (actual ${Math.round(wm.actual_elapsed_s ?? 0)}s)${
                      metric === "gex" && zeroDteExpiry && !isEthImplied && evoOverride === "auto"
                        ? `; 0DTE auto baseline ${mappedEvo}`
                        : ""
                    }`
                  : `Δ${w} unavailable: ${velocityReasonLabel(nd?.velocity_reason, w)}`
                : `Δ${w} velocity`;
              return (
                <button
                  key={w}
                  type="button"
                  className={!avail ? "is-unavail" : undefined}
                  aria-pressed={activeNodeWindow === w}
                  onClick={() => setActiveNodeWindow(w)}
                  title={tip}
                >
                  {w}
                </button>
              );
            })}
          </div>

          {metric === "gex" && zeroDteExpiry && !isEthImplied && (
            <div className="seg cm-evo-override-seg" role="group" aria-label="0DTE baseline override">
              <span className="cm-seg-prefix">0DTE</span>
              <button
                type="button"
                aria-pressed={evoOverride === "auto"}
                onClick={() => setEvoOverride("auto")}
                title={`Auto-follow main delta window (currently ${autoBaselineForWindow(activeNodeWindow)})`}
              >
                Auto
              </button>
              <button
                type="button"
                aria-pressed={evoOverride === "30m"}
                onClick={() => setEvoOverride("30m")}
                title="Override 0DTE baseline to 30m"
              >
                30m
              </button>
              <button
                type="button"
                aria-pressed={evoOverride === "first"}
                onClick={() => setEvoOverride("first")}
                title="Override 0DTE baseline to session Open"
              >
                Open
              </button>
            </div>
          )}

          <span
            className={`cm-sync-dot${isRefreshing ? " is-syncing" : ""}`}
            aria-label={isRefreshing ? "Refreshing matrix" : "Matrix synced"}
            title={isRefreshing ? "Refreshing live snapshot in background..." : "Live snapshot synced"}
          />
        </div>

        <div className="cm-status-right">
          {nd && !nd.velocity_available && (
            <DarkTip
              text={`Δ${activeNodeWindow} velocity unavailable: ${velocityReasonLabel(nd.velocity_reason, activeNodeWindow)}`}
              clickToggle
            >
              <span className="cm-badge muted" tabIndex={0}>
                Δ{activeNodeWindow}: {velocityReasonLabel(nd.velocity_reason, activeNodeWindow)}
              </span>
            </DarkTip>
          )}
          {isEthImplied && ethImplied ? (
            <DarkTip
              text={`ETH / ES-implied mode (non-RTH): live ${ethImplied.futures_symbol} (${ethImplied.futures_price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}) minus ${ethImplied.basis_source.replace(/_/g, " ")} basis (${ethImplied.basis >= 0 ? "+" : ""}${ethImplied.basis.toFixed(2)}) = implied SPX ${ethImplied.implied_spot.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. Recomputed over frozen OI/IV (not live RTH option quotes); 0DTE intraday Δ% is paused outside RTH.`}
              clickToggle
            >
              <span className="cm-badge eth" tabIndex={0}>
                ETH · {ethImplied.futures_symbol}-implied
              </span>
            </DarkTip>
          ) : metric !== "gex" ? null : !zeroDteExpiry ? (
            <DarkTip text="No 0DTE column in the current matrix window." clickToggle>
              <span className="cm-badge muted" tabIndex={0}>
                No 0DTE
              </span>
            </DarkTip>
          ) : evoActive && evo ? (
            <DarkTip
              text={`0DTE (${zeroDteExpiry}) self time-series delta vs ${evo.baseline_mode} (${evo.elapsed_min}m ago)`}
              clickToggle
            >
              <span className="cm-badge ok" tabIndex={0}>
                0DTE Δ{evoBaselineLabel} ({evo.elapsed_min}m)
              </span>
            </DarkTip>
          ) : evoIsSessionMismatch ? (
            <DarkTip
              text={
                evoSessionMismatch
                  ? `Evolution snapshot session (${evoMatched?.session_date ?? "unknown"}) does not match matrix session (${d.session_date_et ?? "unknown"}).`
                  : (evo?.message ?? "Evolution session date mismatch.")
              }
              clickToggle
            >
              <span className="cm-badge warn" tabIndex={0}>
                0DTE session mismatch
              </span>
            </DarkTip>
          ) : evo ? (
            <DarkTip
              text={`0DTE Δ% unavailable (${evo.reason ?? "off"}): ${evo.message ?? ""}`}
              clickToggle
            >
              <span className="cm-badge muted" tabIndex={0}>
                0DTE Δ off
              </span>
            </DarkTip>
          ) : null}

          {d.stale && (
            <DarkTip text="Cache expired (stale)" clickToggle>
              <span className="cm-badge warn" tabIndex={0}>
                Cache stale
              </span>
            </DarkTip>
          )}
          {d.freshness && d.freshness !== "fresh" && (
            <DarkTip
              text={
                d.freshness === "stale"
                  ? "Snapshot stale (freshness: stale)"
                  : `Snapshot freshness: ${d.freshness}`
              }
              clickToggle
            >
              <span className={`cm-badge ${d.freshness === "stale" ? "warn" : "muted"}`} tabIndex={0}>
                {d.freshness === "stale" ? "Snapshot stale" : `Freshness: ${d.freshness}`}
              </span>
            </DarkTip>
          )}
          {isVolFallback && (
            <DarkTip
              text="Source reported zero overnight open interest (OI=0). Displayed exposure is estimated from today's trading volume only, not real overnight OI."
              clickToggle
            >
              <span className="cm-badge warn" tabIndex={0}>
                OI=0 · Vol fb
              </span>
            </DarkTip>
          )}
          {isOiZeroSource && (
            <DarkTip
              text="Source reported zero overnight open interest (OI=0) across valid contracts (common pre-open/off-hours for index options)."
              clickToggle
            >
              <span className="cm-badge muted" tabIndex={0}>
                OI=0
              </span>
            </DarkTip>
          )}
          {!isVolFallback && hasAnyCellFallback && (
            <DarkTip
              text={`${fallbackCellCount > 0 ? fallbackCellCount : "Some"} visible matrix cell(s) have OI=0 and use today's trading volume fallback instead of overnight OI.`}
              clickToggle
            >
              <span className="cm-badge warn" tabIndex={0}>
                {fallbackCellCount > 0 ? `${fallbackCellCount} ` : ""}Vol fb
              </span>
            </DarkTip>
          )}
          {isFixture && (
            <DarkTip text="Demo / Synthetic fixture" clickToggle>
              <span className="cm-badge demo" tabIndex={0}>
                Demo
              </span>
            </DarkTip>
          )}
          {spotOutOfRange && (
            <DarkTip text={`Spot ${fut ? `${fut.root} ${spotText}` : spotText} is outside visible +-${d.range_pct}% range`} clickToggle>
              <span className="cm-badge warn" tabIndex={0}>
                Spot out
              </span>
            </DarkTip>
          )}
        </div>
      </div>

      <div className="cm-scale-bar">
        <div className="cm-scale-left">
          {metric === "align" ? (
            <>
              <span className="cm-align-key"><i className="cm-sw align-pos" /> Aligned (+)</span>
              <span className="cm-align-key"><i className="cm-sw align-neg" /> Aligned (-)</span>
              <span className="cm-align-key"><i className="cm-sw align-div" /> Diverged</span>
              <span className="cm-meta">· neutral</span>
              <DarkTip text={ivTip} clickToggle>
                <span className={`cm-badge ${ivCls}`} tabIndex={0}>
                  {ivLabel}
                </span>
              </DarkTip>
            </>
          ) : scale === "magma" ? (
            <>
              <span className="cm-meta">min {compactGex(stats.minVal)}</span>
              <div className="cm-ramp" style={{ background: MAGMA_GRADIENT }}>
                {zeroMarkerPct !== null && (
                  <i className="cm-zero-tick" style={{ left: `${zeroMarkerPct.toFixed(2)}%` }} title="$0 position on current [min, max] ramp" />
                )}
              </div>
              <span className="cm-meta">max {compactGex(stats.maxVal)}</span>
            </>
          ) : (
            <>
              <span className="cm-sw neg" />
              <span className="cm-meta">neg</span>
              <span className="cm-sw pos" />
              <span className="cm-meta">pos</span>
              <span className="cm-meta">±{compactGex(stats.maxAbs)}</span>
            </>
          )}
        </div>

        <div className="cm-scale-right">
          <div className="seg cm-nd-filter-seg" role="group" aria-label="Node filter">
            {(["all", "top20", "key"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={activeNodeFilter === mode}
                onClick={() => setActiveNodeFilter(mode)}
                title={
                  mode === "all"
                    ? "Show all strikes in range"
                    : mode === "top20"
                      ? "Show Top 20 strikes by |net GEX| (always keeps SPOT/ATM)"
                      : "Show key role nodes only: KING, G+, G-, GK, ATM"
                }
              >
                {mode === "all" ? "All" : mode === "top20" ? "Top 20" : "Key"}
              </button>
            ))}
          </div>
          {shortWindowText && (
            <DarkTip text={fullWindowTitle} clickToggle>
              <span className="cm-meta" tabIndex={0}>
                {shortWindowText}
              </span>
            </DarkTip>
          )}
          {win && win.clipped_strikes > 0 && (
            <DarkTip text={`${win.clipped_strikes} strikes outside +-${d.range_pct}% hidden`} clickToggle>
              <span className="cm-meta" tabIndex={0}>
                {win.clipped_strikes} hidden
              </span>
            </DarkTip>
          )}
          <span
            className={`cm-help-wrap${helpOpen ? " is-open" : ""}`}
            onMouseLeave={() => setHelpOpen(false)}
          >
            <button
              type="button"
              className="cm-help-btn"
              aria-label="Color scale notes"
              aria-describedby="cm-scale-help-pop"
              aria-expanded={helpOpen}
              onClick={() => setHelpOpen((v) => !v)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setHelpOpen(false);
              }}
            >
              ?
            </button>
            <div id="cm-scale-help-pop" className="cm-help-pop" role="tooltip">
              {metric === "align" ? (
                <div className="cm-help-guide">
                  <div>
                    <b>Cell notation</b>: <code>GEX / VEX</code> sign (<code>+/+</code>, <code>-/-</code>, <code>+/-</code>, <code>-/+</code>; <code>·</code> below 2% noise floor).
                  </div>
                  <div>
                    <b>Dealer flow intuition</b>: Gamma &amp; Vanna hedging depends on both sign and spot-vs-IV correlation (check the <code>IV</code> badge).
                  </div>
                  <div>
                    <b>Normal regime</b> (negative corr: Spot up / IV down or Spot down / IV up): <b>Diverged</b> (<code>+/-</code>, <code>-/+</code>) = flows <b>reinforce</b> (stronger cushion above flip, faster sell-off below flip); <b>Aligned</b> (<code>+/+</code>, <code>-/-</code>) = flows <b>offset</b> (e.g. Vanna bid weakens Call Wall).
                  </div>
                  <div>
                    <b>Positive corr</b> (Spot up / IV up or Spot down / IV down): Flips — <b>Aligned</b> reinforces, <b>Diverged</b> offsets.
                  </div>
                  <div className="cm-help-foot">
                    0DTE T &lt; {vexMinTH}h clamps vanna to 0.
                  </div>
                </div>
              ) : (
                scaleHelpText
              )}
            </div>
          </span>
        </div>
      </div>

      {nd?.eod_anchor?.active && <EodAnchorBanner anchor={nd.eod_anchor} fut={fut} />}
      {nd && (
        <MoversStrip
          movers={nd.movers}
          window={activeNodeWindow}
          visible={Boolean(nd.velocity_available)}
          activeStrike={highlightedStrike}
          fut={fut}
          onSelectStrike={(k) => {
            onStrikeHover?.(k);
            onStrikeClick?.(k);
          }}
        />
      )}

      <div className="cm-box" ref={boxRef} style={{ maxHeight: Math.max(320, height - 62) }} onMouseLeave={() => { setHover(null); onStrikeHover?.(null); }}>
        <div className={`cm-refresh-line${isRefreshing ? " is-syncing" : ""}`} aria-hidden="true" />
        <table>
          <thead>
            <tr>
              <th className="k">Strike{fut ? <small>{fut.root} Eq</small> : null}</th>
              {expirations.map((exp) => {
                const isSel = isSubsetSelection && selectedSet.has(exp);
                const isZero = exp === zeroDteExpiry;
                const dte = dteLabel(exp, d.session_date_et);
                return (
                <th
                  key={exp}
                  className={isSel ? "cm-th-selected" : undefined}
                  title={isSel ? `Selected in top EXPIRY selector (${exp}). Matrix keeps all columns visible.` : exp}
                >
                  {new Date(`${exp}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric" })}
                  <small>{isZero && evoActive && evo ? `${dte} · Δ${evo.elapsed_min ?? ""}m` : dte}</small>
                </th>
                );
              })}
              <th className="net">
                Net<small>visible</small>
              </th>
              <th className="cm-delta-col" title={`Node net GEX delta over ${activeNodeWindow} window`}>
                Δ{activeNodeWindow}
                <small>
                  {nd?.windows_meta?.[activeNodeWindow]?.available
                    ? `${Math.round(nd.windows_meta[activeNodeWindow].actual_elapsed_s ?? 0)}s`
                    : "vel"}
                </small>
              </th>
            </tr>
          </thead>
          <tbody>
            {visibleStrikeIndices.map((i) => {
              const k = strikes[i];
              const er = evoByStrike.get(Math.round(k * 10000) / 10000);
              const nr = ndByStrike.get(Math.round(k * 10000) / 10000);
              const isLinked = highlightedStrike != null && Math.abs(highlightedStrike - k) < 1e-4;
              const rowCls = `${i === spotIdx ? "cm-spot" : ""}${isLinked ? " cm-row-linked" : ""}`.trim();
              return (
              <tr
                key={k}
                className={rowCls}
                onMouseEnter={onStrikeHover ? () => onStrikeHover(k) : undefined}
                onClick={onStrikeClick ? () => onStrikeClick(k) : undefined}
                style={onStrikeClick ? { cursor: "pointer" } : undefined}
              >
                <td className="k">
                  <span className="cm-k-text">{fut ? futPx(toFut(k, fut)) : fmtStrike(k)}</span>
                  <NodeRoleStack roles={nr?.roles} />
                  {i === spotIdx && <span className="hb-lbl sp">SPOT {spotText}</span>}
                </td>
                {expirations.map((exp, j) => {
                  const v = cells[i]?.[j] ?? null;
                  const gVal = gexCells[i]?.[j] ?? null;
                  const vVal = vexCells[i]?.[j] ?? null;
                  const aVal = (alignCells[i]?.[j] ?? null) as AlignState;
                  const ivVal = ivCells[i]?.[j] ?? null;
                  const vClamped = Boolean(cellVexClamped[i]?.[j]);
                  const isZero = exp === zeroDteExpiry;
                  const pill = isZero ? renderDeltaPill(er, v) : null;
                  const selCls = isSubsetSelection && selectedSet.has(exp) ? "cm-td-selected" : "";
                  if (v === null) {
                    return (
                      <td
                        key={exp}
                        className={`cm-missing ${selCls}`.trim()}
                        onMouseMove={(e) =>
                          onMove(e, k, exp, null, null, null, null, false, false, false, isZero && evoActive && er?.status === "gone" ? er : undefined)
                        }
                      >
                        {pill ? (
                          <span className="cm-cell-inner">
                            {pill}
                            <span className="cm-cell-val">—</span>
                          </span>
                        ) : (
                          "—"
                        )}
                      </td>
                    );
                  }
                  const isCellFb = cellVolFallback.length > 0 ? Boolean(cellVolFallback[i]?.[j]) : isVolFallback;
                  if (metric === "align") {
                    const cls = `cm-align-cell ${alignClassOf(aVal)} ${isCellFb ? "cm-vol-fb" : ""} ${selCls}`.trim();
                    return (
                      <td
                        key={exp}
                        className={cls}
                        onMouseMove={(e) =>
                          onMove(e, k, exp, gVal, vVal, aVal, ivVal, vClamped, false, false, undefined, isCellFb)
                        }
                      >
                        {alignPairToken(gVal, vVal, aVal)}
                      </td>
                    );
                  }
                  const isMaxAbs = stats.maxAbs > 0 && Math.abs(v) === stats.maxAbs;
                  const isMaxPos = stats.maxPos !== null && v === stats.maxPos;
                  const pulse = motionEnabled ? pulsingCells[`${k}|${exp}`] : undefined;
                  const pulseCls = pulse === "up" ? "cm-pulse-up" : pulse === "dn" ? "cm-pulse-dn" : "";
                  const paint = cellPaint(v);
                  const cls = `${isMaxAbs ? "cm-ext-abs" : isMaxPos ? "cm-ext-pos" : ""} ${isCellFb ? "cm-vol-fb" : ""} ${pulseCls} ${selCls}`.trim();
                  return (
                    <td
                      key={exp}
                      className={cls}
                      style={{ backgroundColor: paint.bg, color: paint.fg }}
                      onMouseMove={(e) =>
                        onMove(e, k, exp, gVal, vVal, aVal, ivVal, vClamped, isMaxPos, isMaxAbs, isZero && evoActive && er?.status !== "gone" ? er : undefined, isCellFb)
                      }
                    >
                      {pill ? (
                        <span className="cm-cell-inner">
                          {pill}
                          <span className="cm-cell-val">{compactGex(v)}</span>
                        </span>
                      ) : (
                        compactGex(v)
                      )}
                    </td>
                  );
                })}
                {rowTotals[i] === null || rowTotals[i] === undefined ? (
                  <td className="net cm-missing">—</td>
                ) : metric === "align" ? (() => {
                  const gRt = gexRowTotals[i] ?? null;
                  const vRt = vexRowTotals[i] ?? null;
                  const gMaxR = d.max_abs_row_total ?? 0;
                  const vMaxR = d.max_abs_vex_row_total ?? 0;
                  const rState: AlignState =
                    gRt === null || vRt === null
                      ? null
                      : gMaxR <= 0 || vMaxR <= 0 || Math.abs(gRt) < gMaxR * 0.02 || Math.abs(vRt) < vMaxR * 0.02
                        ? "neutral"
                        : gRt > 0 && vRt > 0
                          ? "aligned_pos"
                          : gRt < 0 && vRt < 0
                            ? "aligned_neg"
                            : "diverged";
                  return (
                    <td className={`net cm-align-cell ${alignClassOf(rState)}`}>
                      {alignPairToken(gRt, vRt, rState)}
                    </td>
                  );
                })() : (() => {
                  const rt = rowTotals[i] as number;
                  const paint = rowPaint(rt);
                  const rowCells = cells[i] ?? [];
                  const rowFb = cellVolFallback[i] ?? [];
                  const rowAllFb =
                    rowCells.some((val, colIdx) => val !== null && Boolean(rowFb[colIdx])) &&
                    rowCells.every((val, colIdx) => val === null || Boolean(rowFb[colIdx]));
                  return (
                    <td
                      className={`net${rowAllFb ? " cm-vol-fb" : ""}`}
                      style={{ backgroundColor: paint.bg, color: paint.fg }}
                      title={rowAllFb ? "All visible contracts at this strike have OI=0 and use today's volume fallback." : undefined}
                    >
                      {compactGex(rt)}
                    </td>
                  );
                })()}
                <td
                  className={`cm-delta-col cm-trend-${nr?.trend ?? "flat"}`}
                  title={
                    nr
                      ? [
                          `Strike ${fmtStrike(nr.strike)}${nr.roles.length ? ` [${nr.roles.join(", ")}]` : ""}`,
                          `${nr.pct_of_king.toFixed(1)}% of King (rank #${nr.rank_abs})`,
                          nd?.velocity_available
                            ? `Δ${activeNodeWindow}: ${formatDeltaGex(nr.delta_gex)}${nr.delta_pct_abs !== null ? ` (${nr.delta_pct_abs >= 0 ? "+" : ""}${nr.delta_pct_abs.toFixed(1)}%)` : ""} · ${nr.trend}`
                            : `Velocity: ${velocityReasonLabel(nd?.velocity_reason, activeNodeWindow)}`,
                          nd?.windows_meta?.[activeNodeWindow]?.actual_elapsed_s != null
                            ? `Elapsed: ${Math.round(nd.windows_meta[activeNodeWindow].actual_elapsed_s ?? 0)}s`
                            : null,
                          nr.halo ? `Halo: ${nr.halo}` : null,
                        ]
                          .filter(Boolean)
                          .join(" | ")
                      : undefined
                  }
                >
                  <span className="cm-delta-val">
                    {nd?.velocity_available && nr ? formatDeltaGex(nr.delta_gex) : "—"}
                    <HaloDot halo={nr?.halo} windowLabel={activeNodeWindow} />
                  </span>
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>

        {hover && (
          <div
            className="cm-tip"
            style={{
              left: hover.x,
              top: hover.y,
              transform: `translate(${hover.flipX ? "-100%" : "0"}, ${hover.flipY ? "-100%" : "0"})`,
            }}
          >
            <div>
              <b>{fut ? `${fut.root} ${futPx(toFut(hover.strike, fut))}` : fmtStrike(hover.strike)}</b>
              {fut ? (
                <span className="cm-tip-spot"> ({ticker} {fmtStrike(hover.strike)})</span>
              ) : indexEq && (ticker === "SPY" || ticker === "QQQ") ? (
                <span className="cm-tip-spot">
                  {" "}(~{indexEq.index} {Math.round(hover.strike * indexEq.ratio).toLocaleString("en-US")})
                </span>
              ) : null}{" "}
              | {hover.expiry}
              {hover.isMaxAbs && <span className="cm-tip-tag"> max |cell|</span>}
              {!hover.isMaxAbs && hover.isMaxPos && <span className="cm-tip-tag"> max +</span>}
            </div>
            {hover.gexValue === null && hover.vexValue === null ? (
              <div className="cm-tip-muted">No valid contract data</div>
            ) : (
              <>
                {hover.gexValue !== null && (
                  <div>
                    net_gex: {hover.gexValue > 0 ? "+" : ""}
                    {hover.gexValue.toLocaleString("en-US", { maximumFractionDigits: 2 })} <code>{unit}</code>
                  </div>
                )}
                {hover.vexValue !== null && (
                  <div>
                    net_vex: {hover.vexValue > 0 ? "+" : ""}
                    {hover.vexValue.toLocaleString("en-US", { maximumFractionDigits: 2 })} <code>{vexUnit}</code>
                  </div>
                )}
                {(hover.align === "aligned_pos" || hover.align === "aligned_neg" || hover.align === "diverged") && (
                  <div className="cm-tip-muted">
                    align:{" "}
                    <b>
                      {hover.align === "aligned_pos"
                        ? "aligned (+)"
                        : hover.align === "aligned_neg"
                          ? "aligned (-)"
                          : "diverged"}
                    </b>
                  </div>
                )}
                {hover.iv !== null && hover.iv !== undefined && (
                  <div className="cm-tip-muted">
                    iv: {(hover.iv * 100).toFixed(1)}%
                  </div>
                )}
              </>
            )}
            {hover.vexClamped && (
              <div className="cm-tip-warn">
                VEX clamped to 0 (0DTE T &lt; {vexMinTH}h guardrail).
              </div>
            )}
            {hover.volFallback && (
              <div className="cm-tip-warn">
                OI=0 · Vol fallback — estimated from today&apos;s volume only (not overnight OI).
              </div>
            )}
            {(() => {
              const nr = ndByStrike.get(Math.round(hover.strike * 10000) / 10000);
              if (!nr) return null;
              return (
                <div className="cm-tip-muted">
                  node: {nr.roles.length ? nr.roles.join("/") : `#${nr.rank_abs}`} · {nr.pct_of_king.toFixed(1)}% of King
                  {nd?.velocity_available
                    ? ` · Δ${activeNodeWindow} ${formatDeltaGex(nr.delta_gex)} (${nr.trend})`
                    : ""}
                  {nr.halo ? ` · Halo ${nr.halo}` : ""}
                </div>
              );
            })()}
            {hover.evo && (
              <>
                <div className="cm-tip-muted">
                  0DTE self-series Δ% (vs {evo?.baseline_mode ?? baseline}):{" "}
                  {hover.evo.base_gex === null ? "missing" : compactGex(hover.evo.base_gex)} {"->"}{" "}
                  {hover.evo.now_gex === null ? "missing" : compactGex(hover.evo.now_gex)} ({hover.evo.status})
                </div>
                {hover.evo.delta_gex !== null && (
                  <div>
                    0DTE Δnet_gex: {hover.evo.delta_gex > 0 ? "+" : ""}
                    {hover.evo.delta_gex.toLocaleString("en-US", { maximumFractionDigits: 2 })} <code>{unit}</code>
                  </div>
                )}
                {hover.evo.delta_pct_abs !== null && (
                  <div>
                    0DTE self-series Δ% (|magnitude|): {hover.evo.delta_pct_abs >= 0 ? "+" : ""}
                    {hover.evo.delta_pct_abs.toFixed(1)}%
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>

      <div className="cm-legend">
        <span><i className="cm-sw ext-abs" /> max |cell|</span>
        <span><i className="cm-sw ext-pos" /> max positive (if distinct)</span>
        <span><i className="cm-sw miss" /> missing (no valid contract, shown as —)</span>
        {hasAnyCellFallback && (
          <span><i className="cm-sw vol-fb" /> OI=0 · vol fallback</span>
        )}
        <span className="cm-meta">
          {metric === "align" ? (
            <>GEX/VEX sign alignment (<code>+/+</code>, <code>-/-</code>, <code>+/-</code>, <code>-/+</code>); neutral below 2% of visible max.</>
          ) : (
            <>
              Unit: <code>{activeUnit}</code>.{" "}
              {metric === "vex"
                ? `r=q=0, call + / put -, 0DTE T < ${vexMinTH}h clamped to 0.`
                : "Same aggregation as ContourCard (sidebar uses full chain and excludes 0DTE for dominant_wall)."}
            </>
          )}
        </span>
      </div>
    </div>
  );
}
