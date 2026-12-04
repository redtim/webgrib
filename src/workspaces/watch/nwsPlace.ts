/**
 * Name a point from the NWS points endpoint (nearest city/state), used when
 * the user saves "this map center". US only; elsewhere the call fails and the
 * caller keeps a coordinate name. Same URL as nws.ts's point lookup, so the
 * answer is shared through the http cache.
 */

import { getJson } from '../../data/http.js';

interface PointsResponse {
  properties?: { relativeLocation?: { properties?: { city?: string; state?: string } } };
}

export async function nearestTown(lat: number, lon: number, signal?: AbortSignal): Promise<string | null> {
  const { data } = await getJson<PointsResponse>(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`, {
    source: 'NWS points',
    signal,
    ttlMs: 24 * 3600_000,
    headers: { Accept: 'application/geo+json' },
  });
  const rel = data.properties?.relativeLocation?.properties;
  return rel?.city ? `Near ${rel.city}${rel.state ? `, ${rel.state}` : ''}` : null;
}
