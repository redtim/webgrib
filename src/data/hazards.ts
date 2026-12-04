/**
 * Map-ready hazard and imagery sources: avalanche danger polygons from
 * avalanche.org and NEXRAD composite reflectivity tiles from the Iowa
 * Environmental Mesonet. Both are CORS-enabled and cached at the edge.
 */

import { getJson, type FetchMeta } from './http.js';

export interface AvalancheZone {
  name: string;
  center: string;
  state: string;
  /** 0 = no rating, 1 low … 5 extreme, -1 off season */
  danger: number;
  dangerLabel: string;
  travelAdvice: string;
  link: string;
  color: string;
  offSeason: boolean;
  warning?: string;
}

export const DANGER_LABELS = ['No rating', 'Low', 'Moderate', 'Considerable', 'High', 'Extreme'];

interface AvyFeature {
  type: 'Feature';
  id: number;
  geometry: GeoJSON.Geometry;
  properties: {
    name: string;
    center: string;
    state: string;
    danger: string;
    danger_level: number;
    travel_advice: string;
    link: string;
    color: string;
    off_season: boolean;
    warning?: { product?: string | null } | null;
  };
}

export async function avalancheZones(signal?: AbortSignal): Promise<{ geojson: GeoJSON.FeatureCollection; zones: AvalancheZone[]; meta: FetchMeta }> {
  const { data, meta } = await getJson<{ type: 'FeatureCollection'; features: AvyFeature[] }>(
    'https://api.avalanche.org/v2/public/products/map-layer',
    { source: 'avalanche.org', signal, ttlMs: 30 * 60_000, timeoutMs: 9000 },
  );
  const zones = data.features.map((f) => ({
    name: f.properties.name,
    center: f.properties.center,
    state: f.properties.state,
    danger: f.properties.off_season ? -1 : f.properties.danger_level,
    dangerLabel: f.properties.off_season ? 'Off season' : f.properties.danger || DANGER_LABELS[Math.max(0, f.properties.danger_level)] || 'No rating',
    travelAdvice: f.properties.travel_advice,
    link: f.properties.link,
    color: f.properties.color,
    offSeason: f.properties.off_season,
    warning: f.properties.warning?.product ?? undefined,
  }));
  return { geojson: data as unknown as GeoJSON.FeatureCollection, zones, meta };
}

/** Which zone contains a point (ray casting over Polygon / MultiPolygon). */
export function zoneAt(geojson: GeoJSON.FeatureCollection, lon: number, lat: number): number {
  const inRing = (ring: GeoJSON.Position[]) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i] as [number, number];
      const [xj, yj] = ring[j] as [number, number];
      if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const inPoly = (poly: GeoJSON.Position[][]) => inRing(poly[0]!) && !poly.slice(1).some(inRing);
  return geojson.features.findIndex((f) => {
    const g = f.geometry;
    if (!g) return false;
    if (g.type === 'Polygon') return inPoly(g.coordinates);
    if (g.type === 'MultiPolygon') return g.coordinates.some(inPoly);
    return false;
  });
}

/** IEM NEXRAD base reflectivity mosaic, latest or `minutesAgo` (0–55, multiples of 5). */
export function radarTileUrl(minutesAgo = 0): string {
  const layer = minutesAgo === 0 ? 'nexrad-n0q-900913' : `nexrad-n0q-900913-m${String(minutesAgo).padStart(2, '0')}m`;
  return `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/${layer}/{z}/{x}/{y}.png`;
}
