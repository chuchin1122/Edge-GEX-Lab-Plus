import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { peekQueryCache } from "./queryCache";

export interface AsyncState<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Fetch on dependency change. Keeps the previous data while a reload is in flight so
 * refreshes never blank the screen (no layout jump on the 60 s cycle).
 * When an optional cacheKey is supplied, hits in the in-memory LRU cache render
 * synchronously on the first frame (0ms tab switch); fresh hits skip the network
 * call, while stale hits revalidate in the background without clearing data.
 */
export function useAsync<T>(
  fn: () => Promise<T>,
  deps: unknown[],
  enabled = true,
  cacheKey?: string,
): AsyncState<T> {
  const initialHit = enabled && cacheKey ? peekQueryCache<T>(cacheKey) : null;
  const [data, setData] = useState<T | null>(() => (initialHit ? initialHit.data : null));
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState<boolean>(() => {
    if (!enabled) return false;
    if (initialHit?.fresh) return false;
    return true;
  });
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);
  const settledDeps = useRef<unknown[] | null>(initialHit?.fresh ? deps : null);
  const settledKey = useRef<string | undefined>(initialHit ? cacheKey : undefined);
  const lastNonce = useRef(0);

  const liveHit = enabled && cacheKey ? peekQueryCache<T>(cacheKey) : null;

  const depsChanged =
    enabled &&
    settledDeps.current !== null &&
    (settledDeps.current.length !== deps.length ||
      deps.some((v, i) => !Object.is(v, settledDeps.current![i])));

  useEffect(() => {
    const manualReload = nonce !== lastNonce.current;
    lastNonce.current = nonce;

    if (!enabled) {
      seq.current += 1;
      setLoading(false);
      setError(null);
      return;
    }

    const hit = cacheKey ? peekQueryCache<T>(cacheKey) : null;
    if (hit && !manualReload) {
      settledKey.current = cacheKey;
      setData(hit.data);
      setError(null);
      if (hit.fresh) {
        seq.current += 1;
        settledDeps.current = deps;
        setLoading(false);
        return;
      }
    }

    const id = ++seq.current;
    setLoading(true);
    setError(null);
    fn()
      .then((d) => {
        if (id !== seq.current) return;
        settledDeps.current = deps;
        settledKey.current = cacheKey;
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => {
        if (id !== seq.current) return;
        settledDeps.current = deps;
        settledKey.current = cacheKey;
        setError(e instanceof Error ? e : new Error(String(e)));
      })
      .finally(() => {
        if (id === seq.current) setLoading(false);
      });
    return () => {
      seq.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce, enabled, cacheKey]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const keyMatchesState = !cacheKey || settledKey.current === cacheKey;
  const effectiveData = liveHit ? (keyMatchesState && data !== null && !depsChanged ? data : liveHit.data) : data;
  const effectiveLoading = depsChanged ? !(liveHit?.fresh ?? false) : (liveHit?.fresh && !keyMatchesState ? false : loading);
  return {
    data: effectiveData,
    error: depsChanged ? null : error,
    loading: effectiveLoading,
    reload,
  };
}

/** Element size via ResizeObserver. */
export function useMeasure<E extends HTMLElement>(): [React.RefObject<E>, { width: number; height: number }] {
  const ref = useRef<E>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0].contentRect;
      setSize((s) => (Math.abs(s.width - r.width) < 0.5 && Math.abs(s.height - r.height) < 0.5 ? s : { width: r.width, height: r.height }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

/** One-second ticker, for countdowns and elapsed timers. */
export function useNow(active = true, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [active, intervalMs]);
  return now;
}

/** Hash route: #/live, #/replay?ticker=SPY&date=2026-10-16, ... */
export function useHashRoute(): { path: string; params: URLSearchParams; go: (path: string, params?: Record<string, string>) => void } {
  const read = () => {
    const h = window.location.hash.replace(/^#/, "") || "/live";
    const [p, qs] = h.split("?");
    return { path: p || "/live", params: new URLSearchParams(qs || "") };
  };
  const [state, setState] = useState(read);
  useEffect(() => {
    const on = () => setState(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const go = useCallback((path: string, params?: Record<string, string>) => {
    const qs = params ? new URLSearchParams(params).toString() : "";
    window.location.hash = qs ? `${path}?${qs}` : path;
  }, []);
  return { ...state, go };
}

export function usePrefersReducedMotion(): boolean {
  const [r, setR] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    const on = () => setR(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return r;
}
