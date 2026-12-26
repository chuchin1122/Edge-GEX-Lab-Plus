/**
 * Lightweight in-memory LRU + TTL cache for read-only GET endpoints.
 * Keeps tab switches (Split / Board / Centers / Volatility) instant (0ms)
 * while letting stale entries revalidate in the background without flashing.
 */

export const DEFAULT_QUERY_CACHE_TTL_MS = 55_000;
export const MAX_QUERY_CACHE_ENTRIES = 64;

const CACHEABLE_PATHS = new Set<string>([
  "/api/contour/matrix",
  "/api/contour/evolution",
  "/api/nodes/dynamics",
  "/api/heatmap",
  "/api/centers/trajectory",
  "/api/vol/surface",
  "/api/futures",
  "/api/charm/basins",
]);

interface CacheEntry<T = unknown> {
  data: T;
  at: number;
  ttlMs: number;
}

export interface QueryCacheHit<T> {
  data: T;
  fresh: boolean;
  at: number;
}

const _entries = new Map<string, CacheEntry>();
let _generation = 0;

/** Return true only for GET requests targeting the read-only cache allowlist. */
export function isCacheableGet(path: string, init?: RequestInit): boolean {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET") return false;
  const qIdx = path.indexOf("?");
  const pathname = qIdx >= 0 ? path.slice(0, qIdx) : path;
  return CACHEABLE_PATHS.has(pathname);
}

/** Look up a cached entry and promote it in the LRU order. */
export function peekQueryCache<T>(key: string, now = Date.now()): QueryCacheHit<T> | null {
  const entry = _entries.get(key);
  if (!entry) return null;
  // Promote to most-recently-used position.
  _entries.delete(key);
  _entries.set(key, entry);
  return {
    data: entry.data as T,
    fresh: now - entry.at < entry.ttlMs,
    at: entry.at,
  };
}

/** Return cached data only when still within TTL. */
export function getFreshQueryCache<T>(key: string, now = Date.now()): T | null {
  const hit = peekQueryCache<T>(key, now);
  return hit && hit.fresh ? hit.data : null;
}

/** Store a successful response in the LRU cache (evicting oldest entries past capacity). */
export function setQueryCache<T>(
  key: string,
  data: T,
  ttlMs = DEFAULT_QUERY_CACHE_TTL_MS,
  now = Date.now(),
): void {
  if (_entries.has(key)) _entries.delete(key);
  _entries.set(key, { data, at: now, ttlMs });
  while (_entries.size > MAX_QUERY_CACHE_ENTRIES) {
    const oldest = _entries.keys().next().value;
    if (oldest === undefined) break;
    _entries.delete(oldest);
  }
}

/** Clear all cached GET entries and advance generation to ignore stale in-flight writes. */
export function clearQueryCache(): void {
  _entries.clear();
  _generation += 1;
}

/** Monotonic generation counter bumped on every clearQueryCache() call. */
export function getQueryCacheGeneration(): number {
  return _generation;
}
