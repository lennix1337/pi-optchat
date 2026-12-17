import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recordContextFault } from '../src/run-context.ts';

test('a context fault is kept in context-faults.jsonl with its cause', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-fault-'));
  try {
    recordContextFault(dir, new Error('OptChat context is too large'), 'anthropic/claude', 1_000);
    const [row] = readFileSync(join(dir, 'context-faults.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(row, { at: 1_000, model: 'anthropic/claude', error: 'OptChat context is too large' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unwritable profile directory does not throw', () => {
  assert.doesNotThrow(() => recordContextFault('/nonexistent/dir', 'boom', undefined));
});
