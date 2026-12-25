import type { ProbConeBand, ProbConeData } from "../api/types";
import { strike as fmtStrike } from "../lib/format";
import { futPx, toFut, type FutConv } from "../lib/futures";
import "./ProbConeLayer.css";

export interface ConeHoverInfo {
  label: string;
  band: ProbConeBand;
  mode: "live" | "eod_frozen" | "eth_frozen_iv" | "market_closed";
  frozenIv: boolean;
  clockBasis: string;
  ivClamped: boolean;
  terminalWindow: boolean;
  xPx: number;
  yPx: number;
}

interface ConeNode {
  key: string;
  label: string;
  x: number;
  band: ProbConeBand;
}

function fmtPrice(v: number, fut?: FutConv | null): string {
  return fut ? futPx(toFut(v, fut)) : fmtStrike(v);
}

function buildBandPolygon(
  spotX: number,
  spotY: number,
  nodes: ConeNode[],
  yAt: (p: number) => number,
  loKey: "p10" | "p25",
  hiKey: "p90" | "p75",
): string {
  const upper: string[] = [`${spotX.toFixed(1)},${spotY.toFixed(1)}`];
  const lower: string[] = [];
  for (const n of nodes) {
    const hi = n.band[hiKey];
    const lo = n.band[loKey];
    if (hi == null || lo == null || !Number.isFinite(hi) || !Number.isFinite(lo)) continue;
    upper.push(`${n.x.toFixed(1)},${yAt(hi).toFixed(1)}`);
    lower.unshift(`${n.x.toFixed(1)},${yAt(lo).toFixed(1)}`);
  }
  if (upper.length < 2 || lower.length < 1) return "";
  return [...upper, ...lower].join(" ");
}

function buildLinePoints(
  spotX: number,
  spotY: number,
  nodes: ConeNode[],
  yAt: (p: number) => number,
  key: "sigma1_low" | "sigma1_high",
): string {
  const pts: string[] = [`${spotX.toFixed(1)},${spotY.toFixed(1)}`];
  for (const n of nodes) {
    const val = n.band[key];
    if (val == null || !Number.isFinite(val)) continue;
    pts.push(`${n.x.toFixed(1)},${yAt(val).toFixed(1)}`);
  }
  return pts.length >= 2 ? pts.join(" ") : "";
}

function isUsableBand(b: ProbConeBand | null | undefined): b is ProbConeBand {
  return Boolean(
    b &&
      b.available &&
      b.status === "ok" &&
      b.p10 != null &&
      b.p25 != null &&
      b.p75 != null &&
      b.p90 != null &&
      Number.isFinite(b.p10) &&
      Number.isFinite(b.p90),
  );
}

/** Return the visible cone bands that should be considered by SplitView y-scale. */
export function getVisibleConeBands(
  cone: ProbConeData | null | undefined,
  eodAnchored: boolean,
): ProbConeBand[] {
  if (!cone || !cone.available) return [];
  const frozenMode = eodAnchored || cone.mode === "market_closed" || cone.mode === "eth_frozen_iv";
  if (frozenMode) {
    return isUsableBand(cone.next_session_1d) ? [cone.next_session_1d] : [];
  }
  const out: ProbConeBand[] = [];
  for (const key of ["+30m", "+1h", "to_close"] as const) {
    const h = cone.horizons?.[key];
    if (isUsableBand(h)) out.push(h);
  }
  return out;
}

