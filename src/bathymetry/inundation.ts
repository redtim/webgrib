/** Metres to feet. */
export const M_TO_FT = 3.28084;

export type CellClass = 'bay' | 'inundated' | 'dry';

/**
 * Classify a cell for the SF Bay water layers. All heights are m MLLW.
 * `ground` NaN means no DEM coverage.
 *
 * Keep the order of checks in step with the composite branch of FS_LATLON in
 * src/renderer/layers/scalarField.ts, which implements the same rule on the GPU.
 */
export function classifyCell(p: { wl: number; ground: number; mhhw: number; inPolygon: boolean }): CellClass {
  if (p.inPolygon) return 'bay';
  if (Number.isNaN(p.ground)) return 'dry';
  if (p.wl > p.ground) return p.ground < p.mhhw ? 'bay' : 'inundated';
  return 'dry';
}
