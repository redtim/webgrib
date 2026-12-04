/**
 * NOAA CO-OPS (tidesandcurrents.noaa.gov) data API: tide and tidal current
 * predictions and observed water levels. One small JSON answer per station.
 */

import { getJson, withQuery, type FetchMeta } from './http.js';

const API = 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter';

function ymd(t: number): string {
  const d = new Date(t);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** CO-OPS answers times as "YYYY-MM-DD HH:MM" in the requested zone (GMT here). */
export function parseCoopsTime(s: string): number {
  return Date.parse(`${s.replace(' ', 'T')}:00Z`);
}

export interface TideEvent {
  time: number;
  /** ft above MLLW */
  height: number;
  type: 'H' | 'L';
}

export interface TidePoint {
  time: number;
  height: number;
}

interface Common {
  station: string;
  begin?: number;
  hours?: number;
  signal?: AbortSignal;
}

function base(q: Common) {
  return {
    station: q.station,
    begin_date: ymd(q.begin ?? Date.now() - 12 * 3600_000),
    range: q.hours ?? 72,
    units: 'english',
    time_zone: 'gmt',
    format: 'json',
    application: 'spyglass',
  };
}

/** High and low tide times. */
export async function tideHiLo(q: Common): Promise<{ events: TideEvent[]; meta: FetchMeta }> {
  const url = withQuery(API, { ...base(q), product: 'predictions', datum: 'MLLW', interval: 'hilo' });
  const { data, meta } = await getJson<{ predictions?: Array<{ t: string; v: string; type: 'H' | 'L' }>; error?: { message: string } }>(url, {
    source: 'NOAA CO-OPS tides',
    signal: q.signal,
    ttlMs: 6 * 3600_000,
  });
  if (!data.predictions) throw new Error(data.error?.message ?? 'No tide predictions');
  return { events: data.predictions.map((p) => ({ time: parseCoopsTime(p.t), height: Number(p.v), type: p.type })), meta };
}

/** Tide height curve, every `interval` minutes (6, 30 or 60). */
export async function tideCurve(q: Common & { interval?: 6 | 30 | 60 }): Promise<{ points: TidePoint[]; meta: FetchMeta }> {
  const url = withQuery(API, { ...base(q), product: 'predictions', datum: 'MLLW', interval: q.interval === 6 ? undefined : (q.interval ?? 30) === 60 ? 'h' : '30' });
  const { data, meta } = await getJson<{ predictions?: Array<{ t: string; v: string }>; error?: { message: string } }>(url, {
    source: 'NOAA CO-OPS tides',
    signal: q.signal,
    ttlMs: 6 * 3600_000,
  });
  if (!data.predictions) throw new Error(data.error?.message ?? 'No tide predictions');
  return { points: data.predictions.map((p) => ({ time: parseCoopsTime(p.t), height: Number(p.v) })), meta };
}

/** Observed water level (ft MLLW), 6-minute, last `hours` hours. */
export async function observedWaterLevel(q: Common): Promise<{ points: TidePoint[]; meta: FetchMeta }> {
  const url = withQuery(API, {
    ...base(q),
    begin_date: undefined,
    range: q.hours ?? 24,
    product: 'water_level',
    datum: 'MLLW',
  });
  const { data, meta } = await getJson<{ data?: Array<{ t: string; v: string }>; error?: { message: string } }>(url, {
    source: 'NOAA CO-OPS water level',
    signal: q.signal,
    ttlMs: 6 * 60_000,
  });
  if (!data.data) throw new Error(data.error?.message ?? 'No observations');
  return { points: data.data.filter((p) => p.v !== '').map((p) => ({ time: parseCoopsTime(p.t), height: Number(p.v) })), meta };
}

export interface CurrentEvent {
  time: number;
  type: 'flood' | 'ebb' | 'slack';
  /** kt, positive flood, negative ebb */
  speed: number;
  /** null where CO-OPS publishes no axis (e.g. Raccoon Strait). */
  floodDir: number | null;
  ebbDir: number | null;
}

export interface CurrentPoint {
  time: number;
  /** kt along the major axis, positive flood */
  speed: number;
}

interface CurrentsResponse {
  current_predictions?: {
    cp: Array<{ Type?: string; Time: string; Velocity_Major: number; meanFloodDir: number | null; meanEbbDir: number | null }>;
  };
  error?: { message: string };
}

/** Max flood, max ebb and slack times at a current station (e.g. "SFB1201", Golden Gate). */
export async function currentEvents(q: Common & { bin?: number }): Promise<{ events: CurrentEvent[]; meta: FetchMeta }> {
  const url = withQuery(API, { ...base(q), product: 'currents_predictions', interval: 'MAX_SLACK', bin: q.bin });
  const { data, meta } = await getJson<CurrentsResponse>(url, { source: 'NOAA CO-OPS currents', signal: q.signal, ttlMs: 6 * 3600_000 });
  const cp = data.current_predictions?.cp;
  if (!cp) throw new Error(data.error?.message ?? 'No current predictions');
  return {
    events: cp.map((c) => ({
      time: parseCoopsTime(c.Time),
      type: (c.Type ?? 'slack') as CurrentEvent['type'],
      speed: c.Velocity_Major,
      floodDir: c.meanFloodDir,
      ebbDir: c.meanEbbDir,
    })),
    meta,
  };
}

/** Current speed curve every 30 minutes. */
export async function currentCurve(q: Common & { bin?: number }): Promise<{ points: CurrentPoint[]; floodDir: number | null; ebbDir: number | null; meta: FetchMeta }> {
  const url = withQuery(API, { ...base(q), product: 'currents_predictions', interval: '30', bin: q.bin });
  const { data, meta } = await getJson<CurrentsResponse>(url, { source: 'NOAA CO-OPS currents', signal: q.signal, ttlMs: 6 * 3600_000 });
  const cp = data.current_predictions?.cp;
  if (!cp || cp.length === 0) throw new Error(data.error?.message ?? 'No current predictions');
  return {
    points: cp.map((c) => ({ time: parseCoopsTime(c.Time), speed: c.Velocity_Major })),
    floodDir: cp[0]!.meanFloodDir,
    ebbDir: cp[0]!.meanEbbDir,
    meta,
  };
}

/** Linear interpolation of a time curve at `t`, or null outside it. */
export function interpolate(points: Array<{ time: number }>, key: string, t: number): number | null {
  if (points.length === 0) return null;
  const v = (p: { time: number }) => (p as unknown as Record<string, number>)[key]!;
  if (t <= points[0]!.time) return t === points[0]!.time ? v(points[0]!) : null;
  for (let i = 1; i < points.length; i++) {
    const b = points[i]!;
    if (t <= b.time) {
      const a = points[i - 1]!;
      const f = (t - a.time) / (b.time - a.time);
      return v(a) + f * (v(b) - v(a));
    }
  }
  return null;
}