export default function ProbConeLayer({
  cone,
  eodAnchored,
  x0,
  coneW,
  padT,
  plotH,
  yAt,
  fallbackSpot,
  fut,
  clipId,
  hoverKey,
  onHover,
}: {
  cone: ProbConeData | null | undefined;
  eodAnchored: boolean;
  x0: number;
  coneW: number;
  padT: number;
  plotH: number;
  yAt: (p: number) => number;
  fallbackSpot: number | null;
  fut?: FutConv | null;
  clipId: string;
  hoverKey: string | null;
  onHover: (key: string | null, info: ConeHoverInfo | null) => void;
}) {
  const x1 = x0 + coneW;
  const usableW = Math.max(40, coneW - 8);
  const frozenMode = Boolean(
    eodAnchored ||
      (cone && (cone.mode === "market_closed" || cone.mode === "eth_frozen_iv")),
  );
  const effectiveMode: ConeHoverInfo["mode"] = eodAnchored
    ? "eod_frozen"
    : cone?.mode === "eth_frozen_iv"
      ? "eth_frozen_iv"
      : cone?.mode === "market_closed"
        ? "market_closed"
        : "live";

  const anchorSpot = cone?.spot ?? fallbackSpot;
  if (!cone || !cone.available || anchorSpot == null || !Number.isFinite(anchorSpot)) {
    return (
      <g className="pc-layer">
        <rect x={x0} y={padT} width={coneW} height={plotH} className="pc-bg" />
        <line x1={x0} x2={x0} y1={padT} y2={padT + plotH} className="pc-now-line" />
        <text x={x0 + coneW / 2} y={padT + plotH / 2} textAnchor="middle" className="pc-empty-txt">
          Cone n/a
        </text>
        <text x={x0} y={padT + plotH + 12} textAnchor="middle" className="pc-axis-txt">
          Now
        </text>
      </g>
    );
  }

  const spotY = yAt(anchorSpot);
  const nodes: ConeNode[] = [];

  if (frozenMode) {
    if (isUsableBand(cone.next_session_1d)) {
      nodes.push({
        key: "next_session_1d",
        label: "Next 1D",
        x: x0 + usableW * 0.86,
        band: cone.next_session_1d,
      });
    }
  } else {
    const rawItems: { key: string; label: string; band: ProbConeBand }[] = [];
    const h30 = cone.horizons?.["+30m"];
    const h60 = cone.horizons?.["+1h"];
    const hClose = cone.horizons?.to_close;
    if (isUsableBand(h30)) rawItems.push({ key: "+30m", label: "+30m", band: h30 });
    if (isUsableBand(h60)) rawItems.push({ key: "+1h", label: "+1h", band: h60 });
    if (isUsableBand(hClose)) rawItems.push({ key: "to_close", label: "Close", band: hClose });

    const fracs =
      rawItems.length === 3
        ? [0.28, 0.56, 0.9]
        : rawItems.length === 2
          ? [0.44, 0.9]
          : [0.88];
    rawItems.forEach((item, i) => {
      nodes.push({
        ...item,
        x: x0 + usableW * fracs[i],
      });
    });
  }

  const p1090Poly = buildBandPolygon(x0, spotY, nodes, yAt, "p10", "p90");
  const p2575Poly = buildBandPolygon(x0, spotY, nodes, yAt, "p25", "p75");
  const s1LoPts = buildLinePoints(x0, spotY, nodes, yAt, "sigma1_low");
  const s1HiPts = buildLinePoints(x0, spotY, nodes, yAt, "sigma1_high");
  const lastNode = nodes.length > 0 ? nodes[nodes.length - 1] : null;

  // Compact non-overlapping boundary price labels at the right edge of the cone.
  const edgeLabels: { key: string; y: number; text: string; color: string }[] = [];
  if (lastNode) {
    const candidates = [
      { key: "p90", p: lastNode.band.p90, color: frozenMode ? "#fde68a" : "#7dd3fc" },
      { key: "p75", p: lastNode.band.p75, color: frozenMode ? "#fcd34d" : "#bae6fd" },
      { key: "p25", p: lastNode.band.p25, color: frozenMode ? "#fcd34d" : "#bae6fd" },
      { key: "p10", p: lastNode.band.p10, color: frozenMode ? "#fde68a" : "#7dd3fc" },
    ];
    const placedYs: number[] = [];
    for (const c of candidates) {
      if (c.p == null || !Number.isFinite(c.p)) continue;
      const y = yAt(c.p);
      if (y < padT + 14 || y > padT + plotH - 6) continue;
      if (placedYs.some((py) => Math.abs(py - y) < 11)) continue;
      placedYs.push(y);
      edgeLabels.push({
        key: c.key,
        y,
        text: fmtPrice(c.p, fut),
        color: c.color,
      });
    }
  }

  const badgeText = eodAnchored
    ? "EOD Frozen"
    : cone.mode === "eth_frozen_iv"
      ? "ETH Frozen"
      : cone.mode === "market_closed"
        ? "Closed IV"
        : cone.iv_clamped_from_0dte
          ? "<10m Clamp"
          : cone.terminal_window
            ? "<10m Term"
            : null;

  const isAmber = frozenMode || cone.iv_clamped_from_0dte || cone.terminal_window;

  const hitStripW = Math.max(18, usableW / Math.max(1, nodes.length));

  return (
    <g className="pc-layer">
      <rect x={x0} y={padT} width={coneW} height={plotH} className={frozenMode ? "pc-bg pc-bg-frozen" : "pc-bg"} />

      {/* Clipped geometric bands and sigma guides */}
      <g clipPath={`url(#${clipId})`}>
        {p1090Poly && (
          <polygon
            points={p1090Poly}
            className={frozenMode ? "pc-band-outer pc-band-frozen-outer" : "pc-band-outer"}
          />
        )}
        {p2575Poly && (
          <polygon
            points={p2575Poly}
            className={frozenMode ? "pc-band-inner pc-band-frozen-inner" : "pc-band-inner"}
          />
        )}
        {s1LoPts && (
          <polyline
            points={s1LoPts}
            className={frozenMode ? "pc-sigma-line pc-sigma-frozen" : "pc-sigma-line"}
          />
        )}
        {s1HiPts && (
          <polyline
            points={s1HiPts}
            className={frozenMode ? "pc-sigma-line pc-sigma-frozen" : "pc-sigma-line"}
          />
        )}

        {/* 2-sigma micro-brackets at terminal node */}
        {lastNode &&
          [lastNode.band.sigma2_low, lastNode.band.sigma2_high].map((val, idx) => {
            if (val == null || !Number.isFinite(val)) return null;
            const y = yAt(val);
            return (
              <line
                key={`s2-${idx}`}
                x1={lastNode.x - 4}
                x2={lastNode.x + 4}
                y1={y}
                y2={y}
                className="pc-s2-tick"
              />
            );
          })}

        {/* Horizon vertical guide ticks and center markers */}
        {nodes.map((n) => {
          const isHot = hoverKey === n.key;
          const yLo = yAt(n.band.p10 ?? anchorSpot);
          const yHi = yAt(n.band.p90 ?? anchorSpot);
          return (
            <g key={`guide-${n.key}`}>
              <line
                x1={n.x}
                x2={n.x}
                y1={yHi}
                y2={yLo}
                className={isHot ? "pc-horizon-line is-hot" : "pc-horizon-line"}
              />
              <circle
                cx={n.x}
                cy={yAt(n.band.p75 ?? anchorSpot)}
                r={isHot ? 2.8 : 1.9}
                className={frozenMode ? "pc-dot-frozen" : "pc-dot"}
              />
              <circle
                cx={n.x}
                cy={yAt(n.band.p25 ?? anchorSpot)}
                r={isHot ? 2.8 : 1.9}
                className={frozenMode ? "pc-dot-frozen" : "pc-dot"}
              />
            </g>
          );
        })}

        {/* Anchor spot dot */}
        <circle cx={x0} cy={spotY} r={3} className={frozenMode ? "pc-anchor-frozen" : "pc-anchor"} />

        {/* Right-edge compact boundary price labels with breathing room before price axis */}
        {edgeLabels.map((el) => (
          <text
            key={el.key}
            x={x1 - 6}
            y={el.y + 3}
            textAnchor="end"
            className="pc-edge-lbl"
            fill={el.color}
          >
            {el.text}
          </text>
        ))}

        {/* Micro status badge inside top of cone area */}
        {badgeText && (
          <g transform={`translate(${x0 + 4}, ${padT + 3})`}>
            <rect
              x={0}
              y={0}
              width={Math.min(coneW - 8, badgeText.length * 5.6 + 10)}
              height={13}
              rx={3}
              className={isAmber ? "pc-badge-bg is-amber" : "pc-badge-bg"}
            />
            <text x={5} y={9.5} className={isAmber ? "pc-badge-txt is-amber" : "pc-badge-txt"}>
              {badgeText}
            </text>
          </g>
        )}

        {/* Low-contrast quantile legend */}
        {coneW >= 100 && (
          <text
            x={x0 + 5}
            y={badgeText ? padT + 25 : padT + 11}
            className="pc-legend-txt"
          >
            P10-90 / P25-75
          </text>
        )}
      </g>

      {/* Now separator line */}
      <line x1={x0} x2={x0} y1={padT} y2={padT + plotH} className="pc-now-line" />

      {/* Horizon X-axis labels */}
      <text x={x0} y={padT + plotH + 12} textAnchor="middle" className="pc-axis-txt">
        Now
      </text>
      {nodes.map((n) => (
        <text
          key={`lbl-${n.key}`}
          x={n.x}
          y={padT + plotH + 12}
          textAnchor="middle"
          className={hoverKey === n.key ? "pc-axis-txt is-hot" : "pc-axis-txt"}
        >
          {n.label}
        </text>
      ))}

      {/* Interactive hover hit zones */}
      {nodes.map((n) => (
        <rect
          key={`hit-${n.key}`}
          x={Math.max(x0, n.x - hitStripW / 2)}
          y={padT}
          width={Math.min(x1 - Math.max(x0, n.x - hitStripW / 2), hitStripW)}
          height={plotH}
          fill="transparent"
          style={{ cursor: "crosshair" }}
          onMouseEnter={() =>
            onHover(n.key, {
              label: frozenMode ? `${n.label} (preview)` : n.label,
              band: n.band,
              mode: effectiveMode,
              frozenIv: frozenMode || Boolean(cone.frozen_iv),
              clockBasis: cone.clock_basis ?? "rth_252x6.5h",
              ivClamped: Boolean(cone.iv_clamped_from_0dte),
              terminalWindow: Boolean(cone.terminal_window),
              xPx: n.x,
              yPx: Math.max(padT + 10, Math.min(padT + plotH - 90, spotY - 40)),
            })
          }
          onMouseLeave={() => onHover(null, null)}
        />
      ))}
    </g>
  );
}

