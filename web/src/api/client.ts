import type {
  CentersTrajectoryResponse,
  CharmBasinsData,
  ContourBaseline,
  ContourEvolution,
  ContourMatrixData,
  ContourView,
  DataSources,
  CaptureRow,
  Expirations,
  FuturesView,
  GexMap,
  HeatMap,
  HeatPositions,
  HeatView,
  Health,
  NodeDynamicsResponse,
  NodeWindow,
  Recap,
  Replay,
  ReplayDates,
  Scorecard,
  SearchHit,
  Tickers,
  TosScript,
  UpdateInfo,
  VolSurfaceView,
} from "./types";
import {
  clearQueryCache,
  getQueryCacheGeneration,
  isCacheableGet,
  setQueryCache,
} from "../lib/queryCache";

export { clearQueryCache };

// VITE_MOCK=1 (npm run dev:mock) answers every call from src/mocks with synthetic data.
export const MOCK = import.meta.env.VITE_MOCK === "1";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Where the API listens: the page's own address when the API serves the built UI, the proxy target in dev.
export const API_HOST = import.meta.env.DEV ? `127.0.0.1:${__API_PORT__}` : window.location.host;
const OFFLINE = `Nothing answered on ${API_HOST}.`;

async function http<T>(path: string, init?: RequestInit): Promise<T> {
  if (MOCK) {
    const { mockFetch } = await import("../mocks");
    return (await mockFetch(path, init)) as T;
  }
  const cacheable = isCacheableGet(path, init);
  const cacheGen = cacheable ? getQueryCacheGeneration() : 0;
  let res: Response;
  try {
    res = await fetch(path, { headers: { Accept: "application/json", "Content-Type": "application/json" }, ...init });
  } catch (err) {
    if (
      init?.signal?.aborted ||
      (err instanceof DOMException && err.name === "AbortError") ||
      (typeof err === "object" && err !== null && "name" in err && (err as { name?: string }).name === "AbortError")
    ) {
      throw err;
    }
    throw new ApiError(0, OFFLINE);
  }
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    let json = false;
    try {
      const body = await res.json();
      json = true;
      if (body && typeof body.detail === "string") msg = body.detail;
      else if (body && typeof body.error === "string") msg = body.error;
    } catch {
      /* body was not JSON; keep the status line */
    }
    // The Vite proxy answers 5xx with a non-JSON body when nothing listens on the API port.
    if (!json && res.status >= 500) throw new ApiError(0, OFFLINE);
    throw new ApiError(res.status, msg);
  }
  const data = (await res.json()) as T;
  if (cacheable && getQueryCacheGeneration() === cacheGen) {
    setQueryCache(path, data);
  }
  return data;
}

const q = (params: Record<string, string | number | boolean | undefined>) =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");

export const apiKeys = {
  futures: (ticker: string, o: { overridePrice?: number; overrideBasis?: number } = {}) =>
    `/api/futures?${q({ ticker, override_price: o.overridePrice, override_basis: o.overrideBasis })}`,
  heatmap: (ticker: string, view: HeatView, positions: HeatPositions, expiries: string[], range: number) =>
    `/api/heatmap?${q({ ticker, view, positions, expiries: expiries.join(","), range })}`,
  contourMatrix: (ticker: string, positions: HeatPositions = "oi", range = 5) =>
    `/api/contour/matrix?${q({ ticker, positions, range })}`,
  contourEvolution: (
    ticker: string,
    positions: HeatPositions = "oi",
    baseline: ContourBaseline = "15m",
    range = 5,
    expiry?: string,
  ) =>
    `/api/contour/evolution?${q({ ticker, positions, baseline, range, expiry })}`,
  volSurface: (ticker: string) => `/api/vol/surface?${q({ ticker })}`,
  nodeDynamics: (
    ticker: string,
    opts: { window?: NodeWindow; rangePct?: number; expiries?: string[]; previewEod?: boolean } = {},
  ) =>
    `/api/nodes/dynamics?${q({
      ticker,
      window: opts.window ?? "5m",
      range_pct: opts.rangePct ?? 5,
      expiries: opts.expiries && opts.expiries.length > 0 ? opts.expiries.join(",") : undefined,
      preview_eod: opts.previewEod ? true : undefined,
    })}`,
  centersTrajectory: (ticker: string, rangePct = 0.05, mode: HeatPositions = "oi") =>
    `/api/centers/trajectory?${q({ ticker, range_pct: rangePct, mode })}`,
  charmBasins: (ticker: string, positions: HeatPositions = "oi", rangePct = 3, expiries = "all") =>
    `/api/charm/basins?${q({ ticker, positions, range_pct: rangePct, expiries: expiries || "all" })}`,
};

