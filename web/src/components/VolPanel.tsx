import { useState } from "react";
import { api, apiKeys } from "../api/client";
import type { VolSkewPoint, VolSurfacePoint, VolSurfaceView } from "../api/types";
import { useAsync, useMeasure } from "../lib/hooks";
import { DarkTip } from "./ui";
import "./VolPanel.css";

function shortDate(iso: string): string {
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-US", { month: "numeric", day: "numeric" });
}

function fmtPct(v: number | null | undefined, digits = 1): string {
  return v == null || !Number.isFinite(v) ? "—" : `${v.toFixed(digits)}%`;
}

function fmtSignedPts(v: number | null | undefined, digits = 1): string {
  if (v == null || !Number.isFinite(v)) return "n/a";
  return `${v >= 0 ? "+" : ""}${v.toFixed(digits)} pts`;
}

function termRegime(points: VolSurfacePoint[]): { label: string; kind: "contango" | "back" | "flat" } | null {
  if (points.length < 2) return null;
  const first = points[0].atm_iv_pct;
  const last = points[points.length - 1].atm_iv_pct;
  if (!Number.isFinite(first) || !Number.isFinite(last)) return null;
  const diff = last - first;
  if (diff >= 0.3) return { label: "Contango", kind: "contango" };
  if (diff <= -0.3) return { label: "Backwardation", kind: "back" };
  return { label: "Flat", kind: "flat" };
}

