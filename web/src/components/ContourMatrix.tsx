import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type {
  ContourBaseline,
  ContourEvolution,
  ContourEvolutionRow,
  ContourMatrixData,
  HeatPositions,
} from "../api/types";
import { strike as fmtStrike } from "../lib/format";
import { futPx, toFut, type FutConv } from "../lib/futures";
import { useAsync } from "../lib/hooks";
import "./ContourMatrix.css";

type ScaleMode = "magma" | "diverging";
type LayoutMode = "multi" | "single";

interface HoverState {
  strike: number;
  expiry: string;
  value: number | null;
  isMaxPos: boolean;
  isMaxAbs: boolean;
  evo?: ContourEvolutionRow;
  x: number;
  y: number;
}

const BASELINE_OPTIONS: readonly ContourBaseline[] = ["5m", "15m", "30m", "60m", "first"];
const BASELINE_KEY = "gexlab.contourBaseline";
function readBaseline(): ContourBaseline {
  try {
    const v = window.localStorage.getItem(BASELINE_KEY);
    if (v && (BASELINE_OPTIONS as readonly string[]).includes(v)) return v as ContourBaseline;
  } catch {
    /* ignore */
  }
  return "15m";
}

const SCALE_KEY = "gexlab.contourScale";
function readScale(): ScaleMode {
  try {
    return window.localStorage.getItem(SCALE_KEY) === "diverging" ? "diverging" : "magma";
  } catch {
    return "magma";
  }
}

