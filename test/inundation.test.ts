import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCell, M_TO_FT } from '../src/bathymetry/inundation.js';

test('classifyCell follows the polygon / ground / MHHW rule', () => {
  const c = (wl: number, ground: number, inPolygon: boolean) => classifyCell({ wl, ground, mhhw: 1.8, inPolygon });
  assert.equal(c(2, 1, true), 'bay');
  assert.equal(c(0, 1, true), 'bay');
  assert.equal(c(1.5, 1, false), 'bay'); // wet tidal flat
  assert.equal(c(0.5, 1, false), 'dry'); // exposed flat
  assert.equal(c(2.5, 1.8, false), 'inundated'); // ground == mhhw
  assert.equal(c(2.0, 2.0, false), 'dry'); // wl == ground
  assert.equal(c(3, NaN, false), 'dry'); // no DEM
  assert.equal(c(3, NaN, true), 'bay');
});

test('M_TO_FT', () => {
  assert.equal(M_TO_FT, 3.28084);
});
