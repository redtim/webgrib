/**
 * One avalanche center's zone forecast from avalanche.org (CORS *): danger by
 * elevation band for today and tomorrow, the avalanche problems and the
 * bottom line. The map layer only carries the overall rating.
 */

import { getJson, withQuery, type FetchMeta } from '../../data/http.js';

export interface BandDanger {
  /** "current" or "tomorrow" as the center labels it. */
  day: string;
  upper: number;
  middle: number;
  lower: number;
}

export interface ZoneForecast {
  danger: BandDanger[];
  problems: string[];
  /** Bottom line as HTML from the center (render as text only). */
  bottomLineHtml: string;
  published: number | null;
  expires: number | null;
}

/** North American danger scale colours, 0 = no rating. */
export const DANGER_COLORS = ['#6B7280', '#50B848', '#FFF200', '#F7941E', '#ED1C24', '#231F20'];
export const BAND_LABELS = { upper: 'Above treeline', middle: 'Near treeline', lower: 'Below treeline' } as const;

const lvl = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(5, Math.round(n))) : 0;
};
const time = (v: unknown) => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};

export function parseZoneForecast(json: unknown): ZoneForecast {
  const d = (json ?? {}) as {
    danger?: Array<{ upper?: unknown; middle?: unknown; lower?: unknown; valid_day?: string }>;
    forecast_avalanche_problems?: Array<{ name?: string; rank?: number }>;
    bottom_line?: string | null;
    published_time?: string;
    expires_time?: string;
  };
  const danger = (Array.isArray(d.danger) ? d.danger : []).map((x) => ({
    day: x.valid_day ?? '',
    upper: lvl(x.upper),
    middle: lvl(x.middle),
    lower: lvl(x.lower),
  }));
  const problems = (Array.isArray(d.forecast_avalanche_problems) ? d.forecast_avalanche_problems : [])
    .slice()
    .sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99))
    .map((p) => p.name ?? '')
    .filter(Boolean);
  return { danger, problems, bottomLineHtml: d.bottom_line ?? '', published: time(d.published_time), expires: time(d.expires_time) };
}

export function zoneForecastUrl(centerId: string, zoneId: string | number): string {
  return withQuery('https://api.avalanche.org/v2/public/product', { type: 'forecast', center_id: centerId, zone_id: String(zoneId) });
}

export async function zoneForecast(centerId: string, zoneId: string | number, signal?: AbortSignal): Promise<{ forecast: ZoneForecast; meta: FetchMeta }> {
  const { data, meta } = await getJson<unknown>(zoneForecastUrl(centerId, zoneId), { source: `avalanche.org ${centerId} forecast`, signal, ttlMs: 30 * 60_000 });
  return { forecast: parseZoneForecast(data), meta };
}
