/**
 * Lab-only data clients: the nearest NWS observing station to a point,
 * pressure-level soundings from Open-Meteo (°C, for the Skew-T) and model
 * run times from Open-Meteo's model metadata.
 */

import { getJson, withQuery, type FetchMeta } from '../../data/http.js';
import { load, save } from '../../app/store.js';
import { SKEW_LEVELS } from './rules.js';

const NWS = 'https://api.weather.gov';
const GEO = { Accept: 'application/geo+json' };

export interface StationInfo {
  id: string;
  name: string;
  lat: number;
  lon: number;
  /** "Oakland, CA" from the NWS point, when known. */
  city?: string;
}

const stationKey = (lat: number, lon: number) => `${lat.toFixed(2)},${lon.toFixed(2)}`;

/**
 * The first station NWS lists for the point's forecast grid (its list is
 * ordered by distance). Cached in localStorage per ~1 km cell.
 */
export async function nearestStation(lat: number, lon: number, signal?: AbortSignal): Promise<{ station: StationInfo; metas: FetchMeta[] }> {
  const cache = load<Record<string, StationInfo>>('lab:stations', {});
  const key = stationKey(lat, lon);
  if (cache[key]) return { station: cache[key]!, metas: [] };
  const pt = await getJson<{ properties: { observationStations: string; relativeLocation?: { properties: { city: string; state: string } } } }>(
    `${NWS}/points/${lat.toFixed(4)},${lon.toFixed(4)}`,
    { source: 'NWS points', signal, ttlMs: 24 * 3600_000, headers: GEO },
  );
  const st = await getJson<{ features: Array<{ geometry: { coordinates: [number, number] }; properties: { stationIdentifier: string; name: string } }> }>(
    withQuery(pt.data.properties.observationStations, { limit: 5 }),
    { source: 'NWS stations', signal, ttlMs: 24 * 3600_000, headers: GEO },
  );
  const f = st.data.features[0];
  if (!f) throw new Error('No NWS station near this point');
  const rel = pt.data.properties.relativeLocation?.properties;
  const station: StationInfo = {
    id: f.properties.stationIdentifier,
    name: f.properties.name,
    lon: f.geometry.coordinates[0],
    lat: f.geometry.coordinates[1],
    city: rel ? `${rel.city}, ${rel.state}` : undefined,
  };
  const keys = Object.keys(cache);
  if (keys.length > 40) delete cache[keys[0]!];
  cache[key] = station;
  save('lab:stations', cache);
  return { station, metas: [pt.meta, st.meta] };
}

export const SOUNDING_MODELS = ['gfs_hrrr', 'gfs_global'] as const;
export type SoundingModel = (typeof SOUNDING_MODELS)[number];

export interface Soundings {
  times: number[];
  /** model → variable (e.g. temperature_850hPa) → values. */
  models: Record<SoundingModel, Record<string, (number | null)[]>>;
  meta: FetchMeta;
}

/** Temperature, dew point and wind on pressure levels plus surface pressure, HRRR and GFS, °C and kt. */
export async function soundings(lat: number, lon: number, signal?: AbortSignal): Promise<Soundings> {
  const vars: string[] = ['surface_pressure'];
  for (const p of SKEW_LEVELS) vars.push(`temperature_${p}hPa`, `dew_point_${p}hPa`, `wind_speed_${p}hPa`, `wind_direction_${p}hPa`);
  const url = withQuery('https://api.open-meteo.com/v1/forecast', {
    latitude: lat.toFixed(4),
    longitude: lon.toFixed(4),
    hourly: vars.join(','),
    past_days: 2,
    forecast_days: 7,
    wind_speed_unit: 'kn',
    timeformat: 'unixtime',
    timezone: 'GMT',
    models: SOUNDING_MODELS.join(','),
  });
  const { data, meta } = await getJson<{ hourly?: Record<string, (number | null)[]> & { time: number[] } }>(url, {
    source: 'Open-Meteo pressure levels',
    signal,
  });
  const hourly = data.hourly ?? ({ time: [] } as unknown as Record<string, (number | null)[]> & { time: number[] });
  const models = { gfs_hrrr: {}, gfs_global: {} } as Soundings['models'];
  for (const [k, v] of Object.entries(hourly)) {
    if (k === 'time') continue;
    const m = SOUNDING_MODELS.find((id) => k.endsWith(`_${id}`));
    if (m) models[m][k.slice(0, -(m.length + 1))] = v as (number | null)[];
  }
  return { times: hourly.time.map((t) => t * 1000), models, meta };
}

export interface RunInfo {
  /** Epoch ms of the newest run's initialisation. */
  init: number;
  /** When that run became available at Open-Meteo. */
  available: number;
  meta: FetchMeta;
}

/** Latest run of a model as published by Open-Meteo (e.g. `ncep_hrrr_conus`). */
export async function latestRun(metaId: string, signal?: AbortSignal): Promise<RunInfo> {
  const { data, meta } = await getJson<{ last_run_initialisation_time: number; last_run_availability_time: number }>(
    `https://api.open-meteo.com/data/${metaId}/static/meta.json`,
    { source: `Open-Meteo run (${metaId})`, signal, ttlMs: 10 * 60_000 },
  );
  return { init: data.last_run_initialisation_time * 1000, available: data.last_run_availability_time * 1000, meta };
}
