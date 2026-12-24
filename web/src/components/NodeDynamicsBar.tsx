import { useState } from "react";
import type {
  EodAnchor,
  NodeDynamicsResponse,
  NodeHalo,
  NodeMover,
  NodeRole,
  NodeWindow,
} from "../api/types";
import { nyTime, strike as fmtStrike } from "../lib/format";
import { futPx, toFut, type FutConv } from "../lib/futures";
import "./NodeDynamicsBar.css";

export const NODE_WINDOWS: readonly NodeWindow[] = ["1m", "5m", "15m", "1h"];

/** Reads preview_eod=1 from either window.location.search or hash query string (e.g. /#/live?preview_eod=1). */
export function readPreviewEodFromUrl(): boolean {
  try {
    const sp = new URLSearchParams(window.location.search);
    const v1 = sp.get("preview_eod");
    if (v1 === "1" || v1 === "true") return true;
    const hash = window.location.hash || "";
    const qIdx = hash.indexOf("?");
    if (qIdx >= 0) {
      const hp = new URLSearchParams(hash.slice(qIdx + 1));
      const v2 = hp.get("preview_eod");
      if (v2 === "1" || v2 === "true") return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

export function formatDeltaGex(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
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

export function formatRoleSymbol(role: NodeRole): string {
  return role === "KING" ? "★" : role;
}

export function roleColor(role: NodeRole): string {
  switch (role) {
    case "KING":
      return "#fbbf24";
    case "G+":
      return "#34d399";
    case "G-":
      return "#f472b6";
    case "GK":
      return "#22d3ee";
    case "ATM":
      return "#7dd3fc";
  }
}

export function roleClass(role: NodeRole): string {
  switch (role) {
    case "KING":
      return "king";
    case "G+":
      return "gpos";
    case "G-":
      return "gneg";
    case "GK":
      return "gk";
    case "ATM":
      return "atm";
  }
}

export function velocityReasonLabel(reason: string | null | undefined, window: NodeWindow): string {
  switch (reason) {
    case "eod_frozen":
      return "EOD Frozen";
    case "market_closed":
      return "Market closed";
    case "insufficient_history":
      return `Waiting for ${window} history`;
    case "single_frame":
      return "Collecting frames";
    case "no_live_frames":
      return "No live frames";
    case "no_volume_baseline":
      return "No vol baseline";
    default:
      return reason ? reason.replace(/_/g, " ") : "Unavailable";
  }
}

function fmtSpot(v: number | null | undefined, fut?: FutConv | null): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "n/a";
  if (fut) return `${fut.root} ${futPx(toFut(v, fut))}`;
  return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtSpotDelta(anchor: EodAnchor, fut?: FutConv | null): string {
  const d = anchor.spot_delta;
  if (d === null || !Number.isFinite(d)) return "n/a";
  if (fut) {
    const scaled = d * fut.ratio;
    const sign = scaled > 0 ? "+" : scaled < 0 ? "-" : "";
    return `${sign}${Math.abs(scaled).toFixed(2)}`;
  }
  const sign = d > 0 ? "+" : d < 0 ? "-" : "";
  return `${sign}${Math.abs(d).toFixed(2)}`;
}

function fmtStrikeLabel(k: number, fut?: FutConv | null): string {
  return fut ? futPx(toFut(k, fut)) : fmtStrike(k);
}

export function NodeRolePill({ role, title }: { role: NodeRole; title?: string }) {
  return (
    <span className={`nd-pill nd-pill-${roleClass(role)}`} title={title ?? role}>
      {formatRoleSymbol(role)}
    </span>
  );
}

export function NodeRoleStack({ roles }: { roles: NodeRole[] | undefined }) {
  if (!roles || roles.length === 0) return null;
  const primary = roles[0];
  const extras = roles.slice(1);
  const fullTitle = `Roles: ${roles.join(", ")}`;
  return (
    <span className="nd-role-stack" title={fullTitle}>
      <NodeRolePill role={primary} title={fullTitle} />
      {extras.map((r) => (
        <span key={r} className={`nd-subpill nd-pill-${roleClass(r)}`} aria-hidden="true">
          {r === "KING" ? "★" : r === "ATM" ? "A" : r === "GK" ? "G" : r}
        </span>
      ))}
    </span>
  );
}

export function HaloDot({ halo, windowLabel }: { halo: NodeHalo | undefined; windowLabel?: string }) {
  if (!halo) return null;
  const dir = halo === "up" ? "upward (positive Δ)" : "downward (negative Δ)";
  return (
    <span
      className={`nd-halo nd-halo-${halo}`}
      title={`Multi-window Halo: >=2 windows accelerating ${dir}${windowLabel ? ` (${windowLabel} active)` : ""}`}
      aria-label={`Halo ${halo}`}
    />
  );
}

export function EodAnchorBanner({ anchor, fut }: { anchor: EodAnchor; fut?: FutConv | null }) {
  if (!anchor.active) return null;
  const snapDate = anchor.snapshot_date ?? "N/A";
  const snapTimeEt = anchor.snapshot_time ? `${nyTime(anchor.snapshot_time)} ET` : "";
  const badgeText = anchor.is_final_close
    ? "Final Close"
    : anchor.source === "chain_fallback"
      ? "Chain Fallback"
      : anchor.source === "none"
        ? "No Anchor"
        : "Intraday EOD";
  const badgeCls = anchor.is_final_close ? "final" : "intraday";
  return (
    <div className="nd-eod-banner" role="status">
      <span className="nd-eod-main">
        <span className="nd-eod-tag">EOD SNAPSHOT</span>
        <span className="nd-eod-text">
          {snapDate} {snapTimeEt}
          {anchor.snapshot_spot !== null && (
            <>
              {" "}
              <span className="nd-eod-muted">({fmtSpot(anchor.snapshot_spot, fut)})</span>
            </>
          )}
          {" → "}
          <b>LIVE {fmtSpot(anchor.live_spot, fut)}</b>
          {anchor.spot_delta !== null && (
            <span className={`nd-eod-delta ${anchor.spot_delta > 0 ? "up" : anchor.spot_delta < 0 ? "dn" : ""}`}>
              {" "}({fmtSpotDelta(anchor, fut)})
            </span>
          )}
        </span>
      </span>
      <span className={`nd-eod-badge ${badgeCls}`}>{badgeText}</span>
    </div>
  );
}

export function MoversStrip({
  movers,
  window: win,
  visible,
  activeStrike,
  fut,
  onSelectStrike,
}: {
  movers: NodeDynamicsResponse["movers"];
  window: NodeWindow;
  visible: boolean;
  activeStrike?: number | null;
  fut?: FutConv | null;
  onSelectStrike: (strike: number) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const building = movers?.building ?? [];
  const fading = movers?.fading ?? [];
  if (!visible || (building.length === 0 && fading.length === 0)) return null;

  const isSelected = (k: number) => activeStrike != null && Math.abs(activeStrike - k) < 1e-4;

  const renderChip = (m: NodeMover, kind: "build" | "fade") => (
    <button
      key={`${kind}-${m.strike}`}
      type="button"
      className={`nd-mover-chip ${kind}${isSelected(m.strike) ? " is-active" : ""}`}
      onClick={() => onSelectStrike(m.strike)}
      title={`${kind === "build" ? "Building" : "Fading"} @ ${fmtStrikeLabel(m.strike, fut)}: Δ${win} ${formatDeltaGex(m.delta_gex)}${m.delta_pct_abs !== null ? ` (${m.delta_pct_abs >= 0 ? "+" : ""}${m.delta_pct_abs.toFixed(1)}%)` : ""}${m.primary_role ? ` · ${m.primary_role}` : ""}. Click to pin & link.`}
    >
      <span className="nd-mover-k">{fmtStrikeLabel(m.strike, fut)}</span>
      {m.primary_role && <NodeRolePill role={m.primary_role} />}
      <span className="nd-mover-d">{formatDeltaGex(m.delta_gex)}</span>
    </button>
  );

  return (
    <div className="nd-movers-bar" aria-label={`Top ${win} movers`}>
      <button
        type="button"
        className="nd-movers-toggle"
        onClick={() => setCollapsed((v) => !v)}
        aria-expanded={!collapsed}
        title={collapsed ? "Expand movers strip" : "Collapse movers strip"}
      >
        {collapsed ? "▸" : "▾"} Movers Δ{win}
      </button>
      {!collapsed && (
        <div className="nd-movers-scroll">
          {building.length > 0 && (
            <div className="nd-movers-group">
              <span className="nd-movers-lbl build">Build</span>
              {building.slice(0, 3).map((m) => renderChip(m, "build"))}
            </div>
          )}
          {building.length > 0 && fading.length > 0 && <span className="nd-movers-sep" aria-hidden="true" />}
          {fading.length > 0 && (
            <div className="nd-movers-group">
              <span className="nd-movers-lbl fade">Fade</span>
              {fading.slice(0, 3).map((m) => renderChip(m, "fade"))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
