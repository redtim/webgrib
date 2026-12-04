import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  alongTrack, bearing, bestRow, buildRoute, cellVerdict, commonBlocker, daylightVerdict, departureTimes, distanceNm,
  etaTimes, explain, interp, interpDir, level, mergeSeries, nearest, planDay, scoreRow, windAgainstCurrent, worst, inDay,
  DEFAULT_LIMITS, type CellConditions, type Trip,
} from '../src/workspaces/water/rules.js';
import { TRIPS, STATIONS, MAX_STATION_KM } from '../src/workspaces/water/trips.js';

const H = 3600_000;
const calm: CellConditions = { wind: 8, gust: 11, windDir: 270, current: 0, floodDir: 60, ebbDir: 240, along: 0, sea: null };

const line: Trip = {
  id: 't',
  name: 'test',
  outAndBack: true,
  key: 1,
  stops: [
    { name: 'A', lat: 37.8, lon: -122.3 },
    { name: 'B', lat: 37.8, lon: -122.4 },
    { name: 'C', lat: 37.8, lon: -122.5, exposed: true },
  ],
};

test('distance and bearing', () => {
  // 1 minute of latitude is 1 nm.
  assert.ok(Math.abs(distanceNm({ lat: 37, lon: -122 }, { lat: 37 + 1 / 60, lon: -122 }) - 1) < 0.01);
  assert.ok(Math.abs(bearing({ lat: 37.8, lon: -122.3 }, { lat: 37.8, lon: -122.4 }) - 270) < 0.1);
  assert.ok(Math.abs(bearing({ lat: 37.8, lon: -122.3 }, { lat: 37.9, lon: -122.3 }) - 0) < 0.1);
});

test('buildRoute: out-and-back visits and reversed shape points', () => {
  const r = buildRoute(line);
  assert.deepEqual(r.visits.map((v) => `${v.name}:${v.dir}`), ['A:start', 'B:out', 'C:out', 'B:back', 'A:back']);
  assert.equal(r.segments.length, 4);
  assert.ok(Math.abs(r.segments[0]!.nm - r.segments[3]!.nm) < 1e-9);
  assert.ok(Math.abs(r.totalNm - 2 * (r.segments[0]!.nm + r.segments[1]!.nm)) < 1e-9);
  assert.ok(Math.abs(r.segments[3]!.course - 90) < 1);
  assert.equal(r.visits[2]!.exposed, true);

  const withVia: Trip = { ...line, stops: [line.stops[0]!, { ...line.stops[1]!, via: [[37.81, -122.35]] }, line.stops[2]!] };
  const rv = buildRoute(withVia);
  assert.deepEqual(rv.segments[0]!.path.map((p) => p.lon), [-122.3, -122.35, -122.4]);
  assert.deepEqual(rv.segments[3]!.path.map((p) => p.lon), [-122.4, -122.35, -122.3]);
  assert.ok(rv.segments[0]!.nm > buildRoute(line).segments[0]!.nm);
});

test('presets: realistic distances, every stop near a current station except where noted', () => {
  const jl = buildRoute(TRIPS[0]!);
  assert.ok(jl.totalNm > 20 && jl.totalNm < 32, `JL trip ${jl.totalNm}`);
  for (const t of TRIPS) {
    for (const s of t.stops) {
      const n = nearest(s, STATIONS)!;
      assert.ok(n.km <= MAX_STATION_KM, `${t.id}/${s.name} nearest ${n.item.id} ${n.km.toFixed(1)} km`);
    }
  }
  const gate = TRIPS[0]!.stops[2]!;
  assert.equal(nearest(gate, STATIONS)!.item.id, 'SFB1201');
});

test('alongTrack: flood with you, ebb against, missing directions', () => {
  // Flood sets 060°, course 060° → full help.
  assert.ok(Math.abs(alongTrack(2, 60, 240, 60)! - 2) < 1e-9);
  // Ebb sets 240°, course 060° → full hindrance.
  assert.ok(Math.abs(alongTrack(-2, 60, 240, 60)! + 2) < 1e-9);
  // Crosswise → ~0.
  assert.ok(Math.abs(alongTrack(2, 60, 240, 150)!) < 1e-9);
  // Only flood given: ebb assumed opposite.
  assert.ok(Math.abs(alongTrack(-1, 60, null, 240)! - 1) < 1e-9);
  assert.equal(alongTrack(1, null, null, 0), null);
  assert.equal(alongTrack(null, 60, 240, 0), null);
});

