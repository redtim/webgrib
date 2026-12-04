import { test } from 'node:test';
import assert from 'node:assert/strict';
import { colormap } from '../src/renderer/colormaps.js';

test("colormap('inundation') is a 256-entry RGBA ramp with no transparent entries", () => {
  const lut = colormap('inundation');
  assert.equal(lut.length, 1024);
  for (let i = 3; i < lut.length; i += 4) assert.equal(lut[i], 255, `alpha at entry ${(i - 3) / 4}`);
});
