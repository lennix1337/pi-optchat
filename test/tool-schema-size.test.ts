import { test } from 'node:test';
import assert from 'node:assert/strict';
import Value from 'typebox/value';
import { operationalStateTool } from '../src/operational-tool.ts';

// external: Provider requests include tool definitions on each turn.
const tool = operationalStateTool(() => { throw new Error('unused'); }, () => {});

test('operational_state definition stays small enough to send every turn', () => {

  assert.ok(JSON.stringify(tool).length <= 2600, `operational_state definition is ${JSON.stringify(tool).length} characters`);
});

test('operational_state takes only what he allowed or forbade', () => {
  const base = { text: 'x', sourceMessageId: '0' };
  const ok = (update: unknown) => Value.Check(tool.parameters, { update });
  assert.ok(ok({ ...base, kind: 'authorization' }));
  assert.ok(ok({ ...base, kind: 'authorization', grant: { action: 'merge', scope: 'o/r', allow: true, until: 'done' } }));
  for (const kind of ['constraint', 'objective', 'decision', 'change', 'check', 'nonsense']) assert.ok(!ok({ ...base, kind }), kind);
});
