process.env.TZ = 'America/Los_Angeles';

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ROUTES, ACTIVITIES } from '../src/workspaces/trail/routes.js';
import {
  buildStops, routeStats, stopMinutes, issuesAt, evaluateStart, pickBest, pickBestDay, advise, startTimes,
  routeSamples, wetnessTrack, wetState, wetnessSummary, WET, type Conditions, type EvalInput, type StartEval,
} from '../src/workspaces/trail/rules.js';

const H = 3600_000;
const calm: Conditions = { pop: 0, precip: 0, gustMph: 10, windMph: 5, cape: 0, tempF: 60, aqi: 20 };
const DAY = new Date(2026, 11, 6).getTime(); // Sun 6 Dec, local midnight
const sun = { rise: DAY + 7 * H + 10 * 60_000, set: DAY + 16 * H + 50 * 60_000 };

test('route presets: plausible lengths and climbs from coordinates', () => {
  const [jm, tam, diablo] = ROUTES.map((r) => routeStats(buildStops(r)));
  assert.ok(jm!.miles > 6 && jm!.miles < 14, `JM ${jm!.miles}`);
  assert.ok(tam!.miles > 12 && tam!.miles < 18, `Tam ${tam!.miles}`);
  assert.ok(diablo!.miles > 10 && diablo!.miles < 16, `Diablo ${diablo!.miles}`);
  assert.equal(diablo!.gainFt, 3849 - 600);
});

test('buildStops: loops close and out-and-backs mirror', () => {
  const jm = buildStops(ROUTES[0]!);
  assert.equal(jm[0]!.pointIndex, jm[jm.length - 1]!.pointIndex);
  const tam = buildStops(ROUTES[1]!);
  assert.equal(tam.length, 7);
  assert.equal(tam[3]!.name, 'East Peak');
  assert.equal(tam[6]!.pointIndex, 0);
  for (let i = 1; i < tam.length; i++) assert.ok(tam[i]!.mi > tam[i - 1]!.mi);
});

test('stopMinutes: hiking is slower than riding and climbs cost time', () => {
  const stops = buildStops(ROUTES[2]!);
  const mtb = stopMinutes(stops, ACTIVITIES[0]!, 7);
  const hike = stopMinutes(stops, ACTIVITIES[1]!, 2.8);
  assert.ok(hike.at(-1)! > mtb.at(-1)!);
  // Climbing to the summit takes longer than descending the same miles.
  assert.ok(mtb[3]! - mtb[0]! > mtb[6]! - mtb[3]!);
});

test('issuesAt: thresholds', () => {
  const t = DAY + 10 * H;
  assert.deepEqual(issuesAt(calm, t, 'X', true, sun), []);
  assert.equal(issuesAt({ ...calm, pop: 55 }, t, 'X', false, sun)[0]!.label, 'Showers');
  assert.equal(issuesAt({ ...calm, precip: 0.03 }, t, 'X', false, sun)[0]!.verdict, 'over');
  assert.equal(issuesAt({ ...calm, pop: 35 }, t, 'X', false, sun)[0]!.verdict, 'marginal');
  assert.equal(issuesAt({ ...calm, gustMph: 32 }, t, 'X', true, sun)[0]!.label, 'Ridge gusty');
  assert.equal(issuesAt({ ...calm, gustMph: 32 }, t, 'X', false, sun).length, 0, 'gusts only matter when exposed');
  assert.equal(issuesAt({ ...calm, gustMph: 41 }, t, 'X', true, sun)[0]!.verdict, 'over');
  const lightning = issuesAt({ ...calm, cape: 900, pop: 25 }, t, 'X', false, sun);
  assert.ok(lightning.some((i) => i.code === 'lightning'));
  assert.equal(issuesAt({ ...calm, cape: 900, pop: 10 }, t, 'X', false, sun).length, 0);
  assert.equal(issuesAt({ ...calm, tempF: 92 }, t, 'X', false, sun)[0]!.code, 'heat');
  assert.equal(issuesAt(calm, DAY + 6 * H, 'X', false, sun)[0]!.code, 'dark');
  assert.equal(issuesAt({ ...calm, aqi: 120 }, t, 'X', false, sun)[0]!.verdict, 'marginal');
  assert.equal(issuesAt({ ...calm, aqi: 160 }, t, 'X', false, sun)[0]!.verdict, 'over');
});

