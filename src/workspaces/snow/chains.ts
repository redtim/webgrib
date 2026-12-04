/**
 * Caltrans chain controls (CWWP2 feeds, one JSON per district, CORS *).
 * District 3 covers I-80, US-50 and SR-89 around Tahoe; district 10 covers
 * SR-88 (Kirkwood) and SR-4 (Bear Valley); district 9 covers Mammoth (SR-203).
 *
 * Parsing and summarising are pure so they can be tested without a network.
 */

import { getJson, type FetchMeta } from '../../data/http.js';

export type District = 3 | 9 | 10;

export interface ChainRoute {
  district: District;
  route: string;
  /** [minLon, minLat, maxLon, maxLat]: the stretch that matters for this resort. */
  bbox: [number, number, number, number];
}

export interface ChainStation {
  route: string;
  name: string;
  direction: string;
  lon: number;
  lat: number;
  /** "R-0", "R-1", "R-2", "R-3" or "ROAD CLOSED". */
  status: string;
  description: string;
  /** Caltrans local time of the status, as given ("2026-12-03 09:57"). */
  since: string;
  inService: boolean;
}

/** R-0 none … R-3 chains on all vehicles, 4 closed. */
export function statusRank(status: string): number {
  const s = status.trim().toUpperCase();
  if (s.includes('CLOSED')) return 4;
  const m = /^R-?(\d)/.exec(s);
  return m ? Math.min(3, Number(m[1])) : 0;
}

export function statusLabel(status: string): string {
  switch (statusRank(status)) {
    case 4: return 'Road closed';
    case 3: return 'R-3 chains on all vehicles';
    case 2: return 'R-2 chains (4WD with snow tires exempt)';
    case 1: return 'R-1 chains or snow tires';
    default: return 'No chain controls';
  }
}

interface RawCc {
  cc?: {
    inService?: string;
    location?: { route?: string; locationName?: string; direction?: string; longitude?: string; latitude?: string };
    statusData?: { status?: string; statusDescription?: string; statusTimestamp?: { statusDate?: string; statusTime?: string } };
  };
}

/** Clean names like "Jct. 395 _ _ _ _" → "Jct. 395". */
const cleanName = (s: string) => s.replace(/[\s_]+$/g, '').replace(/\s+/g, ' ').trim();

export function parseChains(json: unknown): ChainStation[] {
  const list = (json as { data?: RawCc[] })?.data;
  if (!Array.isArray(list)) return [];
  const out: ChainStation[] = [];
  for (const item of list) {
    const cc = item.cc;
    const loc = cc?.location;
    if (!cc || !loc) continue;
    const lon = Number(loc.longitude);
    const lat = Number(loc.latitude);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const ts = cc.statusData?.statusTimestamp;
    out.push({
      route: loc.route ?? '',
      name: cleanName(loc.locationName ?? ''),
      direction: loc.direction ?? '',
      lon,
      lat,
      status: cc.statusData?.status ?? '',
      description: cc.statusData?.statusDescription ?? '',
      since: [ts?.statusDate, ts?.statusTime?.slice(0, 5)].filter(Boolean).join(' '),
      inService: cc.inService !== 'false',
    });
  }
  return out;
}

export interface RouteSummary {
  route: string;
  /** Highest rank among the stations in the stretch. */
  rank: number;
  label: string;
  /** Stations with a control or closure, worst first, one per name. */
  controls: ChainStation[];
  /** Stations in the stretch (0 means the feed had nothing there). */
  stations: number;
}

export function summarizeRoute(stations: ChainStation[], r: ChainRoute): RouteSummary {
  const [x0, y0, x1, y1] = r.bbox;
  const inside = stations.filter((s) => s.inService && s.route === r.route && s.lon >= x0 && s.lon <= x1 && s.lat >= y0 && s.lat <= y1);
  const byName = new Map<string, ChainStation>();
  for (const s of inside) {
    if (statusRank(s.status) === 0) continue;
    const prev = byName.get(s.name);
    if (!prev || statusRank(s.status) > statusRank(prev.status)) byName.set(s.name, s);
  }
  const controls = [...byName.values()].sort((a, b) => statusRank(b.status) - statusRank(a.status));
  const rank = controls.length ? statusRank(controls[0]!.status) : 0;
  return { route: r.route, rank, label: statusLabel(rank === 0 ? 'R-0' : controls[0]!.status), controls, stations: inside.length };
}

const URLS: Record<District, string> = {
  3: 'https://cwwp2.dot.ca.gov/data/d3/cc/ccStatusD03.json',
  9: 'https://cwwp2.dot.ca.gov/data/d9/cc/ccStatusD09.json',
  10: 'https://cwwp2.dot.ca.gov/data/d10/cc/ccStatusD10.json',
};

export const chainUrl = (d: District) => URLS[d];

export async function chainControls(district: District, signal?: AbortSignal): Promise<{ stations: ChainStation[]; meta: FetchMeta }> {
  const { data, meta } = await getJson<unknown>(URLS[district], {
    source: `Caltrans chain controls D${district}`,
    signal,
    ttlMs: 5 * 60_000,
    timeoutMs: 8000,
  });
  return { stations: parseChains(data), meta };
}
