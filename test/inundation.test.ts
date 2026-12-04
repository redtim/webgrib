import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCell, M_TO_FT } from '../src/bathymetry/inundation.js';

test('classifyCell follows the polygon / ground / MHHW rule', () => {
  const c = (wl: number, ground: number, inPolygon: boolean) => classifyCell({ wl, ground, mhhw: 1.8, inPolygon, spill: NaN });
  assert.equal(c(2, 1, true), 'bay');
  assert.equal(c(0, 1, true), 'bay');
  assert.equal(c(1.5, 1, false), 'bay'); // wet tidal flat
  assert.equal(c(0.5, 1, false), 'dry'); // exposed flat
  assert.equal(c(2.5, 1.8, false), 'inundated'); // ground == mhhw
  assert.equal(c(2.0, 2.0, false), 'dry'); // wl == ground
  assert.equal(c(3, NaN, false), 'dry'); // no DEM
  assert.equal(c(3, NaN, true), 'bay');
});

test('classifyCell: land in a basin floods only once water tops the spill height', () => {
  const c = (wl: number, ground: number, spill: number, inPolygon = false) =>
    classifyCell({ wl, ground, mhhw: 1.8, inPolygon, spill });
  // Oakland-airport-like: ground below MHHW behind a dike cresting at 3.0 m.
  assert.equal(c(2.3, 1.4, 3.0), 'dry');        // tide above ground, below dike
  assert.equal(c(3.0, 1.4, 3.0), 'dry');        // wl == spill: not over the top
  assert.equal(c(3.2, 1.4, 3.0), 'bay');        // overtopped, ground < MHHW
  assert.equal(c(3.2, 2.0, 3.0), 'inundated');  // overtopped, ground >= MHHW
  assert.equal(c(2.5, 2.0, 3.0), 'dry');        // above ground, below spill
  assert.equal(c(0.5, 1.4, 3.0, true), 'bay');  // shoreline polygon always wins
});

test('M_TO_FT', () => {
  assert.equal(M_TO_FT, 3.28084);
});
