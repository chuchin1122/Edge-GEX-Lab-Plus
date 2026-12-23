import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { ContourView, HeatPositions } from "../api/types";
import { gex, strike } from "../lib/format";
import { futPx, toFut, type FutConv } from "../lib/futures";
import { useAsync, usePrefersReducedMotion } from "../lib/hooks";
import { DarkTip } from "./ui";
import "./ContourCard.css";

const FORMATION_DEFS: readonly { key: string; label: string; desc: string }[] = [
  {
    key: "speed_bump",
    label: "speed_bump",
    desc: "A run of material positive GEX strikes near or on one side of spot that tends to dampen fast directional moves.",
  },
  {
    key: "cliff",
    label: "cliff",
    desc: "Strong positive GEX overhead with little matching positive support below; moves past the edge can accelerate.",
  },
  {
    key: "range_bound",
    label: "range_bound",
    desc: "Strong strikes both above and below spot with a quiet band between them, framing a contained range.",
  },
  {
    key: "springboard",
    label: "springboard",
    desc: "Strong positive GEX below spot with little material positive GEX above, leaving thinner exposure overhead.",
  },
  {
    key: "unstructured",
    label: "unstructured",
    desc: "Strikes are present near spot, but exposure is dispersed without matching a clear structural pattern.",
  },
];

const ALIGN_META: Record<string, { label: string; cls: string; tip: string }> = {
  aligned_pos: {
    label: "Aligned (+)",
    cls: "ct-align-pos",
    tip: "Net GEX and net VEX are both positive. Under normal negative spot-vs-IV correlation, same-sign flows tend to offset each other (they reinforce under positive correlation).",
  },
  aligned_neg: {
    label: "Aligned (-)",
    cls: "ct-align-neg",
    tip: "Net GEX and net VEX are both negative. Under normal negative spot-vs-IV correlation, same-sign flows tend to offset each other (they reinforce under positive correlation).",
  },
  diverged: {
    label: "Diverged",
    cls: "ct-align-div",
    tip: "Net GEX and net VEX have opposite signs. Under normal negative spot-vs-IV correlation, opposite-sign flows tend to reinforce each other (they offset under positive correlation).",
  },
  neutral: {
    label: "Neutral",
    cls: "ct-align-neu",
    tip: "Net GEX or net VEX is below 2% of gross exposure, so alignment is treated as neutral.",
  },
};

function positionNote(pos: string | null | undefined): string | null {
  if (pos === "above") return "Position above: the dominant/key structure sits above spot.";
  if (pos === "below") return "Position below: the dominant/key structure sits below spot.";
  if (pos === "contains_spot") return "Position contains_spot: the structure spans the current spot price.";
  return null;
}

