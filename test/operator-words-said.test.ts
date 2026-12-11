import assert from 'node:assert/strict';
import test from 'node:test';
import type { Entry } from '../src/memory.ts';
import { operatorSaid } from '../src/operator-words.ts';

const entry = (i: number, kind: Entry['kind'], text: string, date: string): Entry => ({ i, kind, text, size: text.length, date });

test('operatorSaid finds only his own words, written after the given time', () => {
  const root = [
    entry(0, 'user', 'remove esse   compromisso velho', '2026-11-01T10:00:00.000Z'),
    entry(1, 'talk', 'pode fechar o painel agora', '2026-11-02T10:00:00.000Z'),
    entry(2, 'user', '[Slack] Pode, faz as 3', '2026-11-03T10:00:00.000Z'),
  ];
  const since = '2026-11-02T00:00:00.000Z';
  assert.equal(operatorSaid(root, 'Pode, faz as 3', since), true);
  assert.equal(operatorSaid(root, 'remove esse compromisso', since), false, 'said before the item existed');
  assert.equal(operatorSaid(root, 'remove esse compromisso', '2026-10-01T00:00:00.000Z'), true, 'spacing is ignored');
  assert.equal(operatorSaid(root, 'pode fechar o painel', since), false, 'my own reply is not his order');
  assert.equal(operatorSaid(root, 'Pode, faz as 3', '2026-11-03T06:59:59-03:00'), true, 'an offset time compares as an instant');
  assert.equal(operatorSaid(root, 'Pode, faz as 3', '2026-11-03T07:00:01-03:00'), false, 'one second after he wrote it');
  assert.equal(operatorSaid(root, 'Pode, faz as 3', 'not a date'), false, 'an unreadable time never passes');
});
