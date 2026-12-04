/** Metres to feet. */
export const M_TO_FT = 3.28084;

export type CellClass = 'bay' | 'inundated' | 'dry';

/**
 * Classify a cell for the SF Bay water layers. All heights are m MLLW.
 * `ground` NaN means no DEM coverage. `spill` is the water level at which the
 * open bay first reaches this cell's basin (lowest levee/dike crest on the
 * way, from scripts/build-basins.py); NaN means the cell is in no cut-off
 * basin, so the bay reaches it whenever the water is above the ground.
 *
 * Keep the order of checks in step with the composite branch of FS_LATLON in
 * src/renderer/layers/scalarField.ts, which implements the same rule on the GPU.
 */
export function classifyCell(p: { wl: number; ground: number; mhhw: number; inPolygon: boolean; spill: number }): CellClass {
  if (p.inPolygon) return 'bay';
  if (Number.isNaN(p.ground)) return 'dry';
  const reachable = Number.isNaN(p.spill) || p.wl > p.spill;
  if (p.wl > p.ground && reachable) return p.ground < p.mhhw ? 'bay' : 'inundated';
  return 'dry';
}
