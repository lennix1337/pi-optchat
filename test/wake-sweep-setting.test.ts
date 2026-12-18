import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETTINGS } from '../src/settings.ts';

test('the wake sweep setting is a toggle that defaults to on', () => {
  assert.equal(SETTINGS.heartbeatSweep.kind, 'toggle');
  assert.equal(SETTINGS.heartbeatSweep.default, true);
});
