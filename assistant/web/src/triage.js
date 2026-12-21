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
  const inTasksView = !context.activeView || context.activeView === 'tasks';
  if (key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey) {
    return context.inResponseForm ? { type: 'submit_response' } : null;
  }
  if (key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    if (context.shortcutsOpen) return { type: 'close_shortcuts' };
    if (context.previewOpen) return { type: 'close_preview' };
    if (context.inSearchInput) return { type: 'clear_search' };
    if (isEditableTarget(event.target)) return null;
    if (inTasksView && context.searchActive) return { type: 'clear_search' };
    if (inTasksView && context.hasSelection) return { type: 'clear_selection' };
    return null;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (isEditableTarget(event.target)) return null;
  if (key === '?') return { type: 'toggle_shortcuts' };
  if (key === '/') return { type: 'focus_search' };
  if (!inTasksView || context.shortcutsOpen) return null;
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
