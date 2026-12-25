import { useEffect, useMemo, useState } from "react";
import { api, apiKeys } from "../api/client";
import type {
  ContourMatrixData,
  ContourView,
  HeatCandle,
  HeatMap,
  HeatPositions,
  NodeDynamicsResponse,
  NodeDynamicsRow,
  NodeFilterMode,
  NodeRole,
  NodeWindow,
  VolDrift,
  VolSurfaceView,
} from "../api/types";
import { gex, strike as fmtStrike } from "../lib/format";
import { futPx, toFut, type FutConv } from "../lib/futures";
import { useAsync, useMeasure } from "../lib/hooks";
import ContourMatrix, { type IndexEq } from "./ContourMatrix";
import { CANDLE_DOWN, CANDLE_UP, groupBars } from "./HeatViews";
import {
  formatDeltaGex,
  formatRoleSymbol,
  HaloDot,
  readPreviewEodFromUrl,
  roleColor,
} from "./NodeDynamicsBar";
import ProbConeLayer, {
  getVisibleConeBands,
  ProbConeTooltip,
  type ConeHoverInfo,
} from "./ProbConeLayer";
import { DarkTip } from "./ui";
import "./SplitView.css";

const CONE_STORAGE_KEY = "gexlab.splitCone";

function readConeOpen(): boolean {
  try {
    const raw = window.localStorage.getItem(CONE_STORAGE_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
  } catch {
    /* storage blocked */
  }
  return typeof window === "undefined" ? true : window.innerWidth >= 1280;
}

function storeConeOpen(open: boolean) {
  try {
    window.localStorage.setItem(CONE_STORAGE_KEY, open ? "1" : "0");
  } catch {
    /* storage blocked */
  }
}

interface DealerLevel {
  id: string;
  label: string;
  strike: number;
  color: string;
  dash?: string;
  kind: "sticky" | "accel" | "flip" | "vex";
  detail: string;
}

const TFS = [1, 5, 15, 30, 60] as const;

function priceLabel(v: number, fut?: FutConv | null): string {
  return fut ? futPx(toFut(v, fut)) : fmtStrike(v);
}

function sameStrike(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a == null || b == null) return false;
  return Math.abs(a - b) < 1e-4;
}

