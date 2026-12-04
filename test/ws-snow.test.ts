import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TZ = 'America/Los_Angeles';

import {
  snowRatio, hourDepth, totalBetween, scoreDay, bestPick, nextNotableSnow, windHold, forecastDays,
  toPointSeries, snowLine, reasons, inchText, atHour, snowHeadline, type PointSeries, type Factors,
} from '../src/workspaces/snow/rules.js';
import { parseChains, statusRank, summarizeRoute } from '../src/workspaces/snow/chains.js';
import { parseZoneForecast, zoneForecastUrl } from '../src/workspaces/snow/avyForecast.js';

const HOUR = 3600_000;
// Sat 5 Dec 2026 00:00 PST = 08:00Z
const SAT = Date.UTC(2026, 11, 5, 8);

/** Hourly series from Fri 00:00 local for `days` days, filled by fn(localHourSinceFri). */
function series(days: number, fn: (h: number) => Partial<Record<keyof PointSeries, number | null>>): PointSeries {
  const start = SAT - 24 * HOUR;
  const p: PointSeries = { times: [], snowfall: [], temp: [], wind: [], gust: [], visMi: [], freezingFt: [], precip: [], code: [] };
  for (let i = 0; i < days * 24; i++) {
    const v = fn(i);
    p.times.push(start + i * HOUR);
    p.snowfall.push(v.snowfall ?? 0);
    p.temp.push(v.temp ?? 20);
    p.wind.push(v.wind ?? 10);
    p.gust.push(v.gust ?? 15);
    p.visMi.push(v.visMi ?? 10);
    p.freezingFt.push(v.freezingFt ?? 6000);
    p.precip.push(v.precip ?? (v.snowfall ?? 0) / 7);
    p.code.push(v.code ?? 1);
  }
  return p;
}

test('snowRatio follows the stated temperature rule', () => {
  assert.equal(snowRatio(34), 8);
  assert.equal(snowRatio(30), 10);
  assert.equal(snowRatio(25), 13);
  assert.equal(snowRatio(18), 16);
  assert.equal(snowRatio(5), 18);
  assert.equal(snowRatio(null), 10);
});

test('hourDepth rescales the model 7:1 snowfall by the ratio', () => {
  const p = series(1, () => ({ snowfall: 0.7, temp: 25 }));
  assert.ok(Math.abs(hourDepth(p, 0) - 1.3) < 1e-9); // 0.1" SWE × 13
});

test('totalBetween sums hours stamped in (from, to]', () => {
  const p = series(2, (h) => ({ snowfall: h < 24 ? 0.7 : 0, temp: 30 }));
  const t = totalBetween(p, p.times[0]!, p.times[0]! + 3 * HOUR);
  assert.equal(t.hours, 3);
  assert.ok(Math.abs(t.depth - 3) < 1e-9); // 3 × 0.1 × 10
  assert.ok(Math.abs(t.model - 2.1) < 1e-9);
  assert.equal(t.ratio, 10);
});

test('windHold thresholds', () => {
  assert.equal(windHold(30), 'none');
  assert.equal(windHold(35), 'holds');
  assert.equal(windHold(45), 'upper');
  assert.equal(windHold(null), 'none');
});

test('scoreDay: 10" overnight, calm, clear → Pow', () => {
  // Fri 17:00 .. Sat 09:00 local = hours 17..33 since Fri 00:00 → 17 hours, 0.7 × 13/7 = 1.3 → wait use temp 30 (10:1)
  const p = series(3, (h) => ({ snowfall: h >= 17 && h <= 26 ? 0.7 : 0, temp: 30 })); // 10 hours × 1" = 10"
  const s = scoreDay(p, SAT);
  assert.ok(Math.abs(s.fresh.depth - 10) < 1e-6);
  assert.equal(s.snowTag, 'pow');
  assert.equal(s.tag, 'pow');
  assert.equal(s.hold, 'none');
  assert.equal(snowHeadline(s), '10" fresh');
});

test('scoreDay: snow after 09:00 does not count as fresh', () => {
  const p = series(3, (h) => ({ snowfall: h >= 34 && h <= 40 ? 0.7 : 0, temp: 30 }));
  assert.equal(scoreDay(p, SAT).fresh.depth, 0);
  assert.equal(scoreDay(p, SAT).tag, 'meh');
});

