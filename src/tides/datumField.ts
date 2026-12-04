/**
 * SF Bay vertical datum field: NAVD88 and MHHW heights above MLLW (m),
 * interpolated from CO-OPS stations onto a regular lat/lon grid.
 */

import type { LatLonBounds } from '../renderer/projections/latlon.js';

/** Values in metres relative to MLLW. */
export interface DatumStation {
  id: string;
  name: string;
  lat: number;
  lon: number;
  /** null where the station publishes MHHW but not NAVD88. */
  navd88: number | null;
  mhhw: number;
}

/**
 * Grid nodes sit on the bounds edges (node i at lonMin + i/(nx-1) * span);
 * row 0 is latMin. `data` is RG interleaved: [navd88, mhhw] per node.
 */
export interface DatumGrid {
  data: Float32Array;
  nx: number;
  ny: number;
  bounds: LatLonBounds;
}

const EXACT_EPS = 1e-9;
const NEAREST_K = 4;

/**
 * Inverse-distance weighting over the k nearest stations that have a value
 * (lon scaled by cos(lat)). An exact hit returns that station's value.
 */
function idw(
  stations: DatumStation[],
  value: (s: DatumStation) => number | null,
  lon: number,
  lat: number,
  cosLat: number,
  power: number,
): number {
  const near: { d: number; v: number }[] = [];
  for (const s of stations) {
    const v = value(s);
    if (v == null) continue;
    const d = Math.hypot((lon - s.lon) * cosLat, lat - s.lat);
    if (d < EXACT_EPS) return v;
    near.push({ d, v });
  }
  if (near.length === 0) return NaN;
  near.sort((p, q) => p.d - q.d);
  let sw = 0, sv = 0;
  for (const n of near.slice(0, NEAREST_K)) {
    const w = 1 / Math.pow(n.d, power);
    sw += w; sv += w * n.v;
  }
  return sv / sw;
}

/**
 * IDW over the nearest 4 stations, separately for each datum (a station
 * with navd88 null contributes to mhhw only).
 */
export function interpolateDatums(
  stations: DatumStation[],
  bounds: LatLonBounds,
  nx: number,
  ny: number,
  power = 2,
): DatumGrid {
  const data = new Float32Array(nx * ny * 2);
  const lonSpan = bounds.lonMax - bounds.lonMin;
  const latSpan = bounds.latMax - bounds.latMin;
  for (let j = 0; j < ny; j++) {
    const lat = bounds.latMin + (j / (ny - 1)) * latSpan;
    const cosLat = Math.cos((lat * Math.PI) / 180);
    for (let i = 0; i < nx; i++) {
      const lon = bounds.lonMin + (i / (nx - 1)) * lonSpan;
      const o = (j * nx + i) * 2;
      data[o] = idw(stations, (s) => s.navd88, lon, lat, cosLat, power);
      data[o + 1] = idw(stations, (s) => s.mhhw, lon, lat, cosLat, power);
    }
  }
  return { data, nx, ny, bounds };
}

/** Bilinear sample; positions outside the bounds clamp to the edge. */
export function sampleDatumGrid(
  grid: DatumGrid,
  lon: number,
  lat: number,
): { navd88: number; mhhw: number } {
  const { nx, ny, bounds, data } = grid;
  const fx = ((lon - bounds.lonMin) / (bounds.lonMax - bounds.lonMin)) * (nx - 1);
  const fy = ((lat - bounds.latMin) / (bounds.latMax - bounds.latMin)) * (ny - 1);
  const x = Math.min(Math.max(fx, 0), nx - 1);
  const y = Math.min(Math.max(fy, 0), ny - 1);
  const i0 = Math.min(Math.floor(x), nx - 2);
  const j0 = Math.min(Math.floor(y), ny - 2);
  const tx = x - i0, ty = y - j0;
  const at = (i: number, j: number, c: number) => data[(j * nx + i) * 2 + c]!;
  const bil = (c: number) =>
    (at(i0, j0, c) * (1 - tx) + at(i0 + 1, j0, c) * tx) * (1 - ty) +
    (at(i0, j0 + 1, c) * (1 - tx) + at(i0 + 1, j0 + 1, c) * tx) * ty;
  return { navd88: bil(0), mhhw: bil(1) };
}

export async function loadSfBayDatums(url: string): Promise<DatumStation[]> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`datums ${res.status}: ${url}`);
  const json = (await res.json()) as { stations: DatumStation[] };
  return json.stations;
}
