/**
 * DEM worker. Receives a DemRequest, range-reads the needed CUDEM COG windows
 * with geotiff.js, pastes them into one Float32 mosaic (m NAVD88, NaN = none)
 * and posts it back with the buffer transferred.
 *
 * Reply: DemMosaic, or { id, error } when tiles were planned and all failed.
 */

import { fromUrl, type GeoTIFF } from 'geotiff';
import type { LatLonBounds } from '../renderer/projections/latlon.js';
import { pasteWindow, planMosaic, type CudemTile, type DemRequest } from './cudem.js';

export interface DemMosaic {
  id: number;
  values: Float32Array;
  nx: number;
  ny: number;
  bounds: LatLonBounds;
  level: number;
}

export interface DemError {
  id: number;
  error: string;
}

const tiffs = new Map<string, Promise<GeoTIFF>>();

function openTile(url: string): Promise<GeoTIFF> {
  let p = tiffs.get(url);
  if (!p) {
    p = fromUrl(url);
    // Don't cache failures: allow a retry on the next request.
    p.catch(() => tiffs.delete(url));
    tiffs.set(url, p);
  }
  return p;
}

/** Read the part of one tile that overlaps `want`, at overview `level`, and paste it into `out`. */
async function readTile(
  tile: CudemTile,
  level: number,
  want: LatLonBounds,
  out: Float32Array,
  outBounds: LatLonBounds,
  outNx: number,
  outNy: number,
  open: (url: string) => Promise<GeoTIFF>,
): Promise<void> {
  const tiff = await open(tile.url);
  // Overviews typically lack geo-referencing: take the bbox from image 0.
  const [west, south, east, north] = (await tiff.getImage(0)).getBoundingBox() as number[];
  const img = await tiff.getImage(level);
  const w = img.getWidth();
  const h = img.getHeight();
  const dx = (east! - west!) / w;
  const dy = (north! - south!) / h;

  // Only the overlap of the wanted area and the nominal tile square.
  const lonMin = Math.max(want.lonMin, tile.bounds.lonMin);
  const lonMax = Math.min(want.lonMax, tile.bounds.lonMax);
  const latMin = Math.max(want.latMin, tile.bounds.latMin);
  const latMax = Math.min(want.latMax, tile.bounds.latMax);
  const col0 = Math.max(0, Math.floor((lonMin - west!) / dx));
  const col1 = Math.min(w, Math.ceil((lonMax - west!) / dx));
  const row0 = Math.max(0, Math.floor((north! - latMax) / dy));
  const row1 = Math.min(h, Math.ceil((north! - latMin) / dy));
  if (col1 <= col0 || row1 <= row0) return;

  const nx = col1 - col0;
  const ny = row1 - row0;
  const data = (await img.readRasters({
    window: [col0, row0, col1, row1],
    samples: [0],
    interleave: true,
  })) as unknown as Float32Array;

  // True (pixel-edge aligned) bounds of the window actually read.
  const srcBounds: LatLonBounds = {
    lonMin: west! + col0 * dx,
    lonMax: west! + col1 * dx,
    latMax: north! - row0 * dy,
    latMin: north! - row1 * dy,
  };
  pasteWindow(out, outBounds, outNx, outNy, data, srcBounds, nx, ny, tile.bounds);
}

/** Build the mosaic for a request. `open` is injectable for tests/scripts. */
export async function buildMosaic(
  req: DemRequest,
  open: (url: string) => Promise<GeoTIFF> = openTile,
): Promise<DemMosaic | DemError> {
  const plan = planMosaic(req);
  if (plan.nx === 0 || plan.ny === 0 || plan.tiles.length === 0) {
    // Nothing covers this view: an empty mosaic, not an error.
    return { id: req.id, values: new Float32Array(0), nx: 0, ny: 0, bounds: plan.bounds, level: plan.level };
  }
  const values = new Float32Array(plan.nx * plan.ny).fill(NaN);
  let ok = 0;
  let lastErr = '';
  await Promise.all(
    plan.tiles.map(async (t) => {
      try {
        await readTile(t, plan.level, plan.bounds, values, plan.bounds, plan.nx, plan.ny, open);
        ok++;
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
        console.warn(`CUDEM tile failed: ${t.url}`, e);
      }
    }),
  );
  if (ok === 0) return { id: req.id, error: `all ${plan.tiles.length} CUDEM tiles failed: ${lastErr}` };
  return { id: req.id, values, nx: plan.nx, ny: plan.ny, bounds: plan.bounds, level: plan.level };
}

// Register the message handler only when running as a worker.
if (typeof self !== 'undefined' && typeof (self as { postMessage?: unknown }).postMessage === 'function'
    && typeof (globalThis as { window?: unknown }).window === 'undefined') {
  const ctx = self as unknown as {
    onmessage: ((ev: MessageEvent<DemRequest>) => void) | null;
    postMessage(msg: unknown, transfer?: Transferable[]): void;
  };
  ctx.onmessage = async (ev) => {
    const req = ev.data;
    try {
      const res = await buildMosaic(req);
      if ('values' in res) ctx.postMessage(res, [res.values.buffer]);
      else ctx.postMessage(res);
    } catch (e) {
      ctx.postMessage({ id: req.id, error: e instanceof Error ? e.message : String(e) });
    }
  };
}
