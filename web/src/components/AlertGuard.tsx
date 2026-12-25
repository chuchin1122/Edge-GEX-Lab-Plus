import { useContext, useEffect, useRef, useState } from "react";
import type { GexMap, NodeDynamicsResponse, VolSurfaceView } from "../api/types";
import {
  GUARD_PRESETS,
  GUARD_RULES_META,
  createSimulatedEvent,
  formatGuardEvent,
  newGuardState,
  readGuardSettings,
  ruleHint,
  stepGuard,
  writeGuardSettings,
  type GuardEvent,
  type GuardPreset,
  type GuardRuleId,
  type GuardSettings,
  type GuardState,
  type SuppressionStatus,
  type VelocitySourceStatus,
} from "../lib/alertGuard";
import { nyTime, nyToday, px } from "../lib/format";
import { futPx, toFut, type FutConv } from "../lib/futures";
import { liveOf, spotOf } from "../lib/live";
import { canSpeak, soundAllowed, speak } from "../lib/voice";
import { DemoContext } from "./ui";
import "./AlertGuard.css";

const MAX_HISTORY = 20;
const MAX_TOASTS = 3;
const TOAST_TTL_MS = 8000;

interface ToastItem {
  id: string;
  event: GuardEvent;
}

export default function AlertGuard({
  map,
  volSurface,
  nodeDynamics,
  ticker,
  resetKey,
  fut,
}: {
  map: GexMap | null;
  volSurface: VolSurfaceView | null;
  nodeDynamics: NodeDynamicsResponse | null;
  ticker: string;
  resetKey: string;
  fut: FutConv | null;
}) {
  const isDemo = useContext(DemoContext);
  const [settings, setSettingsState] = useState<GuardSettings>(readGuardSettings);
  const [open, setOpen] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const [history, setHistory] = useState<GuardEvent[]>([]);
  const [unread, setUnread] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastsRef = useRef<ToastItem[]>([]);
  const [suppression, setSuppression] = useState<SuppressionStatus>({
    suppressed: true,
    code: "no_data",
    reason: "Waiting for market data",
  });
  const [velStatus, setVelStatus] = useState<VelocitySourceStatus>({
    mode: "none",
    label: "Velocity: idle",
    elapsedSec: 0,
  });

  const boxRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef<GuardState>(newGuardState());
  const lastEvalKeyRef = useRef<string>("");
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const openRef = useRef(open);
  openRef.current = open;
  const timersRef = useRef<Map<string, number>>(new Map());

  const updateSettings = (fn: (cur: GuardSettings) => GuardSettings) => {
    setSettingsState((cur) => {
      const next = fn(cur);
      writeGuardSettings(next);
      return next;
    });
  };

  const displaySymbol = fut ? fut.root : ticker;
  const fmtPrice = (v: number) => (fut ? futPx(toFut(v, fut)) : px(v, ticker));

  const pushEvents = (events: GuardEvent[], curSettings: GuardSettings) => {
    if (!events.length) return;
    setHistory((cur) => [...[...events].reverse(), ...cur].slice(0, MAX_HISTORY));
    if (!openRef.current) setUnread((u) => Math.min(99, u + events.length));

    const added = events.map((event) => ({ id: event.id, event }));
    const addedIds = new Set(added.map((x) => x.id));
    const next = [...added, ...toastsRef.current.filter((x) => !addedIds.has(x.id))];
    const dropped: ToastItem[] = [];
    while (next.length > MAX_TOASTS) {
      const removed = next.pop();
      if (removed) dropped.push(removed);
    }
    toastsRef.current = next;
    for (const d of dropped) {
      const t = timersRef.current.get(d.id);
      if (t !== undefined) {
        window.clearTimeout(t);
        timersRef.current.delete(d.id);
      }
    }
    for (const item of added) {
      if (!next.some((x) => x.id === item.id)) continue;
      const prevTimer = timersRef.current.get(item.id);
      if (prevTimer !== undefined) window.clearTimeout(prevTimer);
      const timer = window.setTimeout(() => {
        timersRef.current.delete(item.id);
        toastsRef.current = toastsRef.current.filter((x) => x.id !== item.id);
        setToasts(toastsRef.current);
      }, TOAST_TTL_MS);
      timersRef.current.set(item.id, timer);
    }
    setToasts(next);

    if (curSettings.speak && canSpeak()) {
      for (const ev of events) {
        const formatted = formatGuardEvent(ev, displaySymbol, fmtPrice);
        speak(formatted.speech);
      }
    }
  };

  const dismissToast = (id: string) => {
    const t = timersRef.current.get(id);
    if (t !== undefined) {
      window.clearTimeout(t);
      timersRef.current.delete(id);
    }
    toastsRef.current = toastsRef.current.filter((x) => x.id !== id);
    setToasts(toastsRef.current);
  };

  // Cleanup toast timers on unmount.
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((t) => window.clearTimeout(t));
      timers.clear();
    };
  }, []);

  // Close popover on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Run one guard step per new snapshot (map as_of, nodeDynamics as_of, or volSurface sigma change).
  useEffect(() => {
    const matchedMap = map && map.ticker === ticker ? map : null;
    const matchedNd = nodeDynamics && nodeDynamics.ticker === ticker ? nodeDynamics : null;
    const matchedVol = volSurface && volSurface.ticker === ticker ? volSurface : null;
    const live = liveOf(matchedMap);
    const spot = matchedMap ? spotOf(matchedMap) : 0;
    const evalKey = [
      resetKey,
      matchedMap?.as_of ?? "none",
      matchedMap?.feed?.stale ? "stale" : "fresh",
      matchedMap?.feed?.market_open ? "open" : "closed",
      matchedMap?.feed?.session_mode ?? "no-sm",
      matchedMap?.quotes?.usable === false ? "q-bad" : "q-ok",
      matchedNd?.as_of ?? "no-nd",
      matchedNd?.window ?? "no-w",
      matchedNd?.velocity_available ? "vel-ok" : "vel-na",
      matchedNd?.velocity_reason ?? "no-vr",
      matchedNd?.eod_anchor?.active ? "eod" : "live",
      matchedVol?.sigma_today?.available ? "sig-ok" : "sig-na",
      matchedVol?.sigma_today?.eth ? "sig-eth" : "sig-rth",
      matchedVol?.sigma_today?.move_sigma ?? "no-sig",
      settings.preset,
      settings.demoBypassGate ? "bypass" : "strict",
    ].join("|");
    if (evalKey === lastEvalKeyRef.current) return;
    lastEvalKeyRef.current = evalKey;

    const res = stepGuard(stateRef.current, {
      t: Date.now(),
      day: nyToday(),
      ticker,
      resetKey,
      spot,
      hasLiveSpot: Boolean(live),
      map: matchedMap,
      volSurface: matchedVol,
      nodeDynamics: matchedNd,
      preset: settings.preset,
      isDemo,
      demoBypassGate: settings.demoBypassGate,
    });
    setSuppression(res.suppression);
    setVelStatus(res.velocityStatus);

    const cur = settingsRef.current;
    if (!cur.enabled || !res.events.length) return;
    const active = res.events.filter((ev) => cur.rules[ev.ruleId]);
    if (active.length) pushEvents(active, cur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, volSurface, nodeDynamics, ticker, resetKey, settings.preset, settings.demoBypassGate, isDemo]);

  const toggleOpen = () => {
    const rect = boxRef.current?.getBoundingClientRect();
    setAlignRight(Boolean(rect && rect.left + 360 > window.innerWidth));
    setOpen((cur) => {
      const next = !cur;
      if (next) setUnread(0);
      return next;
    });
  };

  const simulate = (ruleId: GuardRuleId) => {
    const baseSpot = map && map.ticker === ticker ? spotOf(map) : 580;
    const ev = createSimulatedEvent(ruleId, ticker, baseSpot, Date.now());
    pushEvents([ev], settingsRef.current);
  };

  const suppressed = suppression.suppressed;
  const shieldState = settings.enabled ? (suppressed ? "suppressed" : "on") : "";
  const chipClass = `chip ag-chip ${settings.enabled && !suppressed ? "on" : ""} ${settings.enabled && suppressed ? "ag-suppressed" : ""}`;
  const chipTitle = !settings.enabled
    ? "Intraday guardrails (proximity, velocity, sigma) - currently off."
    : suppressed
      ? `Intraday guardrails (proximity, velocity, sigma) - paused: ${suppression.reason ?? "suppressed"}.`
      : `Intraday guardrails (proximity, velocity, sigma) - active for ${displaySymbol} (${GUARD_PRESETS[settings.preset].label} preset).`;
  const speechBlocked = settings.enabled && settings.speak && !soundAllowed();

  return (
    <div className="ag" ref={boxRef}>
      <button
        type="button"
        className={chipClass}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={toggleOpen}
        title={chipTitle}
      >
        <svg
          className={`ag-shield ${shieldState}`}
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 3l7 3v5c0 4.8-3 8.9-7 10-4-1.1-7-5.2-7-10V6l7-3z" />
        </svg>
        <span>Guard</span>
        {unread > 0 && (
          <span className="ag-badge" aria-label={`${unread} unread guardrail alerts`}>
            {unread}
          </span>
        )}
      </button>

      {open && (
        <div className={`ag-pop ${alignRight ? "right" : ""}`} role="dialog" aria-label="Guardrails">
          <label className="ag-row ag-master">
            <input
              type="checkbox"
              checked={settings.enabled}
              onChange={() => updateSettings((s) => ({ ...s, enabled: !s.enabled }))}
            />
            <span>
              <b>Guardrails for {fut ? `${ticker} (${fut.root})` : ticker}</b>
              <small>Local pacing guard only. Zero extra API calls, no auto-orders or webhooks.</small>
            </span>
          </label>

          {suppressed && (
            <div className="ag-status-pill" role="status">
              <span className="ag-status-dot" aria-hidden />
              <span>Suppressed: {suppression.reason ?? "non-RTH"}</span>
            </div>
          )}

          <div className="ag-meta-line">{velStatus.label}</div>

          <div className="ag-preset-wrap">
            <span className="ag-section-label">Sensitivity</span>
            <div className="ag-presets" role="group" aria-label="Alert sensitivity preset">
              {(["conservative", "standard", "sensitive"] as GuardPreset[]).map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`ag-preset-btn ${settings.preset === p ? "on" : ""}`}
                  aria-pressed={settings.preset === p}
                  onClick={() => updateSettings((s) => ({ ...s, preset: p }))}
                >
                  {GUARD_PRESETS[p].label}
                </button>
              ))}
            </div>
          </div>

          <fieldset className="ag-group" disabled={!settings.enabled}>
            <legend>Rules</legend>
            {GUARD_RULES_META.map((r) => (
              <label key={r.id} className="ag-row">
                <input
                  type="checkbox"
                  checked={settings.rules[r.id]}
                  onChange={() =>
                    updateSettings((s) => ({
                      ...s,
                      rules: { ...s.rules, [r.id]: !s.rules[r.id] },
                    }))
                  }
                />
                <span>
                  {r.label}
                  <small>{ruleHint(r.id, settings.preset)}</small>
                </span>
              </label>
            ))}
          </fieldset>

          <label className="ag-row ag-speak-row">
            <input
              type="checkbox"
              checked={settings.speak}
              onChange={() => updateSettings((s) => ({ ...s, speak: !s.speak }))}
            />
            <span>
              Speak alerts via browser TTS
              <small>Uses the voice selected in Voice alerts.</small>
            </span>
          </label>
          {settings.speak && !canSpeak() && (
            <p className="ag-note warn">This browser cannot speak alerts.</p>
          )}
          {speechBlocked && (
            <p className="ag-note warn">Click anywhere on the page once so the browser allows sound.</p>
          )}

          {isDemo && (
            <div className="ag-demo">
              <span className="ag-section-label">Demo self-test</span>
              <label className="ag-row ag-demo-bypass">
                <input
                  type="checkbox"
                  checked={settings.demoBypassGate}
                  onChange={() =>
                    updateSettings((s) => ({ ...s, demoBypassGate: !s.demoBypassGate }))
                  }
                />
                <span>
                  Bypass session gate (demo)
                  <small>Allows testing outside RTH. EOD anchor suppression still stays active.</small>
                </span>
              </label>
              <div className="ag-demo-btns">
                <button type="button" className="ag-mini-btn" onClick={() => simulate("wall_proximity")}>
                  Sim Proximity
                </button>
                <button type="button" className="ag-mini-btn" onClick={() => simulate("velocity")}>
                  Sim Velocity
                </button>
                <button type="button" className="ag-mini-btn" onClick={() => simulate("sigma_breach")}>
                  Sim Sigma
                </button>
              </div>
            </div>
          )}

          <div className="ag-hist-head">
            <span className="ag-section-label">Recent ({history.length})</span>
            {history.length > 0 && (
              <button
                type="button"
                className="ag-clear-btn"
                onClick={() => {
                  setHistory([]);
                  setUnread(0);
                }}
              >
                Clear
              </button>
            )}
          </div>
          {history.length === 0 ? (
            <p className="ag-empty">No guard alerts recorded in this tab yet.</p>
          ) : (
            <ul className="ag-log" aria-label="Alert guard history">
              {history.map((ev) => {
                const evFut = fut && ev.ticker === ticker ? fut : null;
                const evFmt = formatGuardEvent(ev, evFut ? evFut.root : ev.ticker, (v) =>
                  evFut ? futPx(toFut(v, evFut)) : px(v, ev.ticker),
                );
                return (
                  <li key={ev.id} className={`ag-log-item sev-${ev.severity}`}>
                    <span className="ag-log-dot" aria-hidden />
                    <div className="ag-log-body">
                      <div className="ag-log-top">
                        <span className="ag-log-title">{evFmt.title}</span>
                        <span className="ag-log-time">{nyTime(new Date(ev.t).toISOString(), true)}</span>
                      </div>
                      <div className="ag-log-detail">{evFmt.detail}</div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {toasts.length > 0 && (
        <div className="ag-toasts" role="status" aria-live="polite" aria-label="Alert guard notifications">
          {toasts.map((item) => {
            const ev = item.event;
            const evFut = fut && ev.ticker === ticker ? fut : null;
            const evFmt = formatGuardEvent(ev, evFut ? evFut.root : ev.ticker, (v) =>
              evFut ? futPx(toFut(v, evFut)) : px(v, ev.ticker),
            );
            return (
              <div
                key={item.id}
                className={`ag-toast sev-${ev.severity}`}
                onClick={() => dismissToast(item.id)}
                title="Click to dismiss"
              >
                <div className="ag-toast-top">
                  <span className={`ag-toast-badge sev-${ev.severity}`}>{evFmt.badge}</span>
                  <span className="ag-toast-time">{nyTime(new Date(ev.t).toISOString(), true)} ET</span>
                </div>
                <div className="ag-toast-title">{evFmt.title}</div>
                <div className="ag-toast-detail">{evFmt.detail}</div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