export const api = {
  health: () => http<Health>("/api/health"),
  update: () => http<UpdateInfo>("/api/update"),
  sources: () => http<DataSources>("/api/sources"),
  setSourcePref: (ticker: string, source: string) =>
    http<DataSources>("/api/sources/pref", { method: "POST", body: JSON.stringify({ ticker, source }) }),
  schwabLoginUrl: () => http<{ url: string }>("/api/sources/schwab/login"),
  schwabLogin: (url: string) =>
    http<DataSources>("/api/sources/schwab/login", { method: "POST", body: JSON.stringify({ url }) }),
  tickers: () => http<Tickers>("/api/tickers"),
  search: (term: string) => http<SearchHit[]>(`/api/search?${q({ q: term })}`),
  expirations: (ticker: string) => http<Expirations>(`/api/expirations?${q({ ticker })}`),
  map: (ticker: string, expiries: string[], signed: boolean, positions: HeatPositions = "oi") =>
    http<GexMap>(`/api/map?${q({ ticker, expiries: expiries.join(","), signed, positions })}`),
  captures: (ticker: string, days: number) => http<CaptureRow[]>(`/api/captures?${q({ ticker, days })}`),
  replay: (ticker: string, date: string) => http<Replay>(`/api/replay?${q({ ticker, date })}`),
  recap: (ticker: string, date: string) => http<Recap>(`/api/recap?${q({ ticker, date })}`),
  generateRecap: (ticker: string, date: string, signal?: AbortSignal) =>
    http<Recap>("/api/recap/generate", { method: "POST", body: JSON.stringify({ ticker, date }), signal }),
  scorecard: (variant?: "passed") => http<Scorecard>(`/api/scorecard${variant ? `?variant=${variant}` : ""}`),
  futures: (ticker: string, o: { overridePrice?: number; overrideBasis?: number } = {}) =>
    http<FuturesView>(apiKeys.futures(ticker, o)),
  replayDates: (ticker: string) => http<ReplayDates>(`/api/replay/dates?${q({ ticker })}`),
  tos: (ticker: string, target: "index" | "futures") => http<TosScript>(`/api/tos?${q({ ticker, target })}`),
  heatmap: (ticker: string, view: HeatView, positions: HeatPositions, expiries: string[], range: number) =>
    http<HeatMap>(apiKeys.heatmap(ticker, view, positions, expiries, range)),
  contour: (ticker: string, positions: HeatPositions = "oi") =>
    http<ContourView>(`/api/contour?${q({ ticker, positions })}`),
  contourMatrix: (ticker: string, positions: HeatPositions = "oi", range = 5) =>
    http<ContourMatrixData>(apiKeys.contourMatrix(ticker, positions, range)),
  contourEvolution: (
    ticker: string,
    positions: HeatPositions = "oi",
    baseline: ContourBaseline = "15m",
    range = 5,
    expiry?: string,
  ) =>
    http<ContourEvolution>(apiKeys.contourEvolution(ticker, positions, baseline, range, expiry)),
  volSurface: (ticker: string) => http<VolSurfaceView>(apiKeys.volSurface(ticker)),
  fetchNodeDynamics: (
    ticker: string,
    opts: { window?: NodeWindow; rangePct?: number; expiries?: string[]; previewEod?: boolean } = {},
  ) =>
    http<NodeDynamicsResponse>(apiKeys.nodeDynamics(ticker, opts)),
  fetchCentersTrajectory: (
    ticker: string,
    rangePct = 0.05,
    mode: HeatPositions = "oi",
    signal?: AbortSignal,
  ) =>
    http<CentersTrajectoryResponse>(
      apiKeys.centersTrajectory(ticker, rangePct, mode),
      signal ? { signal } : undefined,
    ),
  charmBasins: (ticker: string, positions: HeatPositions = "oi", rangePct = 3, expiries = "all") =>
    http<CharmBasinsData>(apiKeys.charmBasins(ticker, positions, rangePct, expiries)),
};
