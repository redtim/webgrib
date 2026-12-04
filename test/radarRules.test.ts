process.env.TZ = 'America/Los_Angeles';

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearRadarParams, clockTime, expertSubtitle, radarStatus, coverageOffScreen, hourMark, initialRadarView, legendEnds, nearestSlot, overlayState, overlayVisible, pastBarView, RADAR_LAYER_PARAM,
  scanLabel, shortListIds, tickPositions, writeRadarParams,
} from '../src/demo/radar/rules.js';
import { liveView, NOW } from './radarFakes.js';

const slot = (time: number) => ({ key: String(time), time, loaded: true });

const ADDRESS = 'https://x.test/webgrib/?layer=wind&overlays=particles,lightning&t=2026120318&level=2&model=gfs#7/37/-122';

const pastView = liveView({
  mode: 'archive', site: 'KTLX', product: 'VEL', date: '2013-05-20',
  range: { from: Date.UTC(2013, 4, 20, 19, 30), to: Date.UTC(2013, 4, 20, 20, 45) },
});

test('the radar layer is named nexrad', () => {
  assert.equal(RADAR_LAYER_PARAM, 'nexrad');
});

test('initialRadarView takes the site from the link, then the stored one, then KMUX', () => {
  assert.equal(initialRadarView('?site=ktlx', 'KLWX', NOW).site, 'KTLX');
  assert.equal(initialRadarView('', 'KLWX', NOW).site, 'KLWX');
  assert.equal(initialRadarView('', null, NOW).site, 'KMUX');
  assert.equal(initialRadarView('', 'nonsense', NOW).site, 'KMUX');
});

test('a bad site or range in a link falls back', () => {
  const view = initialRadarView('?site=zz&mode=archive&from=abc&to=def', 'KLWX', NOW);
  assert.equal(view.site, 'KLWX');
  assert.equal(view.range, null);
  assert.equal(view.mode, 'archive');
});

test('writeRadarParams keeps overlays, t, level, model and the hash', () => {
  const url = new URL(ADDRESS);
  writeRadarParams(url, liveView({ site: 'KTLX', product: 'VEL' }));
  assert.equal(url.searchParams.get('layer'), 'nexrad');
  assert.equal(url.searchParams.get('site'), 'KTLX');
  assert.equal(url.searchParams.get('product'), 'VEL');
  assert.equal(url.searchParams.get('overlays'), 'particles,lightning');
  assert.equal(url.searchParams.get('t'), '2026120318');
  assert.equal(url.searchParams.get('level'), '2');
  assert.equal(url.searchParams.get('model'), 'gfs');
  assert.equal(url.hash, '#7/37/-122');
});

test('writeRadarParams in past records the day and range, and in live removes them', () => {
  const url = new URL(ADDRESS);
  writeRadarParams(url, pastView);
  assert.equal(url.searchParams.get('mode'), 'archive');
  assert.equal(url.searchParams.get('date'), '2013-05-20');
  assert.equal(url.searchParams.get('tz'), 'utc');
  assert.equal(url.searchParams.get('from'), '2013-05-20T19:30:00.000Z');
  assert.equal(url.searchParams.get('to'), '2013-05-20T20:45:00.000Z');
  writeRadarParams(url, liveView());
  for (const name of ['mode', 'date', 'tz', 'from', 'to']) assert.equal(url.searchParams.get(name), null, name);
});

test('a past address with no range drops the old from and to', () => {
  const url = new URL(ADDRESS);
  writeRadarParams(url, pastView);
  writeRadarParams(url, { ...pastView, range: null });
  assert.equal(url.searchParams.get('from'), null);
  assert.equal(url.searchParams.get('to'), null);
});

test('clearRadarParams removes only radar names', () => {
  const url = new URL(ADDRESS);
  writeRadarParams(url, pastView);
  clearRadarParams(url);
  assert.deepEqual([...url.searchParams.keys()].sort(), ['level', 'model', 'overlays', 't']);
  assert.equal(url.hash, '#7/37/-122');

  const other = new URL(ADDRESS);
  clearRadarParams(other);
  assert.equal(other.searchParams.get('layer'), 'wind');
});

