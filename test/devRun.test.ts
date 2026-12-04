import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDevOfsRun, devRunFhour } from '../src/ofs/devRun.js';

test('parseDevOfsRun reads ?ofsrun=YYYYMMDDtHH', () => {
  assert.deepEqual(parseDevOfsRun('?ofsrun=20261124t15'), { date: '20261124', cycle: 15 });
  assert.deepEqual(parseDevOfsRun('?layer=x&ofsrun=20261124T03'), { date: '20261124', cycle: 3 });
  assert.equal(parseDevOfsRun('?ofsrun=20261124'), null);
  assert.equal(parseDevOfsRun('?ofsrun=20261124t07'), null); // SFBOFS runs at 03/09/15/21z only
  assert.equal(parseDevOfsRun(''), null);
});

test('devRunFhour maps the first timeline slot to f000, one hour per hour, clamped to 0..48', () => {
  const origin = Date.UTC(2026, 11, 4, 3);
  assert.equal(devRunFhour(origin, origin), 0);
  assert.equal(devRunFhour(origin + 9 * 3600e3, origin), 9);
  assert.equal(devRunFhour(origin + 9.4 * 3600e3, origin), 9);
  assert.equal(devRunFhour(origin - 3600e3, origin), 0);
  assert.equal(devRunFhour(origin + 60 * 3600e3, origin), 48);
});
