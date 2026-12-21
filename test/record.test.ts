import assert from 'node:assert/strict';
import test from 'node:test';
import { asRecord, record } from '../src/record.ts';
import { record as cacheRecord } from '../src/cache.ts';

test('record narrows plain objects and rejects null, arrays, and primitives', () => {
  assert.equal(record({}), true);
  assert.equal(record({ a: 1 }), true);
  assert.equal(record(Object.create(null)), true);

  assert.equal(record(null), false);
  assert.equal(record(undefined), false);
  assert.equal(record([]), false);
  assert.equal(record([1, 2]), false);
  assert.equal(record('text'), false);
  assert.equal(record(42), false);
  assert.equal(record(true), false);
  assert.equal(record(() => {}), false);
});

test('asRecord returns the original object for plain records and {} otherwise', () => {
  const input = { ok: true };
  assert.strictEqual(asRecord(input), input);

  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto.key = 'value';
  assert.strictEqual(asRecord(nullProto), nullProto);

  assert.deepEqual(asRecord(null), {});
  assert.deepEqual(asRecord(undefined), {});
  assert.deepEqual(asRecord([]), {});
  assert.deepEqual(asRecord('nope'), {});
  assert.deepEqual(asRecord(123), {});
});

test('cache.ts re-exports record from record.ts', () => {
  assert.strictEqual(cacheRecord, record);
});
