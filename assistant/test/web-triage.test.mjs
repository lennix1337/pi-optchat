import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BULK_LIMIT, bulkActionForTask, bulkBatch, isEditableTarget, nextCardIndex, resolveKeyAction, summarizeSelection } from '../web/src/triage.js';
import { PanelLifecycle } from '../web/src/state.js';

function storage() {
  const data = new Map();
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k), data };
}

test('isEditableTarget detects input, textarea, select, and contenteditable controls', () => {
  assert.equal(isEditableTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableTarget({ tagName: 'textarea' }), true);
  assert.equal(isEditableTarget({ tagName: 'SELECT' }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', getAttribute: attr => attr === 'contenteditable' ? 'true' : null }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', getAttribute: attr => attr === 'contenteditable' ? 'false' : null }), false);
  assert.equal(isEditableTarget({ tagName: 'SPAN', closest: () => ({ tagName: 'INPUT' }) }), true);
  assert.equal(isEditableTarget({ tagName: 'ARTICLE', closest: () => null }), false);
  assert.equal(isEditableTarget(null), false);
});

test('resolveKeyAction handles /, ?, j, k, g, G, e, Ctrl/Cmd+Enter, and Esc without hijacking form controls or non-task views', () => {
  const card = { tagName: 'ARTICLE', closest: () => null };
  const input = { tagName: 'INPUT' };
  const textarea = { tagName: 'TEXTAREA' };
  const select = { tagName: 'SELECT' };

  assert.deepEqual(resolveKeyAction({ key: '/', target: card }, { activeView: 'tasks' }), { type: 'focus_search' });
  assert.deepEqual(resolveKeyAction({ key: '?', shiftKey: true, target: card }, { activeView: 'tasks' }), { type: 'toggle_shortcuts' });
  assert.deepEqual(resolveKeyAction({ key: 'j', target: card }, { activeView: 'tasks' }), { type: 'navigate', direction: 'next' });
  assert.deepEqual(resolveKeyAction({ key: 'k', target: card }, { activeView: 'tasks' }), { type: 'navigate', direction: 'prev' });
  assert.deepEqual(resolveKeyAction({ key: 'g', target: card }, { activeView: 'tasks' }), { type: 'navigate', direction: 'first' });
  assert.deepEqual(resolveKeyAction({ key: 'G', shiftKey: true, target: card }, { activeView: 'tasks' }), { type: 'navigate', direction: 'last' });
  assert.deepEqual(resolveKeyAction({ key: 'e', target: card }, { activeView: 'tasks' }), { type: 'open_evidence' });

  for (const key of ['/', '?', 'j', 'k', 'g', 'G', 'e']) {
    assert.equal(resolveKeyAction({ key, target: input }, { activeView: 'tasks' }), null, `ignores ${key} in input`);
    assert.equal(resolveKeyAction({ key, target: textarea }, { activeView: 'tasks' }), null, `ignores ${key} in textarea`);
    assert.equal(resolveKeyAction({ key, target: select }, { activeView: 'tasks' }), null, `ignores ${key} in select`);
  }

  for (const view of ['briefing', 'artifacts', 'voice', 'setup']) {
    assert.deepEqual(resolveKeyAction({ key: '?', target: card }, { activeView: view }), { type: 'toggle_shortcuts' }, `? works in ${view}`);
    assert.deepEqual(resolveKeyAction({ key: '/', target: card }, { activeView: view }), { type: 'focus_search' }, `/ works in ${view}`);
    for (const key of ['j', 'k', 'g', 'G', 'e']) {
      assert.equal(resolveKeyAction({ key, target: card }, { activeView: view }), null, `ignores ${key} in ${view}`);
    }
    assert.equal(resolveKeyAction({ key: 'Escape', target: card }, { activeView: view, searchActive: true, hasSelection: true }), null, `Escape does not leave ${view}`);
  }

  assert.deepEqual(resolveKeyAction({ key: 'Enter', ctrlKey: true, target: textarea }, { inResponseForm: true }), { type: 'submit_response' });
  assert.deepEqual(resolveKeyAction({ key: 'Enter', metaKey: true, target: textarea }, { inResponseForm: true }), { type: 'submit_response' });
  assert.equal(resolveKeyAction({ key: 'Enter', ctrlKey: true, target: textarea }, { inResponseForm: false }), null);

  assert.deepEqual(resolveKeyAction({ key: 'Escape', target: textarea }, { activeView: 'artifacts', shortcutsOpen: true, previewOpen: true, searchActive: true }), { type: 'close_shortcuts' });
  assert.deepEqual(resolveKeyAction({ key: 'Escape', target: textarea }, { activeView: 'artifacts', shortcutsOpen: false, previewOpen: true, searchActive: true }), { type: 'close_preview' });
  assert.deepEqual(resolveKeyAction({ key: 'Escape', target: input }, { activeView: 'tasks', inSearchInput: true }), { type: 'clear_search' });
  assert.equal(resolveKeyAction({ key: 'Escape', target: textarea }, { activeView: 'voice', searchActive: true, hasSelection: true }), null);
  assert.equal(resolveKeyAction({ key: 'Escape', target: select }, { activeView: 'artifacts', searchActive: true, hasSelection: true }), null);
  assert.equal(resolveKeyAction({ key: 'Escape', target: textarea }, { activeView: 'tasks', searchActive: true, hasSelection: true }), null);
  assert.deepEqual(resolveKeyAction({ key: 'Escape', target: card }, { activeView: 'tasks', searchActive: true, hasSelection: true }), { type: 'clear_search' });
  assert.deepEqual(resolveKeyAction({ key: 'Escape', target: card }, { activeView: 'tasks', hasSelection: true }), { type: 'clear_selection' });
  assert.equal(resolveKeyAction({ key: 'j', target: card }, { activeView: 'tasks', shortcutsOpen: true }), null);
});

