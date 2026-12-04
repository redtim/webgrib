/**
 * Fetch helpers shared by every point-data client.
 *
 * Every workspace has to show its data within 5–10 s, so each request gets a
 * hard timeout (8 s by default), identical requests made while one is in
 * flight share it, and answers are kept in memory for a short time so moving
 * between workspaces does not refetch what is already here.
 */

export interface FetchMeta {
  /** Human name of the source, e.g. "Open-Meteo forecast". */
  source: string;
  url: string;
  /** Wall time of the request, 0 when served from cache. */
  ms: number;
  cached: boolean;
}

export interface Fetched<T> {
  data: T;
  meta: FetchMeta;
}

export interface GetOptions {
  source: string;
  /** How long a response stays fresh, default 10 minutes. */
  ttlMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export class FetchError extends Error {
  constructor(
    message: string,
    readonly source: string,
    readonly url: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'FetchError';
  }
}

interface CacheEntry {
  at: number;
  value: unknown;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<unknown>>();
const MAX_CACHE = 300;

/** Every request made this session, newest last; the Raw view lists them. */
export const fetchLog: FetchMeta[] = [];

function remember(meta: FetchMeta): void {
  fetchLog.push(meta);
  if (fetchLog.length > 200) fetchLog.shift();
}

/** Rejects as soon as `signal` aborts, without cancelling the shared request. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

async function get<T>(url: string, opts: GetOptions, parse: (r: Response) => Promise<T>): Promise<Fetched<T>> {
  const ttl = opts.ttlMs ?? 10 * 60_000;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttl) {
    const meta: FetchMeta = { source: opts.source, url, ms: 0, cached: true };
    return { data: hit.value as T, meta };
  }

  let shared = inflight.get(url) as Promise<{ value: T; ms: number }> | undefined;
  if (!shared) {
    const started = performance.now();
    shared = (async () => {
      let res: Response;
      try {
        res = await fetch(url, {
          signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
          headers: opts.headers,
        });
      } catch (err) {
        const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
        throw new FetchError(timedOut ? `${opts.source} timed out` : `${opts.source} unreachable`, opts.source, url);
      }
      if (!res.ok) throw new FetchError(`${opts.source} answered ${res.status}`, opts.source, url, res.status);
      const value = await parse(res);
      return { value, ms: performance.now() - started };
    })();
    inflight.set(url, shared);
    shared
      .then(({ value }) => {
        cache.set(url, { at: Date.now(), value });
        if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value as string);
      })
      .catch(() => undefined)
      .finally(() => inflight.delete(url));
  }

  const { value, ms } = await raceAbort(shared, opts.signal);
  const meta: FetchMeta = { source: opts.source, url, ms, cached: false };
  remember(meta);
  return { data: value, meta };
}

export function getJson<T>(url: string, opts: GetOptions): Promise<Fetched<T>> {
  return get(url, opts, (r) => r.json() as Promise<T>);
}

export function getText(url: string, opts: GetOptions): Promise<Fetched<string>> {
  return get(url, opts, (r) => r.text());
}

/** Build a URL with query parameters, dropping undefined values. */
export function withQuery(base: string, params: Record<string, string | number | boolean | undefined>): string {
  const q = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v)).replace(/%2C/g, ',')}`)
    .join('&');
  return q ? `${base}?${q}` : base;
}

/** Test hook. */
export function clearHttpCache(): void {
  cache.clear();
  inflight.clear();
  fetchLog.length = 0;
}