test('scoreDay: wind and visibility downgrade, and factors can be switched off', () => {
  const pow = (gust: number, vis: number) =>
    series(3, (h) => ({ snowfall: h >= 17 && h <= 26 ? 0.7 : 0, temp: 30, gust: h >= 33 && h <= 37 ? gust : 15, visMi: h === 34 ? vis : 10 }));
  assert.equal(scoreDay(pow(38, 10), SAT).tag, 'good'); // wind holds
  assert.equal(scoreDay(pow(50, 10), SAT).tag, 'meh'); // upper lifts on hold
  assert.equal(scoreDay(pow(20, 0.2), SAT).tag, 'good'); // poor visibility at 10:00
  assert.equal(scoreDay(pow(20, 0.2), SAT).visPoor, true);
  const noWind: Factors = { fresh: true, wind: false, vis: true };
  assert.equal(scoreDay(pow(50, 10), SAT, noWind).tag, 'pow');
  const onlyWind: Factors = { fresh: false, wind: true, vis: false };
  assert.equal(scoreDay(pow(20, 0.2), SAT, onlyWind).tag, 'good');
});

test('scoreDay: bluebird day after a 6"+ storm is Good', () => {
  // 8" falls Fri 06:00–13:00 (before 16:00, so not "fresh" for Sat), Sat clear.
  const p = series(3, (h) => ({ snowfall: h >= 6 && h <= 13 ? 0.7 : 0, temp: 30, code: h >= 24 ? 0 : 73 }));
  const s = scoreDay(p, SAT);
  assert.equal(s.fresh.depth, 0);
  assert.ok(s.storm48 >= 6);
  assert.equal(s.bluebird, true);
  assert.equal(s.tag, 'good');
  assert.equal(snowHeadline(s), 'bluebird after 8"');
});

test('forecastDays: local days from today while 13:00 is covered', () => {
  const p = series(3, () => ({}));
  const days = forecastDays(p.times, SAT + 10 * HOUR);
  assert.deepEqual(days, [SAT, SAT + 24 * HOUR]);
  assert.equal(atHour(SAT, 9), SAT + 9 * HOUR);
});

test('bestPick: highest tag, then most snow; past days skipped', () => {
  const a = series(4, (h) => ({ snowfall: h >= 17 && h <= 22 ? 0.7 : 0, temp: 30 })); // Sat 6"
  const b = series(4, (h) => ({ snowfall: (h >= 41 && h <= 50) ? 0.7 : 0, temp: 30 })); // Sun 10"
  const days = [SAT, SAT + 24 * HOUR];
  const scores = [a, b].map((p) => days.map((d) => scoreDay(p, d)));
  const pick = bestPick(scores, SAT + 8 * HOUR)!;
  assert.equal(pick.resort, 1);
  assert.equal(pick.score.day, SAT + 24 * HOUR);
  assert.equal(pick.score.tag, 'pow');
  // After Sunday noon nothing is left.
  assert.equal(bestPick(scores, SAT + 37 * HOUR), null);
  // 2.6" shows as 3" and counts as Good.
  const c = series(3, (h) => ({ snowfall: h >= 17 && h <= 19 ? 0.7 * 0.866 : 0, temp: 30 }));
  assert.equal(scoreDay(c, SAT).tag, 'good');
});

test('nextNotableSnow finds the first day with 2"+ and the snowiest resort', () => {
  const a = series(4, (h) => ({ snowfall: h >= 60 && h <= 62 ? 0.7 : 0, temp: 30 })); // Sun 12–14: 3"
  const b = series(4, (h) => ({ snowfall: h >= 60 && h <= 64 ? 0.7 : 0, temp: 30 })); // 5"
  const n = nextNotableSnow([a, b], SAT + 8 * HOUR)!;
  assert.equal(n.resort, 1);
  assert.equal(n.day, SAT + 24 * HOUR);
  assert.ok(Math.abs(n.inches - 5) < 1e-6);
  assert.equal(nextNotableSnow([series(4, () => ({}))], SAT), null);
});

