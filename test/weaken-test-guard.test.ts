import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weakensTest } from '../src/weaken-test-guard.ts';

const edit = (path: string, oldText: string, newText: string) => ({ name: 'edit', arguments: { path, edits: [{ oldText, newText }] } });

test('raising a timeout or budget in a test weakens the test', () => {
  assert.equal(weakensTest(edit('test/a.test.ts', 'timeout: 1000', 'timeout: 2000')), true);
  assert.equal(weakensTest(edit('test/a.test.ts', 'budget: 5', 'budget: 9')), true);
  assert.equal(weakensTest({ name: 'edit', arguments: { path: 'test/a.test.ts', oldText: 'timeout: 1000', newText: 'timeout: 2000' } }), true);
});

test('adding a skip or a retry to a test weakens the test', () => {
  assert.equal(weakensTest(edit('test/a.test.ts', "test('x'", "test.skip('x'")), true);
  assert.equal(weakensTest(edit('src/__tests__/a.ts', 'run()', 'retry(run)')), true);
});

test('source files, lower timeouts/budgets, existing skips/retries, unrelated edits and non-edit calls return false', () => {
  assert.equal(weakensTest(edit('src/a.ts', 'timeout: 1000', 'timeout: 2000')), false);
  assert.equal(weakensTest(edit('test/a.test.ts', 'timeout: 2000', 'timeout: 1000')), false);
  assert.equal(weakensTest(edit('test/a.test.ts', 'budget: 9', 'budget: 5')), false);
  assert.equal(weakensTest(edit('test/a.test.ts', "test.skip('x'", "test.skip('y'")), false);
  assert.equal(weakensTest(edit('src/__tests__/a.ts', 'retry(run)', 'retry(run2)')), false);
  assert.equal(weakensTest(edit('test/a.test.ts', 'equal(a, 1)', 'equal(a, 2)')), false);
  assert.equal(weakensTest({ name: 'bash', arguments: { command: 'ls' } }), false);
});
