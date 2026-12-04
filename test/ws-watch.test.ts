import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  HOUR, deriveEvents, heaviestHour, highestHigh, hourKind, nearestTideStation, placeCondition, rainOnset,
  snowByDay, stripCells, summarize, worstSeverity, type Wx, type TideStation,
} from '../src/workspaces/watch/rules.js';

// Fixed "now" on an hour boundary; stamps are the END of each hour (Open-Meteo).
const NOW = Date.UTC(2026, 11, 4, 12, 0);

function wx(hours: number, fill: Partial<Record<string, (i: number) => number | null>>): Wx {
  const times: number[] = [];
  const values: Record<string, (number | null)[]> = {};
  const names = ['precipitation', 'precipitation_probability', 'snowfall', 'temperature_2m', 'wind_gusts_10m', 'wind_speed_10m'];
  for (const n of names) values[n] = [];
  for (let i = 0; i < hours; i++) {
    times.push(NOW + (i + 1) * HOUR); // hour i covers NOW+i h .. NOW+(i+1) h
    for (const n of names) {
      const f = fill[n];
      values[n]!.push(f ? f(i) : n === 'temperature_2m' ? 55 : 0);
    }
  }
  return { times, values };
}

test('hourKind: snow beats rain, tiny amounts are dry', () => {
  const w = wx(3, { precipitation: (i) => [0.005, 0.03, 0.05][i]!, snowfall: (i) => (i === 2 ? 0.2 : 0) });
  assert.deepEqual([0, 1, 2].map((i) => hourKind(w, i)), ['dry', 'rain', 'snow']);
});

test('stripCells: starts at the hour containing `from`, 13 cells', () => {
  const w = wx(30, { precipitation: (i) => (i === 4 ? 0.1 : 0) });
  const cells = stripCells(w, NOW + 30 * 60_000);
  assert.equal(cells.length, 13);
  assert.equal(cells[0]!.start, NOW);
  assert.equal(cells[4]!.kind, 'rain');
});

test('rainOnset: first hour with ≥0.01 in or ≥50 %, within 24 h', () => {
  const byAmount = wx(30, { precipitation: (i) => (i >= 5 ? 0.02 : 0) });
  assert.equal(rainOnset(byAmount, NOW), NOW + 5 * HOUR);
  const byChance = wx(30, { precipitation_probability: (i) => (i === 3 ? 60 : 10) });
  assert.equal(rainOnset(byChance, NOW), NOW + 3 * HOUR);
  const late = wx(40, { precipitation: (i) => (i === 30 ? 0.2 : 0) });
  assert.equal(rainOnset(late, NOW), null);
  // Already raining: onset is "now", not the start of the hour.
  const now = wx(10, { precipitation: () => 0.05 });
  assert.equal(rainOnset(now, NOW + 20 * 60_000), NOW + 20 * 60_000);
});

test('heaviestHour picks the wettest hour', () => {
  const w = wx(24, { precipitation: (i) => [0, 0.02, 0.15, 0.04][i] ?? 0 });
  assert.deepEqual(heaviestHour(w, NOW, NOW + 24 * HOUR), { time: NOW + 2 * HOUR, amount: 0.15 });
  assert.equal(heaviestHour(wx(5, {}), NOW, NOW + 5 * HOUR), null);
});

test('snowByDay groups by the given day key', () => {
  const w = wx(48, { snowfall: (i) => (i < 10 ? 0.3 : i >= 30 && i < 33 ? 0.5 : 0) });
  const utcDay = (t: number) => Math.floor(t / 86400_000) * 86400_000;
  const days = snowByDay(w, NOW, NOW + 48 * HOUR, utcDay);
  assert.equal(days.length, 2);
  assert.ok(Math.abs(days[0]!.inches - 3) < 1e-9);
  assert.ok(Math.abs(days[1]!.inches - 1.5) < 1e-9);
});

test('nearestTideStation: Oakland → Alameda, Kirkwood → none', () => {
  assert.equal(nearestTideStation({ lat: 37.8044, lon: -122.2712 })?.station.id, '9414750');
  assert.equal(nearestTideStation({ lat: 37.7793, lon: -122.4036 })?.station.id, '9414290');
  assert.equal(nearestTideStation({ lat: 38.6849, lon: -120.0652 }), null);
});

test('highestHigh within the window', () => {
  const highs = [{ time: NOW - HOUR, height: 9 }, { time: NOW + 5 * HOUR, height: 6.8 }, { time: NOW + 30 * HOUR, height: 6.9 }, { time: NOW + 80 * HOUR, height: 7.5 }];
  assert.equal(highestHigh(highs, NOW)?.height, 6.9);
});

const ALAMEDA: TideStation = { id: '9414750', name: 'Alameda', lat: 37.772, lon: -122.3, mhhw: 6.6 };

