import './support.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapBounded } from '../src/map-bounded.ts';

test('mapBounded returns an empty array for empty input without calling run', async () => {
  let called = 0;
  const result = await mapBounded<number, number>([], 4, async item => {
    called++;
    return item * 2;
  });
  assert.deepEqual(result, []);
  assert.equal(called, 0);
});

test('mapBounded enforces the concurrency limit across all items', async () => {
  let active = 0;
  let peak = 0;
  const items = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const result = await mapBounded(items, 3, async item => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 15));
    active--;
    return item * 10;
  });
  assert.equal(peak, 3);
  assert.equal(active, 0);
  assert.deepEqual(result, [0, 10, 20, 30, 40, 50, 60, 70, 80]);
});

test('mapBounded caps worker count at items.length when limit is larger', async () => {
  let active = 0;
  let peak = 0;
  const result = await mapBounded(['a', 'b'], 10, async item => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 10));
    active--;
    return item.toUpperCase();
  });
  assert.equal(peak, 2);
  assert.deepEqual(result, ['A', 'B']);
});

test('mapBounded preserves input order when items resolve out of order', async () => {
  const delays = [40, 10, 30, 5, 20];
  const completionOrder: number[] = [];
  const result = await mapBounded(delays, 4, async delay => {
    await new Promise(resolve => setTimeout(resolve, delay));
    completionOrder.push(delay);
    return `d:${delay}`;
  });
  assert.deepEqual(result, ['d:40', 'd:10', 'd:30', 'd:5', 'd:20']);
  assert.notDeepEqual(completionOrder, delays);
});

test('mapBounded rejects immediately when run rejects', async () => {
  const boom = new Error('download failed');
  let started = 0;
  let releasePending!: (value: string) => void;
  const pending = new Promise<string>(resolve => { releasePending = resolve; });
  await assert.rejects(
    mapBounded([0, 1, 2, 3], 2, async item => {
      started++;
      if (item === 0) return pending;
      if (item === 1) throw boom;
      return `ok-${item}`;
    }),
    err => err === boom,
  );
  assert.equal(started, 2);
  releasePending('done');
});
