/**
 * Data for the Trail workspace: route forecasts, US AQI from the Open-Meteo
 * air-quality API (CAMS), and the area series that feed the wetness model.
 * All Open-Meteo, CORS *, one request per source for every point at once.
 */

import { getJson, withQuery, type FetchMeta } from '../../data/http.js';
import { forecastMulti, indexAt, type ForecastResult } from '../../data/openMeteo.js';
import { KT_TO_MPH, type Conditions, type SunTimes } from './rules.js';
import type { Waypoint, TrailArea } from './routes.js';
import { startOfDay } from '../../app/format.js';

const AIR = 'https://air-quality-api.open-meteo.com/v1/air-quality';
const FT_TO_M = 0.3048;

export const ROUTE_HOURLY = [
  'temperature_2m', 'precipitation_probability', 'precipitation', 'wind_gusts_10m', 'wind_speed_10m',
  'cape', 'weather_code', 'uv_index', 'is_day',
];
export const AREA_HOURLY = ['precipitation', 'temperature_2m', 'wind_speed_10m', 'shortwave_radiation', 'et0_fao_evapotranspiration'];

/**
 * Hourly forecast at each waypoint, downscaled to the waypoint's elevation.
 * forecastDays is 4 (not 3) because the series is in UTC days: 4 makes sure
 * the third local day is covered to its last afternoon start plus ride time.
 */
export function routeForecast(points: Waypoint[], signal: AbortSignal): Promise<ForecastResult[]> {
  return forecastMulti({
    points: points.map((p) => ({ lat: p.lat, lon: p.lon, elevation: p.elevFt * FT_TO_M })),
    hourly: ROUTE_HOURLY,
    daily: ['sunrise', 'sunset'],
    pastDays: 3,
    forecastDays: 4,
    signal,
  });
}

export function areaForecast(areas: TrailArea[], signal: AbortSignal): Promise<ForecastResult[]> {
  return forecastMulti({ points: areas, hourly: AREA_HOURLY, pastDays: 3, forecastDays: 3, signal });
}

export interface AqSeries {
  times: number[];
  aqi: (number | null)[];
}

interface AqRaw {
  hourly?: { time: number[]; us_aqi: (number | null)[] };
}

/** Hourly US AQI (CAMS global/Europe blend served by Open-Meteo) for several points in one request. */
export async function airQuality(points: Array<{ lat: number; lon: number }>, signal: AbortSignal): Promise<{ series: AqSeries[]; meta: FetchMeta }> {
  const url = withQuery(AIR, {
    latitude: points.map((p) => p.lat.toFixed(4)).join(','),
    longitude: points.map((p) => p.lon.toFixed(4)).join(','),
    hourly: 'us_aqi',
    past_days: 1,
    forecast_days: 4,
    timeformat: 'unixtime',
    timezone: 'GMT',
  });
  const { data, meta } = await getJson<AqRaw | AqRaw[]>(url, { source: 'Open-Meteo air quality', signal });
  const list = Array.isArray(data) ? data : [data];
  return {
    series: list.map((d) => ({ times: (d.hourly?.time ?? []).map((t) => t * 1000), aqi: d.hourly?.us_aqi ?? [] })),
    meta,
  };
}

function at(times: number[], vals: (number | null)[] | undefined, t: number): number | null {
  if (!vals || !times.length) return null;
  if (t < times[0]! - 3600_000 || t > times[times.length - 1]! + 3600_000) return null;
  const i = indexAt(times, t);
  return i < 0 ? null : (vals[i] ?? null);
}

/** Conditions at waypoint `pi` and time t, in mph/°F/in. */
export function makeSampler(fc: ForecastResult[], aq: AqSeries[] | null) {
  return (pi: number, t: number): Conditions | null => {
    const s = fc[pi]?.hourly;
    if (!s) return null;
    const v = (k: string) => at(s.times, s.values[k], t);
    const tempF = v('temperature_2m');
    if (tempF == null) return null;
    const gust = v('wind_gusts_10m');
    const wind = v('wind_speed_10m');
    const a = aq?.[pi];
    return {
      pop: v('precipitation_probability'),
      precip: v('precipitation'),
      gustMph: gust == null ? null : gust * KT_TO_MPH,
      windMph: wind == null ? null : wind * KT_TO_MPH,
      cape: v('cape'),
      tempF,
      aqi: a ? at(a.times, a.aqi, t) : null,
    };
  };
}

/** Sunrise/sunset for the local day containing t, from the (UTC-day) daily block. */
export function makeSunFor(fc: ForecastResult | undefined) {
  const rises = (fc?.daily.values.sunrise ?? []).filter((v): v is number => v != null).map((v) => v * 1000);
  const sets = (fc?.daily.values.sunset ?? []).filter((v): v is number => v != null).map((v) => v * 1000);
  return (t: number): SunTimes | null => {
    const d0 = startOfDay(t);
    const d1 = d0 + 86400_000;
    const rise = rises.find((x) => x >= d0 && x < d1);
    const set = sets.find((x) => x >= d0 && x < d1);
    return rise != null && set != null ? { rise, set } : null;
  };
}
