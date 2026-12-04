import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  bestBet, cellAverage, degreesOutside, ebbPeriods, forecastBias, gustFactor, inWindow, isDaylight, kiteSize,
  meanDirection, mergeSeries, modelAgreement, nextGo, sessions, verdict, windAgainstEbb,
  type Candidate, type Session, type WindSeries,
} from '../src/workspaces/wind/rules.js';
import { SPOTS } from '../src/workspaces/wind/spots.js';

const H = 3600_000;
const R = { min: 14, max: 28 };
const W: [number, number] = [200, 290];

function series(speeds: (number | null)[], dir: number | null = 250, t0 = 0): WindSeries {
  return {
    times: speeds.map((_, i) => t0 + i * H),
    speed: speeds,
    gust: speeds.map((s) => (s == null ? null : s * 1.2)),
    dir: speeds.map(() => dir),
  };
}

test('inWindow / degreesOutside handle wrap through north', () => {
  assert.equal(inWindow(250, W), true);
  assert.equal(inWindow(300, W), false);
  assert.equal(inWindow(350, [330, 30]), true);
  assert.equal(inWindow(10, [330, 30]), true);
  assert.equal(inWindow(90, [330, 30]), false);
  assert.equal(degreesOutside(300, W), 10);
  assert.equal(degreesOutside(190, W), 10);
  assert.equal(degreesOutside(40, [330, 30]), 10);
  assert.equal(degreesOutside(250, W), 0);
});

test('verdict: go, marginal, over, nogo, none', () => {
  assert.equal(verdict(20, 250, R, W), 'go');
  assert.equal(verdict(14, 200, R, W), 'go');
  assert.equal(verdict(28.5, 250, R, W), 'over');
  assert.equal(verdict(12, 250, R, W), 'marginal'); // 2 kt short
  assert.equal(verdict(20, 305, R, W), 'marginal'); // 15° outside
  assert.equal(verdict(20, 330, R, W), 'nogo'); // 40° outside
  assert.equal(verdict(10, 250, R, W), 'nogo'); // 4 kt short
  assert.equal(verdict(12, 305, R, W), 'marginal'); // near on both
  assert.equal(verdict(20, null, R, W), 'marginal'); // unknown direction caps at marginal
  assert.equal(verdict(null, 250, R, W), 'none');
});

test('meanDirection is circular', () => {
  assert.equal(meanDirection([350, 10]), 0);
  assert.equal(meanDirection([240, 260]), 250);
  assert.equal(meanDirection([null, null]), null);
});

test('cellAverage averages the three hours around t', () => {
  const s = series([10, 12, 14, 16, 18]);
  const c = cellAverage(s, 2 * H);
  assert.equal(c.speed, 14);
  assert.equal(c.dir, 250);
  assert.ok(Math.abs(c.gust! - 16.8) < 1e-9);
  // Edge: only two hours available
  assert.equal(cellAverage(s, 0).speed, 11);
});

test('mergeSeries uses the primary, then the fallback', () => {
  const p = series([10, 11, null, null]);
  const f = series([20, 21, 22, 23], 270);
  const m = mergeSeries(p, f);
  assert.deepEqual(m.speed, [10, 11, 22, 23]);
  assert.deepEqual(m.src, ['HRRR', 'HRRR', 'NBM', 'NBM']);
  assert.deepEqual(m.dir, [250, 250, 270, 270]);
  assert.deepEqual(mergeSeries(null, f).speed, [20, 21, 22, 23]);
});

test('isDaylight uses the latest sunrise/sunset before t', () => {
  const rises = [6 * H, 30 * H];
  const sets = [18 * H, 42 * H];
  assert.equal(isDaylight(12 * H, rises, sets), true);
  assert.equal(isDaylight(20 * H, rises, sets), false);
  assert.equal(isDaylight(3 * H, rises, sets), false);
  assert.equal(isDaylight(31 * H, rises, sets), true);
});

test('sessions: consecutive go hours of at least 2', () => {
  //            0   1   2   3   4   5   6   7   8
  const s = series([10, 16, 18, 26, 30, 20, 15, 8, 20]);
  const out = sessions(s, R, W, 0, 8 * H);
  assert.equal(out.length, 2);
  assert.deepEqual([out[0]!.start, out[0]!.end, out[0]!.hours, out[0]!.peak, out[0]!.peakTime], [H, 3 * H, 3, 26, 3 * H]);
  assert.deepEqual([out[1]!.start, out[1]!.end, out[1]!.hours], [5 * H, 6 * H, 2]);
  // A single go hour is not a session
  assert.equal(sessions(series([10, 20, 10]), R, W, 0, 2 * H).length, 0);
  // keep() filters hours (e.g. daylight)
  assert.equal(sessions(s, R, W, 0, 8 * H, { keep: (t) => t >= 5 * H }).length, 1);
  // Wrong direction: nothing
  assert.equal(sessions(series([20, 20, 20], 90), R, W, 0, 2 * H).length, 0);
});

