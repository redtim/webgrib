/**
 * National Weather Service API (api.weather.gov): active alerts, the official
 * hourly forecast, and observations from nearby stations. CORS-enabled and
 * fast; browsers send their own User-Agent, which the API accepts.
 */

import { getJson, withQuery, type FetchMeta } from './http.js';

const API = 'https://api.weather.gov';
const GEO = { Accept: 'application/geo+json' };

export interface Alert {
  id: string;
  event: string;
  headline: string;
  severity: 'Extreme' | 'Severe' | 'Moderate' | 'Minor' | 'Unknown';
  urgency: string;
  certainty: string;
  onset: number | null;
  ends: number | null;
  description: string;
  instruction: string;
  areaDesc: string;
  senderName: string;
  geometry: GeoJSON.Geometry | null;
}

interface AlertFeature {
  id: string;
  geometry: GeoJSON.Geometry | null;
  properties: {
    event: string;
    headline: string | null;
    severity: Alert['severity'];
    urgency: string;
    certainty: string;
    onset: string | null;
    effective: string | null;
    ends: string | null;
    expires: string | null;
    description: string | null;
    instruction: string | null;
    areaDesc: string;
    senderName: string;
  };
}

const time = (s: string | null) => (s ? Date.parse(s) : null);

export function parseAlerts(features: AlertFeature[]): Alert[] {
  const rank = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3, Unknown: 4 } as const;
  return features
    .map((f) => ({
      id: f.id,
      event: f.properties.event,
      headline: f.properties.headline ?? f.properties.event,
      severity: f.properties.severity,
      urgency: f.properties.urgency,
      certainty: f.properties.certainty,
      onset: time(f.properties.onset ?? f.properties.effective),
      ends: time(f.properties.ends ?? f.properties.expires),
      description: f.properties.description ?? '',
      instruction: f.properties.instruction ?? '',
      areaDesc: f.properties.areaDesc,
      senderName: f.properties.senderName,
      geometry: f.geometry,
    }))
    .sort((a, b) => (rank[a.severity] ?? 4) - (rank[b.severity] ?? 4));
}

/** Active alerts covering a point. */
export async function alertsAt(lat: number, lon: number, signal?: AbortSignal): Promise<{ alerts: Alert[]; meta: FetchMeta }> {
  const url = withQuery(`${API}/alerts/active`, { point: `${lat.toFixed(4)},${lon.toFixed(4)}` });
  const { data, meta } = await getJson<{ features: AlertFeature[] }>(url, { source: 'NWS alerts', signal, ttlMs: 2 * 60_000, headers: GEO });
  return { alerts: parseAlerts(data.features), meta };
}

/** Active alerts in a state or marine area code (e.g. "CA", "PZ"). */
export async function alertsInArea(area: string, signal?: AbortSignal): Promise<{ alerts: Alert[]; meta: FetchMeta }> {
  const url = withQuery(`${API}/alerts/active`, { area });
  const { data, meta } = await getJson<{ features: AlertFeature[] }>(url, { source: 'NWS alerts', signal, ttlMs: 2 * 60_000, headers: GEO });
  return { alerts: parseAlerts(data.features), meta };
}

export interface PointMeta {
  properties: {
    forecast: string;
    forecastHourly: string;
    observationStations: string;
    forecastOffice: string;
    gridId: string;
    relativeLocation?: { properties: { city: string; state: string } };
  };
}

/** NWS metadata for a point (office, forecast URLs, stations, nearby town). Cached a day. */
export async function pointMeta(lat: number, lon: number, signal?: AbortSignal) {
  return getJson<PointMeta>(`${API}/points/${lat.toFixed(4)},${lon.toFixed(4)}`, {
    source: 'NWS points',
    signal,
    ttlMs: 24 * 3600_000,
    headers: GEO,
  });
}

export interface ForecastPeriod {
  name: string;
  start: number;
  end: number;
  isDaytime: boolean;
  temperature: number;
  windSpeed: string;
  windDirection: string;
  shortForecast: string;
  detailedForecast: string;
  pop: number | null;
}

