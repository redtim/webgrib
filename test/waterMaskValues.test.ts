import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WaterMask } from '../src/renderer/layers/waterMask.js';

const square = (x0: number, y0: number, x1: number, y1: number) =>
  [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]];

const fc = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { spill: 2.97 }, geometry: { type: 'Polygon', coordinates: square(0, 0, 1, 1) } },
    { type: 'Feature', properties: { spill: 1.5 }, geometry: { type: 'MultiPolygon', coordinates: [square(2, 0, 3, 1), square(4, 0, 5, 1)] } },
  ],
};

test('valueAt returns the containing polygon\'s property value', () => {
  const m = WaterMask.fromGeoJSON(fc, 'spill');
  assert.equal(m.valueAt(0.5, 0.5), Math.fround(2.97));
  assert.equal(m.valueAt(2.5, 0.5), 1.5);
  assert.equal(m.valueAt(4.5, 0.5), 1.5);
  assert.ok(Number.isNaN(m.valueAt(1.5, 0.5)));
});

test('without a value property every polygon is 1', () => {
  const m = WaterMask.fromGeoJSON(fc);
  assert.equal(m.valueAt(0.5, 0.5), 1);
});