test('gustFactor labels', () => {
  assert.equal(gustFactor(24, 20).label, 'clean');
  assert.equal(gustFactor(28, 20).label, 'gusty');
  assert.equal(gustFactor(32, 20).label, 'very gusty');
  assert.equal(gustFactor(null, 20).factor, null);
  assert.equal(gustFactor(10, 0).factor, null);
});

test('kiteSize: 2.2 × kg ÷ kt, rounded to a common size', () => {
  assert.equal(kiteSize(85, 20).size, 9); // 9.35
  assert.equal(kiteSize(85, 14).size, 13); // 13.4
  assert.equal(kiteSize(85, 25).size, 7); // 7.48
  assert.equal(kiteSize(85, 8).reason, 'too light'); // 23 m
  assert.equal(kiteSize(85, 45).reason, 'too strong'); // 4.2 m
  assert.equal(kiteSize(60, 16).size, 8); // 8.25
});

test('forecastBias: mean obs − forecast at obs times', () => {
  const s = series([10, 12, 14]);
  const obs = [
    { time: 0, speed: 12 },
    { time: H / 2, speed: 14 }, // fcst 11 → +3
    { time: 2 * H, speed: null },
    { time: 5 * H, speed: 30 }, // outside series, ignored
  ];
  const b = forecastBias(obs, s);
  assert.equal(b.n, 2);
  assert.equal(b.bias, 2.5);
  assert.deepEqual(forecastBias([], s), { bias: null, n: 0 });
});

test('modelAgreement within 4 kt', () => {
  const a = series([20, 22, 24]);
  const b = series([18, 19, 20]);
  const r = modelAgreement(a, b, 0, 2 * H);
  assert.equal(r.a, 22);
  assert.equal(r.b, 19);
  assert.equal(r.agree, true);
  assert.equal(modelAgreement(a, series([10, 12, 14]), 0, 2 * H).agree, false);
  assert.equal(modelAgreement(a, series([null, null, null]), 0, 2 * H).agree, null);
});

function sess(start: number, hours: number): Session {
  return { start: start * H, end: (start + hours - 1) * H, hours, peak: 20, peakTime: start * H, peakDir: 250, meanSpeed: 18, meanGust: 22 };
}

test('bestBet: longest within drive, disagreement discounted, past excluded', () => {
  const c: Candidate[] = [
    { spotId: 'a', session: sess(10, 4), driveMin: 20, agree: true },
    { spotId: 'b', session: sess(30, 6), driveMin: 55, agree: true },
    { spotId: 'c', session: sess(12, 8), driveMin: 120, agree: true }, // too far
    { spotId: 'd', session: sess(50, 7), driveMin: 30, agree: false }, // 4.9 effective
    { spotId: 'e', session: sess(0, 9), driveMin: 10, agree: true }, // already over
  ];
  assert.equal(bestBet(c, 90, 9 * H)?.spotId, 'b');
  assert.equal(bestBet(c, 30, 9 * H)?.spotId, 'd');
  assert.equal(bestBet(c, 5, 9 * H), null);
  assert.equal(nextGo(c, 90, 9 * H)?.spotId, 'a');
});

test('ebb periods and wind against ebb', () => {
  const ev = [
    { time: 2 * H, type: 'flood' as const, speed: 1.8, ebbDir: 239 },
    { time: 5 * H, type: 'slack' as const, speed: 0, ebbDir: 239 },
    { time: 8 * H, type: 'ebb' as const, speed: -2.3, ebbDir: 239 },
    { time: 11 * H, type: 'slack' as const, speed: 0, ebbDir: 239 },
    { time: 14 * H, type: 'flood' as const, speed: 1.2, ebbDir: 239 },
    { time: 18 * H, type: 'ebb' as const, speed: -3, ebbDir: 239 },
  ];
  const p = ebbPeriods(ev);
  assert.equal(p.length, 2);
  assert.deepEqual([p[0]!.start, p[0]!.end, p[0]!.peak], [5 * H, 11 * H, 2.3]);
  assert.deepEqual([p[1]!.start, p[1]!.end], [16 * H, 21 * H]);
  assert.equal(windAgainstEbb(260, 239), true); // westerly vs ebb out the Gate
  assert.equal(windAgainstEbb(60, 239), false); // easterly blows with the ebb
});

test('spots have sane windows and stations', () => {
  assert.equal(SPOTS.length, 6);
  for (const s of SPOTS) {
    assert.ok(s.lat > 36.5 && s.lat < 38.5 && s.lon > -123 && s.lon < -121.5, s.id);
    assert.ok(s.stations.length >= 1, s.id);
    assert.ok(s.sports.length >= 1, s.id);
    assert.ok(s.window[0] >= 0 && s.window[0] < 360 && s.window[1] >= 0 && s.window[1] < 360, s.id);
  }
});
