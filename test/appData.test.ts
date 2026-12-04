/** Shared point-data layer: caching, multi-model/multi-point parsing, CO-OPS and hazard helpers. */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { getJson, withQuery, clearHttpCache, FetchError } from '../src/data/http.js';
import { compareModels, forecastMulti, indexAt, valueAt, ensemble } from '../src/data/openMeteo.js';
import { parseCoopsTime, interpolate } from '../src/data/coops.js';
import { zoneAt } from '../src/data/hazards.js';
import { parseAlerts } from '../src/data/nws.js';

let calls: string[] = [];
function stubFetch(body: unknown, status = 200): void {
  globalThis.fetch = (async (url: string) => {
    calls.push(String(url));
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

beforeEach(() => {
  clearHttpCache();
  calls = [];
});

test('withQuery drops empty values and keeps commas readable', () => {
  assert.equal(withQuery('https://x/y', { a: 1, b: undefined, c: 'p,q', d: '' }), 'https://x/y?a=1&c=p,q');
});

test('getJson caches and shares identical requests', async () => {
  stubFetch({ ok: 1 });
  const [a, b] = await Promise.all([getJson('https://e/1', { source: 's' }), getJson('https://e/1', { source: 's' })]);
  assert.deepEqual(a.data, { ok: 1 });
  assert.deepEqual(b.data, { ok: 1 });
  const c = await getJson('https://e/1', { source: 's' });
  assert.equal(c.meta.cached, true);
  assert.equal(calls.length, 1);
});

test('getJson reports HTTP errors as FetchError', async () => {
  stubFetch({}, 503);
  await assert.rejects(getJson('https://e/2', { source: 'Thing' }), (e: unknown) => e instanceof FetchError && e.status === 503);
});

test('compareModels splits suffixed keys per model', async () => {
  stubFetch({
    elevation: 5,
    hourly: { time: [0, 3600], wind_speed_10m_gfs_hrrr: [10, 12], wind_speed_10m_ecmwf_ifs025: [8, null] },
    hourly_units: { time: 'unixtime', wind_speed_10m_gfs_hrrr: 'kn', wind_speed_10m_ecmwf_ifs025: 'kn' },
  });
  const r = await compareModels({ lat: 37, lon: -122, hourly: ['wind_speed_10m'], models: ['gfs_hrrr', 'ecmwf_ifs025'] });
  assert.deepEqual(r.times, [0, 3600_000]);
  assert.deepEqual(r.models.gfs_hrrr?.wind_speed_10m, [10, 12]);
  assert.deepEqual(r.models.ecmwf_ifs025?.wind_speed_10m, [8, null]);
  assert.equal(r.units.wind_speed_10m, 'kn');
  assert.match(calls[0]!, /models=gfs_hrrr,ecmwf_ifs025/);
});

test('forecastMulti returns one result per point and sends elevations', async () => {
  stubFetch([
    { elevation: 100, hourly: { time: [0], snowfall: [1] } },
    { elevation: 2900, hourly: { time: [0], snowfall: [3] } },
  ]);
  const r = await forecastMulti({ points: [{ lat: 1, lon: 2 }, { lat: 3, lon: 4, elevation: 2900 }], hourly: ['snowfall'] });
  assert.equal(r.length, 2);
  assert.deepEqual(r[1]!.hourly.values.snowfall, [3]);
  assert.match(calls[0]!, /latitude=1.0000,3.0000/);
  assert.match(calls[0]!, /elevation=nan,2900/);
});

test('ensemble groups members in order', async () => {
  stubFetch({ hourly: { time: [0], wind_speed_10m: [5], wind_speed_10m_member02: [7], wind_speed_10m_member01: [6] } });
  const r = await ensemble({ lat: 0, lon: 0, hourly: ['wind_speed_10m'], model: 'gfs025' });
  assert.deepEqual(r.members.wind_speed_10m, [[5], [6], [7]]);
});

test('indexAt / valueAt pick the nearest step', () => {
  const s = { times: [0, 10, 20], values: { v: [1, 2, 3] } };
  assert.equal(indexAt(s.times, 14), 1);
  assert.equal(indexAt(s.times, 16), 2);
  assert.equal(indexAt([], 5), -1);
  assert.equal(valueAt(s, 'v', -100), 1);
  assert.equal(valueAt(s, 'missing', 0), null);
});

test('CO-OPS times are GMT and curves interpolate', () => {
  assert.equal(parseCoopsTime('2026-12-04 02:09'), Date.UTC(2026, 11, 4, 2, 9));
  const pts = [{ time: 0, speed: 0 }, { time: 10, speed: 2 }];
  assert.equal(interpolate(pts, 'speed', 5), 1);
  assert.equal(interpolate(pts, 'speed', 11), null);
});

test('zoneAt finds the polygon holding a point', () => {
  const fc: GeoJSON.FeatureCollection = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] } },
      { type: 'Feature', properties: {}, geometry: { type: 'MultiPolygon', coordinates: [[[[5, 5], [6, 5], [6, 6], [5, 6], [5, 5]]]] } },
    ],
  };
  assert.equal(zoneAt(fc, 0.5, 0.5), 0);
  assert.equal(zoneAt(fc, 5.5, 5.5), 1);
  assert.equal(zoneAt(fc, 3, 3), -1);
});

test('alerts sort by severity', () => {
  const mk = (event: string, severity: string) => ({
    id: event,
    geometry: null,
    properties: { event, headline: null, severity, urgency: '', certainty: '', onset: null, effective: '2026-12-04T00:00:00Z', ends: null, expires: null, description: null, instruction: null, areaDesc: '', senderName: '' },
  });
  const a = parseAlerts([mk('Advisory', 'Minor'), mk('Warning', 'Severe')] as never);
  assert.deepEqual(a.map((x) => x.event), ['Warning', 'Advisory']);
  assert.equal(a[0]!.onset, Date.UTC(2026, 11, 4));
});
