/** The controller's connections to the real bucket, decoder worker and clock. */

import type { RadarDeps } from './controller.js';
import { ScanLoader } from './loader.js';
import { findRecentScans, listScans, listSites, listSitesOn } from './s3.js';

export function browserRadarDeps(viewSettled: RadarDeps['viewSettled']): RadarDeps {
  return {
    loader: new ScanLoader(() => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })),
    findRecentScans,
    listScans,
    listSites,
    listSitesOn,
    now: () => new Date(),
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (handle) => window.clearTimeout(handle as number | undefined),
    viewSettled,
  };
}
