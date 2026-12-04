/**
 * Main-thread client for the DEM worker. Only the newest request matters:
 * older ones resolve null when superseded.
 */

import type { LatLonBounds } from '../renderer/projections/latlon.js';
import type { DemMosaic } from './demWorker.js';

export type { DemMosaic };

/** Minimal worker surface (a real Worker or a test fake). */
export interface DemWorkerLike {
  postMessage(msg: unknown): void;
  onmessage: ((ev: { data: any }) => void) | null;
  onerror?: ((ev: any) => void) | null;
  terminate?(): void;
}

/** The worker itself failed (onerror); the client should be recreated. */
export class DemWorkerError extends Error {}

interface Pending {
  resolve: (m: DemMosaic | null) => void;
  reject: (e: Error) => void;
}

export class DemClient {
  private worker: DemWorkerLike;
  private nextId = 0;
  private newestId = 0;
  private pending = new Map<number, Pending>();
  private current: DemMosaic | null = null;

  constructor(makeWorker?: () => DemWorkerLike) {
    this.worker =
      makeWorker?.() ??
      (new Worker(new URL('./demWorker.ts', import.meta.url), { type: 'module' }) as unknown as DemWorkerLike);
    this.worker.onmessage = (ev) => this.onMessage(ev.data);
    this.worker.onerror = (ev) => {
      const err = new DemWorkerError(`DEM worker error: ${ev?.message ?? 'unknown'}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
  }

  /** Resolves null if a later request superseded this one. */
  request(bounds: LatLonBounds, degPerScreenPx: number): Promise<DemMosaic | null> {
    const id = ++this.nextId;
    this.newestId = id;
    // Supersede everything older that is still waiting.
    for (const [oid, p] of this.pending) {
      if (oid < id) {
        p.resolve(null);
        this.pending.delete(oid);
      }
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, bounds, degPerScreenPx });
    });
  }

  latest(): DemMosaic | null {
    return this.current;
  }

  /** Nearest ground value (m NAVD88) at lon/lat; NaN outside the mosaic or where there is no data. */
  sampleGround(lon: number, lat: number): number {
    const m = this.current;
    if (!m || m.nx === 0 || m.ny === 0) return NaN;
    const { lonMin, lonMax, latMin, latMax } = m.bounds;
    if (lon < lonMin || lon >= lonMax || lat < latMin || lat >= latMax) return NaN;
    const ix = Math.min(m.nx - 1, Math.floor(((lon - lonMin) / (lonMax - lonMin)) * m.nx));
    const iy = Math.min(m.ny - 1, Math.floor(((lat - latMin) / (latMax - latMin)) * m.ny));
    return m.values[iy * m.nx + ix]!;
  }

  dispose(): void {
    for (const p of this.pending.values()) p.resolve(null);
    this.pending.clear();
    this.worker.onmessage = null;
    this.worker.terminate?.();
  }

  private onMessage(msg: DemMosaic | { id: number; error: string }): void {
    const p = this.pending.get(msg.id);
    if (!p) return; // superseded
    this.pending.delete(msg.id);
    if ('error' in msg) {
      p.reject(new Error(msg.error));
      return;
    }
    if (msg.id !== this.newestId) {
      p.resolve(null);
      return;
    }
    this.current = msg;
    p.resolve(msg);
  }
}
