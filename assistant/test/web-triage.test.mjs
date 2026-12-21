import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BULK_LIMIT,
  FILTER_STATUSES,
  bulkActionForTask,
  bulkBatch,
  filterVisibleTasks,
  formatSearchErrorDescription,
  formatSearchStatus,
  isEditableTarget,
  matchesStatusFilter,
  nextCardIndex,
  resolveKeyAction,
  statusFilterParam,
  summarizeSelection,
} from '../web/src/triage.js';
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

test('resolveKeyAction handles /, j, k, g, G, e, Ctrl/Cmd+Enter, and Esc without hijacking form controls', () => {
  const card = { tagName: 'ARTICLE', closest: () => null };
  const input = { tagName: 'INPUT' };
  const textarea = { tagName: 'TEXTAREA' };

  assert.deepEqual(resolveKeyAction({ key: '/', target: card }), { type: 'focus_search' });
  assert.deepEqual(resolveKeyAction({ key: 'j', target: card }), { type: 'navigate', direction: 'next' });
  assert.deepEqual(resolveKeyAction({ key: 'k', target: card }), { type: 'navigate', direction: 'prev' });
  assert.deepEqual(resolveKeyAction({ key: 'g', target: card }), { type: 'navigate', direction: 'first' });
  assert.deepEqual(resolveKeyAction({ key: 'G', shiftKey: true, target: card }), { type: 'navigate', direction: 'last' });
  assert.deepEqual(resolveKeyAction({ key: 'e', target: card }), { type: 'open_evidence' });

  for (const key of ['/', 'j', 'k', 'g', 'G', 'e']) {
    assert.equal(resolveKeyAction({ key, target: input }), null, `ignores ${key} in input`);
    assert.equal(resolveKeyAction({ key, target: textarea }), null, `ignores ${key} in textarea`);
  }

  assert.deepEqual(resolveKeyAction({ key: 'Enter', ctrlKey: true, target: textarea }, { inResponseForm: true }), { type: 'submit_response' });
  assert.deepEqual(resolveKeyAction({ key: 'Enter', metaKey: true, target: textarea }, { inResponseForm: true }), { type: 'submit_response' });
  assert.equal(resolveKeyAction({ key: 'Enter', ctrlKey: true, target: textarea }, { inResponseForm: false }), null);

  assert.deepEqual(resolveKeyAction({ key: 'Escape', target: textarea }, { previewOpen: true, setupOpen: true, searchActive: true }), { type: 'close_preview' });
  assert.deepEqual(resolveKeyAction({ key: 'Escape', target: card }, { setupOpen: true, searchActive: true }), { type: 'close_setup' });
  assert.deepEqual(resolveKeyAction({ key: 'Escape', target: input }, { inSearchInput: true }), { type: 'clear_search' });
  assert.deepEqual(resolveKeyAction({ key: 'Escape', target: card }, { hasSelection: true }), { type: 'clear_selection' });
  assert.equal(resolveKeyAction({ key: 'j', target: card }, { setupOpen: true }), null);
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

test('statusFilterParam and matchesStatusFilter align sidebar tabs with server status rules', () => {
  assert.equal(statusFilterParam('attention'), 'needs_input,ready_for_review,suggested');
  assert.equal(statusFilterParam('active'), 'queued,working');
  assert.equal(statusFilterParam('archive'), 'resolved');
  assert.equal(
    statusFilterParam('all'),
    'suggested,queued,working,needs_input,ready_for_review,succeeded,failed,cancelled',
  );
  assert.equal(statusFilterParam('unknown'), statusFilterParam('all'));

  for (const [filterName, allowed] of Object.entries(FILTER_STATUSES)) {
    for (const status of allowed) {
      assert.equal(matchesStatusFilter({ status }, filterName), true, `${filterName} includes ${status}`);
    }
  }
  assert.equal(matchesStatusFilter({ status: 'working' }, 'attention'), false);
  assert.equal(matchesStatusFilter({ status: 'needs_input' }, 'active'), false);
  assert.equal(matchesStatusFilter({ status: 'resolved' }, 'all'), false);
  assert.equal(matchesStatusFilter({ status: 'succeeded' }, 'archive'), false);
  assert.equal(matchesStatusFilter(null, 'attention'), false);
});

test('filterVisibleTasks composes status, project, subject, and archived-subject exclusion', () => {
  const tasks = [
    { taskId: 't1', status: 'needs_input', title: 'Fatura A' },
    { taskId: 't2', status: 'working', title: 'Fatura B' },
    { taskId: 't3', status: 'needs_input', title: 'Fatura C' },
    { taskId: 't4', status: 'resolved', title: 'Fatura D' },
    { taskId: 't5', status: 'needs_input', title: 'Fatura E' },
  ];
  const projects = new Map([
    ['t1', 'Financeiro'],
    ['t2', 'Financeiro'],
    ['t3', 'Jurídico'],
    ['t4', 'Financeiro'],
    ['t5', 'Financeiro'],
  ]);
  const channels = new Map([
    ['t1', 'Cobrança'],
    ['t2', 'Cobrança'],
    ['t3', 'Contratos'],
    ['t4', 'Cobrança'],
    ['t5', 'Arquivado'],
  ]);
  const archivedChannels = new Set(['Arquivado']);

  assert.deepEqual(
    filterVisibleTasks(tasks, { filter: 'attention', projects, channels, archivedChannels }).map(t => t.taskId),
    ['t1', 't3'],
    'attention excludes working, resolved, and archived subjects when no subject is selected',
  );
  assert.deepEqual(
    filterVisibleTasks(tasks, { filter: 'attention', project: 'Financeiro', channel: 'Cobrança', projects, channels, archivedChannels }).map(t => t.taskId),
    ['t1'],
    'composes attention + project + subject',
  );
  assert.deepEqual(
    filterVisibleTasks(tasks, { filter: 'attention', channel: 'Arquivado', projects, channels, archivedChannels }).map(t => t.taskId),
    ['t5'],
    'explicitly selecting an archived subject shows its matching tasks',
  );
  assert.deepEqual(
    filterVisibleTasks(tasks, { filter: 'active', project: 'Financeiro', projects, channels, archivedChannels }).map(t => t.taskId),
    ['t2'],
  );
  assert.deepEqual(
    filterVisibleTasks(tasks, { filter: 'archive', project: 'Financeiro', projects, channels, archivedChannels }).map(t => t.taskId),
    ['t4'],
  );
});

test('formatSearchStatus keeps visible counts synchronized and distinguishes loading, error, and client-filtered states', () => {
  assert.deepEqual(formatSearchStatus({ query: '' }), { text: '', isError: false });
  assert.deepEqual(formatSearchStatus({ query: 'fatura', loading: true }), { text: 'Buscando…', isError: false });
  assert.deepEqual(
    formatSearchStatus({ query: 'fatura', loading: true, loadingMore: true }),
    { text: 'Carregando mais resultados…', isError: false },
  );
  assert.deepEqual(
    formatSearchStatus({ query: 'fatura', filterLabel: 'Precisa de você', error: true }),
    { text: 'Não foi possível buscar em Precisa de você.', isError: true },
  );
  assert.deepEqual(
    formatSearchStatus({ query: 'fatura', visibleCount: 2, serverCount: 2, hasMore: false }),
    { text: '2 tarefas encontradas.', isError: false },
  );
  assert.deepEqual(
    formatSearchStatus({ query: 'fatura', visibleCount: 1, serverCount: 1, hasMore: true }),
    { text: '1 tarefa encontrada (há mais páginas).', isError: false },
  );
  assert.deepEqual(
    formatSearchStatus({ query: 'fatura', visibleCount: 0, serverCount: 0 }),
    { text: 'Nenhuma tarefa encontrada para “fatura”.', isError: false },
  );
  assert.deepEqual(
    formatSearchStatus({ query: 'fatura', visibleCount: 1, serverCount: 3 }),
    { text: '1 tarefa visível (3 no servidor; filtros ativos ocultam 2).', isError: false },
  );
  assert.deepEqual(
    formatSearchStatus({ query: 'fatura', visibleCount: 0, serverCount: 2 }),
    { text: '0 tarefas visíveis (2 correspondências no servidor ocultas pelos filtros ativos).', isError: false },
  );
  assert.deepEqual(
    formatSearchStatus({ query: 'fatura', visibleCount: 0, serverCount: 1, hasMore: true }),
    { text: '0 tarefas visíveis (1 correspondência no servidor oculta pelos filtros ativos) (há mais páginas).', isError: false },
  );
});

test('formatSearchErrorDescription includes active status, project, and subject scope', () => {
  assert.equal(
    formatSearchErrorDescription({
      query: 'fatura',
      filterLabel: 'Precisa de você',
      project: 'Financeiro',
      channelLabel: 'Cobrança',
    }),
    'A consulta por “fatura” em Precisa de você · Financeiro · Cobrança falhou. Seus filtros continuam ativos.',
  );
  assert.equal(
    formatSearchErrorDescription({ query: 'fatura', filterLabel: 'Em andamento' }),
    'A consulta por “fatura” em Em andamento falhou. Seus filtros continuam ativos.',
  );
  assert.equal(
    formatSearchErrorDescription({ query: 'fatura' }),
    'A consulta por “fatura” falhou. Seus filtros continuam ativos.',
  );
});
