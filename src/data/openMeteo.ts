/**
 * Point time series from Open-Meteo (https://open-meteo.com).
 *
 * Open-Meteo extracts single points from the same NOAA and ECMWF model runs
 * this app decodes on the map (HRRR, NBM, GFS, GEFS, ECMWF IFS, ...) and
 * answers a whole multi-day series for one location in one small JSON
 * request, typically in well under a second. That is what makes the
 * workspaces' timelines fast: decoding one GRIB message per forecast hour to
 * read a single pixel would mean dozens of range requests per point and
 * would lean hard on NOAA's servers.
 *
 * Units requested: knots, °F, inches (precipitation and snowfall), feet for
 * marine lengths. Times are Unix seconds, converted here to epoch ms.
 */

import { getJson, withQuery, type FetchMeta } from './http.js';

export interface Series {
  /** Epoch ms, one per step. */
  times: number[];
  /** Variable name → values aligned to `times`; missing values are null. */
  values: Record<string, (number | null)[]>;
  units: Record<string, string>;
  /** Model grid cell elevation, m. */
  elevation?: number;
  meta: FetchMeta;
}

export interface MultiModelSeries {
  times: number[];
  /** model → variable → values. */
  models: Record<string, Record<string, (number | null)[]>>;
  units: Record<string, string>;
  elevation?: number;
  meta: FetchMeta;
}

export interface PointQuery {
  lat: number;
  lon: number;
  hourly?: string[];
  daily?: string[];
  current?: string[];
  pastDays?: number;
  forecastDays?: number;
  /** Override the grid cell elevation (m), e.g. a summit rather than a valley cell. */
  elevation?: number;
  signal?: AbortSignal;
}

const FORECAST = 'https://api.open-meteo.com/v1/forecast';
const MARINE = 'https://marine-api.open-meteo.com/v1/marine';
const ENSEMBLE = 'https://ensemble-api.open-meteo.com/v1/ensemble';
const FLOOD = 'https://flood-api.open-meteo.com/v1/flood';
const GEOCODE = 'https://geocoding-api.open-meteo.com/v1/search';

/** Models worth comparing over the US, by Open-Meteo id. */
export const MODELS = {
  gfs_hrrr: 'HRRR 3 km',
  ncep_nbm_conus: 'NBM 2.5 km',
  /** Over the US the first 48 h of gfs_seamless are HRRR; use gfs_global for plain GFS. */
  gfs_seamless: 'GFS seamless',
  gfs_global: 'GFS 0.25°',
  ecmwf_ifs025: 'ECMWF IFS',
  icon_seamless: 'DWD ICON',
  gem_seamless: 'GEM (Canada)',
} as const;
export type ModelId = keyof typeof MODELS;

interface RawResponse {
  elevation?: number;
  hourly?: Record<string, (number | null)[]> & { time: number[] };
  hourly_units?: Record<string, string>;
  daily?: Record<string, (number | null)[]> & { time: number[] };
  daily_units?: Record<string, string>;
  current?: Record<string, number | null> & { time: number };
  current_units?: Record<string, string>;
}

const coord = (v: number) => v.toFixed(4);

function common(q: PointQuery): Record<string, string | number | undefined> {
  return {
    latitude: coord(q.lat),
    longitude: coord(q.lon),
    hourly: q.hourly?.join(','),
    daily: q.daily?.join(','),
    current: q.current?.join(','),
    past_days: q.pastDays,
    // Days are counted in GMT; one extra keeps the last local afternoon in the US.
    forecast_days: q.forecastDays == null ? undefined : Math.min(16, q.forecastDays + 1),
    elevation: q.elevation,
    timeformat: 'unixtime',
    timezone: 'GMT',
  };
}

const IMPERIAL = { wind_speed_unit: 'kn', temperature_unit: 'fahrenheit', precipitation_unit: 'inch' };

function toSeries(block: (Record<string, (number | null)[]> & { time: number[] }) | undefined, units: Record<string, string> | undefined) {
  const times = (block?.time ?? []).map((t) => t * 1000);
  const values: Record<string, (number | null)[]> = {};
  for (const [k, v] of Object.entries(block ?? {})) if (k !== 'time') values[k] = v as (number | null)[];
  const u = { ...(units ?? {}) };
  delete u.time;
  return { times, values, units: u };
}

export interface ForecastResult {
  hourly: Series;
  daily: Series;
  current?: { time: number; values: Record<string, number | null> };
}

/** Best-blend forecast (or one model) at a point. */
export async function forecast(q: PointQuery & { model?: ModelId }): Promise<ForecastResult> {
  const url = withQuery(FORECAST, { ...common(q), ...IMPERIAL, models: q.model });
  const { data, meta } = await getJson<RawResponse>(url, { source: 'Open-Meteo forecast', signal: q.signal });
  const h = toSeries(data.hourly, data.hourly_units);
  const d = toSeries(data.daily, data.daily_units);
  return {
    hourly: { ...h, elevation: data.elevation, meta },
    daily: { ...d, elevation: data.elevation, meta },
    current: data.current ? { time: data.current.time * 1000, values: { ...data.current } } : undefined,
  };
}

export interface MultiPointQuery extends Omit<PointQuery, 'lat' | 'lon' | 'elevation'> {
  points: Array<{ lat: number; lon: number; /** m; omit to use the grid cell's */ elevation?: number }>;
  model?: ModelId | 'best_match';
}

/**
 * Many locations in ONE request (Open-Meteo accepts comma-separated
 * coordinates and answers an array). Results are in the order of `points`.
 * Use this for spot lists: six spots cost one ~100 ms request, not six.
 */