const OVERLAYS = ['particles', 'isobars', 'lightning', 'waterlevels', 'tidepredictions', 'currentpredictions', 'wavebuoys'];

test('overlayState is allowed for every id when off', () => {
  for (const id of OVERLAYS) assert.deepEqual(overlayState(id, 'off'), { allowed: true, note: '' }, id);
});

test('forecast overlays are off with radar, live or past', () => {
  for (const phase of ['live', 'past'] as const) {
    for (const id of ['particles', 'isobars']) {
      assert.deepEqual(overlayState(id, phase), { allowed: false, note: 'Off with radar' }, `${id} ${phase}`);
    }
  }
});

test('current-time overlays show in live and are Live only in past', () => {
  for (const id of OVERLAYS.slice(2)) {
    assert.deepEqual(overlayState(id, 'live'), { allowed: true, note: '' }, id);
    assert.deepEqual(overlayState(id, 'past'), { allowed: false, note: 'Live only' }, id);
  }
});

test('shortListIds is the short layer list plus lightning and the overlays switched on', () => {
  assert.deepEqual(shortListIds([]), {
    layers: ['nexrad', 'refc', 'wind', 'gust', 'temperature', 'prate', 'cloud-cover', 'vis'],
    overlays: ['lightning'],
  });
  assert.deepEqual(shortListIds(['lightning', 'wavebuoys']).overlays, ['lightning', 'wavebuoys']);
});

test('tickPositions places scans by time', () => {
  assert.deepEqual(tickPositions([slot(0), slot(25), slot(100)]), [0, 25, 100]);
});

test('tickPositions handles one, none and equal times', () => {
  assert.deepEqual(tickPositions([slot(5)]), [100]);
  assert.deepEqual(tickPositions([]), []);
  assert.deepEqual(tickPositions([slot(5), slot(5)]), [100, 100]);
});

test('nearestSlot picks the closest tick, the earlier one on a tie', () => {
  assert.equal(nearestSlot([0, 25, 100], 30), 1);
  assert.equal(nearestSlot([0, 25, 100], 90), 2);
  assert.equal(nearestSlot([0, 50], 25), 0);
  assert.equal(nearestSlot([], 50), -1);
});

test('scanLabel in live gives date, 12-hour time, zone and age', () => {
  const view = liveView({ zone: 'local' });
  const time = Date.parse('2026-11-26T16:14:00Z');
  assert.deepEqual(scanLabel(time, view, 9, 10, time + 12 * 60_000), {
    main: 'Thu, Nov 26 · 8:14 AM',
    sub: 'PST · 12 min ago',
    past: false,
  });
});

test('scanLabel in past gives the year and the place in the loop', () => {
  const time = Date.parse('2013-05-20T20:12:00Z');
  assert.deepEqual(scanLabel(time, pastView, 9, 17, NOW.getTime()), {
    main: 'May 20, 2013 · 8:12 PM',
    sub: 'UTC · scan 10 of 17',
    past: true,
  });
});

test('scanLabel never reports a negative age', () => {
  const time = NOW.getTime() + 30_000;
  assert.equal(scanLabel(time, liveView(), 0, 1, NOW.getTime()).sub, 'UTC · 0 min ago');
});

test('hourMark is a short 12-hour clock', () => {
  const at = (hour: number) => hourMark(Date.UTC(2013, 4, 20, hour), 'utc');
  assert.deepEqual([0, 3, 12, 21].map(at), ['12a', '3a', '12p', '9p']);
  assert.equal(hourMark(Date.UTC(2013, 4, 20, 19), 'local'), '12p');
});

const california = { west: -125, south: 32, east: -114, north: 42 };

test('coverageOffScreen is true for an Oklahoma radar over a California view', () => {
  assert.equal(coverageOffScreen({ latitude: 35.33, longitude: -97.28 }, 460_000, california), true);
});

