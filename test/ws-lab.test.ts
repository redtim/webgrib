import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  agreement, alignByTime, dryAdiabatC, ensembleAt, ensembleSeries, fmt, fmtDiff, labHash, matchObs, mean,
  parseHashPoint, percentile, skewXY, soundingAt, toCsv, varDef, verify, LAB_MODELS,
} from '../src/workspaces/lab/rules.js';

const H = 3600_000;
const wind = varDef('wind');
const temp = varDef('temp');

test('agreement: within tolerance reads as a range', () => {
  const a = agreement([{ label: 'HRRR', value: 14.2 }, { label: 'GFS', value: 16.8 }, { label: 'NBM', value: null }], wind);
  assert.equal(a.kind, 'agree');
  assert.equal(a.n, 2);
  assert.equal(a.text, 'Models agree: 14–17 kt');
});

test('agreement: identical rounded values show one number', () => {
  assert.equal(agreement([{ label: 'A', value: 50.2 }, { label: 'B', value: 49.9 }], temp).text, 'Models agree: 50°F');
});

test('agreement: split names the extremes', () => {
  const a = agreement([{ label: 'HRRR', value: 24 }, { label: 'NBM', value: 18 }, { label: 'GFS', value: 14 }], wind);
  assert.equal(a.kind, 'split');
  assert.equal(a.text, 'Split: HRRR 24 kt vs GFS 14 kt');
});

test('agreement: one or no models', () => {
  assert.equal(agreement([{ label: 'ECMWF', value: 9 }], wind).text, 'Only ECMWF: 9 kt');
  assert.equal(agreement([{ label: 'ECMWF', value: null }], wind).kind, 'none');
});

test('fmt and fmtDiff', () => {
  assert.equal(fmt(58.4, temp), '58°F');
  assert.equal(fmt(0.123, varDef('precip')), '0.12 in');
  assert.equal(fmt(null, wind), '–');
  assert.equal(fmtDiff(3.4, wind), '+3 kt');
  assert.equal(fmtDiff(-2.2, temp), '−2°F');
  assert.equal(fmtDiff(0.2, wind), '±0 kt');
});

test('percentile: linear interpolation, ignores nulls', () => {
  assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5], 10), 1.4);
  assert.equal(percentile([5, null, 1], 100), 5);
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([7], 90), 7);
});

test('ensembleAt and ensembleSeries', () => {
  const members = [
    [10, 1],
    [20, null],
    [30, 3],
  ];
  const s = ensembleAt(members, 0)!;
  assert.equal(s.n, 3);
  assert.equal(s.mean, 20);
  assert.equal(s.p10, 12);
  assert.equal(s.p90, 28);
  const ser = ensembleSeries(members, 3);
  assert.deepEqual(ser.mean, [20, 2, null]);
});

test('alignByTime and mean', () => {
  assert.deepEqual(alignByTime([0, H, 2 * H], [1, 2, 3], [H, 3 * H]), [2, null]);
  assert.equal(mean([1, null, 3]), 2);
  assert.equal(mean([null]), null);
});

test('matchObs: nearest report within 15 min', () => {
  const times = [0, H, 2 * H];
  const obs = [
    { time: -7 * 60_000, value: 5 }, // :53 the hour before
    { time: 5 * 60_000, value: 6 },
    { time: H + 20 * 60_000, value: 9 }, // too far
    { time: 2 * H - 1 * 60_000, value: null },
  ];
  assert.deepEqual(matchObs(times, obs), [6, null, null]);
});

test('verify: MAE and bias inside the window only', () => {
  const times = [0, H, 2 * H, 3 * H];
  const v = verify(times, [10, 12, null, 50], [8, 14, 9, 0], 0, 2 * H);
  assert.equal(v.n, 2);
  assert.equal(v.mae, 2);
  assert.equal(v.bias, 0);
  assert.deepEqual(verify(times, [null, null, null, null], [1, 1, 1, 1], 0, 3 * H), { n: 0, mae: null, bias: null });
});

test('toCsv: wide table with UTC times and blanks for missing', () => {
  const csv = toCsv(
    [Date.UTC(2026, 11, 4, 0), Date.UTC(2026, 11, 4, 1)],
    [LAB_MODELS[0]!, LAB_MODELS[2]!],
    [wind],
    { gfs_hrrr: { wind_speed_10m: [5, null] }, gfs_global: { wind_speed_10m: [6.5, 7] } },
  );
  assert.equal(csv, 'time_utc,HRRR Wind 10 m (kt),GFS Wind 10 m (kt)\n2026-12-04T00:00:00Z,5,6.5\n2026-12-04T01:00:00Z,,7\n');
});

test('parseHashPoint and labHash round-trip', () => {
  assert.deepEqual(parseHashPoint(labHash(37.72131, -122.22079)), { lat: 37.7213, lon: -122.2208 });
  assert.equal(parseHashPoint('#/lab'), null);
  assert.equal(parseHashPoint('#/lab?lat=95&lon=0'), null);
  assert.equal(parseHashPoint('#/lab?lat=&lon=1'), null);
  assert.equal(parseHashPoint('#/lab?lat=abc&lon=1'), null);
});

test('soundingAt drops levels below ground and missing temps', () => {
  const series: Record<string, (number | null)[]> = {
    temperature_1000hPa: [15],
    dew_point_1000hPa: [10],
    temperature_975hPa: [13],
    dew_point_975hPa: [9],
    wind_speed_975hPa: [12],
    wind_direction_975hPa: [270],
    temperature_950hPa: [null],
  };
  const s = soundingAt(series, 0, 990);
  assert.equal(s.length, 1);
  assert.deepEqual(s[0], { p: 975, t: 13, td: 9, ws: 12, wd: 270 });
  assert.equal(soundingAt(series, 0).length, 2);
});

test('skewXY: log-pressure height, isotherms lean right', () => {
  const f = { width: 300, height: 300, pBottom: 1050, pTop: 100, tMin: -40, tMax: 40 };
  const bottom = skewXY(0, 1050, f);
  const top = skewXY(0, 100, f);
  assert.equal(bottom.y, 300);
  assert.ok(Math.abs(top.y) < 1e-9);
  assert.equal(bottom.x, 150);
  assert.ok(Math.abs(top.x - 450) < 1e-9);
  // Dry adiabat: 300 K is 26.85 °C at 1000 hPa and colder aloft.
  assert.ok(Math.abs(dryAdiabatC(300, 1000) - 26.85) < 1e-9);
  assert.ok(dryAdiabatC(300, 500) < -25);
});

test('model palette: unique colours and dashes', () => {
  assert.equal(new Set(LAB_MODELS.map((m) => m.color)).size, LAB_MODELS.length);
  assert.equal(new Set(LAB_MODELS.map((m) => m.dash ?? '')).size, LAB_MODELS.length);
});
