process.env.TZ = 'America/Los_Angeles';

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeSampler, makeSunFor } from '../src/workspaces/trail/data.js';
import type { ForecastResult } from '../src/data/openMeteo.js';

const H = 3600_000;
const meta = { source: 'test', url: '', ms: 0, cached: false };
const t0 = Date.UTC(2026, 11, 6, 16); // 08:00 PST

function fc(): ForecastResult {
  const times = [0, 1, 2].map((i) => t0 + i * H);
  return {
    hourly: {
      times,
      values: {
        temperature_2m: [50, 52, 54],
        wind_gusts_10m: [10, 20, 30],
        wind_speed_10m: [5, 10, 15],
        precipitation_probability: [0, 40, 80],
        precipitation: [0, 0, 0.05],
        cape: [0, 0, 0],
      },
      units: {},
      meta,
    },
    daily: {
      // UTC days: sunrise 15:10Z (07:10 PST) on 6 Dec; sunset 00:50Z on 7 Dec (16:50 PST on 6 Dec).
      times: [Date.UTC(2026, 11, 6), Date.UTC(2026, 11, 7)],
      values: {
        sunrise: [Date.UTC(2026, 11, 6, 15, 10) / 1000, Date.UTC(2026, 11, 7, 15, 11) / 1000],
        sunset: [Date.UTC(2026, 11, 6, 0, 49) / 1000, Date.UTC(2026, 11, 7, 0, 50) / 1000],
      },
      units: {},
      meta,
    },
  };
}

test('makeSampler: converts knots to mph and picks the nearest hour', () => {
  const s = makeSampler([fc()], [{ times: [t0 + H], aqi: [42] }]);
  const c = s(0, t0 + H + 10 * 60_000)!;
  assert.equal(c.tempF, 52);
  assert.ok(Math.abs(c.gustMph! - 23.0156) < 1e-3);
  assert.equal(c.aqi, 42);
  assert.equal(s(0, t0 + 10 * H), null, 'outside the series');
  assert.equal(s(3, t0), null, 'unknown waypoint');
});

test('makeSunFor: matches the local day despite UTC daily blocks', () => {
  const sun = makeSunFor(fc())(t0)!;
  assert.equal(new Date(sun.rise).getHours(), 7);
  assert.equal(new Date(sun.set).getHours(), 16);
  assert.ok(sun.set > sun.rise);
});
