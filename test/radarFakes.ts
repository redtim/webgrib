/** Stand-ins for everything RadarController is given; the test decides when anything answers. */
import type { RadarDeps } from '../src/radar/controller.js';
import type { ViewState } from '../src/radar/archive.js';
import type { LoadHandlers, LoadOutcome } from '../src/radar/loader.js';
import type { ScanFile } from '../src/radar/s3.js';
import type { Scan } from '../src/radar/worker.js';

export const NOW = new Date('2026-12-03T18:00:00Z');

export const key = (site: string, hhmmss: string, ymd = '20261203') =>
  `${ymd.slice(0, 4)}/${ymd.slice(4, 6)}/${ymd.slice(6)}/${site}/${site}${ymd}_${hhmmss}_V06`;

/** `count` keys, oldest first, one minute apart from 01:00 UTC. */
export const keys = (site: string, count: number) =>
  Array.from({ length: count }, (_, i) =>
    key(site, new Date(Date.UTC(2026, 11, 3, 1, i)).toISOString().slice(11, 19).replaceAll(':', '')));

export const scan = (k: string): Scan => ({ key: k, site: k.split('/')[3]! }) as Scan;

export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

export const liveView = (over: Partial<ViewState> = {}): ViewState =>
  ({ mode: 'live', site: 'KMUX', product: 'REF', date: '2026-12-03', zone: 'utc', range: null, ...over });

export interface Pending<T> {
  args: unknown[];
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(queue: Pending<T>[]) {
  return (...args: unknown[]) =>
    new Promise<T>((resolve, reject) => void queue.push({ args, resolve, reject }));
}

export function fakeDeps() {
  const recent: Pending<string[]>[] = [];
  const days: Pending<ScanFile[]>[] = [];
  const sites: Pending<string[]>[] = [];
  const daySites: Pending<string[]>[] = [];
  const loads: { keys: string[]; handlers: LoadHandlers; end(outcome: LoadOutcome): void }[] = [];
  let timers: { id: number; fn: () => void; ms: number }[] = [];
  let nextId = 0;
  const settled: ViewState[] = [];

  const deps: RadarDeps = {
    loader: {
      load: (wanted, handlers) => {
        deps.loader.cancel();
        return new Promise((resolve) => loads.push({ keys: [...wanted], handlers, end: resolve }));
      },
      cancel: () => loads[loads.length - 1]?.end('cancelled'),
    },
    findRecentScans: deferred(recent),
    listScans: deferred(days),
    listSites: deferred(sites),
    listSitesOn: deferred(daySites),
    now: () => NOW,
    setTimeout: (fn, ms) => {
      timers.push({ id: ++nextId, fn, ms });
      return nextId;
    },
    clearTimeout: (handle) => void (timers = timers.filter((t) => t.id !== handle)),
    viewSettled: (view) => void settled.push({ ...view }),
  };

  return {
    deps, recent, days, sites, daySites, loads, settled,
    get timers() {
      return timers;
    },
    /** Run the timers waiting with this delay. */
    tick(ms: number) {
      const due = timers.filter((t) => t.ms === ms);
      timers = timers.filter((t) => t.ms !== ms);
      for (const t of due) t.fn();
    },
    /** Deliver every scan of the latest load and finish it. */
    deliver() {
      const load = loads[loads.length - 1]!;
      for (const k of load.keys) load.handlers.scan(scan(k));
      load.end('done');
    },
  };
}