function input(sample: EvalInput['sample']): EvalInput {
  const stops = buildStops(ROUTES[0]!);
  return { stops, minutes: stopMinutes(stops, ACTIVITIES[0]!, 7), sample, sunFor: () => sun, now: DAY };
}

test('routeSamples: covers stops and fills long legs', () => {
  const inp = input(() => calm);
  const pos = routeSamples(inp.stops, inp.minutes, DAY + 8 * H, 30);
  assert.ok(pos.length >= inp.stops.length);
  for (let i = 1; i < pos.length; i++) assert.ok(pos[i]!.t > pos[i - 1]!.t);
});

test('evaluateStart: ridge gusts arriving later make later starts worse', () => {
  const ridge = ROUTES[0]!.waypoints.findIndex((w) => w.exposed);
  const gustsFrom = DAY + 10.5 * H;
  const inp = input((pi, t) => ({ ...calm, gustMph: pi === ridge && t >= gustsFrom ? 34 : 12 }));
  const evals = startTimes(DAY, [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]).map((s) => evaluateStart(s, inp));
  const best = pickBest(evals);
  assert.equal(evals[best]!.verdict, 'go');
  assert.ok(evals[best]!.start >= sun.rise - 20 * 60_000, 'avoids the dark start');
  const tenAm = evals[4]!;
  assert.equal(tenAm.label, 'Ridge gusty');
  assert.equal(evals[0]!.label, 'Dark');
  const a = advise([evals], 0);
  assert.match(a.headline, /^Best start Sun 0\d:00 · done by \d\d:\d\d$/);
  assert.match(a.reason, /mph gusts arrive/);
});

test('evaluateStart: missing data → none, past starts skipped', () => {
  const inp = input(() => null);
  const e = evaluateStart(DAY + 9 * H, inp);
  assert.equal(e.verdict, 'none');
  assert.equal(pickBest([e]), -1);
  const past = evaluateStart(DAY + 9 * H, { ...input(() => calm), now: DAY + 12 * H });
  assert.ok(past.past);
});

test('advise: rainy day suggests the better day', () => {
  const wet = input(() => ({ ...calm, pop: 80, precip: 0.1 }));
  const dry = input(() => calm);
  const d0 = startTimes(DAY, [8, 9, 10]).map((s) => evaluateStart(s, wet));
  const d1 = startTimes(DAY + 24 * H, [8, 9, 10]).map((s) => evaluateStart(s, dry));
  assert.equal(pickBestDay([d0, d1]), 1);
  const a = advise([d0, d1], 0);
  assert.equal(a.verdict, 'over');
  assert.equal(a.betterDay, 1);
  assert.match(a.reason, /Better day: Mon/);
});

test('evaluateStart: muddy trail is marginal', () => {
  const inp: EvalInput = { ...input(() => calm), wetAt: () => 0.4 };
  const e: StartEval = evaluateStart(DAY + 10 * H, inp);
  assert.equal(e.verdict, 'marginal');
  assert.equal(e.label, 'Muddy trail');
});

test('wetness: rain wets, sun and time dry', () => {
  const precip = [1, ...Array(119).fill(0)];
  const winter = wetnessTrack(precip, Array(120).fill(0.002));
  const summer = wetnessTrack(precip, Array(120).fill(0.01));
  assert.equal(wetState(winter[0]!), 'Muddy');
  assert.ok(winter[48]! < winter[24]!);
  assert.ok(summer[24]! < winter[24]!, 'more ET0 dries faster');
  assert.equal(wetState(0), 'Dry');
  assert.equal(wetState(WET.TACKY), 'Tacky');
});

test('wetnessSummary: 72 h rain, dry-by and next rain', () => {
  const times = Array.from({ length: 144 }, (_, i) => DAY + i * H);
  const precip: number[] = Array(144).fill(0);
  precip[60] = 0.5; // rain 12 h before "now"
  precip[130] = 0.1; // forecast rain later
  const et0 = Array(144).fill(0.004);
  const now = times[72]!;
  const s = wetnessSummary(times, precip, et0, now);
  assert.equal(s.rain72, 0.5);
  assert.ok(Math.abs(s.rainAhead - 0.1) < 1e-9);
  assert.notEqual(s.state, 'Dry');
  assert.ok(s.dryBy != null && s.dryBy > now);
  assert.equal(s.nextRain, times[130]);
});
