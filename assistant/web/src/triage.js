const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
/** The bulk endpoint accepts at most this many tasks per request. */
export const BULK_LIMIT = 100;
const ARCHIVABLE_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);

/** Returns true when focus is inside an input, textarea, select, or contenteditable control. */
export function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
  if (EDITABLE_TAGS.has(tag)) return true;
  if (target.isContentEditable === true) return true;
  if (typeof target.getAttribute === 'function') {
    const editable = target.getAttribute('contenteditable');
    if (editable !== null && editable.toLowerCase() !== 'false') return true;
  }
  if (typeof target.closest === 'function') {
    return Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'));
  }
  return false;
}

/** Computes the next card index for j/k/g/G keyboard navigation. */
export function nextCardIndex(currentIndex, count, direction) {
  if (!Number.isInteger(count) || count <= 0) return -1;
  if (direction === 'first') return 0;
  if (direction === 'last') return count - 1;
  if (direction === 'next') return currentIndex < 0 ? 0 : Math.min(currentIndex + 1, count - 1);
  if (direction === 'prev') return currentIndex < 0 ? count - 1 : Math.max(currentIndex - 1, 0);
  return -1;
}

/** Maps a keydown event to a web inbox triage action while preserving text entry inside form controls. */
export function resolveKeyAction(event, context = {}) {
  if (!event || event.defaultPrevented || event.isComposing) return null;
  const key = event.key;
  if (key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey) {
    return context.inResponseForm ? { type: 'submit_response' } : null;
  }
  if (key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    if (context.previewOpen) return { type: 'close_preview' };
    if (context.setupOpen) return { type: 'close_setup' };
    if (context.searchActive || context.inSearchInput) return { type: 'clear_search' };
    if (context.hasSelection) return { type: 'clear_selection' };
    return null;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (isEditableTarget(event.target)) return null;
  if (key === '/') return { type: 'focus_search' };
  if (context.setupOpen) return null;
  if (key === 'j') return { type: 'navigate', direction: 'next' };
  if (key === 'k') return { type: 'navigate', direction: 'prev' };
  if (key === 'g') return { type: 'navigate', direction: 'first' };
  if (key === 'G') return { type: 'navigate', direction: 'last' };
  if (key === 'e') return { type: 'open_evidence' };
  return null;
}

/** Returns the bulk transition target status for an eligible task, or null if not bulk-eligible. */
export function bulkActionForTask(task) {
  if (!task || typeof task.status !== 'string') return null;
  if (ARCHIVABLE_STATUSES.has(task.status)) return 'resolved';
  if (task.status === 'suggested') return 'cancelled';
  return null;
}

/** Summarizes eligible and selected tasks for the contextual bulk action bar. */
export function summarizeSelection(visibleTasks, selectedIds) {
  const eligible = [];
  const archivable = [];
  const dismissible = [];
  for (const task of visibleTasks) {
    const action = bulkActionForTask(task);
    if (!action) continue;
    eligible.push(task);
    if (!selectedIds.has(task.taskId)) continue;
    if (action === 'resolved') archivable.push(task);
    else if (action === 'cancelled') dismissible.push(task);
  }
  const selectedCount = archivable.length + dismissible.length;
  return {
    eligible,
    archivable,
    dismissible,
    selectedCount,
    allSelected: eligible.length > 0 && selectedCount === eligible.length,
    partiallySelected: selectedCount > 0 && selectedCount < eligible.length,
  };
}

/** Splits a selection into the batch one request can carry and the number of tasks left for the next one. */
export function bulkBatch(targets) {
  return { batch: targets.slice(0, BULK_LIMIT), remaining: Math.max(0, targets.length - BULK_LIMIT) };
}

/** Valid server TaskStatus values for each sidebar status filter tab. */
export const FILTER_STATUSES = Object.freeze({
  attention: Object.freeze(['needs_input', 'ready_for_review', 'suggested']),
  active: Object.freeze(['queued', 'working']),
  archive: Object.freeze(['resolved']),
  all: Object.freeze(['suggested', 'queued', 'working', 'needs_input', 'ready_for_review', 'succeeded', 'failed', 'cancelled']),
});

/** Maps a sidebar filter key to the comma-separated `status` query parameter for GET /web/api/tasks. */
export function statusFilterParam(filter) {
  const list = FILTER_STATUSES[filter] ?? FILTER_STATUSES.all;
  return list.join(',');
}

/** Returns true when a task matches the active sidebar status filter. */
export function matchesStatusFilter(task, filter) {
  if (!task || typeof task.status !== 'string') return false;
  const list = FILTER_STATUSES[filter] ?? FILTER_STATUSES.all;
  return list.includes(task.status);
}

/** Applies project, subject, archived-subject, and sidebar status filters consistently for both browse and search. */
export function filterVisibleTasks(tasks, { filter = 'all', project = '', channel = '', projects, channels, archivedChannels } = {}) {
  const hasArchived = name => (typeof archivedChannels?.has === 'function' ? archivedChannels.has(name) : false);
  return tasks.filter(task => {
    const taskProject = projects?.get?.(task.taskId);
    const taskChannel = channels?.get?.(task.taskId);
    if (project && taskProject !== project) return false;
    if (channel && taskChannel !== channel) return false;
    if (!channel && hasArchived(taskChannel)) return false;
    return matchesStatusFilter(task, filter);
  });
}

/** Formats the synchronized #search-status message after client-side filters run. */
export function formatSearchStatus({
  query = '',
  filterLabel = '',
  loading = false,
  loadingMore = false,
  error = false,
  visibleCount = 0,
  serverCount = 0,
  hasMore = false,
} = {}) {
  if (!query) return { text: '', isError: false };
  if (loading) return { text: loadingMore ? 'Carregando mais resultados…' : 'Buscando…', isError: false };
  if (error) {
    return {
      text: filterLabel ? `Não foi possível buscar em ${filterLabel}.` : 'Não foi possível buscar agora.',
      isError: true,
    };
  }
  const moreSuffix = hasMore ? ' (há mais páginas)' : '';
  if (serverCount > visibleCount) {
    if (visibleCount === 0) {
      return {
        text: `0 tarefas visíveis (${serverCount} ${serverCount === 1 ? 'correspondência no servidor oculta' : 'correspondências no servidor ocultas'} pelos filtros ativos)${moreSuffix}.`,
        isError: false,
      };
    }
    const hidden = serverCount - visibleCount;
    return {
      text: `${visibleCount} ${visibleCount === 1 ? 'tarefa visível' : 'tarefas visíveis'} (${serverCount} no servidor; filtros ativos ocultam ${hidden})${moreSuffix}.`,
      isError: false,
    };
  }
  if (visibleCount === 0) {
    return { text: `Nenhuma tarefa encontrada para “${query}”.`, isError: false };
  }
  return {
    text: `${visibleCount} ${visibleCount === 1 ? 'tarefa encontrada' : 'tarefas encontradas'}${moreSuffix}.`,
    isError: false,
  };
}

/** Formats the inline error card description showing the failed query and active filter scope. */
export function formatSearchErrorDescription({ query = '', filterLabel = '', project = '', channelLabel = '' } = {}) {
  const scope = [filterLabel, project, channelLabel].filter(Boolean).join(' · ');
  if (scope) {
    return `A consulta por “${query}” em ${scope} falhou. Seus filtros continuam ativos.`;
  }
  return `A consulta por “${query}” falhou. Seus filtros continuam ativos.`;
}
