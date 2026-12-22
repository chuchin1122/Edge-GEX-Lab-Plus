import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { ContourMatrixData, HeatPositions } from "../api/types";
import { gex, strike as fmtStrike } from "../lib/format";
import { futPx, toFut, type FutConv } from "../lib/futures";
import { useAsync } from "../lib/hooks";
import "./ContourMatrix.css";

interface HoverState {
  strike: number;
  expiry: string;
  value: number | null;
  x: number;
  y: number;
}

function matrixColor(v: number | null, max: number, alphaMax = 0.85): string {
  if (v === null || !Number.isFinite(v) || max <= 0) return "transparent";
  const t = Math.min(1, Math.abs(v) / max);
  const a = alphaMax * Math.pow(t, 0.7);
  return v >= 0 ? `rgba(120,210,2,${a.toFixed(3)})` : `rgba(155,75,232,${a.toFixed(3)})`;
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
  const res = useAsync<ContourMatrixData>(
    () => api.contourMatrix(ticker, positions, rangePct),
    [ticker, positions, rangePct, refreshKey],
    true,
  );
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

  useEffect(() => {
    const box = boxRef.current;
    if (!box || !d?.available || !strikes.length) return;
    const key = `${d.ticker}|${d.range_pct}|${d.positions}`;
    if (centeredRef.current === key) return;
    const row = box.querySelector("tr.cm-spot") as HTMLElement | null;
    if (row) box.scrollTop = Math.max(0, row.offsetTop - box.clientHeight / 2);
    centeredRef.current = key;
  }, [d, strikes.length]);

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

  const maxCell = d.max_abs_cell ?? 0;
  const maxRow = d.max_abs_row_total ?? 0;
  const win = d.coverage_window;
  const isFixture = Boolean(d.aggregation?.warnings?.includes("Synthetic fixture"));
  const unit = d.unit ?? "usd_per_1pct_move";
  const spotText = spot !== undefined ? (fut ? futPx(toFut(spot, fut)) : spot.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })) : "n/a";

  const onMove = (e: React.MouseEvent<HTMLTableCellElement>, strike: number, expiry: string, value: number | null) => {
    const box = boxRef.current;
    if (!box) return;
    const r = box.getBoundingClientRect();
    setHover({
      strike,
      expiry,
      value,
      x: e.clientX - r.left + box.scrollLeft + 12,
      y: e.clientY - r.top + box.scrollTop + 12,
    });
  };

  return (
    <div className="cm-wrap">
      <div className="cm-status">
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

      <div className="cm-box" ref={boxRef} style={{ maxHeight: Math.max(320, height - 42) }} onMouseLeave={() => setHover(null)}>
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
            </tr>
          </thead>
          <tbody>
            {strikes.map((k, i) => (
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
                        onMouseMove={(e) => onMove(e, k, exp, null)}
                      >
                        -
                      </td>
                    );
                  }
                  return (
                    <td
                      key={exp}
                      style={{ background: matrixColor(v, maxCell, 0.85) }}
                      onMouseMove={(e) => onMove(e, k, exp, v)}
                    >
                      {gex(v, { sign: true })}
                    </td>
                  );
                })}
                {rowTotals[i] === null || rowTotals[i] === undefined ? (
                  <td className="net cm-missing">-</td>
                ) : (
                  <td className="net" style={{ background: matrixColor(rowTotals[i], maxRow, 0.85) }}>
                    {gex(rowTotals[i], { sign: true })}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>

        {hover && (
          <div className="cm-tip" style={{ left: hover.x, top: hover.y }}>
            <div><b>{fut ? futPx(toFut(hover.strike, fut)) : fmtStrike(hover.strike)}</b> | {hover.expiry}</div>
            {hover.value === null ? (
              <div className="cm-tip-muted">No valid contract data</div>
            ) : (
              <div>
                net_gex: {gex(hover.value, { sign: true })} ({hover.value.toLocaleString("en-US", { maximumFractionDigits: 0 })} {unit})
              </div>
            )}
          </div>
        )}
      </div>

      <div className="cm-legend">
        <span><i className="cm-sw pos" /> positive net GEX</span>
        <span><i className="cm-sw neg" /> negative net GEX</span>
        <span><i className="cm-sw miss" /> missing (no valid contract)</span>
        <span className="cm-meta">
          Linear scale: max |cell| {gex(maxCell)}. Unit: <code>{unit}</code>. Same aggregation as ContourCard (sidebar uses full chain, excludes 0DTE for dominant_wall).
        </span>
      </div>
    </div>
  );
}
