import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DemClient, DemWorkerError, type DemWorkerLike } from '../src/bathymetry/demClient.js';

const B = { lonMin: -122.3, lonMax: -122.2, latMin: 37.5, latMax: 37.6 };

function fakeWorker() {
  const w = {
    posted: [] as any[],
    onmessage: null as ((ev: { data: any }) => void) | null,
    postMessage(msg: unknown) {
      w.posted.push(msg);
    },
    reply(data: unknown) {
      w.onmessage?.({ data });
    },
  };
  return w;
}

function mosaic(id: number, fill: number) {
  return { id, values: new Float32Array([fill, fill + 1, fill + 2, fill + 3]), nx: 2, ny: 2, bounds: B, level: 0 };
}

test('a later request supersedes an earlier one: earlier resolves null, latest() is the later mosaic', async () => {
  const w = fakeWorker();
  const c = new DemClient(() => w as unknown as DemWorkerLike);
  const p1 = c.request(B, 1e-4);
  const p2 = c.request(B, 1e-4);
  assert.equal(await p1, null);
  w.reply(mosaic(w.posted[0].id, 1)); // stale reply ignored
  assert.equal(c.latest(), null);
  w.reply(mosaic(w.posted[1].id, 10));
  const m2 = await p2;
  assert.ok(m2);
  assert.equal(c.latest(), m2);
  assert.equal(m2.values[0], 10);
});

test('worker error rejects the request and leaves latest() unchanged', async () => {
  const w = fakeWorker();
  const c = new DemClient(() => w as unknown as DemWorkerLike);
  const p1 = c.request(B, 1e-4);
  w.reply(mosaic(w.posted[0].id, 5));
  const m1 = await p1;
  const p2 = c.request(B, 1e-4);
  w.reply({ id: w.posted[1].id, error: 'boom' });
  await assert.rejects(p2, (e: Error) => /boom/.test(e.message) && !(e instanceof DemWorkerError));
  assert.equal(c.latest(), m1);
});

test('sampleGround returns NaN outside the mosaic and the nearest value inside', async () => {
  const w = fakeWorker();
  const c = new DemClient(() => w as unknown as DemWorkerLike);
  assert.ok(Number.isNaN(c.sampleGround(-122.25, 37.55)));
  const p = c.request(B, 1e-4);
  w.reply(mosaic(w.posted[0].id, 10)); // row 0 = south: [10, 11], row 1 = north: [12, 13]
  await p;
  assert.equal(c.sampleGround(-122.29, 37.51), 10);
  assert.equal(c.sampleGround(-122.21, 37.51), 11);
  assert.equal(c.sampleGround(-122.29, 37.59), 12);
  assert.equal(c.sampleGround(-122.21, 37.59), 13);
  assert.ok(Number.isNaN(c.sampleGround(-122.4, 37.55)));
  assert.ok(Number.isNaN(c.sampleGround(-122.25, 37.7)));
});

test('worker onerror rejects with DemWorkerError', async () => {
  const w = fakeWorker() as ReturnType<typeof fakeWorker> & { onerror?: ((ev: any) => void) | null };
  const c = new DemClient(() => w as unknown as DemWorkerLike);
  const p = c.request(B, 1e-4);
  w.onerror?.({ message: 'dead' });
  await assert.rejects(p, (e: Error) => e instanceof DemWorkerError && /dead/.test(e.message));
});