test('coverageOffScreen is false when any part of the circle is in view', () => {
  // Inside the view.
  assert.equal(coverageOffScreen({ latitude: 37.16, longitude: -121.9 }, 460_000, california), false);
  // About 300 km east of the view's edge.
  assert.equal(coverageOffScreen({ latitude: 37, longitude: -110.6 }, 460_000, california), false);
  // A view wholly inside the circle.
  assert.equal(
    coverageOffScreen({ latitude: 35.33, longitude: -97.28 }, 460_000, { west: -97.5, south: 35.2, east: -97, north: 35.5 }),
    false,
  );
});

test('coverageOffScreen copes with a map panned a whole turn round', () => {
  const wrapped = { ...california, west: california.west - 360, east: california.east - 360 };
  assert.equal(coverageOffScreen({ latitude: 37.16, longitude: -121.9 }, 460_000, wrapped), false);
});

test('legendEnds names the ends of each easy-mode scale', () => {
  assert.deepEqual(legendEnds('VEL', 'kt'), { low: 'Toward', mid: 'kt', high: 'Away' });
  assert.deepEqual(legendEnds('REF', 'kt'), { low: 'Light', mid: 'dBZ', high: 'Intense' });
});

test('clockTime is a 12-hour time in the view zone', () => {
  const at = Date.UTC(2013, 4, 20, 19, 34);
  assert.equal(clockTime(at, 'utc'), '7:34 PM');
  assert.equal(clockTime(at, 'local'), '12:34 PM');
});

test('overlayVisible only where the box is checked and the phase allows it', () => {
  const allowed = {
    off: OVERLAYS,
    live: ['lightning', 'waterlevels', 'tidepredictions', 'currentpredictions', 'wavebuoys'],
    past: [] as string[],
  };
  for (const phase of ['off', 'live', 'past'] as const) {
    for (const id of OVERLAYS) {
      assert.equal(overlayVisible(true, id, phase), allowed[phase].includes(id), `${id} ${phase}`);
      assert.equal(overlayVisible(false, id, phase), false, `${id} ${phase} unchecked`);
    }
  }
});

const held = { loading: 0, slots: [slot(1), slot(2)], loadedRange: null };

test('pastBarView is choosing until something is loading or loaded', () => {
  assert.equal(pastBarView({ loading: 0, slots: [], loadedRange: null }, false), 'choosing');
});

test('pastBarView is loading while scans are still arriving', () => {
  assert.equal(pastBarView({ ...held, loading: 2 }, false), 'loading');
});

test('pastBarView is loaded once downloading ends, complete or cancelled', () => {
  assert.equal(pastBarView({ ...held, loadedRange: { from: 1, to: 2 } }, false), 'loaded');
  assert.equal(pastBarView(held, false), 'loaded');
});

test('pastBarView is choosing again while the range is being changed', () => {
  assert.equal(pastBarView(held, true), 'choosing');
});

test('expertSubtitle names the site, tilt and VCP, as far as they are known', () => {
  assert.equal(expertSubtitle('KLWX', 0.5, 215), 'KLWX · 0.5° · VCP 215');
  assert.equal(expertSubtitle('KLWX', null, null), 'KLWX');
});

const quiet = { view: liveView(), frame: null, problem: '', loading: 0, day: { scans: [], bounds: [0, 1] as [number, number], message: '', failed: false } };

test('radarStatus is empty when there is nothing to report', () => {
  assert.equal(radarStatus(quiet), '');
});

test('radarStatus reports the problem and the day message', () => {
  assert.equal(radarStatus({ ...quiet, problem: 'Out of memory', day: { ...quiet.day, message: 'No scans on this day' } }),
    'Out of memory\nNo scans on this day');
});

test('radarStatus says when the scan in view lacks the product', () => {
  const frame = { grids: { REF: {} } } as never;
  assert.equal(radarStatus({ ...quiet, frame, view: liveView({ product: 'VEL' }) }), 'No velocity in this scan');
  assert.equal(radarStatus({ ...quiet, frame }), '');
});
