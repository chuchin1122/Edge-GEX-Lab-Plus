import { useState } from "react";
import { api } from "../api/client";
import type { ContourView, HeatPositions } from "../api/types";
import { gex, strike } from "../lib/format";
import { useAsync } from "../lib/hooks";
import "./ContourCard.css";

// Read-only structural annotation card for the Board view sidebar.
// Collapsed by default. Shows only formation, dominant wall, and distinct
// cache/freshness/fixture status badges. No structural_score, no trade advice.
export default function ContourCard({
  ticker,
  positions,
  refreshKey,
}: {
  ticker: string;
  positions: HeatPositions;
  refreshKey: string | null;
}) {
  const [open, setOpen] = useState(false);
  const res = useAsync<ContourView>(
    () => api.contour(ticker, positions),
    [ticker, positions, refreshKey],
    open,
  );
  const d = res.data && res.data.ticker === ticker && res.data.positions === positions ? res.data : null;
  const isFixture = Boolean(d?.aggregation?.warnings?.includes("Synthetic fixture"));
  const wall = d?.key_levels?.dominant_wall ?? null;
  const unit = d?.unit ?? "usd_per_1pct_move";

  return (
    <section className="panel contour-card" aria-label="Contour structure annotation">
      <div className="panel-h contour-head">
        <span className="contour-title">
          CONTOUR STRUCTURE
          {d && !d.available && <span className="ct-badge warn">unavailable</span>}
          {isFixture && <span className="ct-badge demo">demo / fixture</span>}
        </span>
        <span className="r">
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
                <span className={`ct-badge ${d.stale ? "warn" : "ok"}`}>
                  {d.stale ? "Cache expired (stale)" : "Cache ok (not stale)"}
                </span>
                <span className={`ct-badge ${d.freshness === "stale" ? "warn" : d.freshness === "fresh" ? "ok" : ""}`}>
                  {d.freshness === "stale"
                    ? "Snapshot stale (freshness: stale)"
                    : `Snapshot freshness: ${d.freshness ?? "unknown"}`}
                </span>
                {isFixture && <span className="ct-badge demo">Demo / Synthetic fixture</span>}
              </div>

              <div className="ct-grid">
                <div className="ct-row">
                  <span className="ct-label">formation</span>
                  <span className="ct-value">
                    {d.formation ?? "n/a"}
                    {d.formation_position ? ` (${d.formation_position})` : ""}
                  </span>
                </div>

                <div className="ct-row">
                  <span className="ct-label">dominant_wall</span>
                  <span className="ct-value">
                    {wall
                      ? `${strike(wall.strike)} / ${gex(wall.net_gex, { sign: true })}`
                      : "n/a"}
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
