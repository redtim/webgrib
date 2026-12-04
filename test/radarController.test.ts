import { test } from 'node:test';
import assert from 'node:assert/strict';

import { RadarController } from '../src/radar/controller.js';
import { fakeDeps, flush, keys, liveView, scan } from './radarFakes.js';

const REFRESH = 60_000;

/** A started live controller whose listing of `count` scans has answered. */
async function live(count = 10, view = liveView()) {
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, view);
  radar.start();
  fake.recent[0]!.resolve(keys(view.site, count));
  await flush();
  return { fake, radar, all: keys(view.site, count) };
}

test('start lists and loads the newest 10 scans, newest first', async () => {
  const { fake, radar, all } = await live();
  assert.deepEqual(fake.recent[0]!.args.slice(0, 2), ['KMUX', 10]);
  assert.deepEqual(fake.loads[0]!.keys, [...all].reverse());
  const snapshot = radar.snapshot();
  assert.equal(snapshot.loading, 10);
  assert.deepEqual(snapshot.slots.map((s) => [s.key, s.loaded]), all.map((k) => [k, false]));
});

test('a delivered scan becomes the frame and marks its slot loaded', async () => {
  const { fake, radar, all } = await live();
  fake.loads[0]!.handlers.scan(scan(all[9]!));
  const snapshot = radar.snapshot();
  assert.equal(snapshot.frame?.key, all[9]);
  assert.equal(snapshot.index, 9);
  assert.equal(snapshot.loading, 9);
  assert.equal(snapshot.slots[9]!.loaded, true);
});

test('opens paused on the newest scan', async () => {
  const { fake, radar } = await live();
  fake.deliver();
  await flush();
  assert.equal(radar.snapshot().playing, false);
  assert.equal(radar.snapshot().index, 9);
});

test('no scans reports the site', async () => {
  const { radar } = await live(0);
  assert.equal(radar.snapshot().problem, 'No scans from KMUX since yesterday (UTC)');
  assert.equal(radar.snapshot().loading, 0);
});

test('a failed listing shows its message and the next tick retries', async (t) => {
  t.mock.method(console, 'error', () => {});
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, liveView());
  radar.start();
  fake.recent[0]!.reject(new Error('Radar file listing failed (HTTP 503)'));
  await flush();
  assert.equal(radar.snapshot().problem, 'Radar file listing failed (HTTP 503)');
  fake.tick(REFRESH);
  assert.equal(fake.recent.length, 2);
});

test('refresh runs every 60 s and only once at a time', () => {
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, liveView());
  radar.start();
  radar.start();
  assert.equal(fake.timers.length, 1);
  fake.tick(REFRESH);
  assert.equal(fake.recent.length, 1);
  assert.equal(fake.timers.length, 1);
});

test('changing site drops late results from the old one', async () => {
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, liveView());
  radar.start();
  radar.setSite('KTLX');
  fake.recent[0]!.resolve(keys('KMUX', 3));
  await flush();
  assert.equal(fake.loads.length, 0);
  fake.recent[1]!.resolve(keys('KTLX', 3));
  await flush();
  radar.setSite('KLWX');
  fake.loads[0]!.handlers.scan(scan(keys('KTLX', 3)[0]!));
  assert.equal(radar.snapshot().frame, null);
});

test('changing site keeps playing in live', async () => {
  const { fake, radar } = await live();
  fake.deliver();
  radar.setPlaying(true);
  radar.setSite('KTLX');
  assert.equal(radar.snapshot().playing, true);
});

test('a loop of one scan pauses and reloads', async () => {
  const { fake, radar } = await live();
  fake.deliver();
  await flush();
  radar.setPlaying(true);
  radar.setLoopLength(1);
  assert.equal(radar.snapshot().playing, false);
  assert.deepEqual(fake.recent[1]!.args.slice(0, 2), ['KMUX', 1]);
});

test('stop cancels the load, clears timers and frees frames', async () => {
  const { fake, radar, all } = await live();
  fake.loads[0]!.handlers.scan(scan(all[9]!));
  radar.setPlaying(true);
  radar.stop();
  fake.loads[0]!.handlers.scan(scan(all[8]!));
  fake.sites[0]!.resolve(['KTLX']);
  await flush();
  const snapshot = radar.snapshot();
  assert.equal(snapshot.active, false);
  assert.equal(snapshot.playing, false);
  assert.deepEqual(snapshot.slots, []);
  assert.equal(snapshot.frame, null);
  assert.deepEqual(snapshot.sites, ['KMUX']);
  assert.equal(fake.timers.length, 0);
});

test('a listing that answers after stop loads nothing', async () => {
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, liveView());
  radar.start();
  radar.stop();
  fake.recent[0]!.resolve(keys('KMUX', 3));
  await flush();
  assert.equal(fake.loads.length, 0);
});

test("a failed scan's slot disappears once loading ends", async (t) => {
  t.mock.method(console, 'error', () => {});
  const { fake, radar, all } = await live(3);
  const { handlers, end } = fake.loads[0]!;
  handlers.scan(scan(all[2]!));
  handlers.failed(all[1]!, 'boom');
  assert.equal(radar.snapshot().slots.length, 3);
  handlers.scan(scan(all[0]!));
  end('done');
  await flush();
  assert.deepEqual(radar.snapshot().slots.map((s) => s.key), [all[0], all[2]]);
  assert.equal(radar.snapshot().problem, 'boom');
});

test('seek to an unloaded slot goes to the nearest loaded one, ties to the earlier', async () => {
  const { fake, radar, all } = await live(5);
  for (const i of [4, 2, 0]) fake.loads[0]!.handlers.scan(scan(all[i]!));
  radar.seek(1);
  assert.equal(radar.snapshot().index, 0);
  radar.seek(3);
  assert.equal(radar.snapshot().index, 2);
});

test('playback steps with frameDelay timing and wraps', async () => {
  const { fake, radar } = await live(3);
  fake.deliver();
  radar.setPlaying(true);
  assert.equal(radar.snapshot().index, 0);
  fake.tick(300);
  assert.equal(radar.snapshot().index, 1);
  fake.tick(300);
  assert.equal(radar.snapshot().index, 2);
  assert.deepEqual(fake.timers.map((t) => t.ms).sort((a, b) => a - b), [1500, REFRESH]);
});

test('product and site changes settle the view; playback and frames do not', async () => {
  const { fake, radar } = await live();
  fake.deliver();
  radar.setPlaying(true);
  radar.step(1);
  assert.equal(fake.settled.length, 0);
  radar.setProduct('VEL');
  radar.setSite('KTLX');
  assert.deepEqual(fake.settled.map((v) => [v.site, v.product]), [['KMUX', 'VEL'], ['KTLX', 'VEL']]);
});

test('subscribers hear changes until they unsubscribe', async () => {
  const { radar } = await live();
  let heard = 0;
  const off = radar.subscribe(() => heard++);
  radar.setProduct('VEL');
  off();
  radar.setProduct('REF');
  assert.equal(heard, 1);
});