test('etaTimes: still water is distance / speed; current speeds up or slows down', () => {
  const r = buildRoute(line);
  const t0 = Date.UTC(2026, 11, 5, 18);
  const still = etaTimes(t0, r.segments, 5);
  const expected = t0 + (r.totalNm / 5) * H;
  assert.ok(Math.abs(still.at(-1)! - expected) < 1000);
  assert.equal(still.length, r.visits.length);
  const helped = etaTimes(t0, r.segments, 5, () => 1);
  const hindered = etaTimes(t0, r.segments, 5, () => -1);
  assert.ok(Math.abs(helped.at(-1)! - (t0 + (r.totalNm / 6) * H)) < 1000);
  assert.ok(Math.abs(hindered.at(-1)! - (t0 + (r.totalNm / 4) * H)) < 1000);
  // Foul current stronger than the boat: floored at 1 kt, still finishes.
  const stuck = etaTimes(t0, r.segments, 2, () => -5);
  assert.ok(Math.abs(stuck.at(-1)! - (t0 + r.totalNm * H)) < 1000);
});

test('interp and interpDir', () => {
  const ts = [0, 10, 20];
  assert.equal(interp(ts, [0, 10, null], 5), 5);
  assert.equal(interp(ts, [0, 10, null], 15), null);
  assert.equal(interp(ts, [0, 10, null], 10), 10);
  assert.equal(interp(ts, [0, 10, 20], 25), null);
  const d = interpDir([0, 10], [350, 10], 5)!;
  assert.ok(d < 1 || d > 359, `wrapped direction ${d}`);
});

test('mergeSeries: HRRR first, blend beyond', () => {
  const times = [0, 1, 2, 3];
  const m = mergeSeries(times, { times: [0, 1, 2, 3], values: [5, 6, null, null] }, { times, values: [1, 2, 3, null] });
  assert.deepEqual(m.values, [5, 6, 3, null]);
  assert.deepEqual(m.from, ['primary', 'primary', 'fallback', null]);
  assert.deepEqual(mergeSeries(times, null, { times, values: [1, 2, 3, 4] }).values, [1, 2, 3, 4]);
});

test('level and worst', () => {
  assert.equal(level(20, 25), 'go');
  assert.equal(level(22, 25), 'marginal');
  assert.equal(level(25, 25), 'marginal');
  assert.equal(level(26, 25), 'over');
  assert.equal(level(null, 25), 'none');
  assert.equal(worst(['go', 'marginal', 'go']), 'marginal');
  assert.equal(worst(['go', 'nogo', 'over']), 'over');
  assert.equal(worst([]), 'none');
});

test('windAgainstCurrent: ebb out the Gate against a westerly', () => {
  const gate = { floodDir: 61, ebbDir: 239 };
  assert.equal(windAgainstCurrent({ windFrom: 270, windKt: 15, currentKt: -2, ...gate }), true);
  assert.equal(windAgainstCurrent({ windFrom: 270, windKt: 15, currentKt: -1.2, ...gate }), false); // weak ebb
  assert.equal(windAgainstCurrent({ windFrom: 270, windKt: 10, currentKt: -2.5, ...gate }), false); // light wind
  assert.equal(windAgainstCurrent({ windFrom: 270, windKt: 18, currentKt: 2.5, ...gate }), false); // flood runs with the westerly
  assert.equal(windAgainstCurrent({ windFrom: 60, windKt: 15, currentKt: 2, ...gate }), true); // flood against an easterly
  assert.equal(windAgainstCurrent({ windFrom: 270, windKt: 15, currentKt: -2, floodDir: null, ebbDir: null }), null);
});

test('cellVerdict: limits, margin and chop', () => {
  const lim = DEFAULT_LIMITS;
  assert.equal(cellVerdict(calm, lim).verdict, 'go');
  const gusty = cellVerdict({ ...calm, wind: 20, gust: 27 }, lim);
  assert.equal(gusty.verdict, 'marginal');
  assert.match(gusty.reasons[0]!, /gusts 27/);
  const over = cellVerdict({ ...calm, wind: 27, gust: 33 }, lim);
  assert.equal(over.verdict, 'over');
  const seas = cellVerdict({ ...calm, sea: 7.2 }, lim);
  assert.equal(seas.verdict, 'over');
  assert.match(seas.reasons[0]!, /seas 7.2/);
  const chop = cellVerdict({ ...calm, wind: 14, gust: 18, current: -2.4 }, lim);
  assert.equal(chop.verdict, 'marginal');
  assert.equal(chop.chop, true);
  assert.match(chop.reasons[0]!, /ebb 2.4 kt against 14 kt wind/);
  assert.equal(cellVerdict({ ...calm, wind: null, gust: null }, lim).verdict, 'none');
});

test('daylightVerdict', () => {
  const sunrise = 7 * H;
  const sunset = 17 * H;
  assert.equal(daylightVerdict(8 * H, 16 * H, sunrise, sunset).verdict, 'go');
  assert.equal(daylightVerdict(8 * H, 17.25 * H, sunrise, sunset).verdict, 'marginal');
  assert.equal(daylightVerdict(8 * H, 18 * H, sunrise, sunset).verdict, 'nogo');
  assert.equal(daylightVerdict(6 * H, 12 * H, sunrise, sunset).verdict, 'nogo');
  assert.equal(daylightVerdict(6.75 * H, 12 * H, sunrise, sunset).verdict, 'marginal');
  assert.equal(daylightVerdict(8 * H, 20 * H, null, null).verdict, 'go');
});