export default function SplitView({
  ticker,
  positions,
  onPositions,
  rangePct,
  selectedExpiries,
  fut,
  indexEq = null,
  height,
  refreshKey,
  volDrift,
  volSurface,
  onNodeDynamics,
}: {
  ticker: string;
  positions: HeatPositions;
  onPositions?: (p: HeatPositions) => void;
  rangePct: number;
  selectedExpiries: string[];
  fut?: FutConv | null;
  indexEq?: IndexEq | null;
  height: number;
  refreshKey: string | null;
  volDrift?: VolDrift | null;
  volSurface?: VolSurfaceView | null;
  onNodeDynamics?: (nd: NodeDynamicsResponse | null) => void;
}) {
  const [tf, setTf] = useState<number>(5);
  const [nodeWindow, setNodeWindow] = useState<NodeWindow>("5m");
  const [nodeFilter, setNodeFilter] = useState<NodeFilterMode>("all");
  const [hoverStrike, setHoverStrike] = useState<number | null>(null);
  const [pinnedStrike, setPinnedStrike] = useState<number | null>(null);
  const [hoverBarIdx, setHoverBarIdx] = useState<number | null>(null);
  const [showCone, setShowCone] = useState<boolean>(readConeOpen);
  const [coneHoverKey, setConeHoverKey] = useState<string | null>(null);
  const [coneHoverInfo, setConeHoverInfo] = useState<ConeHoverInfo | null>(null);
  const [svgWrapRef, svgSize] = useMeasure<HTMLDivElement>();
  const previewEod = useMemo(() => readPreviewEodFromUrl(), []);

  const toggleCone = () => {
    setShowCone((prev) => {
      const next = !prev;
      storeConeOpen(next);
      return next;
    });
    setConeHoverKey(null);
    setConeHoverInfo(null);
  };

  useEffect(() => {
    setHoverStrike(null);
    setPinnedStrike(null);
    setHoverBarIdx(null);
    setConeHoverKey(null);
    setConeHoverInfo(null);
  }, [ticker, positions, rangePct]);

  const activeStrike = hoverStrike ?? pinnedStrike;

  const togglePin = (k: number) => {
    setPinnedStrike((prev) => (sameStrike(prev, k) ? null : k));
  };

  const ek = selectedExpiries.join(",");
  const heatQ = useAsync<HeatMap>(
    () => api.heatmap(ticker, "pane", positions, selectedExpiries, rangePct),
    [ticker, positions, ek, rangePct, refreshKey],
    selectedExpiries.length > 0,
    apiKeys.heatmap(ticker, "pane", positions, selectedExpiries, rangePct),
  );
  const contourQ = useAsync<ContourView>(
    () => api.contour(ticker, positions),
    [ticker, positions, refreshKey],
    true,
  );
  const matrixQ = useAsync<ContourMatrixData>(
    () => api.contourMatrix(ticker, positions, rangePct),
    [ticker, positions, rangePct, refreshKey],
    true,
    apiKeys.contourMatrix(ticker, positions, rangePct),
  );
  const nodeDynQ = useAsync<NodeDynamicsResponse>(
    () =>
      api.fetchNodeDynamics(ticker, {
        window: nodeWindow,
        rangePct,
        expiries: selectedExpiries,
        previewEod,
      }),
    [ticker, nodeWindow, rangePct, ek, refreshKey, previewEod],
    true,
    apiKeys.nodeDynamics(ticker, {
      window: nodeWindow,
      rangePct,
      expiries: selectedExpiries,
      previewEod,
    }),
  );

  const hm = heatQ.data && heatQ.data.ticker === ticker ? heatQ.data : null;
  const ct = contourQ.data && contourQ.data.ticker === ticker ? contourQ.data : null;
  const mx =
    matrixQ.data &&
    matrixQ.data.ticker === ticker &&
    matrixQ.data.positions === positions &&
    matrixQ.data.range_pct !== undefined &&
    Math.abs(matrixQ.data.range_pct - rangePct) < 1e-9
      ? matrixQ.data
      : null;
  const nd =
    nodeDynQ.data &&
    nodeDynQ.data.ticker === ticker &&
    nodeDynQ.data.window === nodeWindow
      ? nodeDynQ.data
      : null;

  useEffect(() => {
    onNodeDynamics?.(nd);
  }, [nd, onNodeDynamics]);

  const ndByStrike = useMemo(() => {
    const map = new Map<number, NodeDynamicsRow>();
    if (nd?.rows) {
      for (const r of nd.rows) map.set(Math.round(r.strike * 10000) / 10000, r);
    }
    return map;
  }, [nd]);

  const bars: HeatCandle[] = useMemo(() => {
    const raw = hm?.candles?.bars ?? [];
    return groupBars(raw, tf, hm?.candles?.open);
  }, [hm, tf]);

  const dealerLevels: DealerLevel[] = useMemo(() => {
    const out: DealerLevel[] = [];
    const seen = new Set<string>();
    const push = (lvl: DealerLevel) => {
      const k = `${lvl.id}:${lvl.strike.toFixed(2)}`;
      if (seen.has(k) || !Number.isFinite(lvl.strike) || lvl.strike <= 0) return;
      seen.add(k);
      out.push(lvl);
    };

    // Derive Top +GEX and Top -GEX from matrix row totals (0 extra requests)
    if (mx?.available && mx.strikes && mx.row_totals) {
      let bestPos: { k: number; v: number } | null = null;
      let bestNeg: { k: number; v: number } | null = null;
      mx.strikes.forEach((k, i) => {
        const v = mx.row_totals?.[i];
        if (v == null || !Number.isFinite(v)) return;
        if (v > 0 && (!bestPos || v > bestPos.v)) bestPos = { k, v };
        if (v < 0 && (!bestNeg || v < bestNeg.v)) bestNeg = { k, v };
      });
      if (bestPos) {
        const bp = bestPos as { k: number; v: number };
        push({
          id: "gex_pos",
          label: "Top +GEX",
          strike: bp.k,
          color: "#34d399",
          kind: "sticky",
          detail: `Top positive net GEX strike (${gex(bp.v, { sign: true })}) — dealer hedging tends to dampen moves.`,
        });
      }
      if (bestNeg) {
        const bn = bestNeg as { k: number; v: number };
        push({
          id: "gex_neg",
          label: "Top -GEX",
          strike: bn.k,
          color: "#f87171",
          kind: "accel",
          detail: `Top negative net GEX strike (${gex(bn.v, { sign: true })}) — dealer hedging can accelerate moves.`,
        });
      }
    }

    // Call / Put wall fallback if matrix didn't yield pos/neg
    if (hm?.levels?.call_wall != null && !out.some((l) => l.id === "gex_pos")) {
      push({
        id: "call_wall",
        label: "Call Wall",
        strike: hm.levels.call_wall,
        color: "#34d399",
        kind: "sticky",
        detail: "Call wall from current map selection.",
      });
    }
    if (hm?.levels?.put_wall != null && !out.some((l) => l.id === "gex_neg")) {
      push({
        id: "put_wall",
        label: "Put Wall",
        strike: hm.levels.put_wall,
        color: "#f87171",
        kind: "accel",
        detail: "Put wall from current map selection.",
      });
    }

    // Gamma Flip
    const flip = hm?.levels?.flip;
    if (flip != null && Number.isFinite(flip)) {
      push({
        id: "flip",
        label: "Flip",
        strike: flip,
        color: "#fbbf24",
        dash: "5 4",
        kind: "flip",
        detail: "Gamma flip (positive/negative regime boundary).",
      });
    }

    // Dominant wall from ContourCard
    const domWall = ct?.key_levels?.dominant_wall;
    if (domWall && Number.isFinite(domWall.strike)) {
      push({
        id: "dom_wall",
        label: "Dom Wall",
        strike: domWall.strike,
        color: "#facc15",
        kind: "sticky",
        detail: `Contour dominant_wall (${gex(domWall.net_gex, { sign: true })}).`,
      });
    }

    // VEX Peak from ContourCard
    if (ct?.vex_peak_strike != null && ct.vex_peak_net_vex != null) {
      push({
        id: "vex_peak",
        label: "VEX Peak",
        strike: ct.vex_peak_strike,
        color: "#c084fc",
        dash: "3 3",
        kind: "vex",
        detail: `Peak net Vanna strike (${gex(ct.vex_peak_net_vex, { sign: true })} / 1 vol pt).`,
      });
    }

    // Node Dynamics roles (KING, G+, G-, GK, ATM) synced with left Matrix
    // Prefer ND badges over redundant Top +GEX / Top -GEX / Call Wall / Put Wall lines on the same strike.
    if (nd?.rows) {
      for (const r of nd.rows) {
        if (!r.roles.length) continue;
        const primary: NodeRole = r.roles[0];
        const tag = `${formatRoleSymbol(primary)}${r.roles.length > 1 ? "+" : ""}`;
        const velPart = nd.velocity_available
          ? ` | Δ${nodeWindow}: ${formatDeltaGex(r.delta_gex)} (${r.trend})`
          : "";
        const strikeKey = r.strike.toFixed(2);
        // Remove duplicate generic wall line at the same strike to prevent overlapping SVG pill tags.
        for (let idx = out.length - 1; idx >= 0; idx--) {
          if (
            out[idx].strike.toFixed(2) === strikeKey &&
            (out[idx].id === "gex_pos" ||
              out[idx].id === "gex_neg" ||
              out[idx].id === "call_wall" ||
              out[idx].id === "put_wall" ||
              out[idx].id === "dom_wall")
          ) {
            out.splice(idx, 1);
          }
        }
        push({
          id: `nd_${primary}`,
          label: tag,
          strike: r.strike,
          color: roleColor(primary),
          dash: primary === "ATM" ? "2 3" : primary === "GK" ? "4 3" : undefined,
          kind: primary === "G-" ? "accel" : primary === "ATM" ? "flip" : "sticky",
          detail: `${r.roles.join("/")} · ${r.pct_of_king.toFixed(1)}% of King (rank #${r.rank_abs})${velPart}${r.halo ? ` · Halo ${r.halo}` : ""}`,
        });
      }
    }

    if (nodeFilter === "all" || !nd || ndByStrike.size === 0) return out;
    return out.filter((lvl) => {
      if (lvl.id === "flip" || lvl.id === "nd_ATM") return true;
      const nr = ndByStrike.get(Math.round(lvl.strike * 10000) / 10000);
      if (!nr) return nodeFilter === "top20";
      if (nr.roles.includes("ATM")) return true;
      if (nodeFilter === "top20") return nr.rank_abs <= 20;
      return nr.roles.length > 0;
    });
  }, [mx, hm, ct, nd, ndByStrike, nodeFilter, nodeWindow]);

  const W = Math.max(280, Math.floor(svgSize.width || 560));
  const H = Math.max(220, Math.floor(svgSize.height || Math.max(320, height - 110)));
  const padL = 10;
  const padR = 70;
  const padT = 14;
  const padB = 18;
  const coneW = showCone ? Math.round(W < 520 ? 96 : Math.max(96, Math.min(148, W * 0.22))) : 0;
  const plotW = Math.max(120, W - padL - padR - coneW);
  const plotH = H - padT - padB;
  const eodAnchored = Boolean(nd?.eod_anchor?.active);
  const probCone = volSurface && volSurface.ticker === ticker ? volSurface.prob_cone ?? null : null;
  const coneClipId = `sv-cone-clip-${ticker.replace(/[^A-Za-z0-9_-]/g, "")}`;

  const { yMin, yMax } = useMemo(() => {
    const prices: number[] = [];
    for (const b of bars) {
      prices.push(b.h, b.l);
    }
    const refPrice =
      bars.length > 0 ? bars[bars.length - 1].c : probCone?.spot ?? hm?.spot ?? null;
    for (const l of dealerLevels) {
      if (bars.length === 0) prices.push(l.strike);
      else {
        const ref = bars[bars.length - 1].c;
        if (Math.abs(l.strike - ref) / Math.max(1, ref) <= 0.04) prices.push(l.strike);
      }
    }
    if (showCone && probCone?.available && refPrice != null && refPrice > 0) {
      const bands = getVisibleConeBands(probCone, eodAnchored);
      for (const b of bands) {
        for (const p of [b.p25, b.p75, b.p10, b.p90]) {
          if (p != null && Number.isFinite(p) && Math.abs(p - refPrice) / refPrice <= 0.03) {
            prices.push(p);
          }
        }
      }
    }
    if (activeStrike != null && Number.isFinite(activeStrike)) {
      const ref = bars.length ? bars[bars.length - 1].c : activeStrike;
      if (Math.abs(activeStrike - ref) / Math.max(1, ref) <= 0.05) prices.push(activeStrike);
    }
    if (!prices.length) return { yMin: 0, yMax: 100 };
    const lo = Math.min(...prices);
    const hi = Math.max(...prices);
    const pad = Math.max((hi - lo) * 0.1, lo * 0.001, 0.5);
    return { yMin: lo - pad, yMax: hi + pad };
  }, [bars, dealerLevels, activeStrike, showCone, probCone, eodAnchored, hm?.spot]);

  const yAt = (p: number) => padT + (1 - (p - yMin) / Math.max(1e-6, yMax - yMin)) * plotH;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => yMin + (yMax - yMin) * f);

  const slotW = bars.length > 0 ? plotW / bars.length : plotW;
  const bodyW = Math.max(2, Math.min(12, slotW * 0.64));
  const hoverBar = hoverBarIdx != null ? bars[hoverBarIdx] : null;
  const latestBar = bars.length > 0 ? bars[bars.length - 1] : null;
  const shownBar = hoverBar ?? latestBar;
  const activeNdRow =
    activeStrike != null ? ndByStrike.get(Math.round(activeStrike * 10000) / 10000) ?? null : null;

  return (
    <div className="sv-wrap">
      <div className="sv-pane sv-pane-left">
        <ContourMatrix
          ticker={ticker}
          positions={positions}
          onPositions={onPositions}
          rangePct={rangePct}
          selectedExpiries={selectedExpiries}
          fut={fut}
          indexEq={indexEq}
          height={height}
          refreshKey={refreshKey}
          volDrift={volDrift}
          highlightedStrike={activeStrike}
          onStrikeHover={setHoverStrike}
          onStrikeClick={togglePin}
          matrixData={mx}
          matrixLoading={matrixQ.loading}
          matrixError={matrixQ.error}
          nodeDynamics={nd}
          nodeDynamicsLoading={nodeDynQ.loading}
          nodeWindow={nodeWindow}
          onNodeWindowChange={setNodeWindow}
          nodeFilter={nodeFilter}
          onNodeFilterChange={setNodeFilter}
        />
      </div>

      <div className="sv-pane sv-pane-right">
        <div className="sv-chart-head">
          <span className="sv-chart-title">
            Dealer Chart · PULSE
            {fut && <span style={{ color: "#fbbf24", fontSize: 10 }}>({fut.root} Eq)</span>}
            {pinnedStrike != null && (
              <button
                type="button"
                className="sv-pin-chip"
                onClick={() => setPinnedStrike(null)}
                aria-label="Clear pinned strike"
              >
                {priceLabel(pinnedStrike, fut)} ×
              </button>
            )}
          </span>
          <div className="sv-head-right">
            {nd?.eod_anchor?.active && (
              <span
                className="sv-eod-chip"
                title={`EOD anchored to ${nd.eod_anchor.snapshot_date ?? "N/A"}`}
              >
                EOD {nd.eod_anchor.snapshot_date ?? "—"}
              </span>
            )}
            <button
              type="button"
              className={`sv-cone-btn${showCone ? " is-active" : ""}`}
              aria-pressed={showCone}
              onClick={toggleCone}
              title="Toggle forward implied probability cone (+30m / +1h / To Close)"
            >
              Cone
            </button>
            <div className="sv-tfs" role="group" aria-label="Candle timeframe">
              {TFS.map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`sv-tf-btn${tf === t ? " is-active" : ""}`}
                  onClick={() => setTf(t)}
                >
                  {t === 60 ? "1H" : `${t}m`}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="sv-chart-body">
          {shownBar && (
            <div className="sv-readout">
              O {priceLabel(shownBar.o, fut)}  H {priceLabel(shownBar.h, fut)}  L {priceLabel(shownBar.l, fut)}  C {priceLabel(shownBar.c, fut)}
              {activeNdRow && (
                <span className="sv-nd-readout">
                  {" · "}
                  {activeNdRow.roles.length > 0 && (
                    <b style={{ color: roleColor(activeNdRow.roles[0]) }}>
                      {activeNdRow.roles.map(formatRoleSymbol).join("/")}
                    </b>
                  )}{" "}
                  {activeNdRow.pct_of_king.toFixed(1)}%K
                  {nd?.velocity_available && (
                    <>
                      {" "}Δ{nodeWindow} {formatDeltaGex(activeNdRow.delta_gex)}
                      <HaloDot halo={activeNdRow.halo} windowLabel={nodeWindow} />
                    </>
                  )}
                </span>
              )}
              {!activeNdRow && hm?.candles?.label ? `  · ${hm.candles.label}` : ""}
            </div>
          )}

          <div className="sv-chart-svg-wrap" ref={svgWrapRef}>
          {bars.length === 0 ? (
            <div className="sv-empty">
              {heatQ.loading
                ? "Loading intraday candles…"
                : hm?.candles?.reason || "No intraday candles available yet for this session."}
            </div>
          ) : (
            <svg
              className="sv-svg"
              viewBox={`0 0 ${W} ${H}`}
              onMouseLeave={() => {
                setHoverBarIdx(null);
                setHoverStrike(null);
                setConeHoverKey(null);
                setConeHoverInfo(null);
              }}
            >
              {showCone && (
                <defs>
                  <clipPath id={coneClipId}>
                    <rect x={padL + plotW} y={padT} width={coneW} height={plotH} />
                  </clipPath>
                </defs>
              )}
              {yTicks.map((p) => {
                const y = yAt(p);
                return (
                  <g key={p}>
                    <line x1={padL} x2={W - padR} y1={y} y2={y} className="sv-grid-ln" />
                    <text x={W - padR + 5} y={y + 3} className="sv-axis-txt">
                      {priceLabel(p, fut)}
                    </text>
                  </g>
                );
              })}

              {/* Candles */}
              {bars.map((b, i) => {
                const cx = padL + slotW * (i + 0.5);
                const yO = yAt(b.o);
                const yC = yAt(b.c);
                const yH = yAt(b.h);
                const yL = yAt(b.l);
                const up = b.c >= b.o;
                const col = up ? CANDLE_UP : CANDLE_DOWN;
                return (
                  <g
                    key={b.t}
                    onMouseEnter={() => setHoverBarIdx(i)}
                  >
                    <line x1={cx} x2={cx} y1={yH} y2={yL} stroke={col} strokeWidth={1} strokeOpacity={0.85} />
                    <rect
                      x={cx - bodyW / 2}
                      y={Math.min(yO, yC)}
                      width={bodyW}
                      height={Math.max(1.5, Math.abs(yC - yO))}
                      fill={col}
                      fillOpacity={hoverBarIdx === i ? 1 : 0.8}
                    />
                  </g>
                );
              })}

              {/* Dealer PULSE Horizontal Level Lines */}
              {dealerLevels.map((lvl) => {
                if (lvl.strike < yMin || lvl.strike > yMax) return null;
                const y = yAt(lvl.strike);
                const isHot = sameStrike(activeStrike, lvl.strike);
                return (
                  <g
                    key={`${lvl.id}-${lvl.strike}`}
                    style={{ cursor: "pointer" }}
                    onMouseEnter={() => setHoverStrike(lvl.strike)}
                    onMouseLeave={() => setHoverStrike(null)}
                    onClick={() => togglePin(lvl.strike)}
                  >
                    <title>{`${lvl.label} @ ${priceLabel(lvl.strike, fut)}: ${lvl.detail}`}</title>
                    <line x1={padL} x2={W - padR} y1={y} y2={y} stroke="transparent" strokeWidth={8} />
                    <line
                      x1={padL}
                      x2={W - padR}
                      y1={y}
                      y2={y}
                      stroke={lvl.color}
                      strokeWidth={isHot ? 2.4 : 1.3}
                      strokeDasharray={lvl.dash}
                      strokeOpacity={activeStrike != null && !isHot ? 0.35 : 0.95}
                    />
                    <rect
                      x={padL + 2}
                      y={y - 10}
                      width={lvl.label.length * 5.8 + 8}
                      height={12}
                      rx={2}
                      fill="#0b0f17"
                      fillOpacity={0.86}
                      stroke={lvl.color}
                      strokeOpacity={isHot ? 0.9 : 0.45}
                      strokeWidth={isHot ? 1.2 : 0.7}
                    />
                    <text x={padL + 6} y={y - 1.5} className="sv-lvl-tag" fill={lvl.color}>
                      {lvl.label}
                    </text>
                  </g>
                );
              })}

              {/* Forward Implied Probability Cone (same SVG, shared yAt scale) */}
              {showCone && coneW > 0 && (
                <ProbConeLayer
                  cone={probCone}
                  eodAnchored={eodAnchored}
                  x0={padL + plotW}
                  coneW={coneW}
                  padT={padT}
                  plotH={plotH}
                  yAt={yAt}
                  fallbackSpot={latestBar?.c ?? hm?.spot ?? null}
                  fut={fut}
                  clipId={coneClipId}
                  hoverKey={coneHoverKey}
                  onHover={(key, info) => {
                    setConeHoverKey(key);
                    setConeHoverInfo(info);
                  }}
                />
              )}

              {/* Linked Matrix Strike Line (when hovering/pinning any strike from left) */}
              {activeStrike != null && activeStrike >= yMin && activeStrike <= yMax && (
                <g pointerEvents="none">
                  <line
                    x1={padL}
                    x2={W - padR}
                    y1={yAt(activeStrike)}
                    y2={yAt(activeStrike)}
                    stroke="#38bdf8"
                    strokeWidth={1.6}
                    strokeDasharray="3 2"
                  />
                  <rect
                    x={W - padR + 2}
                    y={yAt(activeStrike) - 7}
                    width={padR - 4}
                    height={14}
                    rx={2}
                    fill="#0284c7"
                  />
                  <text x={W - padR + 5} y={yAt(activeStrike) + 3} className="sv-axis-txt" style={{ fill: "#f8fafc", fontWeight: 700 }}>
                    {priceLabel(activeStrike, fut)}
                  </text>
                </g>
              )}
            </svg>
          )}
          {showCone && <ProbConeTooltip info={coneHoverInfo} fut={fut} containerW={W} />}
          </div>
        </div>

        <div className="sv-pulse-bar">
          <div className="sv-legend-items">
            {dealerLevels.map((lvl) => {
              const isHot = sameStrike(activeStrike, lvl.strike);
              return (
                <DarkTip key={`${lvl.id}-${lvl.strike}`} text={`${lvl.label} @ ${priceLabel(lvl.strike, fut)}: ${lvl.detail}`} clickToggle>
                  <span
                    className={`sv-leg${isHot ? " is-hot" : ""}`}
                    tabIndex={0}
                    onMouseEnter={() => setHoverStrike(lvl.strike)}
                    onMouseLeave={() => setHoverStrike(null)}
                    onClick={() => togglePin(lvl.strike)}
                  >
                    <i style={{ background: lvl.color }} />
                    {lvl.label} {priceLabel(lvl.strike, fut)}
                  </span>
                </DarkTip>
              );
            })}
          </div>
          <span>Click/hover a strike or level to link both panes</span>
        </div>
      </div>
    </div>
  );
}
