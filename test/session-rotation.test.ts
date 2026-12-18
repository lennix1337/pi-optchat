import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rotationDue, rotationLimitMb } from '../src/session-rotation.ts';

const MB = 1048576, loop = '/bin/bash /home/ubuntu/.local/bin/jarvis-pi-loop ';

test('a session past the limit under the loop is due, with the size in the reason', () => {
  assert.match(rotationDue({ file: 's.jsonl', parentCommand: loop, busy: false }, () => 144 * MB) ?? '', /144 MB \(limit 48 MB\)/);
});

test('nothing is due when the session is small, work is running, no loop reopens Pi, or the limit is 0', () => {
  const big = () => 144 * MB;
  assert.equal(rotationDue({ file: 's.jsonl', parentCommand: loop, busy: false }, () => 10 * MB), undefined);
  assert.equal(rotationDue({ file: 's.jsonl', parentCommand: loop, busy: true }, big), undefined);
  assert.equal(rotationDue({ file: 's.jsonl', parentCommand: '/usr/bin/tmux', busy: false }, big), undefined);
  assert.equal(rotationDue({ file: 's.jsonl', busy: false }, big), undefined);
  assert.equal(rotationDue({ file: 's.jsonl', parentCommand: loop, limitMb: 0, busy: false }, big), undefined);
  assert.equal(rotationDue({ parentCommand: loop, busy: false }, big), undefined);
});

test('an unreadable session file is never due', () => {
  assert.equal(rotationDue({ file: 'missing.jsonl', parentCommand: loop, busy: false }, () => { throw new Error('ENOENT'); }), undefined);
});

test('the limit follows JARVIS_SESSION_MAX_MB like the loop, and falls back to 48', () => {
  assert.equal(rotationLimitMb({ JARVIS_SESSION_MAX_MB: '96' }), 96);
  assert.equal(rotationLimitMb({ JARVIS_SESSION_MAX_MB: 'x' }), 48);
  assert.equal(rotationLimitMb({}), 48);
});