function TermStructureChart({
  points,
  rv20,
}: {
  points: VolSurfacePoint[];
  rv20: number | null | undefined;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [svgWrapRef, svgSize] = useMeasure<HTMLDivElement>();
  if (points.length === 0) {
    return <div className="vp-empty">No usable ATM IV expiries in cached chain.</div>;
  }

  const W = Math.max(280, Math.floor(svgSize.width || 520));
  const H = Math.max(200, Math.floor(svgSize.height || 260));
  const padL = 44;
  const padR = 16;
  const padT = 16;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = points.map((p) => p.atm_iv_pct);
  if (rv20 != null && Number.isFinite(rv20)) vals.push(rv20);
  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const pad = Math.max(0.8, (rawMax - rawMin) * 0.18);
  const yMin = Math.max(0, rawMin - pad);
  const yMax = rawMax + pad;

  const xAt = (i: number) =>
    points.length === 1 ? padL + plotW / 2 : padL + (i / (points.length - 1)) * plotW;
  const yAt = (v: number) => padT + (1 - (v - yMin) / Math.max(0.01, yMax - yMin)) * plotH;

  const linePath = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(p.atm_iv_pct).toFixed(1)}`)
    .join(" ");

  const yTicks = [yMin, (yMin + yMax) / 2, yMax];
  const active = hoverIdx != null ? points[hoverIdx] : null;

  return (
    <>
      <div className="vp-readout">
        {active
          ? `${active.expiry} (${active.dte_days.toFixed(1)}d · ${active.settlement})  ATM IV ${active.atm_iv_pct.toFixed(2)}%  (${active.usable} quotes)`
          : rv20 != null
            ? `Dashed amber line: RV20 ${rv20.toFixed(2)}%`
            : "Hover a point to inspect expiry ATM IV."}
      </div>
      <div className="vp-svg-wrap" ref={svgWrapRef}>
      <svg className="vp-svg" viewBox={`0 0 ${W} ${H}`} onMouseLeave={() => setHoverIdx(null)}>
        {yTicks.map((t) => (
          <g key={t}>
            <line x1={padL} x2={W - padR} y1={yAt(t)} y2={yAt(t)} className="vp-grid-line" />
            <text x={padL - 6} y={yAt(t) + 3} textAnchor="end" className="vp-axis-text">
              {t.toFixed(1)}%
            </text>
          </g>
        ))}

        {rv20 != null && Number.isFinite(rv20) && (
          <g>
            <line x1={padL} x2={W - padR} y1={yAt(rv20)} y2={yAt(rv20)} className="vp-rv-line" />
            <text x={W - padR - 2} y={Math.max(padT + 9, yAt(rv20) - 4)} textAnchor="end" className="vp-axis-text" style={{ fill: "#fbbf24" }}>
              RV20 {rv20.toFixed(1)}%
            </text>
          </g>
        )}

        <path d={linePath} fill="none" stroke="#60a5fa" strokeWidth={2} strokeLinejoin="round" />

        {points.map((p, i) => {
          const cx = xAt(i);
          const cy = yAt(p.atm_iv_pct);
          const isHot = hoverIdx === i;
          return (
            <g key={`${p.expiry}-${p.settlement}`} onMouseEnter={() => setHoverIdx(i)} style={{ cursor: "pointer" }}>
              <circle cx={cx} cy={cy} r={12} fill="transparent" />
              <circle
                cx={cx}
                cy={cy}
                r={isHot ? 5 : 3.5}
                fill={isHot ? "#93c5fd" : "#60a5fa"}
                stroke="#0d1117"
                strokeWidth={1.5}
              />
              <text x={cx} y={H - 12} textAnchor="middle" className="vp-axis-text">
                {shortDate(p.expiry)}
              </text>
              <text x={cx} y={H - 2} textAnchor="middle" className="vp-axis-text" style={{ fontSize: 8.5, fill: "#64748b" }}>
                {p.dte_days < 1 ? `${Math.round(p.dte_days * 24)}h` : `${Math.round(p.dte_days)}d`}
              </text>
            </g>
          );
        })}
      </svg>
      </div>
    </>
  );
}

function SkewChart({ points }: { points: VolSkewPoint[] }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [svgWrapRef, svgSize] = useMeasure<HTMLDivElement>();
  if (points.length === 0) {
    return <div className="vp-empty">No non-0DTE expiries with usable 25Δ call &amp; put quotes.</div>;
  }

  const W = Math.max(280, Math.floor(svgSize.width || 520));
  const H = Math.max(200, Math.floor(svgSize.height || 260));
  const padL = 44;
  const padR = 16;
  const padT = 16;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = points.map((p) => p.skew_pts);
  const absMax = Math.max(1.0, ...vals.map((v) => Math.abs(v))) * 1.18;
  const yMin = -absMax;
  const yMax = absMax;
  const yAt = (v: number) => padT + (1 - (v - yMin) / (yMax - yMin)) * plotH;
  const y0 = yAt(0);
  const slotW = plotW / points.length;
  const barW = Math.min(34, Math.max(10, slotW * 0.56));
  const active = hoverIdx != null ? points[hoverIdx] : null;

  return (
    <>
      <div className="vp-readout">
        {active
          ? `${active.expiry} (${active.dte_days.toFixed(1)}d)  Skew ${fmtSignedPts(active.skew_pts, 2)}  P25 ${active.put_25d_iv_pct.toFixed(1)}% / C25 ${active.call_25d_iv_pct.toFixed(1)}%`
          : "Positive = 25Δ Put IV richer than 25Δ Call IV (0DTE excluded)."}
      </div>
      <div className="vp-svg-wrap" ref={svgWrapRef}>
      <svg className="vp-svg" viewBox={`0 0 ${W} ${H}`} onMouseLeave={() => setHoverIdx(null)}>
        {[yMin, 0, yMax].map((t) => (
          <g key={t}>
            <line
              x1={padL}
              x2={W - padR}
              y1={yAt(t)}
              y2={yAt(t)}
              className={t === 0 ? "vp-zero-line" : "vp-grid-line"}
            />
            <text x={padL - 6} y={yAt(t) + 3} textAnchor="end" className="vp-axis-text">
              {t === 0 ? "0" : `${t > 0 ? "+" : ""}${t.toFixed(1)}`}
            </text>
          </g>
        ))}

        {points.map((p, i) => {
          const cx = padL + slotW * (i + 0.5);
          const yVal = yAt(p.skew_pts);
          const top = Math.min(y0, yVal);
          const h = Math.max(2, Math.abs(yVal - y0));
          const isPos = p.skew_pts >= 0;
          const isHot = hoverIdx === i;
          return (
            <g key={`${p.expiry}-${p.settlement}`} onMouseEnter={() => setHoverIdx(i)} style={{ cursor: "pointer" }}>
              <rect
                x={cx - barW / 2}
                y={top}
                width={barW}
                height={h}
                rx={3}
                fill={isPos ? (isHot ? "#c084fc" : "#a855f7") : isHot ? "#5eead4" : "#14b8a6"}
                fillOpacity={isHot ? 0.95 : 0.78}
              />
              <text x={cx} y={H - 12} textAnchor="middle" className="vp-axis-text">
                {shortDate(p.expiry)}
              </text>
              <text x={cx} y={H - 2} textAnchor="middle" className="vp-axis-text" style={{ fontSize: 8.5, fill: "#64748b" }}>
                {Math.round(p.dte_days)}d
              </text>
            </g>
          );
        })}
      </svg>
      </div>
    </>
  );
}

export default function VolPanel({
  ticker,
  refreshKey,
  height,
  volSurface,
  volLoading,
  volError,
}: {
  ticker: string;
  refreshKey: string | null;
  height: number;
  volSurface?: VolSurfaceView | null;
  volLoading?: boolean;
  volError?: Error | null;
}) {
  // Reuse shared volSurface state from LiveMap to avoid duplicate /api/vol/surface requests.
  const useShared = volSurface !== undefined;
  const res = useAsync<VolSurfaceView>(
    () => api.volSurface(ticker),
    [ticker, refreshKey],
    !useShared,
    apiKeys.volSurface(ticker),
  );
  const rawData = useShared ? volSurface : res.data;
  const isLoading = useShared ? Boolean(volLoading) : res.loading;
  const err = useShared ? (volError ?? null) : res.error;
  const d = rawData && rawData.ticker === ticker ? rawData : null;

  if (!d && err) {
    return (
      <div className="vp-empty" style={{ height }}>
        Could not load Volatility panel: {err.message}
      </div>
    );
  }
  if (!d) {
    return (
      <div className="vp-empty" style={{ height }}>
        Loading volatility surface...
      </div>
    );
  }
  if (!d.available) {
    return (
      <div className="vp-empty" style={{ height }}>
        {d.message || "Volatility surface is currently unavailable for this ticker."}
      </div>
    );
  }

  const s = d.summary;
  const term = d.term_structure ?? [];
  const skew = d.skew_25d ?? [];
  const rv = d.rv;
  const ivr = d.iv_rank;
  const moves = d.horizon_moves ?? [];
  const tilt = d.skew_tilt;
  const vs = d.varswap ?? null;
  const vsDteLabel = vs?.dte_days != null && Number.isFinite(vs.dte_days) ? `~${Math.round(vs.dte_days)}D` : "~7D";
  const regime = termRegime(term);
  const hasProxyMove = moves.some((mv) => mv.proxy_scaled);
  const isEth = d.session_mode === "eth_es_implied";

  return (
    <div className="vp-wrap" style={{ maxHeight: Math.max(460, height) }}>
      <div className="vp-status-bar">
        <div className="vp-badges">
          <span className="vp-badge">Cached chain · 0 extra /chains calls</span>
          {isEth && (
            <DarkTip
              text="Extended hours mode: IV metrics are computed from the frozen base chain rather than live RTH option quotes."
              clickToggle
            >
              <span className="vp-badge vp-badge-eth" tabIndex={0}>
                ETH · Frozen IV
              </span>
            </DarkTip>
          )}
          {d.stale && <span className="vp-badge vp-badge-stale">Stale cache</span>}
        </div>
        <span>
          {d.ticker} · {d.session_date_et}
          {isLoading ? " · refreshing..." : ""}
        </span>
      </div>

      <div className="vp-kpis">
        <div className="vp-kpi">
          <div className="vp-kpi-head">
            <span>ATM IV (ref)</span>
            <DarkTip
              text="Nearest expiry closest to 30 DTE (minimum 7 DTE when available) using each contract's own IV."
              clickToggle
            >
              <span className="vp-info-dot" tabIndex={0}>?</span>
            </DarkTip>
          </div>
          <div className="vp-kpi-val">{fmtPct(s.atm_iv_pct, 2)}</div>
          <div className="vp-kpi-sub">
            {s.ref_expiry ? `${s.ref_expiry} (${s.ref_dte_days?.toFixed(1)}d)` : "No ref expiry"}
          </div>
        </div>

        <div className="vp-kpi">
          <div className="vp-kpi-head">
            <span>VRP (IV − RV20)</span>
            <DarkTip
              text="Volatility Risk Premium: Reference ATM IV minus annualized 20-day realized volatility (daily close-to-close log returns, cached 24h)."
              clickToggle
            >
              <span className="vp-info-dot" tabIndex={0}>?</span>
            </DarkTip>
          </div>
          <div
            className={`vp-kpi-val${
              s.vrp_pts == null ? "" : s.vrp_pts >= 0 ? " is-pos" : " is-neg"
            }`}
          >
            {fmtSignedPts(s.vrp_pts, 2)}
          </div>
          <div className="vp-kpi-sub">
            RV20 {fmtPct(s.rv20_pct, 2)} · {rv?.source ?? "unavailable"}
          </div>
        </div>

        <div className="vp-kpi">
          <div className="vp-kpi-head">
            <span>25Δ Skew</span>
            <DarkTip
              text="25-delta Put IV minus 25-delta Call IV (vol pts) on the nearest non-0DTE benchmark expiry (>= 3 DTE preferred). 0DTE is excluded to avoid gamma/theta noise."
              clickToggle
            >
              <span className="vp-info-dot" tabIndex={0}>?</span>
            </DarkTip>
          </div>
          <div className="vp-kpi-val">{fmtSignedPts(s.skew_25d_pts, 2)}</div>
          <div className="vp-kpi-sub">
            {s.skew_ref_expiry
              ? `${s.skew_ref_expiry} · P/C ${s.skew_pc_ratio?.toFixed(2) ?? "—"}`
              : "0DTE excluded"}
          </div>
        </div>

        <div className="vp-kpi">
          <div className="vp-kpi-head">
            <span>VarSwap ({vsDteLabel})</span>
            <DarkTip
              text="Model-free 1/K^2 weighted variance-swap IV on the same near-term expiry as ATM IV (ref). Assumes r = 0.0 and uses the cached +-20% strike chain with two-zero-bid wing truncation. Skew Prem = VarSwap IV minus ATM IV."
              clickToggle
            >
              <span className="vp-info-dot" tabIndex={0}>?</span>
            </DarkTip>
          </div>
          <div className={`vp-kpi-val${vs?.available ? "" : " is-dim"}`}>
            {vs?.available && vs.varswap_iv_pct != null ? fmtPct(vs.varswap_iv_pct, 1) : "n/a"}
          </div>
          <div className="vp-kpi-sub">
            {vs?.available ? (
              <>
                Skew Prem {fmtSignedPts(vs.skew_prem_pts, 2)}
                {vs.wing_truncated ? <span className="vp-wing-cut"> · wing cut</span> : null}
              </>
            ) : (
              vs?.reason ?? "Unavailable"
            )}
          </div>
        </div>

        <div className="vp-kpi">
          <div className="vp-kpi-head">
            <span>IV Rank</span>
            <DarkTip
              text="Position of today's reference ATM IV within the rolling local archive (data/vol_history.db, up to 252 trading days). Requires at least 20 sessions before showing a percentage."
              clickToggle
            >
              <span className="vp-info-dot" tabIndex={0}>?</span>
            </DarkTip>
          </div>
          <div className={`vp-kpi-val${ivr.available ? "" : " is-dim"}`}>
            {ivr.available && ivr.iv_rank != null ? `${ivr.iv_rank.toFixed(0)}%` : ivr.label}
          </div>
          <div className="vp-kpi-sub">
            {ivr.available && ivr.iv_percentile != null
              ? `Pct ${ivr.iv_percentile.toFixed(0)}% · Range ${fmtPct(ivr.iv_low, 1)}–${fmtPct(ivr.iv_high, 1)}`
              : `Archiving daily (${ivr.samples}/${ivr.min_samples}d min)`}
          </div>
        </div>
      </div>

      {moves.length > 0 && (
        <div className="vp-horizon-bar" aria-label="Expected 1-sigma horizon moves">
          <div className="vp-horizon-grid">
            {moves.map((mv) => (
              <DarkTip
                key={mv.horizon}
                text={`${mv.horizon}: IV ${mv.iv_pct.toFixed(2)}% on ${mv.expiry} (${mv.trading_dte_days.toFixed(1)} trading days). ${mv.proxy_scaled ? "Scaled proxy via sqrt(T) from cached 7D reference IV (no real expiry at this tenor in cached chain)." : "Matched directly to cached chain expiry."} Implied 1-sigma move, not a forecast.`}
                clickToggle
              >
                <div className={`vp-horizon-item${mv.proxy_scaled ? " is-proxy" : ""}`} tabIndex={0}>
                  <div className="vp-h-top">
                    <span className="vp-h-lbl">
                      {mv.horizon}
                      {mv.proxy_scaled ? "*" : ""}
                    </span>
                    <span className="vp-h-iv">IV {mv.iv_pct.toFixed(1)}%</span>
                  </div>
                  <div className="vp-h-val">
                    ±{mv.move_abs.toFixed(mv.move_abs >= 100 ? 1 : 2)} / ±{mv.move_pct.toFixed(1)}%
                  </div>
                  <div className="vp-h-sub">
                    {shortDate(mv.expiry)} ({mv.trading_dte_days.toFixed(1)}td)
                  </div>
                </div>
              </DarkTip>
            ))}
          </div>
          {hasProxyMove && (
            <div className="vp-horizon-note">
              * √T proxy from 7D ref IV (cached chain covers 0-7 calendar days)
            </div>
          )}
        </div>
      )}

      <div className="vp-grid">
        <div className="vp-card">
          <div className="vp-card-head">
            <span className="vp-card-title">
              IV Term Structure
              {regime && (
                <span className={`vp-regime-badge is-${regime.kind}`}>
                  {regime.label}
                </span>
              )}
            </span>
            <span className="vp-card-meta">{term.length} expiries</span>
          </div>
          <TermStructureChart points={term} rv20={s.rv20_pct} />
        </div>

        <div className="vp-card">
          <div className="vp-card-head">
            <span className="vp-card-title">25Δ Skew (Put - Call)</span>
            <span className="vp-card-meta">0DTE excluded · {skew.length} expiries</span>
          </div>
          {tilt?.available && (
            <div className="vp-tilt-strip">
              <span>
                Put Wing <b>{fmtSignedPts(tilt.put_wing_pts, 2)}</b>
              </span>
              <span>
                Call Wing <b>{fmtSignedPts(tilt.call_wing_pts, 2)}</b>
              </span>
              <span>
                Tilt <b>{fmtSignedPts(tilt.tilt_pts, 2)}</b>
                {tilt.tilt_norm != null ? ` (${(tilt.tilt_norm * 100).toFixed(1)}%)` : ""}
              </span>
            </div>
          )}
          <SkewChart points={skew} />
        </div>
      </div>

      {skew.length > 0 && (
        <div className="vp-card vp-card-table">
          <div className="vp-card-head">
            <span className="vp-card-title">Expiry Skew Breakdown</span>
            <span className="vp-card-meta">Non-0DTE contracts</span>
          </div>
          <div className="vp-table-wrap">
            <table className="vp-table">
              <thead>
                <tr>
                  <th>Expiry</th>
                  <th>DTE</th>
                  <th>25Δ Put IV</th>
                  <th>25Δ Call IV</th>
                  <th>Skew (P − C)</th>
                  <th>P/C Ratio</th>
                </tr>
              </thead>
              <tbody>
                {skew.map((r) => (
                  <tr key={`${r.expiry}-${r.settlement}`}>
                    <td>
                      {r.expiry} <span className="vp-card-meta">({r.settlement})</span>
                    </td>
                    <td>{r.dte_days.toFixed(1)}d</td>
                    <td>{r.put_25d_iv_pct.toFixed(2)}%</td>
                    <td>{r.call_25d_iv_pct.toFixed(2)}%</td>
                    <td>{fmtSignedPts(r.skew_pts, 2)}</td>
                    <td>{r.pc_ratio != null ? r.pc_ratio.toFixed(3) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
