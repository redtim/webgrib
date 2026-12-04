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
  navd88: number;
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

/** Inverse-distance weighting over all stations; lon scaled by cos(lat). */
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
      let sw = 0, sn = 0, sh = 0;
      let exact: DatumStation | null = null;
      for (const s of stations) {
        const dx = (lon - s.lon) * cosLat;
        const dy = lat - s.lat;
        const d = Math.hypot(dx, dy);
        if (d < EXACT_EPS) { exact = s; break; }
        const w = 1 / Math.pow(d, power);
        sw += w; sn += w * s.navd88; sh += w * s.mhhw;
      }
      const o = (j * nx + i) * 2;
      if (exact) {
        data[o] = exact.navd88; data[o + 1] = exact.mhhw;
      } else if (sw > 0) {
        data[o] = sn / sw; data[o + 1] = sh / sw;
      } else {
        data[o] = NaN; data[o + 1] = NaN;
      }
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
