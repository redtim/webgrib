import { test } from 'node:test';
import assert from 'node:assert/strict';

import { RadarController } from '../src/radar/controller.js';
import { FRAME_BYTES, WARN_BYTES } from '../src/radar/archive.js';
import { scanTimeFromKey, type ScanFile } from '../src/radar/s3.js';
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

// ── Past ──

const DAY = '2026-12-03';
const files = (count: number, size = 10_000_000): ScanFile[] =>
  keys('KMUX', count).map((key) => ({ key, size, time: scanTimeFromKey(key)!.getTime() }));
const rangeOf = (list: ScanFile[]) => ({ from: list[0]!.time, to: list[list.length - 1]!.time });
const pastView = (over = {}) => liveView({ mode: 'archive', date: DAY, ...over });

/** Answer the latest day listing. */
async function answerDay(fake: ReturnType<typeof fakeDeps>, list: ScanFile[]) {
  fake.days[fake.days.length - 1]!.resolve(list);
  fake.daySites[fake.daySites.length - 1]!.resolve(['KMUX', 'KTLX']);
  await flush();
}

async function past(list = files(5), view = pastView()) {
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, view);
  radar.start();
  await answerDay(fake, list);
  return { fake, radar, list };
}

test("setMode('archive') lists the day without downloading", async () => {
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, liveView());
  radar.start();
  radar.setMode('archive');
  assert.equal(radar.snapshot().day.message, 'Listing scans…');
  await answerDay(fake, files(5));
  assert.equal(radar.snapshot().day.scans.length, 5);
  assert.deepEqual(radar.snapshot().sites, ['KMUX', 'KTLX']);
  assert.equal(fake.loads.length, 0);
});

test('loadRange loads oldest first and rests paused on the first scan', async () => {
  const { fake, radar, list } = await past();
  radar.selectRange(rangeOf(list), true);
  const done = radar.loadRange();
  assert.deepEqual(fake.loads[0]!.keys, list.map((f) => f.key));
  fake.deliver();
  await done;
  assert.equal(radar.snapshot().index, 0);
  assert.equal(radar.snapshot().playing, false);
  assert.deepEqual(radar.snapshot().loadedRange, rangeOf(list));
});

test('cancelLoad keeps what arrived and reports it', async () => {
  const { fake, radar, list } = await past();
  radar.selectRange(rangeOf(list), true);
  const done = radar.loadRange();
  for (const f of list.slice(0, 3)) fake.loads[0]!.handlers.scan(scan(f.key));
  radar.cancelLoad();
  await done;
  assert.equal(radar.snapshot().problem, 'Loading cancelled at 3 of 5 scans');
  assert.equal(radar.snapshot().slots.length, 3);
  assert.equal(radar.snapshot().loadedRange, null);
});

test('a failed day listing can be retried', async (t) => {
  t.mock.method(console, 'error', () => {});
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, pastView());
  radar.start();
  fake.days[0]!.reject(new Error('nope'));
  await flush();
  assert.equal(radar.snapshot().day.failed, true);
  assert.equal(radar.snapshot().day.message, 'Could not list this day: nope');
  radar.retryDay();
  assert.equal(fake.days.length, 2);
});

test('an empty day says so', async () => {
  const { radar } = await past([]);
  assert.equal(radar.snapshot().day.message, 'KMUX has no files on this date');
});

test('a shared small range loads by itself; a large one waits', async () => {
  const small = files(5);
  const first = fakeDeps();
  new RadarController(first.deps, pastView({ range: rangeOf(small) })).start({ autoLoad: true });
  await answerDay(first, small);
  assert.equal(first.loads.length, 1);

  const large = files(Math.ceil(WARN_BYTES / FRAME_BYTES) + 1);
  const second = fakeDeps();
  new RadarController(second.deps, pastView({ range: rangeOf(large) })).start({ autoLoad: true });
  await answerDay(second, large);
  assert.equal(second.loads.length, 0);
});

test('a range that runs backwards loads nothing', async () => {
  const list = files(5);
  const { from, to } = rangeOf(list);
  const fake = fakeDeps();
  new RadarController(fake.deps, pastView({ range: { from: to, to: from } })).start({ autoLoad: true });
  await answerDay(fake, list);
  assert.equal(fake.loads.length, 0);
});