test('toPointSeries converts knots, feet visibility and metres', () => {
  const p = toPointSeries({
    times: [0],
    values: { wind_speed_10m: [10], wind_gusts_10m: [20], visibility: [5280], freezing_level_height: [1000], snowfall: [1], temperature_2m: [20], precipitation: [0.1], weather_code: [71] },
    units: { wind_speed_10m: 'kn', wind_gusts_10m: 'kn', visibility: 'ft', freezing_level_height: 'm' },
  });
  assert.ok(Math.abs(p.wind[0]! - 11.5078) < 1e-6);
  assert.equal(p.visMi[0], 1);
  assert.ok(Math.abs(p.freezingFt[0]! - 3280.84) < 1e-6);
  assert.deepEqual(snowLine([7000, null, 500]), [6000, null, 0]);
});

test('reasons and inchText read plainly', () => {
  const p = series(3, (h) => ({ snowfall: h >= 17 && h <= 26 ? 0.7 : 0, temp: 30, gust: 40 }));
  const r = reasons(scoreDay(p, SAT));
  assert.equal(r[0], '10" since 16:00 the day before (≈10:1)');
  assert.match(r[1]!, /gusts to 40 mph 09–13: wind holds likely/);
  assert.equal(inchText(0), '0"');
  assert.equal(inchText(0.4), '0.4"');
  assert.equal(inchText(15.6), '16"');
});

test('chains: parse, rank and summarise a stretch', () => {
  const raw = {
    data: [
      { cc: { inService: 'true', location: { route: 'SR-88', locationName: 'KIRKWOOD', direction: 'East', longitude: '-120.0782', latitude: '38.7004' }, statusData: { status: 'R-2', statusDescription: 'Chains…', statusTimestamp: { statusDate: '2026-12-03', statusTime: '09:57:37' } } } },
      { cc: { inService: 'true', location: { route: 'SR-88', locationName: 'KIRKWOOD', direction: 'West', longitude: '-120.0801', latitude: '38.6999' }, statusData: { status: 'R-1' } } },
      { cc: { inService: 'true', location: { route: 'SR-88', locationName: 'RED LAKE CREEK', direction: 'West', longitude: '-119.955', latitude: '38.71' }, statusData: { status: 'ROAD CLOSED' } } },
      { cc: { inService: 'true', location: { route: 'SR-88', locationName: 'Jct. 395 _ _ _', direction: '', longitude: '-120.5', latitude: '38.4' }, statusData: { status: 'R-0' } } },
      { cc: { location: { route: 'SR-88' } } },
    ],
  };
  const st = parseChains(raw);
  assert.equal(st.length, 4);
  assert.equal(st[0]!.since, '2026-12-03 09:57');
  assert.equal(st[3]!.name, 'Jct. 395');
  assert.equal(statusRank('ROAD CLOSED'), 4);
  assert.equal(statusRank('R-2'), 2);
  assert.equal(statusRank(''), 0);
  const sum = summarizeRoute(st, { district: 10, route: 'SR-88', bbox: [-121, 38.3, -120.07, 38.75] });
  assert.equal(sum.rank, 2); // the closure east of Kirkwood is outside the stretch
  assert.equal(sum.controls.length, 1);
  assert.equal(sum.stations, 3);
  assert.equal(parseChains({}).length, 0);
});

test('avalanche zone forecast: bands, problems by rank, times', () => {
  const fc = parseZoneForecast({
    danger: [{ lower: 1, upper: 3, middle: '2', valid_day: 'current' }, { lower: null, upper: 9, middle: 1, valid_day: 'tomorrow' }],
    forecast_avalanche_problems: [{ name: 'Wind Slab', rank: 2 }, { name: 'Storm Slab', rank: 1 }],
    bottom_line: '<p>Careful</p>',
    published_time: '2026-12-04T14:52:00+00:00',
    expires_time: 'nope',
  });
  assert.deepEqual(fc.danger[0], { day: 'current', upper: 3, middle: 2, lower: 1 });
  assert.deepEqual(fc.danger[1], { day: 'tomorrow', upper: 5, middle: 1, lower: 0 });
  assert.deepEqual(fc.problems, ['Storm Slab', 'Wind Slab']);
  assert.equal(fc.published, Date.UTC(2026, 11, 4, 14, 52));
  assert.equal(fc.expires, null);
  assert.deepEqual(parseZoneForecast(null).danger, []);
  assert.equal(zoneForecastUrl('SAC', 2458), 'https://api.avalanche.org/v2/public/product?type=forecast&center_id=SAC&zone_id=2458');
});