export function ProbConeTooltip({
  info,
  fut,
  containerW,
}: {
  info: ConeHoverInfo | null;
  fut?: FutConv | null;
  containerW: number;
}) {
  if (!info) return null;
  const b = info.band;
  const left = Math.max(8, Math.min(containerW - 224, info.xPx - 220));
  const modeTag =
    info.mode === "eod_frozen"
      ? "EOD Frozen - Next 1D"
      : info.mode === "eth_frozen_iv"
        ? "ETH - Frozen IV"
        : info.mode === "market_closed"
          ? "Market Closed - Frozen IV"
          : info.label;
  return (
    <div className="pc-tooltip" style={{ left, top: Math.max(8, info.yPx) }} role="status">
      <div className="pc-tip-head">
        <span>{modeTag}</span>
        {b.iv_atm_pct != null && <span className="pc-tip-iv">IV {b.iv_atm_pct.toFixed(1)}%</span>}
      </div>
      <div className="pc-tip-grid">
        <span>P10-P90</span>
        <b>
          {b.p10 != null ? fmtPrice(b.p10, fut) : "n/a"} - {b.p90 != null ? fmtPrice(b.p90, fut) : "n/a"}
        </b>
        <span>P25-P75</span>
        <b>
          {b.p25 != null ? fmtPrice(b.p25, fut) : "n/a"} - {b.p75 != null ? fmtPrice(b.p75, fut) : "n/a"}
        </b>
        <span>1 sigma</span>
        <b>
          {b.sigma1_low != null ? fmtPrice(b.sigma1_low, fut) : "n/a"} -{" "}
          {b.sigma1_high != null ? fmtPrice(b.sigma1_high, fut) : "n/a"}
        </b>
        <span>Method</span>
        <span>{b.method ?? "n/a"}</span>
        <span>Clock</span>
        <span>{info.clockBasis}</span>
      </div>
      {(info.ivClamped || info.terminalWindow) && (
        <div className="pc-tip-warn">
          {info.ivClamped
            ? "0DTE IV spike clamped to next expiry."
            : "Terminal window (<10m to close)."}
        </div>
      )}
      <div className="pc-tip-note">Implied distribution, not a forecast.</div>
    </div>
  );
}
