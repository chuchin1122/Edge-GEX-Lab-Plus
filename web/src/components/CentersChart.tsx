import { useEffect, useMemo, useRef, useState } from "react";
import {
  createChart,
  CrosshairMode,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LineData,
  type MouseEventParams,
  type UTCTimestamp,
} from "lightweight-charts";
import { api, apiKeys } from "../api/client";
import { peekQueryCache } from "../lib/queryCache";
import type {
  CentersPoint,
  CentersTrajectoryResponse,
  CentersWeightMode,
  HeatPositions,
  OpeningWindow,
} from "../api/types";
import { nyChartTime, nyTime } from "../lib/format";
import { futPx, toFut, type FutConv } from "../lib/futures";
import "./CentersChart.css";

const RANGE_OPTIONS: { value: number; label: string }[] = [
  { value: 0.02, label: "+/-2%" },
  { value: 0.05, label: "+/-5%" },
  { value: 0.1, label: "+/-10%" },
];

const COL = {
  spot: "#e2e8f0",
  gex: "#34d399",
  gexBand: "rgba(52, 211, 153, 0.38)",
  vex: "#c084fc",
  vexBand: "rgba(192, 132, 252, 0.38)",
  ow: "#fbbf24",
  grid: "rgba(148, 163, 184, 0.09)",
  border: "rgba(148, 163, 184, 0.22)",
  text: "#94a3b8",
  crosshair: "rgba(148, 163, 184, 0.45)",
  crosshairBg: "#1e293b",
};