test('returning after a complete load reloads it', async () => {
  const { fake, radar, list } = await past();
  radar.selectRange(rangeOf(list), true);
  const done = radar.loadRange();
  fake.deliver();
  await done;
  radar.stop();
  assert.equal(radar.snapshot().frame, null);
  radar.start();
  await answerDay(fake, list);
  assert.equal(fake.loads.length, 2);
});

test('returning after a cancelled, never-loaded or large range waits for Load', async () => {
  const cancelled = await past();
  cancelled.radar.selectRange(rangeOf(cancelled.list), true);
  const done = cancelled.radar.loadRange();
  cancelled.radar.cancelLoad();
  await done;
  cancelled.radar.stop();
  cancelled.radar.start();
  await answerDay(cancelled.fake, cancelled.list);
  assert.equal(cancelled.fake.loads.length, 1);

  const never = await past();
  never.radar.selectRange(rangeOf(never.list), true);
  never.radar.stop();
  never.radar.start();
  await answerDay(never.fake, never.list);
  assert.equal(never.fake.loads.length, 0);

  const large = await past(files(Math.ceil(WARN_BYTES / FRAME_BYTES) + 1));
  large.radar.selectRange(rangeOf(large.list), true);
  const loading = large.radar.loadRange();
  large.fake.deliver();
  await loading;
  large.radar.stop();
  large.radar.start();
  await answerDay(large.fake, large.list);
  assert.equal(large.fake.loads.length, 1);
});

test('a loaded range is not reloaded for a different site', async () => {
  const { fake, radar, list } = await past();
  radar.selectRange(rangeOf(list), true);
  const done = radar.loadRange();
  fake.deliver();
  await done;
  radar.setSite('KTLX');
  await answerDay(fake, list);
  radar.stop();
  radar.start();
  await answerDay(fake, list);
  assert.equal(fake.loads.length, 1);
});

test('a day listing that answers after stop changes nothing', async () => {
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, pastView());
  radar.start();
  radar.stop();
  await answerDay(fake, files(5));
  assert.deepEqual(radar.snapshot().day.scans, []);
  assert.deepEqual(radar.snapshot().sites, ['KMUX']);
});

test('setDate clamps to the archive and today, and clears the range', async () => {
  const { radar, list } = await past();
  radar.selectRange(rangeOf(list), true);
  radar.setDate('1999-01-01');
  assert.equal(radar.snapshot().view.date, '2008-01-01');
  assert.equal(radar.snapshot().view.range, null);
  radar.setDate('2030-01-01');
  assert.equal(radar.snapshot().view.date, DAY);
});

test("setZone moves to the chosen scans' date", async () => {
  const previous = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    const at = Date.parse('2026-12-02T03:00:00Z'); // 7 PM on the 1st, Pacific
    const { radar } = await past(files(5), pastView({ date: '2026-12-02', range: { from: at, to: at + 60_000 } }));
    radar.setZone('local');
    assert.equal(radar.snapshot().view.date, '2026-12-01');
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('a drag does not settle the view until it ends', async () => {
  const { fake, radar, list } = await past();
  radar.selectRange(rangeOf(list), false);
  assert.equal(fake.settled.length, 0);
  radar.selectRange(rangeOf(list), true);
  assert.equal(fake.settled.length, 1);
});

test('switching to live during a day listing leaves no day message', async () => {
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, liveView());
  radar.start();
  radar.setMode('archive');
  radar.setMode('live');
  assert.equal(radar.snapshot().day.message, '');
  await answerDay(fake, files(5));
  assert.equal(radar.snapshot().day.message, '');
});

test('an empty past day says nothing once the view is live again', async () => {
  const { radar } = await past([]);
  radar.setMode('live');
  assert.equal(radar.snapshot().day.message, '');
});

test('a day listing that fails after switching to live is not reported', async (t) => {
  t.mock.method(console, 'error', () => {});
  const fake = fakeDeps();
  const radar = new RadarController(fake.deps, pastView());
  radar.start();
  radar.setMode('live');
  fake.days[0]!.reject(new Error('nope'));
  await flush();
  assert.equal(radar.snapshot().day.message, '');
  assert.equal(radar.snapshot().day.failed, false);
});