interface PeriodsResponse {
  properties: {
    updated: string;
    periods: Array<{
      name: string;
      startTime: string;
      endTime: string;
      isDaytime: boolean;
      temperature: number;
      windSpeed: string;
      windDirection: string;
      shortForecast: string;
      detailedForecast: string;
      probabilityOfPrecipitation?: { value: number | null };
    }>;
  };
}

/** The official forecast text periods (day/night) for a point. */
export async function officialForecast(lat: number, lon: number, signal?: AbortSignal): Promise<{ periods: ForecastPeriod[]; updated: number; office: string; meta: FetchMeta }> {
  const p = await pointMeta(lat, lon, signal);
  const { data, meta } = await getJson<PeriodsResponse>(p.data.properties.forecast, { source: 'NWS forecast', signal, headers: GEO });
  return {
    periods: data.properties.periods.map((x) => ({
      name: x.name,
      start: Date.parse(x.startTime),
      end: Date.parse(x.endTime),
      isDaytime: x.isDaytime,
      temperature: x.temperature,
      windSpeed: x.windSpeed,
      windDirection: x.windDirection,
      shortForecast: x.shortForecast,
      detailedForecast: x.detailedForecast,
      pop: x.probabilityOfPrecipitation?.value ?? null,
    })),
    updated: Date.parse(data.properties.updated),
    office: p.data.properties.gridId,
    meta,
  };
}

export interface Observation {
  station: string;
  stationName: string;
  time: number;
  /** knots */
  windSpeed: number | null;
  windGust: number | null;
  windDir: number | null;
  /** °F */
  temperature: number | null;
  text: string;
}

interface ObsResponse {
  properties: {
    station: string;
    timestamp: string;
    textDescription: string;
    temperature: { value: number | null };
    windSpeed: { value: number | null; unitCode: string };
    windGust: { value: number | null; unitCode: string };
    windDirection: { value: number | null };
  };
}

const KMH_TO_KT = 1 / 1.852;
const cToF = (c: number | null) => (c == null ? null : c * 1.8 + 32);
const toKt = (v: { value: number | null; unitCode: string }) =>
  v.value == null ? null : v.unitCode.endsWith('m_s-1') ? v.value * 1.943844 : v.value * KMH_TO_KT;

/** Latest observation at a station by ICAO id, e.g. "KSFO". */
export async function latestObservation(station: string, signal?: AbortSignal): Promise<Observation> {
  const { data } = await getJson<ObsResponse>(`${API}/stations/${station}/observations/latest`, {
    source: 'NWS observations',
    signal,
    ttlMs: 5 * 60_000,
    headers: GEO,
  });
  const p = data.properties;
  return {
    station,
    stationName: station,
    time: Date.parse(p.timestamp),
    windSpeed: toKt(p.windSpeed),
    windGust: toKt(p.windGust),
    windDir: p.windDirection.value,
    temperature: cToF(p.temperature.value),
    text: p.textDescription,
  };
}

/** Recent observations at a station (newest first), last `hours` hours. */
export async function recentObservations(station: string, hours = 12, signal?: AbortSignal): Promise<Observation[]> {
  // Rounded to the minute so repeat requests share the cache.
  const start = new Date(Math.floor((Date.now() - hours * 3600_000) / 60_000) * 60_000).toISOString().replace('.000Z', 'Z');
  const url = withQuery(`${API}/stations/${station}/observations`, { start });
  const { data } = await getJson<{ features: ObsResponse[] }>(url, { source: 'NWS observations', signal, ttlMs: 5 * 60_000, headers: GEO });
  return data.features.map(({ properties: p }) => ({
    station,
    stationName: station,
    time: Date.parse(p.timestamp),
    windSpeed: toKt(p.windSpeed),
    windGust: toKt(p.windGust),
    windDir: p.windDirection.value,
    temperature: cToF(p.temperature.value),
    text: p.textDescription,
  }));
}