const LAYOUT_KEY = "gexlab.contourLayout";
function readLayout(): LayoutMode {
  try {
    return window.localStorage.getItem(LAYOUT_KEY) === "single" ? "single" : "multi";
  } catch {
    return "multi";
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

export default function ContourMatrix({
  ticker,
  positions,
  rangePct,
  fut,
  height,
  refreshKey,
}: {
  ticker: string;
  positions: HeatPositions;
  rangePct: number;
  fut?: FutConv | null;
  height: number;
  refreshKey: string | null;
}) {
  const [scale, setScaleState] = useState<ScaleMode>(readScale);
  const [layout, setLayoutState] = useState<LayoutMode>(readLayout);
  const [singleExp, setSingleExp] = useState<string | null>(null);
  const [baseline, setBaselineState] = useState<ContourBaseline>(readBaseline);
  const setScale = (m: ScaleMode) => {
    setScaleState(m);
    try {
      window.localStorage.setItem(SCALE_KEY, m);
    } catch {
      /* ignore */
    }
  };
  const setLayout = (l: LayoutMode) => {
    setLayoutState(l);
    try {
      window.localStorage.setItem(LAYOUT_KEY, l);
    } catch {
      /* ignore */
    }
  };
  const setBaseline = (b: ContourBaseline) => {
    setBaselineState(b);
    try {
      window.localStorage.setItem(BASELINE_KEY, b);
    } catch {
      /* ignore */
    }
  };

  const res = useAsync<ContourMatrixData>(
    () => api.contourMatrix(ticker, positions, rangePct),
    [ticker, positions, rangePct, refreshKey],
    true,
  );
  const evoRes = useAsync<ContourEvolution>(
    () => api.contourEvolution(ticker, positions, baseline, rangePct),
    [ticker, positions, baseline, rangePct, refreshKey],
    true,
  );
  const evo =
    evoRes.data &&
    evoRes.data.ticker === ticker &&
    evoRes.data.positions === positions &&
    evoRes.data.baseline_mode === baseline &&
    evoRes.data.range_pct === rangePct
      ? evoRes.data
      : null;
  const evoByStrike = useMemo(() => {
    const map = new Map<number, ContourEvolutionRow>();
    if (evo?.available && evo.rows) {
      for (const r of evo.rows) map.set(Math.round(r.strike * 10000) / 10000, r);
    }
    return map;
  }, [evo]);
  const d =
    res.data &&
    res.data.ticker === ticker &&
    res.data.positions === positions &&
    res.data.range_pct === rangePct
      ? res.data
      : null;

  const [hover, setHover] = useState<HoverState | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const centeredRef = useRef<string>("");

  const strikes = d?.strikes ?? [];
  const expirations = d?.expirations ?? [];
  const cells = d?.cells ?? [];
  const rowTotals = d?.row_totals ?? [];
  const spot = d?.spot;
  const spotIdx = spot !== undefined ? strikes.findIndex((k) => k <= spot) : -1;
  const spotOutOfRange =
    spot !== undefined && strikes.length > 0 && (spot > strikes[0] || spot < strikes[strikes.length - 1]);

  const defaultSingleIdx = useMemo(() => {
    if (!expirations.length) return 0;
    const zeroIdx = d?.session_date_et ? expirations.indexOf(d.session_date_et) : -1;
    return zeroIdx >= 0 ? zeroIdx : 0;
  }, [expirations, d?.session_date_et]);

  const activeSingleIdx = useMemo(() => {
    if (!expirations.length) return 0;
    if (singleExp) {
      const idx = expirations.indexOf(singleExp);
      if (idx >= 0) return idx;
    }
    return defaultSingleIdx;
  }, [expirations, singleExp, defaultSingleIdx]);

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
      if (layout === "single") {
        const v = row[activeSingleIdx] ?? null;
        if (v === null || !Number.isFinite(v)) continue;
        hasValue = true;
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
        if (v > 0 && v > maxPos) maxPos = v;
        if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
      } else {
        for (const v of row) {
          if (v === null || !Number.isFinite(v)) continue;
          hasValue = true;
          if (v < minVal) minVal = v;
          if (v > maxVal) maxVal = v;
          if (v > 0 && v > maxPos) maxPos = v;
          if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
        }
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
  }, [cells, rowTotals, layout, activeSingleIdx]);

  useEffect(() => {
    const box = boxRef.current;
    if (!box || !d?.available || !strikes.length) return;
    const key = `${d.ticker}|${d.range_pct}|${d.positions}|${layout}|${activeSingleIdx}`;
    if (centeredRef.current === key) return;
    const row = box.querySelector("tr.cm-spot") as HTMLElement | null;
    if (row) box.scrollTop = Math.max(0, row.offsetTop - box.clientHeight / 2);
    centeredRef.current = key;
  }, [d, strikes.length, layout, activeSingleIdx]);

  if (res.loading && !d) {
    return <div className="cm-empty" style={{ height }}>Loading matrix...</div>;
  }
  if (res.error && !d) {
    return <div className="cm-empty cm-warn" style={{ height }}>Matrix unavailable: {res.error.message}</div>;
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

  const maxRowAbs = d.max_abs_row_total ?? 0;
  const win = d.coverage_window;
  const isFixture = Boolean(d.aggregation?.warnings?.includes("Synthetic fixture"));
  const unit = d.unit ?? "usd_per_1pct_move";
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
    value: number | null,
    isMaxPos: boolean,
    isMaxAbs: boolean,
    evoRow?: ContourEvolutionRow,
  ) => {
    const box = boxRef.current;
    if (!box) return;
    const r = box.getBoundingClientRect();
    setHover({
      strike,
      expiry,
      value,
      isMaxPos,
      isMaxAbs,
      evo: evoRow,
      x: e.clientX - r.left + box.scrollLeft + 12,
      y: e.clientY - r.top + box.scrollTop + 12,
    });
  };

  const activeExpiry = expirations[activeSingleIdx] ?? expirations[0];
  const activeDte = activeExpiry ? dteLabel(activeExpiry, d.session_date_et) : "";
  const spotChangePct =
    evo?.available &&
    evo.latest_spot !== undefined &&
    evo.baseline_spot !== undefined &&
    evo.baseline_spot > 0
      ? ((evo.latest_spot - evo.baseline_spot) / evo.baseline_spot) * 100
      : null;

  const renderDeltaPill = (er: ContourEvolutionRow | undefined) => {
    if (!evo?.available) return <span className="cm-pill-none">—</span>;
    if (!er) return null;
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
    if (er.status === "gone") return <span className="cm-pill-none">—</span>;
    return null;
  };

  return (
    <div className="cm-wrap">
      <div className="cm-status">
        <div className="seg" role="group" aria-label="Matrix layout">
          <button type="button" aria-pressed={layout === "multi"} onClick={() => setLayout("multi")}>
            Multi
          </button>
          <button type="button" aria-pressed={layout === "single"} onClick={() => setLayout("single")}>
            Single
          </button>
        </div>

        <div className="seg" role="group" aria-label="Matrix color scale">
          <button type="button" aria-pressed={scale === "magma"} onClick={() => setScale("magma")}>
            Magma
          </button>
          <button type="button" aria-pressed={scale === "diverging"} onClick={() => setScale("diverging")}>
            Diverging
          </button>
        </div>

        {layout === "single" && expirations.length > 1 && (
          <select
            className="cm-exp-select"
            aria-label="Single column expiration"
            value={activeExpiry}
            onChange={(e) => setSingleExp(e.target.value)}
          >
            {expirations.map((exp) => (
              <option key={exp} value={exp}>
                {exp.slice(5).replace("-", "/")} · {dteLabel(exp, d.session_date_et)}
              </option>
            ))}
          </select>
        )}

        <div className="seg" role="group" aria-label="Evolution baseline">
          {BASELINE_OPTIONS.map((b) => (
            <button key={b} type="button" aria-pressed={baseline === b} onClick={() => setBaseline(b)}>
              {b === "first" ? "Open" : b}
            </button>
          ))}
        </div>

        {evo && evo.available ? (
          <span className="cm-badge ok">
            Δ% vs {evo.baseline_mode} ({evo.elapsed_min}m ago)
          </span>
        ) : evo ? (
          <span className="cm-badge muted" title={evo.message ?? ""}>
            Δ% unavailable ({evo.reason ?? "off"})
          </span>
        ) : null}

        <span className={`cm-badge ${d.stale ? "warn" : "ok"}`}>
          {d.stale ? "Cache expired (stale)" : "Cache ok (not stale)"}
        </span>
        <span className={`cm-badge ${d.freshness === "stale" ? "warn" : d.freshness === "fresh" ? "ok" : ""}`}>
          {d.freshness === "stale" ? "Snapshot stale (freshness: stale)" : `Snapshot freshness: ${d.freshness ?? "unknown"}`}
        </span>
        {isFixture && <span className="cm-badge demo">Demo / Synthetic fixture</span>}
        {win?.min_expiry && win?.max_expiry && (
          <span className="cm-meta">
            Actual window: {win.min_expiry} to {win.max_expiry} ({win.min_dte === 0 ? "0DTE" : `+${win.min_dte}d`} to +{win.max_dte}d, {win.expiry_count} expiries)
          </span>
        )}
        {win && win.clipped_strikes > 0 && (
          <span className="cm-meta">{win.clipped_strikes} strikes outside +-{d.range_pct}% hidden</span>
        )}
        {spotOutOfRange && <span className="cm-meta cm-warn">Spot {spotText} is outside visible range</span>}
      </div>

      <div className="cm-scale-bar">
        {scale === "magma" ? (
          <>
            <span className="cm-meta">min {compactGex(stats.minVal)}</span>
            <div className="cm-ramp" style={{ background: MAGMA_GRADIENT }}>
              {zeroMarkerPct !== null && (
                <i className="cm-zero-tick" style={{ left: `${zeroMarkerPct.toFixed(2)}%` }} title="$0 position on current [min, max] ramp" />
              )}
            </div>
            <span className="cm-meta">max {compactGex(stats.maxVal)}</span>
            <span className="cm-meta">
              Magma maps visible cell net_gex monotonically across [min, max] (deep purple = min, bright yellow = max
              {zeroMarkerPct !== null ? `; $0 sits at ${zeroMarkerPct.toFixed(0)}% of the ramp` : ""}).
              {layout === "multi" ? " Net column uses its own [min, max]." : ` Single column: ${activeExpiry}.`}
              {" "}Color = relative extremes; sign = number; do not compare colors across tickers or timestamps.
            </span>
          </>
        ) : (
          <>
            <span className="cm-sw neg" />
            <span className="cm-meta">negative</span>
            <span className="cm-sw pos" />
            <span className="cm-meta">positive</span>
            <span className="cm-meta">
              Diverging scale centers at $0 using visible max |cell| = {compactGex(stats.maxAbs)}.
              {layout === "multi" ? ` Net column uses max |row| = ${compactGex(maxRowAbs)}.` : ` Single column: ${activeExpiry}.`}
              {" "}Do not compare colors across tickers or timestamps.
            </span>
          </>
        )}
      </div>

      <div
        className={`cm-box ${layout === "single" ? "cm-box-single" : ""}`}
        ref={boxRef}
        style={{ maxHeight: Math.max(320, height - 74) }}
        onMouseLeave={() => setHover(null)}
      >
        {layout === "single" ? (
          <div className="cm-single-wrap">
            <div className="cm-single-head">
              <div className="cm-single-id">
                <span className="cm-single-ticker">{d.ticker}</span>
                <span className="cm-single-exp">
                  {activeExpiry.slice(5).replace("-", "/")} · {activeDte}
                </span>
              </div>
              <div className="cm-single-spot">
                <span className="cm-single-price">{spotText}</span>
                {spotChangePct !== null ? (
                  <span
                    className={`cm-single-chg ${spotChangePct >= 0 ? "up" : "dn"}`}
                    title={`Spot change vs ${evo?.baseline_mode} baseline (${evo?.baseline_at ?? ""})`}
                  >
                    {spotChangePct >= 0 ? "+" : ""}
                    {spotChangePct.toFixed(2)}% vs {evo?.baseline_mode}
                  </span>
                ) : (
                  <span className="cm-single-chg flat" title="Change vs baseline unavailable (requires >= 2 live snapshots)">
                    —
                  </span>
                )}
              </div>
            </div>
            <table className="cm-single-table">
              <tbody>
                {strikes.map((k, i) => {
                  const v = cells[i]?.[activeSingleIdx] ?? null;
                  const er = evoByStrike.get(Math.round(k * 10000) / 10000);
                  const isSpot = i === spotIdx;
                  const isMissing = v === null;
                  const isMaxAbs = !isMissing && stats.maxAbs > 0 && Math.abs(v) === stats.maxAbs;
                  const isMaxPos = !isMissing && stats.maxPos !== null && v === stats.maxPos;
                  const paint = isMissing ? null : cellPaint(v);
                  const extCls = isMaxAbs ? "cm-ext-abs" : isMaxPos ? "cm-ext-pos" : "";
                  return (
                    <tr
                      key={k}
                      className={`cm-single-row ${isSpot ? "cm-spot" : ""} ${isMissing ? "cm-single-missing" : ""} ${extCls}`}
                      style={paint ? { background: paint.bg, color: paint.fg } : undefined}
                    >
                      <td
                        className="cm-s-strike"
                        onMouseMove={(e) => onMove(e, k, activeExpiry, v, isMaxPos, isMaxAbs)}
                      >
                        {fut ? futPx(toFut(k, fut)) : fmtStrike(k)}
                        {isSpot && (
                          <span className="cm-spot-pill" aria-label={`Spot ${spotText}`}>
                            <i className="cm-spot-dot" />
                            {spotText}
                          </span>
                        )}
                      </td>
                      <td
                        className={`cm-s-delta ${evo?.available ? "" : "cm-delta-off"}`}
                        title="Row-level Δ% vs baseline across expirations"
                        onMouseMove={(e) =>
                          er && onMove(e, k, `Δ vs ${evo?.baseline_mode ?? baseline}`, er.delta_gex, false, false, er)
                        }
                      >
                        {renderDeltaPill(er)}
                      </td>
                      <td
                        className="cm-s-val"
                        onMouseMove={(e) => onMove(e, k, activeExpiry, v, isMaxPos, isMaxAbs)}
                      >
                        {isMissing ? "—" : compactGex(v)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
        <table>
          <thead>
            <tr>
              <th className="k">Strike</th>
              {expirations.map((exp) => (
                <th key={exp}>
                  {new Date(`${exp}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric" })}
                  <small>{dteLabel(exp, d.session_date_et)}</small>
                </th>
              ))}
              <th className="net">
                Net<small>visible</small>
              </th>
              <th className={`cm-delta-col ${evo?.available ? "" : "cm-delta-off"}`}>
                Δ%<small>{evo?.available ? `${evo.elapsed_min ?? ""}m` : "off"}</small>
              </th>
            </tr>
          </thead>
          <tbody>
            {strikes.map((k, i) => {
              const er = evoByStrike.get(Math.round(k * 10000) / 10000);
              return (
              <tr key={k} className={i === spotIdx ? "cm-spot" : ""}>
                <td className="k">
                  {fut ? futPx(toFut(k, fut)) : fmtStrike(k)}
                  {i === spotIdx && <span className="hb-lbl sp">SPOT {spotText}</span>}
                </td>
                {expirations.map((exp, j) => {
                  const v = cells[i]?.[j] ?? null;
                  if (v === null) {
                    return (
                      <td
                        key={exp}
                        className="cm-missing"
                        onMouseMove={(e) => onMove(e, k, exp, null, false, false)}
                      >
                        —
                      </td>
                    );
                  }
                  const isMaxAbs = stats.maxAbs > 0 && Math.abs(v) === stats.maxAbs;
                  const isMaxPos = stats.maxPos !== null && v === stats.maxPos;
                  const paint = cellPaint(v);
                  const cls = isMaxAbs ? "cm-ext-abs" : isMaxPos ? "cm-ext-pos" : "";
                  return (
                    <td
                      key={exp}
                      className={cls}
                      style={{ background: paint.bg, color: paint.fg }}
                      onMouseMove={(e) => onMove(e, k, exp, v, isMaxPos, isMaxAbs)}
                    >
                      {compactGex(v)}
                    </td>
                  );
                })}
                {rowTotals[i] === null || rowTotals[i] === undefined ? (
                  <td className="net cm-missing">—</td>
                ) : (() => {
                  const rt = rowTotals[i] as number;
                  const paint = rowPaint(rt);
                  return (
                    <td className="net" style={{ background: paint.bg, color: paint.fg }}>
                      {compactGex(rt)}
                    </td>
                  );
                })()}
                <td
                  className={`cm-delta-col ${evo?.available ? "" : "cm-delta-off"}`}
                  onMouseMove={(e) => er && onMove(e, k, `Δ vs ${evo?.baseline_mode ?? baseline}`, er.delta_gex, false, false, er)}
                >
                  {renderDeltaPill(er)}
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
        )}

        {hover && (
          <div className="cm-tip" style={{ left: hover.x, top: hover.y }}>
            <div>
              <b>{fut ? futPx(toFut(hover.strike, fut)) : fmtStrike(hover.strike)}</b> | {hover.expiry}
              {hover.isMaxAbs && <span className="cm-tip-tag"> max |cell|</span>}
              {!hover.isMaxAbs && hover.isMaxPos && <span className="cm-tip-tag"> max +</span>}
            </div>
            {hover.evo ? (
              <>
                <div className="cm-tip-muted">
                  {hover.evo.base_gex === null ? "missing" : compactGex(hover.evo.base_gex)} {"->"}{" "}
                  {hover.evo.now_gex === null ? "missing" : compactGex(hover.evo.now_gex)} ({hover.evo.status})
                </div>
                {hover.evo.delta_gex !== null && (
                  <div>
                    Δnet_gex: {hover.evo.delta_gex > 0 ? "+" : ""}
                    {hover.evo.delta_gex.toLocaleString("en-US", { maximumFractionDigits: 2 })} <code>{unit}</code>
                  </div>
                )}
                {hover.evo.delta_pct_abs !== null && (
                  <div>
                    Δ% (|magnitude|): {hover.evo.delta_pct_abs >= 0 ? "+" : ""}
                    {hover.evo.delta_pct_abs.toFixed(1)}%
                  </div>
                )}
              </>
            ) : hover.value === null ? (
              <div className="cm-tip-muted">No valid contract data</div>
            ) : (
              <div>
                net_gex: {hover.value > 0 ? "+" : ""}
                {hover.value.toLocaleString("en-US", { maximumFractionDigits: 2 })} <code>{unit}</code>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="cm-legend">
        <span><i className="cm-sw ext-abs" /> max |cell|</span>
        <span><i className="cm-sw ext-pos" /> max positive (if distinct)</span>
        <span><i className="cm-sw miss" /> missing (no valid contract, shown as —)</span>
        <span className="cm-meta">
          Unit: <code>{unit}</code>. Same aggregation as ContourCard (sidebar uses full chain and excludes 0DTE for dominant_wall).
        </span>
      </div>
    </div>
  );
}