test('deriveEvents: alerts, rain, gusts, frost, snow, tide; merged and sorted', () => {
  const home = wx(72, {
    precipitation: (i) => (i >= 4 && i < 10 ? (i === 7 ? 0.2 : 0.03) : 0),
    wind_gusts_10m: (i) => (i === 8 ? 35 : 10), // 35 kt = 40 mph
  });
  const cabin = wx(72, {
    snowfall: (i) => (i < 4 ? 0.8 : 0),
    temperature_2m: (i) => 40 - (i === 20 ? 12 : 0),
  });
  const flood = { id: 'cfa', event: 'Coastal Flood Advisory', severity: 'Minor' as const, onset: NOW - HOUR, ends: NOW + 30 * HOUR };
  const events = deriveEvents([
    { id: 'home', label: 'Home', wx: home, alerts: [flood], tide: { station: ALAMEDA, highs: [{ time: NOW + 5 * HOUR, height: 6.96 }, { time: NOW + 17 * HOUR, height: 5 }] } },
    { id: 'marina', label: 'Marina', alerts: [flood], tide: { station: ALAMEDA, highs: [{ time: NOW + 5 * HOUR, height: 6.96 }] } },
    { id: 'cabin', label: 'Cabin', wx: cabin, alerts: [{ id: 'wsw', event: 'Winter Storm Warning', severity: 'Severe', onset: NOW + 2 * HOUR, ends: NOW + 100 * HOUR }] },
  ], NOW);

  const kinds = events.map((e) => e.kind);
  assert.deepEqual([...new Set(kinds)].sort(), ['alert', 'alert-end', 'frost', 'gust', 'rain', 'rain-peak', 'snow', 'tide']);
  // Sorted by time.
  for (let i = 1; i < events.length; i++) assert.ok(events[i]!.time >= events[i - 1]!.time);
  // Same alert at two places is one row naming both.
  const cfa = events.find((e) => e.kind === 'alert' && e.text.startsWith('Coastal'))!;
  assert.deepEqual(cfa.places, ['Home', 'Marina']);
  assert.equal(cfa.ongoing, true);
  // Shared tide station is one row.
  const tide = events.filter((e) => e.kind === 'tide');
  assert.equal(tide.length, 1);
  assert.deepEqual(tide[0]!.places, ['Home', 'Marina']);
  // Warning ending beyond the horizon gets no end event.
  assert.equal(events.some((e) => e.kind === 'alert-end' && e.text.startsWith('Winter')), false);
  assert.equal(events.find((e) => e.kind === 'gust')!.text, 'Gusts to 40 mph');
  assert.equal(events.find((e) => e.kind === 'rain')!.time, NOW + 4 * HOUR);
  assert.equal(events.find((e) => e.kind === 'rain-peak')!.time, NOW + 7 * HOUR);
  const frost = events.find((e) => e.kind === 'frost')!;
  assert.match(frost.text, /^Frost, low 28°F /);
  assert.equal(frost.time, NOW + 20 * HOUR);
  assert.equal(worstSeverity(events), 'Severe');
});

test('deriveEvents: same alert for two zones (different ids) is one row', () => {
  const a = { event: 'Coastal Flood Advisory', severity: 'Minor' as const, onset: NOW - HOUR, ends: NOW + 30 * HOUR };
  const events = deriveEvents([
    { id: 'h', label: 'Home', alerts: [{ ...a, id: 'zone1' }] },
    { id: 'o', label: 'Office', alerts: [{ ...a, id: 'zone2' }] },
  ], NOW);
  assert.equal(events.filter((e) => e.kind === 'alert').length, 1);
  assert.deepEqual(events[0]!.places, ['Home', 'Office']);
});

test('deriveEvents: tide at or below MHHW is not an event; quiet weather is empty', () => {
  const events = deriveEvents([
    { id: 'home', label: 'Home', wx: wx(72, {}), alerts: [], tide: { station: ALAMEDA, highs: [{ time: NOW + 5 * HOUR, height: 6.55 }] } },
  ], NOW);
  assert.deepEqual(events, []);
  assert.equal(summarize(events, NOW, 4), 'Nothing flagged at your 4 places in the next 72 h.');
});

test('summarize: alerts first, adjectives per place, nothing-needed time', () => {
  const home = wx(72, { precipitation: (i) => (i >= 4 && i < 8 ? 0.05 : 0), wind_gusts_10m: (i) => (i === 6 ? 40 : 5) });
  const events = deriveEvents([
    { id: 'home', label: 'Home', wx: home },
    { id: 'cabin', label: 'Cabin', wx: wx(72, {}), alerts: [{ id: 'w', event: 'Winter Storm Warning', severity: 'Severe', onset: NOW + 3 * HOUR, ends: null }] },
  ], NOW);
  const s = summarize(events, NOW, 2);
  // Times are local-zone, so match the shape rather than the clock.
  assert.match(s, /^Winter Storm Warning at Cabin from [^;]+; Wet, windy at Home from [^.]+\. Nothing needed before [^.]+\.$/);
});

test('summarize: ongoing alert means no "nothing needed" note', () => {
  const events = deriveEvents([{ id: 'm', label: 'Marina', alerts: [{ id: 'a', event: 'Coastal Flood Advisory', severity: 'Minor', onset: NOW - HOUR, ends: null }] }], NOW);
  assert.equal(summarize(events, NOW, 1), 'Coastal Flood Advisory at Marina.');
});

test('placeCondition ranks alerts over weather', () => {
  const wet = wx(24, { precipitation: (i) => (i === 3 ? 0.1 : 0) });
  assert.equal(placeCondition(wet, [], NOW), 'wet');
  assert.equal(placeCondition(wx(24, {}), [], NOW), 'ok');
  assert.equal(placeCondition(wx(24, { wind_gusts_10m: () => 40 }), [], NOW), 'hazard');
  assert.equal(placeCondition(wet, [{ id: 'a', event: 'x', severity: 'Minor', onset: null, ends: null }], NOW), 'alert');
  assert.equal(placeCondition(wet, [{ id: 'a', event: 'x', severity: 'Severe', onset: null, ends: null }], NOW), 'severe');
  // Alert starting beyond 12 h does not count yet.
  assert.equal(placeCondition(wet, [{ id: 'a', event: 'x', severity: 'Severe', onset: NOW + 20 * HOUR, ends: null }], NOW), 'wet');
});
