import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CUDEM_BASE_DEG,
  CUDEM_TILES,
  chooseOverview,
  pasteWindow,
  planMosaic,
} from '../src/bathymetry/cudem.js';

test('CUDEM_TILES lists the 20 tiles with nominal 0.25 degree squares', () => {
  assert.equal(CUDEM_TILES.length, 20);
  const t = CUDEM_TILES.find((x) => x.url.includes('ncei19_n37x75_w122x25_2022v1.tif'));
  assert.ok(t);
  assert.deepEqual(t.bounds, { lonMin: -122.25, lonMax: -122.0, latMin: 37.5, latMax: 37.75 });
  assert.ok(t.url.startsWith('https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/dem/NCEI_ninth_Topobathy_2014_8483/CA/'));
});

test('chooseOverview picks the coarsest level not coarser than the screen pixel', () => {
  assert.equal(chooseOverview(CUDEM_BASE_DEG * 0.5), 0);
  assert.equal(chooseOverview(CUDEM_BASE_DEG * 5), 2);
  assert.equal(chooseOverview(1), 4);
});

test('planMosaic covers the whole domain with a coarse capped mosaic', () => {
  const p = planMosaic({
    id: 1,
    bounds: { lonMin: -123.04, lonMax: -121.66, latMin: 37.41, latMax: 38.23 },
    degPerScreenPx: 0.001,
  });
  assert.equal(p.level, 4);
  assert.ok(p.nx > 0 && p.nx <= 4096);
  assert.ok(p.ny > 0 && p.ny <= 4096);
  assert.ok(p.tiles.length > 1);
});

test('planMosaic for a small box picks level 0 and one tile', () => {
  const p = planMosaic({
    id: 2,
    bounds: { lonMin: -122.205, lonMax: -122.195, latMin: 37.595, latMax: 37.605 },
    degPerScreenPx: 1e-5,
  });
  assert.equal(p.level, 0);
  assert.equal(p.tiles.length, 1);
});

test('planMosaic coarsens when the level-0 window exceeds 4096 px', () => {
  const p = planMosaic({
    id: 3,
    bounds: { lonMin: -122.25, lonMax: -122.0, latMin: 37.5, latMax: 37.75 },
    degPerScreenPx: 1e-5,
  });
  assert.equal(p.level, 0);
  assert.ok(p.nx <= 4096 && p.ny <= 4096);
});

test('planMosaic east of the tile coverage has no tiles', () => {
  const p = planMosaic({
    id: 4,
    bounds: { lonMin: -121.7, lonMax: -121.6, latMin: 38.0, latMax: 38.1 },
    degPerScreenPx: 1e-4,
  });
  assert.equal(p.tiles.length, 0);
});

const B = { lonMin: 0, lonMax: 2, latMin: 0, latMax: 2 };

test('pasteWindow flips rows (src north-first, out south-first) and maps nodata to NaN', () => {
  const out = new Float32Array(4).fill(NaN);
  const src = new Float32Array([1, 2, 3, -9999]);
  pasteWindow(out, B, 2, 2, src, B, 2, 2, B);
  assert.equal(out[0], 3);
  assert.ok(Number.isNaN(out[1]));
  assert.equal(out[2], 1);
  assert.equal(out[3], 2);
});

test('pasteWindow only writes inside the clip', () => {
  const out = new Float32Array(4).fill(NaN);
  const src = new Float32Array([1, 2, 3, 4]);
  pasteWindow(out, B, 2, 2, src, B, 2, 2, { lonMin: 0, lonMax: 1, latMin: 0, latMax: 2 });
  assert.equal(out[0], 3);
  assert.ok(Number.isNaN(out[1]));
  assert.equal(out[2], 1);
  assert.ok(Number.isNaN(out[3]));
});
