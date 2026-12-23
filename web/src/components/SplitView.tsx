import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type {
  ContourMatrixData,
  ContourView,
  HeatCandle,
  HeatMap,
  HeatPositions,
  VolDrift,
} from "../api/types";
import { gex, strike as fmtStrike } from "../lib/format";
import { futPx, toFut, type FutConv } from "../lib/futures";
import { useAsync, useMeasure } from "../lib/hooks";
import ContourMatrix from "./ContourMatrix";
import { groupBars } from "./HeatViews";
import { DarkTip } from "./ui";
import "./SplitView.css";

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
  rangePct,
  selectedExpiries,
  fut,
  height,
  refreshKey,
  volDrift,
}: {
  ticker: string;
  positions: HeatPositions;
  rangePct: number;
  selectedExpiries: string[];
  fut?: FutConv | null;
  height: number;
  refreshKey: string | null;
  volDrift?: VolDrift | null;
}) {
  const [tf, setTf] = useState<number>(5);
  const [hoverStrike, setHoverStrike] = useState<number | null>(null);
  const [pinnedStrike, setPinnedStrike] = useState<number | null>(null);
  const [hoverBarIdx, setHoverBarIdx] = useState<number | null>(null);
  const [svgWrapRef, svgSize] = useMeasure<HTMLDivElement>();

  useEffect(() => {
    setHoverStrike(null);
    setPinnedStrike(null);
    setHoverBarIdx(null);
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
  );

  const hm = heatQ.data && heatQ.data.ticker === ticker ? heatQ.data : null;
  const ct = contourQ.data && contourQ.data.ticker === ticker ? contourQ.data : null;
  const mx = matrixQ.data && matrixQ.data.ticker === ticker ? matrixQ.data : null;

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

    return out;
  }, [mx, hm, ct]);

  const W = Math.max(280, Math.floor(svgSize.width || 560));
  const H = Math.max(220, Math.floor(svgSize.height || Math.max(320, height - 110)));
  const padL = 10;
  const padR = 70;
  const padT = 14;
  const padB = 18;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const { yMin, yMax } = useMemo(() => {
    const prices: number[] = [];
    for (const b of bars) {
      prices.push(b.h, b.l);
    }
    for (const l of dealerLevels) {
      if (bars.length === 0) prices.push(l.strike);
      else {
        const ref = bars[bars.length - 1].c;
        if (Math.abs(l.strike - ref) / Math.max(1, ref) <= 0.04) prices.push(l.strike);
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
  }, [bars, dealerLevels, activeStrike]);

  const yAt = (p: number) => padT + (1 - (p - yMin) / Math.max(1e-6, yMax - yMin)) * plotH;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => yMin + (yMax - yMin) * f);

  const slotW = bars.length > 0 ? plotW / bars.length : plotW;
  const bodyW = Math.max(2, Math.min(12, slotW * 0.64));
  const hoverBar = hoverBarIdx != null ? bars[hoverBarIdx] : null;
  const latestBar = bars.length > 0 ? bars[bars.length - 1] : null;
  const shownBar = hoverBar ?? latestBar;

  return (
    <div className="sv-wrap">
      <div className="sv-pane sv-pane-left">
        <ContourMatrix
          ticker={ticker}
          positions={positions}
          rangePct={rangePct}
          selectedExpiries={selectedExpiries}
          fut={fut}
          height={height}
          refreshKey={refreshKey}
          volDrift={volDrift}
          highlightedStrike={activeStrike}
          onStrikeHover={setHoverStrike}
          onStrikeClick={togglePin}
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

        <div className="sv-chart-body">
          {shownBar && (
            <div className="sv-readout">
              O {priceLabel(shownBar.o, fut)}  H {priceLabel(shownBar.h, fut)}  L {priceLabel(shownBar.l, fut)}  C {priceLabel(shownBar.c, fut)}
              {hm?.candles?.label ? `  · ${hm.candles.label}` : ""}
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
              }}
            >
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
                const col = up ? "#22c55e" : "#ef4444";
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
