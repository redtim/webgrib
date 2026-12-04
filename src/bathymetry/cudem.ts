/**
 * CUDEM 1/9 arc-second tile index and mosaic planning.
 *
 * Pure math only: which tiles and overview level cover a view, and how to
 * paste a decoded tile window into an output mosaic. Fetching/decoding lives
 * in the DEM worker.
 */

import type { LatLonBounds } from '../renderer/projections/latlon.js';
import tileList from '../../scripts/cudem-tiles.json';

const BUCKET =
  'https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/dem/NCEI_ninth_Topobathy_2014_8483/CA';

export interface CudemTile {
  url: string;
  /** Nominal 0.25 degree square (the COG bbox extends ~0.5 px past it). */
  bounds: LatLonBounds;
}

/** Tile names encode the north edge (n37x75 = 37.75) and west edge (w122x25 = -122.25). */
function parseEdge(s: string): number {
  return parseFloat(s.slice(1).replace('x', '.'));
}

export const CUDEM_TILES: CudemTile[] = tileList.map(({ n, w, ver }) => {
  const latMax = parseEdge(n);
  const lonMin = -parseEdge(w);
  return {
    url: `${BUCKET}/ncei19_${n}_${w}_${ver}.tif`,
    bounds: { lonMin, lonMax: lonMin + 0.25, latMin: latMax - 0.25, latMax },
  };
});

/** Level-0 pixel size in degrees (~3 m). */
export const CUDEM_BASE_DEG = 0.25 / 8100;
/** Overview levels 0..4, each halving the resolution. */
export const CUDEM_LEVELS = 5;

const MAX_MOSAIC_PX = 4096;
const NODATA = -9999;

/** Coarsest overview whose pixel is no larger than one screen pixel; 0 if none. */
export function chooseOverview(degPerScreenPx: number): number {
  let best = 0;
  for (let i = 0; i < CUDEM_LEVELS; i++) {
    if (CUDEM_BASE_DEG * 2 ** i <= degPerScreenPx) best = i;
  }
  return best;
}

export interface DemRequest {
  id: number;
  bounds: LatLonBounds;
  degPerScreenPx: number;
}

const TILE_UNION: LatLonBounds = CUDEM_TILES.reduce<LatLonBounds>(
  (u, t) => ({
    lonMin: Math.min(u.lonMin, t.bounds.lonMin),
    lonMax: Math.max(u.lonMax, t.bounds.lonMax),
    latMin: Math.min(u.latMin, t.bounds.latMin),
    latMax: Math.max(u.latMax, t.bounds.latMax),
  }),
  { lonMin: Infinity, lonMax: -Infinity, latMin: Infinity, latMax: -Infinity },
);

function intersects(a: LatLonBounds, b: LatLonBounds): boolean {
  return a.lonMin < b.lonMax && a.lonMax > b.lonMin && a.latMin < b.latMax && a.latMax > b.latMin;
}

export function planMosaic(req: DemRequest): {
  level: number;
  bounds: LatLonBounds;
  nx: number;
  ny: number;
  tiles: CudemTile[];
} {
  const level = chooseOverview(req.degPerScreenPx);
  const bounds: LatLonBounds = {
    lonMin: Math.max(req.bounds.lonMin, TILE_UNION.lonMin),
    lonMax: Math.min(req.bounds.lonMax, TILE_UNION.lonMax),
    latMin: Math.max(req.bounds.latMin, TILE_UNION.latMin),
    latMax: Math.min(req.bounds.latMax, TILE_UNION.latMax),
  };
  if (bounds.lonMax <= bounds.lonMin || bounds.latMax <= bounds.latMin) {
    return { level, bounds, nx: 0, ny: 0, tiles: [] };
  }
  const tiles = CUDEM_TILES.filter((t) => intersects(t.bounds, bounds));
  let res = CUDEM_BASE_DEG * 2 ** level;
  let nx = Math.ceil((bounds.lonMax - bounds.lonMin) / res);
  let ny = Math.ceil((bounds.latMax - bounds.latMin) / res);
  while (nx > MAX_MOSAIC_PX || ny > MAX_MOSAIC_PX) {
    res *= 2;
    nx = Math.ceil((bounds.lonMax - bounds.lonMin) / res);
    ny = Math.ceil((bounds.latMax - bounds.latMin) / res);
  }
  return { level, bounds, nx, ny, tiles };
}

/**
 * Nearest-neighbour paste of a decoded source window into the output mosaic.
 * Only output pixels whose centre lies inside `clip` are written (pass the
 * tile's nominal square so overlapping tiles never double-write). Source
 * nodata (-9999) becomes NaN. Output row 0 is the southern edge; source row 0
 * is the northern edge.
 */
export function pasteWindow(
  out: Float32Array,
  outBounds: LatLonBounds,
  outNx: number,
  outNy: number,
  src: Float32Array,
  srcBounds: LatLonBounds,
  srcNx: number,
  srcNy: number,
  clip: LatLonBounds,
): void {
  const outDx = (outBounds.lonMax - outBounds.lonMin) / outNx;
  const outDy = (outBounds.latMax - outBounds.latMin) / outNy;
  const srcDx = (srcBounds.lonMax - srcBounds.lonMin) / srcNx;
  const srcDy = (srcBounds.latMax - srcBounds.latMin) / srcNy;

  const ix0 = Math.max(0, Math.ceil((clip.lonMin - outBounds.lonMin) / outDx - 0.5));
  const ix1 = Math.min(outNx - 1, Math.ceil((clip.lonMax - outBounds.lonMin) / outDx - 0.5) - 1);
  const iy0 = Math.max(0, Math.ceil((clip.latMin - outBounds.latMin) / outDy - 0.5));
  const iy1 = Math.min(outNy - 1, Math.ceil((clip.latMax - outBounds.latMin) / outDy - 0.5) - 1);

  for (let iy = iy0; iy <= iy1; iy++) {
    const lat = outBounds.latMin + (iy + 0.5) * outDy;
    const row = Math.floor((srcBounds.latMax - lat) / srcDy);
    if (row < 0 || row >= srcNy) continue;
    for (let ix = ix0; ix <= ix1; ix++) {
      const lon = outBounds.lonMin + (ix + 0.5) * outDx;
      const col = Math.floor((lon - srcBounds.lonMin) / srcDx);
      if (col < 0 || col >= srcNx) continue;
      const v = src[row * srcNx + col]!;
      out[iy * outNx + ix] = v === NODATA ? NaN : v;
    }
  }
}
