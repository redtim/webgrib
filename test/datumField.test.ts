import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  interpolateDatums,
  sampleDatumGrid,
  type DatumStation,
} from '../src/tides/datumField.js';

const unit = { lonMin: 0, lonMax: 1, latMin: 0, latMax: 1 };

test('IDW returns station value exactly at a station cell', () => {
  const stations: DatumStation[] = [
    { id: 'A', name: 'A', lon: 0, lat: 0, navd88: 0, mhhw: 1.8 },
    { id: 'B', name: 'B', lon: 1, lat: 1, navd88: 0.36, mhhw: 2.5 },
  ];
  const g = interpolateDatums(stations, unit, 3, 3);
  assert.ok(Math.abs(g.data[0]! - 0) < 1e-6);
  assert.ok(Math.abs(g.data[1]! - 1.8) < 1e-6);
  const last = (2 * 3 + 2) * 2;
  assert.ok(Math.abs(g.data[last]! - 0.36) < 1e-6);
  assert.ok(Math.abs(g.data[last + 1]! - 2.5) < 1e-6);
});

test('IDW midpoint between two equal-distance stations is their mean', () => {
  const stations: DatumStation[] = [
    { id: 'A', name: 'A', lon: 0, lat: 0, navd88: 0, mhhw: 1.8 },
    { id: 'B', name: 'B', lon: 1, lat: 1, navd88: 0.36, mhhw: 2.5 },
  ];
  const g = interpolateDatums(stations, unit, 3, 3);
  const mid = (1 * 3 + 1) * 2;
  assert.ok(Math.abs(g.data[mid]! - 0.18) < 1e-6);
  assert.ok(Math.abs(g.data[mid + 1]! - 2.15) < 1e-6);
});

test('sampleDatumGrid at SF from real JSON matches station within 0.01 m', () => {
  const json = JSON.parse(readFileSync('public/datums/sfbay-datums.json', 'utf8'));
  const stations = json.stations as DatumStation[];
  const sf = stations.find((s) => s.id === '9414290');
  assert.ok(sf, 'San Francisco station present');
  const bounds = { lonMin: -123.04, lonMax: -121.66, latMin: 37.41, latMax: 38.23 };
  const g = interpolateDatums(stations, bounds, 200, 120);
  const v = sampleDatumGrid(g, sf.lon, sf.lat);
  assert.ok(Math.abs(v.navd88 - sf.navd88!) < 0.01, `navd88 ${v.navd88} vs ${sf.navd88}`);
  assert.ok(Math.abs(v.mhhw - sf.mhhw) < 0.01, `mhhw ${v.mhhw} vs ${sf.mhhw}`);
});

test('real-JSON grid at Coyote Creek matches its published MHHW within 0.10 m', () => {
  const json = JSON.parse(readFileSync('public/datums/sfbay-datums.json', 'utf8'));
  const stations = json.stations as DatumStation[];
  const cc = stations.find((s) => s.id === '9414575');
  assert.ok(cc, 'Coyote Creek station present');
  const bounds = { lonMin: -123.04, lonMax: -121.66, latMin: 37.41, latMax: 38.23 };
  const g = interpolateDatums(stations, bounds, 276, 164);
  const v = sampleDatumGrid(g, cc.lon, cc.lat);
  assert.ok(Math.abs(v.mhhw - cc.mhhw) < 0.1, `mhhw ${v.mhhw} vs ${cc.mhhw}`);
});

test('a station with navd88 null contributes to mhhw but not navd88', () => {
  const stations: DatumStation[] = [
    { id: 'A', name: 'A', lon: 0, lat: 0, navd88: 0.1, mhhw: 1 },
    { id: 'B', name: 'B', lon: 1, lat: 0, navd88: null, mhhw: 3 },
  ];
  const g = interpolateDatums(stations, unit, 3, 3);
  const mid = (0 * 3 + 1) * 2; // halfway along the south row
  assert.ok(Math.abs(g.data[mid]! - 0.1) < 1e-6, 'navd88 comes only from A');
  assert.ok(Math.abs(g.data[mid + 1]! - 2) < 1e-6, 'mhhw averages A and B');
  const atB = (0 * 3 + 2) * 2;
  assert.ok(Math.abs(g.data[atB]! - 0.1) < 1e-6);
  assert.ok(Math.abs(g.data[atB + 1]! - 3) < 1e-6);
});