function fmtPrice(v: number | null | undefined, fut?: FutConv | null): string {
  if (v == null || !Number.isFinite(v)) return "n/a";
  return fut ? futPx(v) : v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtDiff(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "n/a";
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(2)}`;
}

function fmtBias(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "n/a";
  const sign = v > 0 ? "+" : "";
  return `${sign}${(v * 100).toFixed(0)}%`;
}

function owBadge(ow: OpeningWindow | undefined): { text: string; cls: string; title: string } | null {
  if (!ow) return null;
  switch (ow.status) {
    case "frozen":
      return {
        text: `OW: Frozen (${ow.sample_count})`,
        cls: "cc-badge cc-badge-ok",
        title: `09:30-09:45 ET Opening Window Envelope frozen from ${ow.sample_count} live RTH frames`,
      };
    case "collecting":
      return {
        text: `OW: Collecting (${ow.sample_count})`,
        cls: "cc-badge cc-badge-warn",
        title: "Collecting live RTH frames inside the 09:30-09:45 ET opening window",
      };
    case "partial":
      return {
        text: `OW: Partial (${ow.sample_count})`,
        cls: "cc-badge cc-badge-warn",
        title: `Only ${ow.sample_count} live RTH frame(s) captured inside 09:30-09:45 ET`,
      };
    case "unavailable_late_start":
      return {
        text: "OW: Late Start",
        cls: "cc-badge cc-badge-muted",
        title: "No live RTH frames captured inside 09:30-09:45 ET (session started late)",
      };
    default:
      return null;
  }
}

function statusBadge(res: CentersTrajectoryResponse | null): { text: string; cls: string } | null {
  if (!res) return null;
  if (res.source === "demo") return { text: "Demo", cls: "cc-badge cc-badge-demo" };
  if (res.status === "eod_single_point") return { text: "EOD Single Point", cls: "cc-badge cc-badge-warn" };
  if (!res.available || res.status === "unavailable") return { text: "Unavailable", cls: "cc-badge cc-badge-muted" };
  if (res.frozen) return { text: `Frozen RTH${res.day ? ` ${res.day}` : ""}`, cls: "cc-badge cc-badge-warn" };
  return { text: "Live RTH", cls: "cc-badge cc-badge-ok" };
}

function convPrice(v: number | null | undefined, fut?: FutConv | null): number | null {
  if (v == null || !Number.isFinite(v)) return null;
  return fut ? toFut(v, fut) : v;
}

function buildLineSeries(
  points: CentersPoint[],
  pick: (p: CentersPoint) => number | null | undefined,
  fut?: FutConv | null,
): LineData<UTCTimestamp>[] {
  const byTime = new Map<number, number>();
  for (const p of points) {
    const val = convPrice(pick(p), fut);
    if (val == null || !Number.isFinite(val)) continue;
    const t = nyChartTime(p.t);
    if (!Number.isFinite(t)) continue;
    byTime.set(t, val);
  }
  return [...byTime.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([time, value]) => ({ time: time as UTCTimestamp, value }));
}

export default function CentersChart({
  ticker,
  height,
  fut,
  refreshKey,
  mode = "oi",
}: {
  ticker: string;
  height: number;
  fut?: FutConv | null;
  refreshKey?: string | null;
  mode?: HeatPositions;
}) {
  const [weight, setWeight] = useState<CentersWeightMode>("top25");
  const [rangePct, setRangePct] = useState<number>(0.05);
  const [showBands, setShowBands] = useState<boolean>(false);
  const [showOw, setShowOw] = useState<boolean>(true);
  const initialCacheKey = apiKeys.centersTrajectory(ticker, 0.05, mode);
  const initialHit = peekQueryCache<CentersTrajectoryResponse>(initialCacheKey);
  const [data, setData] = useState<{
    ticker: string;
    rangePct: number;
    mode: HeatPositions;
    res: CentersTrajectoryResponse;
  } | null>(() => (initialHit ? { ticker, rangePct: 0.05, mode, res: initialHit.data } : null));
  const [loading, setLoading] = useState<boolean>(() => !(initialHit?.fresh ?? false));
  const [error, setError] = useState<string | null>(null);
  const [hoverTime, setHoverTime] = useState<number | null>(null);

  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<{
    spot: ISeriesApi<"Line">;
    gex: ISeriesApi<"Line">;
    vex: ISeriesApi<"Line">;
    gexUp: ISeriesApi<"Line">;
    gexLo: ISeriesApi<"Line">;
    vexUp: ISeriesApi<"Line">;
    vexLo: ISeriesApi<"Line">;
  } | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const fitKeyRef = useRef<string>("");

  // Fetch trajectory with AbortController cleanup and synchronous SWR cache hits.
  const cacheKey = apiKeys.centersTrajectory(ticker, rangePct, mode);
  const liveHit = peekQueryCache<CentersTrajectoryResponse>(cacheKey);
  useEffect(() => {
    const hit = peekQueryCache<CentersTrajectoryResponse>(cacheKey);
    if (hit) {
      setData({ ticker, rangePct, mode, res: hit.data });
      setError(null);
      if (hit.fresh) {
        setLoading(false);
        return;
      }
    }
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError(null);
    api
      .fetchCentersTrajectory(ticker, rangePct, mode, controller.signal)
      .then((res) => {
        if (!active) return;
        setData({ ticker, rangePct, mode, res });
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load centers trajectory");
        setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [ticker, rangePct, mode, refreshKey, cacheKey]);

  const matchedData = useMemo(() => {
    if (data && data.ticker === ticker && Math.abs(data.rangePct - rangePct) < 1e-9 && data.mode === mode && data.res.ticker === ticker) {
      return data.res;
    }
    if (liveHit && liveHit.data.ticker === ticker) {
      return liveHit.data;
    }
    return null;
  }, [data, liveHit, ticker, rangePct, mode]);

  const points = useMemo(() => (matchedData ? matchedData.points : []), [matchedData]);
  const pointByChartTime = useMemo(() => {
    const m = new Map<number, CentersPoint>();
    for (const p of points) {
      const t = nyChartTime(p.t);
      if (Number.isFinite(t)) m.set(t, p);
    }
    return m;
  }, [points]);

  const activeOw: OpeningWindow | undefined = useMemo(() => {
    if (!matchedData) return undefined;
    return matchedData.opening_windows?.[weight] ?? matchedData.opening_window;
  }, [matchedData, weight]);

  // Reset hover when ticker/range changes.
  useEffect(() => {
    setHoverTime(null);
  }, [ticker, rangePct, mode]);

  // Initialize lightweight-charts instance and ResizeObserver once; clean up on unmount.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const chart = createChart(host, {
      width: Math.max(200, host.clientWidth),
      height: Math.max(160, host.clientHeight),
      layout: {
        background: { color: "transparent" },
        textColor: COL.text,
        fontFamily: "JetBrains Mono, ui-monospace, Consolas, monospace",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: COL.grid },
        horzLines: { color: COL.grid },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: COL.crosshair, labelBackgroundColor: COL.crosshairBg },
        horzLine: { color: COL.crosshair, labelBackgroundColor: COL.crosshairBg },
      },
      rightPriceScale: {
        borderColor: COL.border,
        scaleMargins: { top: 0.12, bottom: 0.12 },
      },
      timeScale: {
        borderColor: COL.border,
        timeVisible: true,
        secondsVisible: false,
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true },
    });

    const spot = chart.addLineSeries({
      color: COL.spot,
      lineWidth: 2,
      priceLineVisible: true,
      lastValueVisible: true,
      title: "Spot",
    });
    const gex = chart.addLineSeries({
      color: COL.gex,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      title: "GEX",
    });
    const vex = chart.addLineSeries({
      color: COL.vex,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      title: "VEX",
    });
    const gexUp = chart.addLineSeries({
      color: COL.gexBand,
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const gexLo = chart.addLineSeries({
      color: COL.gexBand,
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const vexUp = chart.addLineSeries({
      color: COL.vexBand,
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const vexLo = chart.addLineSeries({
      color: COL.vexBand,
      lineWidth: 1,
      lineStyle: LineStyle.Dotted,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });

    const onCrosshair = (param: MouseEventParams) => {
      if (param.time == null || typeof param.time !== "number") {
        setHoverTime(null);
      } else {
        setHoverTime(param.time);
      }
    };
    chart.subscribeCrosshairMove(onCrosshair);

    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.floor(entry.contentRect.width);
      const h = Math.floor(entry.contentRect.height);
      if (w > 0 && h > 0) {
        chart.applyOptions({ width: w, height: h });
      }
    });
    ro.observe(host);

    chartRef.current = chart;
    seriesRef.current = { spot, gex, vex, gexUp, gexLo, vexUp, vexLo };
    fitKeyRef.current = "";

    return () => {
      ro.disconnect();
      chart.unsubscribeCrosshairMove(onCrosshair);
      priceLinesRef.current = [];
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, []);

  // Push series data and Opening Window Envelope price lines.
  useEffect(() => {
    const chart = chartRef.current;
    const s = seriesRef.current;
    if (!chart || !s) return;

    const spotData = buildLineSeries(points, (p) => p.spot, fut);
    const gexData = buildLineSeries(points, (p) => p[weight].gex_center, fut);
    const vexData = buildLineSeries(points, (p) => p[weight].vex_center, fut);

    s.spot.setData(spotData);
    s.gex.setData(gexData);
    s.vex.setData(vexData);

    if (showBands && points.length >= 2) {
      s.gexUp.setData(buildLineSeries(points, (p) => p[weight].gex_upper, fut));
      s.gexLo.setData(buildLineSeries(points, (p) => p[weight].gex_lower, fut));
      s.vexUp.setData(buildLineSeries(points, (p) => p[weight].vex_upper, fut));
      s.vexLo.setData(buildLineSeries(points, (p) => p[weight].vex_lower, fut));
    } else {
      s.gexUp.setData([]);
      s.gexLo.setData([]);
      s.vexUp.setData([]);
      s.vexLo.setData([]);
    }

    // Clear previous OW price lines.
    for (const pl of priceLinesRef.current) {
      try {
        s.spot.removePriceLine(pl);
      } catch {
        /* series may already be cleared */
      }
    }
    priceLinesRef.current = [];

    if (
      showOw &&
      activeOw &&
      (activeOw.status === "frozen" || activeOw.status === "partial") &&
      activeOw.envelope &&
      points.length >= 2
    ) {
      const owLow = convPrice(activeOw.envelope[0], fut);
      const owHigh = convPrice(activeOw.envelope[1], fut);
      if (owHigh != null && Number.isFinite(owHigh)) {
        priceLinesRef.current.push(
          s.spot.createPriceLine({
            price: owHigh,
            color: COL.ow,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: "OW High",
          }),
        );
      }
      if (owLow != null && Number.isFinite(owLow)) {
        priceLinesRef.current.push(
          s.spot.createPriceLine({
            price: owLow,
            color: COL.ow,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: "OW Low",
          }),
        );
      }
    }

    const fitKey = `${ticker}:${rangePct}:${mode}:${fut?.symbol ?? "idx"}`;
    if (matchedData && points.length >= 2 && fitKeyRef.current !== fitKey) {
      fitKeyRef.current = fitKey;
      chart.timeScale().fitContent();
    }
  }, [matchedData, points, weight, showBands, showOw, activeOw, fut, ticker, rangePct, mode]);

  const activePoint: CentersPoint | null = useMemo(() => {
    if (!points.length) return null;
    if (hoverTime != null) {
      const exact = pointByChartTime.get(hoverTime);
      if (exact) return exact;
    }
    return points[points.length - 1];
  }, [points, hoverTime, pointByChartTime]);

  const activeMetrics = activePoint ? activePoint[weight] : null;
  const spotVal = activePoint ? convPrice(activePoint.spot, fut) : null;
  const gexVal = activeMetrics ? convPrice(activeMetrics.gex_center, fut) : null;
  const vexVal = activeMetrics ? convPrice(activeMetrics.vex_center, fut) : null;
  const gexSpread = spotVal != null && gexVal != null ? gexVal - spotVal : null;
  const vexSpread = spotVal != null && vexVal != null ? vexVal - spotVal : null;

  const badge = statusBadge(matchedData);
  const owTag = owBadge(activeOw);

  const showSinglePoint = !loading && !error && points.length === 1;
  const showUnavailable = !loading && !error && (!matchedData || !matchedData.available || points.length === 0);

  return (
    <div className="cc-wrap" style={{ height }}>
      <div className="cc-toolbar">
        <div className="cc-controls">
          <div className="cc-seg" role="group" aria-label="Center weighting">
            <button
              type="button"
              className={`cc-btn${weight === "top25" ? " is-active" : ""}`}
              onClick={() => setWeight("top25")}
              title="Weight by top 25% non-zero exposure strikes (P75 threshold)"
            >
              Top P25
            </button>
            <button
              type="button"
              className={`cc-btn${weight === "full" ? " is-active" : ""}`}
              onClick={() => setWeight("full")}
              title="Weight across all non-zero strikes inside the selected range"
            >
              Full
            </button>
          </div>

          <div className="cc-seg" role="group" aria-label="Strike range">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`cc-btn${Math.abs(rangePct - opt.value) < 1e-6 ? " is-active" : ""}`}
                onClick={() => setRangePct(opt.value)}
                title={`Include strikes within ${opt.label} of spot`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`cc-toggle${showBands ? " is-active" : ""}`}
            aria-pressed={showBands}
            onClick={() => setShowBands((v) => !v)}
            title="Show or hide weighted +/-1 sigma bands for GEX and VEX centers"
          >
            Bands
          </button>
          <button
            type="button"
            className={`cc-toggle${showOw ? " is-active-ow" : ""}`}
            aria-pressed={showOw}
            onClick={() => setShowOw((v) => !v)}
            title="Show or hide 09:30-09:45 ET Opening Window Envelope"
          >
            OW
          </button>
        </div>

        <div className="cc-badges">
          {fut && <span className="cc-badge cc-badge-fut">{fut.root} Eq</span>}
          {badge && <span className={badge.cls}>{badge.text}</span>}
          {owTag && (
            <span className={owTag.cls} title={owTag.title}>
              {owTag.text}
            </span>
          )}
        </div>
      </div>

      <div className="cc-readout">
        <div className="cc-readout-items">
          <span className="cc-metric">
            <i className="cc-dot" style={{ background: COL.spot }} />
            Spot <b>{fmtPrice(spotVal, fut)}</b>
          </span>
          <span className="cc-metric">
            <i className="cc-dot" style={{ background: COL.gex }} />
            GEX <b>{fmtPrice(gexVal, fut)}</b>
            <span className="cc-sub">
              (bias {fmtBias(activeMetrics?.net_bias_g)}, {fmtDiff(gexSpread)})
            </span>
          </span>
          <span className="cc-metric">
            <i className="cc-dot" style={{ background: COL.vex }} />
            VEX <b>{fmtPrice(vexVal, fut)}</b>
            <span className="cc-sub">
              (bias {fmtBias(activeMetrics?.net_bias_v)}, {fmtDiff(vexSpread)})
            </span>
          </span>
        </div>
        <span className="cc-time">{activePoint ? `${nyTime(activePoint.t)} ET` : "n/a"}</span>
      </div>

      <div className="cc-canvas-wrap">
        <div className="cc-chart-host" ref={hostRef} />

        {loading && points.length === 0 && (
          <div className="cc-overlay">Loading exposure center trajectory...</div>
        )}

        {error && (
          <div className="cc-overlay cc-error">
            <div className="cc-overlay-title">Centers unavailable</div>
            <div>{error}</div>
          </div>
        )}

        {showUnavailable && (
          <div className="cc-overlay">
            <div className="cc-overlay-title">No trajectory data available</div>
            <div>
              {matchedData?.message ||
                "Live intraday center points will populate automatically during RTH sessions."}
            </div>
          </div>
        )}

        {showSinglePoint && activePoint && (
          <div className="cc-overlay">
            <div className="cc-overlay-title">
              {matchedData?.status === "eod_single_point"
                ? `EOD Single Point Snapshot (${matchedData.day ?? "latest"})`
                : "Single RTH Frame Recorded"}
            </div>
            <div>
              A trajectory curve renders once at least 2 live RTH minute points are collected.
            </div>
            <div className="cc-eod-grid">
              <div className="cc-eod-card">Spot: {fmtPrice(spotVal, fut)}</div>
              <div className="cc-eod-card">
                GEX Center: {fmtPrice(gexVal, fut)} (bias {fmtBias(activeMetrics?.net_bias_g)})
              </div>
              <div className="cc-eod-card">
                VEX Center: {fmtPrice(vexVal, fut)} (bias {fmtBias(activeMetrics?.net_bias_v)})
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