test('departureTimes: 06:00–15:00 every 30 min', () => {
  const d = new Date(2026, 11, 5);
  const ts = departureTimes(d.getTime());
  assert.equal(ts.length, 19);
  assert.equal(new Date(ts[0]!).getHours(), 6);
  assert.equal(new Date(ts.at(-1)!).getHours(), 15);
  assert.equal(ts[1]! - ts[0]!, 30 * 60_000);
});

test('inDay picks the event inside the local day', () => {
  assert.equal(inDay([1, 5 * H, 30 * H], 24 * H), 30 * H);
  assert.equal(inDay([null, 2 * H], 24 * H), null);
});

/**
 * Synthetic day: wind builds from 8 kt at 09:00 to 30 kt at 15:00 at the
 * exposed stop C (half that elsewhere). Early departures are dark, late ones
 * windy, the best is in between.
 */
function syntheticPlan(limits = DEFAULT_LIMITS) {
  const route = buildRoute(line);
  const day = new Date(2026, 11, 5).getTime();
  const sunrise = day + 7.25 * H;
  const sunset = day + 16.9 * H;
  const windAt = (t: number) => Math.max(8, 8 + ((t - day - 9 * H) / H) * (22 / 6));
  const rows = planDay({
    route,
    departures: departureTimes(day),
    limits,
    now: day,
    sunrise,
    sunset,
    sample: (i, t) => {
      const w = route.visits[i]!.exposed ? windAt(t) : windAt(t) * 0.6;
      return { ...calm, wind: w, gust: w * 1.25, sea: route.visits[i]!.exposed ? 3 : null };
    },
  });
  return { route, rows, day };
}

test('planDay + bestRow: dark early, windy late, best in between', () => {
  const { route, rows, day } = syntheticPlan();
  assert.equal(rows.length, 19);
  assert.equal(rows[0]!.verdict, 'nogo'); // 06:00, before first light
  assert.match(rows[0]!.reasons[0]!, /first light/);
  const last = rows.at(-1)!;
  assert.ok(last.verdict === 'over' || last.verdict === 'nogo');
  const b = bestRow(rows);
  assert.ok(b > 0);
  assert.equal(rows[b]!.verdict, 'go');
  // The best row returns before sunset and is the earliest daylight start (wind only builds).
  assert.ok(rows[b]!.etas.at(-1)! <= day + 16.9 * H);
  assert.equal(new Date(rows[b]!.depart).getHours() * 60 + new Date(rows[b]!.depart).getMinutes(), 7 * 60 + 30);
  assert.equal(rows[b]!.etas.length, route.visits.length);
});

test('bestRow skips past departures', () => {
  const { rows } = syntheticPlan();
  const b = bestRow(rows);
  const marked = rows.map((r, i) => (i <= b ? { ...r, past: true } : r));
  const b2 = bestRow(marked);
  assert.ok(b2 > b);
  assert.equal(bestRow(rows.map((r) => ({ ...r, past: true }))), -1);
});

test('explain builds a reason from the data', () => {
  const { route, rows } = syntheticPlan();
  const b = bestRow(rows);
  const fmt = (t: number) => `${new Date(t).getHours()}:${String(new Date(t).getMinutes()).padStart(2, '0')}`;
  const text = explain(rows, b, route, 1, fmt);
  assert.match(text, /Light wind all trip \(at most 9 kt, gusts 11\)/);
  assert.match(text, /^Near slack at B/);
  assert.match(text, /Leaving at \d+:\d\d: wind 2\d kt at C\./);
});

test('explain mentions current with/against at the key stop', () => {
  const route = buildRoute(line);
  const day = new Date(2026, 11, 5).getTime();
  const rows = planDay({
    route,
    departures: [day + 10 * H],
    limits: DEFAULT_LIMITS,
    now: day,
    sunrise: null,
    sunset: null,
    sample: (i) => ({ ...calm, current: route.visits[i]!.dir === 'back' ? -1.8 : 1.6, along: route.visits[i]!.dir === 'back' ? 1.8 : 1.6 }),
  });
  const text = explain(rows, 0, route, 1, () => 'T');
  assert.match(text, /^Flood 1.6 kt with you at B T; ebb 1.8 kt with you at B T \(return\)\./);
});

test('nothing works: commonBlocker names the usual limit', () => {
  const { rows } = syntheticPlan({ ...DEFAULT_LIMITS, windKt: 5, gustKt: 6 });
  assert.equal(rows.filter((r) => r.verdict === 'go' || r.verdict === 'marginal').length, 0);
  const blocker = commonBlocker(rows);
  assert.ok(blocker && /(wind|gusts|dark|light)/.test(blocker), String(blocker));
});

test('scoreRow prefers returning in daylight when otherwise equal', () => {
  const cells = [{ verdict: 'marginal', ratio: 0.9, chop: false, reasons: [] }] as never;
  assert.ok(scoreRow('marginal', cells, 4, 'go') < scoreRow('marginal', cells, 4, 'marginal'));
});