test('nextCardIndex clamps bounds and selects first/last cleanly', () => {
  assert.equal(nextCardIndex(-1, 0, 'next'), -1);
  assert.equal(nextCardIndex(-1, 4, 'next'), 0);
  assert.equal(nextCardIndex(-1, 4, 'prev'), 3);
  assert.equal(nextCardIndex(0, 4, 'next'), 1);
  assert.equal(nextCardIndex(3, 4, 'next'), 3);
  assert.equal(nextCardIndex(2, 4, 'prev'), 1);
  assert.equal(nextCardIndex(0, 4, 'prev'), 0);
  assert.equal(nextCardIndex(2, 4, 'first'), 0);
  assert.equal(nextCardIndex(0, 4, 'last'), 3);
});

test('bulkActionForTask and summarizeSelection classify eligible archive and dismiss targets', () => {
  const tasks = [
    { taskId: 'a', status: 'succeeded' },
    { taskId: 'b', status: 'failed' },
    { taskId: 'c', status: 'cancelled' },
    { taskId: 'd', status: 'suggested' },
    { taskId: 'e', status: 'working' },
    { taskId: 'f', status: 'resolved' },
  ];
  assert.equal(bulkActionForTask(tasks[0]), 'resolved');
  assert.equal(bulkActionForTask(tasks[1]), 'resolved');
  assert.equal(bulkActionForTask(tasks[2]), 'resolved');
  assert.equal(bulkActionForTask(tasks[3]), 'cancelled');
  assert.equal(bulkActionForTask(tasks[4]), null);
  assert.equal(bulkActionForTask(tasks[5]), null);

  const partial = summarizeSelection(tasks, new Set(['a', 'd', 'e']));
  assert.equal(partial.eligible.length, 4);
  assert.deepEqual(partial.archivable.map(t => t.taskId), ['a']);
  assert.deepEqual(partial.dismissible.map(t => t.taskId), ['d']);
  assert.equal(partial.selectedCount, 2);
  assert.equal(partial.allSelected, false);
  assert.equal(partial.partiallySelected, true);

  const all = summarizeSelection(tasks, new Set(['a', 'b', 'c', 'd']));
  assert.equal(all.allSelected, true);
  assert.equal(all.partiallySelected, false);
});

test('PanelLifecycle reconciles interrupted bulk-transition markers via correlationId', async () => {
  const store = storage();
  const life = new PanelLifecycle('p', store);
  const marker = { requestId: 'bulk-req-1', action: 'bulk-transition' };
  await assert.rejects(life.write(marker, async () => { throw new Error('timeout'); }, async () => {}));
  assert.equal(life.reconcileLookup(marker, {
    committed: true,
    body: 'match',
    entry: { event: { profileId: 'p', taskId: 't1', correlationId: 'other', source: { sourceEventId: 'other:t1' } } },
  }).status, 'mismatch');
  assert.equal(life.reconcileLookup(marker, {
    committed: true,
    body: 'match',
    entry: { event: { profileId: 'p', taskId: 't1', correlationId: 'bulk-req-1', source: { sourceEventId: 'bulk-req-1:t1' } } },
  }).status, 'committed');
  assert.equal(life.marker, null);
});

test('bulkBatch caps a request at the server limit and reports what is left', () => {
  const targets = Array.from({ length: BULK_LIMIT + 7 }, (_, i) => ({ taskId: `t${i}` }));
  const { batch, remaining } = bulkBatch(targets);
  assert.equal(batch.length, BULK_LIMIT);
  assert.equal(remaining, 7);
  assert.deepEqual(bulkBatch(targets.slice(0, 3)), { batch: targets.slice(0, 3), remaining: 0 });
});