// Read-only structural annotation card for the Board view sidebar.
// Expanded by default. Shows only formation, dominant wall, and distinct
// cache/freshness/fixture status badges. No structural_score, no trade advice.
export default function ContourCard({
  ticker,
  positions,
  refreshKey,
  fut,
  spot,
}: {
  ticker: string;
  positions: HeatPositions;
  refreshKey: string | null;
  fut?: FutConv | null;
  spot?: number | null;
}) {
  const [open, setOpen] = useState(true);
  const prefersReducedMotion = usePrefersReducedMotion();
  const motionEnabled = !prefersReducedMotion;
  const res = useAsync<ContourView>(
    () => api.contour(ticker, positions),
    [ticker, positions, refreshKey],
    open,
  );
  const d = res.data && res.data.ticker === ticker && res.data.positions === positions ? res.data : null;
  const isFixture = Boolean(d?.aggregation?.warnings?.includes("Synthetic fixture"));
  const isVolFallback = Boolean(d?.aggregation?.volume_fallback);
  const isOiZeroSource = Boolean(!isVolFallback && d?.positions === "oi" && d?.aggregation?.oi_all_zero);
  const fallbackCellCount = d?.aggregation?.volume_fallback_cells ?? 0;
  const hasPartialVolFallback = Boolean(!isVolFallback && fallbackCellCount > 0);
  const ethImplied = d?.session_mode === "eth_es_implied" ? (d.eth_implied ?? null) : null;
  const isEthImplied = Boolean(ethImplied);
  const wall = d?.key_levels?.dominant_wall ?? null;
  const alignMeta = d?.gex_vex_align ? ALIGN_META[d.gex_vex_align] ?? null : null;
  const unit = d?.unit ?? "usd_per_1pct_move";
  const posText = positionNote(d?.formation_position);
  const isRefreshing = Boolean(open && d && res.loading);

  const [changedRows, setChangedRows] = useState<{ formation: boolean; wall: boolean }>({
    formation: false,
    wall: false,
  });
  const prevCardRef = useRef<{ scope: string; formationKey: string; wallKey: string } | null>(null);
  const flashTimerRef = useRef<number | null>(null);

  const formationKey = d?.available ? `${d.formation ?? ""}|${d.formation_position ?? ""}` : "";
  const wallKey = d?.available ? `${wall?.strike ?? ""}|${wall?.net_gex ?? ""}` : "";

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!d?.available) {
      prevCardRef.current = null;
      setChangedRows({ formation: false, wall: false });
      return;
    }
    const scope = `${d.ticker}|${d.positions}`;
    const prev = prevCardRef.current;
    prevCardRef.current = { scope, formationKey, wallKey };

    if (!motionEnabled || !prev || prev.scope !== scope) {
      setChangedRows({ formation: false, wall: false });
      return;
    }

    const formationChanged = prev.formationKey !== formationKey;
    const wallChanged = prev.wallKey !== wallKey;
    if (!formationChanged && !wallChanged) return;

    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    setChangedRows({ formation: formationChanged, wall: wallChanged });
    flashTimerRef.current = window.setTimeout(() => {
      setChangedRows({ formation: false, wall: false });
      flashTimerRef.current = null;
    }, 600);
  }, [d, formationKey, wallKey, motionEnabled]);

  return (
    <section className="panel contour-card" aria-label="Contour structure annotation">
      <div className="panel-h contour-head">
        <span className="contour-title">
          CONTOUR STRUCTURE
          {d && !d.available && <span className="ct-badge warn">unavailable</span>}
          {isFixture && <span className="ct-badge demo">demo / fixture</span>}
        </span>
        <span className="r ct-head-actions">
          <span
            className={`ct-sync-dot${isRefreshing ? " is-syncing" : ""}`}
            aria-label={isRefreshing ? "Refreshing annotation" : "Annotation synced"}
            title={isRefreshing ? "Refreshing annotation in background..." : "Annotation synced"}
          />
          <button
            type="button"
            className="ct-toggle"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "Hide" : "Show"}
          </button>
        </span>
      </div>

      {open && (
        <div className="contour-body">
          {res.loading && !d ? (
            <p className="muted ct-note">Loading annotation...</p>
          ) : res.error && !d ? (
            <p className="ct-note warn">Contour unavailable: {res.error.message}</p>
          ) : d && !d.available ? (
            <p className="ct-note warn">
              Contour unavailable ({d.reason ?? "error"}): {d.message ?? "No annotation returned."}
            </p>
          ) : d ? (
            <>
              <div className="ct-badges">
                {isEthImplied && ethImplied && (
                  <DarkTip
                    text={`ETH / ES-implied mode (non-RTH): live ${ethImplied.futures_symbol} (${ethImplied.futures_price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}) minus ${ethImplied.basis_source.replace(/_/g, " ")} basis (${ethImplied.basis >= 0 ? "+" : ""}${ethImplied.basis.toFixed(2)}) = implied SPX ${ethImplied.implied_spot.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. Recomputed over frozen OI/IV (not live RTH option quotes).`}
                    clickToggle
                  >
                    <span className="ct-badge eth" tabIndex={0}>
                      ETH · {ethImplied.futures_symbol}-implied
                    </span>
                  </DarkTip>
                )}
                <span className={`ct-badge ${d.stale ? "warn" : "ok"}`}>
                  {d.stale ? "Cache expired (stale)" : "Cache ok (not stale)"}
                </span>
                <span className={`ct-badge ${d.freshness === "stale" ? "warn" : d.freshness === "fresh" ? "ok" : ""}`}>
                  {d.freshness === "stale"
                    ? "Snapshot stale (freshness: stale)"
                    : `Snapshot freshness: ${d.freshness ?? "unknown"}`}
                </span>
                {isVolFallback && (
                  <DarkTip
                    text="Source reported zero overnight open interest (OI=0). Exposure is estimated from today's trading volume only, not real overnight OI."
                    clickToggle
                  >
                    <span className="ct-badge warn" tabIndex={0}>
                      OI=0 · Vol fallback
                    </span>
                  </DarkTip>
                )}
                {isOiZeroSource && (
                  <DarkTip
                    text="Source reported zero overnight open interest (OI=0) across valid contracts (common pre-open/off-hours for index options)."
                    clickToggle
                  >
                    <span className="ct-badge muted" tabIndex={0}>
                      OI=0 (source)
                    </span>
                  </DarkTip>
                )}
                {hasPartialVolFallback && (
                  <DarkTip
                    text={`${fallbackCellCount} strike/expiry cell${fallbackCellCount === 1 ? "" : "s"} had OI=0 and used today's trading volume fallback instead of overnight OI.`}
                    clickToggle
                  >
                    <span className="ct-badge warn" tabIndex={0}>
                      {fallbackCellCount} OI=0 · Vol fallback cell{fallbackCellCount === 1 ? "" : "s"}
                    </span>
                  </DarkTip>
                )}
                {isFixture && <span className="ct-badge demo">Demo / Synthetic fixture</span>}
              </div>

              <div className="ct-grid">
                <div className={`ct-row${changedRows.formation ? " ct-row-changed" : ""}`}>
                  <span className="ct-label">formation</span>
                  <span
                    className="ct-value ct-formation-wrap"
                    tabIndex={0}
                    aria-describedby="ct-formation-tip"
                  >
                    <span className="ct-formation-trigger">
                      {d.formation ?? "n/a"}
                      {d.formation_position ? ` (${d.formation_position})` : ""}
                      <span className="ct-info-dot" aria-hidden="true">?</span>
                    </span>
                    <div id="ct-formation-tip" role="tooltip" className="ct-tip">
                      <div className="ct-tip-current">
                        Current: <b>{d.formation ?? "n/a"}</b>
                        {d.formation_position ? ` (${d.formation_position})` : ""}
                      </div>
                      {posText && <div className="ct-tip-pos">{posText}</div>}
                      <div className="ct-tip-head">Formation definitions (5 types)</div>
                      <ul className="ct-tip-list">
                        {FORMATION_DEFS.map((f) => (
                          <li key={f.key} className={f.key === d.formation ? "active" : undefined}>
                            <b>{f.label}</b>: {f.desc}
                          </li>
                        ))}
                      </ul>
                      <div className="ct-tip-note">
                        Describes exposure geometry only; does not predict price direction.
                      </div>
                    </div>
                  </span>
                </div>

                <div className={`ct-row${changedRows.wall ? " ct-row-changed" : ""}`}>
                  <span className="ct-label">dominant_wall</span>
                  <span className="ct-value ct-wall-val">
                    {wall ? (
                      fut ? (
                        <DarkTip
                          text={`Raw strike: ${strike(wall.strike)} · ${fut.root} Eq: ${futPx(toFut(wall.strike, fut))}${spot != null ? ` (Spot ${strike(spot)} → ${fut.root} ${futPx(toFut(spot, fut))})` : ""}`}
                          clickToggle
                        >
                          <span tabIndex={0}>
                            {`${fut.root} ${futPx(toFut(wall.strike, fut))} / ${gex(wall.net_gex, { sign: true })}`}
                          </span>
                        </DarkTip>
                      ) : (
                        `${strike(wall.strike)} / ${gex(wall.net_gex, { sign: true })}`
                      )
                    ) : (
                      "n/a"
                    )}
                    {wall && isVolFallback && (
                      <DarkTip
                        text="Estimated from today's trading volume fallback because source reported OI=0."
                        clickToggle
                      >
                        <span className="ct-mini-fb" tabIndex={0}>
                          VOL
                        </span>
                      </DarkTip>
                    )}
                  </span>
                </div>

                <div className="ct-row">
                  <span className="ct-label">vex_peak</span>
                  <span className="ct-value">
                    <DarkTip
                      text={
                        d.vex_peak_strike != null && fut
                          ? `Strike with the largest absolute net Vanna exposure across visible expiries (USD per 1 vol pt move). Raw strike: ${strike(d.vex_peak_strike)} · ${fut.root} Eq: ${futPx(toFut(d.vex_peak_strike, fut))}${spot != null ? ` (Spot ${strike(spot)} → ${fut.root} ${futPx(toFut(spot, fut))})` : ""}.`
                          : "Strike with the largest absolute net Vanna exposure across visible expiries (USD per 1 vol pt move)."
                      }
                      clickToggle
                    >
                      <span tabIndex={0}>
                        {d.vex_peak_strike != null && d.vex_peak_net_vex != null
                          ? `${fut ? `${fut.root} ${futPx(toFut(d.vex_peak_strike, fut))}` : strike(d.vex_peak_strike)} / ${gex(d.vex_peak_net_vex, { sign: true })}`
                          : "—"}
                      </span>
                    </DarkTip>
                  </span>
                </div>

                <div className="ct-row">
                  <span className="ct-label">gex_vex_align</span>
                  <span className="ct-value">
                    {alignMeta ? (
                      <DarkTip text={alignMeta.tip} clickToggle>
                        <span className={alignMeta.cls} tabIndex={0}>
                          {alignMeta.label}
                        </span>
                      </DarkTip>
                    ) : (
                      "—"
                    )}
                  </span>
                </div>
              </div>

              <p className="muted ct-unit">
                dominant_wall net_gex unit: <code>{unit}</code>
              </p>
            </>
          ) : null}
        </div>
      )}
    </section>
  );
}