export async function forecastMulti(q: MultiPointQuery): Promise<ForecastResult[]> {
  const anyElev = q.points.some((p) => p.elevation != null);
  const url = withQuery(FORECAST, {
    ...common({ ...q, lat: 0, lon: 0 }),
    latitude: q.points.map((p) => coord(p.lat)).join(','),
    longitude: q.points.map((p) => coord(p.lon)).join(','),
    elevation: anyElev ? q.points.map((p) => (p.elevation == null ? 'nan' : p.elevation.toFixed(0))).join(',') : undefined,
    ...IMPERIAL,
    models: q.model,
  });
  const { data, meta } = await getJson<RawResponse | RawResponse[]>(url, { source: 'Open-Meteo forecast', signal: q.signal });
  const list = Array.isArray(data) ? data : [data];
  return list.map((d) => {
    const h = toSeries(d.hourly, d.hourly_units);
    const dd = toSeries(d.daily, d.daily_units);
    return {
      hourly: { ...h, elevation: d.elevation, meta },
      daily: { ...dd, elevation: d.elevation, meta },
      current: d.current ? { time: d.current.time * 1000, values: { ...d.current } } : undefined,
    };
  });
}

/** The same variables from several models at once, split per model. */
export async function compareModels(q: PointQuery & { models: ModelId[] }): Promise<MultiModelSeries> {
  const url = withQuery(FORECAST, { ...common(q), ...IMPERIAL, models: q.models.join(',') });
  const { data, meta } = await getJson<RawResponse>(url, { source: 'Open-Meteo multi-model', signal: q.signal });
  const { times, values, units } = toSeries(data.hourly, data.hourly_units);
  const models: MultiModelSeries['models'] = {};
  for (const m of q.models) models[m] = {};
  for (const [key, vals] of Object.entries(values)) {
    const m = q.models.find((id) => key.endsWith(`_${id}`));
    if (!m) continue;
    models[m]![key.slice(0, -(m.length + 1))] = vals;
  }
  const baseUnits: Record<string, string> = {};
  for (const [k, u] of Object.entries(units)) {
    const m = q.models.find((id) => k.endsWith(`_${id}`));
    baseUnits[m ? k.slice(0, -(m.length + 1)) : k] = u;
  }
  return { times, models, units: baseUnits, elevation: data.elevation, meta };
}

/** Waves, swell and surface currents from the marine models (feet, seconds, degrees). */
export async function marine(q: PointQuery): Promise<Series> {
  const url = withQuery(MARINE, { ...common(q), length_unit: 'imperial' });
  const { data, meta } = await getJson<RawResponse>(url, { source: 'Open-Meteo marine', signal: q.signal });
  return { ...toSeries(data.hourly, data.hourly_units), meta };
}

export interface EnsembleSeries {
  times: number[];
  /** variable → member values per step (member 0 is the control). */
  members: Record<string, (number | null)[][]>;
  units: Record<string, string>;
  meta: FetchMeta;
}

/** Every member of an ensemble at a point, e.g. GEFS (`gfs025`) or ECMWF ENS (`ecmwf_ifs025`). */
export async function ensemble(q: PointQuery & { model: string }): Promise<EnsembleSeries> {
  const url = withQuery(ENSEMBLE, { ...common(q), ...IMPERIAL, models: q.model });
  const { data, meta } = await getJson<RawResponse>(url, { source: `Open-Meteo ensemble (${q.model})`, signal: q.signal });
  const { times, values, units } = toSeries(data.hourly, data.hourly_units);
  const members: EnsembleSeries['members'] = {};
  for (const v of q.hourly ?? []) {
    const keys = Object.keys(values).filter((k) => k === v || k.startsWith(`${v}_member`));
    keys.sort();
    members[v] = keys.map((k) => values[k]!);
  }
  return { times, members, units, meta };
}

/** GloFAS river discharge (m³/s), daily. */
export async function riverDischarge(q: PointQuery): Promise<Series> {
  const url = withQuery(FLOOD, {
    latitude: coord(q.lat),
    longitude: coord(q.lon),
    daily: (q.daily ?? ['river_discharge', 'river_discharge_max']).join(','),
    past_days: q.pastDays,
    forecast_days: q.forecastDays ?? 14,
    timeformat: 'unixtime',
  });
  const { data, meta } = await getJson<RawResponse>(url, { source: 'Open-Meteo flood (GloFAS)', signal: q.signal, ttlMs: 3 * 3600_000 });
  return { ...toSeries(data.daily, data.daily_units), meta };
}

export interface GeoResult {
  name: string;
  admin1?: string;
  country_code?: string;
  latitude: number;
  longitude: number;
  elevation?: number;
}

export async function geocode(name: string, signal?: AbortSignal): Promise<GeoResult[]> {
  const url = withQuery(GEOCODE, { name, count: 8, language: 'en', format: 'json' });
  const { data } = await getJson<{ results?: GeoResult[] }>(url, { source: 'Open-Meteo geocoding', signal, ttlMs: 24 * 3600_000 });
  return data.results ?? [];
}

/** Index of the step nearest `t` (epoch ms), or -1 for an empty series. */
export function indexAt(times: number[], t: number): number {
  if (times.length === 0) return -1;
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! < t) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(times[lo - 1]! - t) <= Math.abs(times[lo]! - t)) return lo - 1;
  return lo;
}

/** Value of `name` at time `t`, or null. */
export function valueAt(s: { times: number[]; values: Record<string, (number | null)[]> }, name: string, t: number): number | null {
  const i = indexAt(s.times, t);
  return i < 0 ? null : (s.values[name]?.[i] ?? null);
}
