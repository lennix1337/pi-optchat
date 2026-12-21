/** `Wake \u00b7 alpha` -> ['Wake', 'alpha']; a channel without the ` \u00b7 ` suffix has no project. */
export function splitChannel(channelId) {
  if (typeof channelId !== 'string') return [channelId, undefined];
  const separator = ' \u00b7 ';
  const index = channelId.lastIndexOf(separator);
  if (index <= 0) return [channelId, undefined];
  const subject = channelId.slice(0, index).trim();
  const project = channelId.slice(index + separator.length).trim();
  return subject && project ? [subject, project] : [channelId, undefined];
}
/** How a subject reads in the panel: a Slack conversation id becomes a name; the id stays the filter value. */
export function subjectLabel(channel) {
  const slack = /^slack:([A-Z0-9]+)$/.exec(channel);
  if (!slack) return channel;
  return slack[1].startsWith('D') ? 'Slack \u00b7 mensagem direta' : `Slack \u00b7 canal ${slack[1]}`;
}
export class PanelState {
  constructor(profileId) {
    this.profileId = profileId;
    this.tasks = new Map();
    this.events = [];
    this.after = 0;
    this.revision = 0;
    this.channels = new Map();
    /** taskId -> project: the latest event's `<subject> \u00b7 <project>` suffix. */
    this.projects = new Map();
  }
  upsert(task) {
    if (task.profileId !== this.profileId) throw new Error('profile mismatch');
    const current = this.tasks.get(task.taskId);
    if (!current || task.revision > current.revision) {
      this.tasks.set(task.taskId, task); this.revision++;
    }
  }
  /** taskId -> creation channel from a task page; the first channel known stays the subject, as with events. */
  seedChannels(channels) {
    if (!channels || typeof channels !== 'object') return;
    for (const [taskId, channelId] of Object.entries(channels)) {
      if (typeof channelId !== 'string' || this.channels.has(taskId)) continue;
      const [channel, project] = splitChannel(channelId);
      this.channels.set(taskId, channel); this.revision++;
      if (project && !this.projects.has(taskId)) this.projects.set(taskId, project);
    }
  }
  apply(entries) {
    let after = this.after;
    const fresh = entries.filter(entry => entry.event.sequence > this.after);
    for (const entry of fresh) {
      if (entry.event.profileId !== this.profileId || entry.task.profileId !== this.profileId) throw new Error('profile mismatch');
      if (entry.event.sequence !== ++after) throw new Error('event sequence gap');
    }
    for (const entry of fresh) {
      this.upsert(entry.task);
      const [channel, project] = splitChannel(entry.event.channelId);
      if (!this.channels.has(entry.task.taskId)) {
        this.channels.set(entry.task.taskId, channel); this.revision++;
      }
      if (project && this.projects.get(entry.task.taskId) !== project) { this.projects.set(entry.task.taskId, project); this.revision++; }
      this.events.push(entry);
    }
    this.after = after;
  }
}
/** The saved task must show the effect the pending mutation asked for, not just carry its request ID. */
function sameContent(marker, task) {
  const payload = marker.payload ?? {};
  if (marker.action === 'transition' && payload.nextStatus !== undefined) return task?.status === payload.nextStatus;
  if (marker.action === 'create' && typeof payload.title === 'string') return task?.title === payload.title.trim();
  return true;
}
export class PanelLifecycle {
  constructor(profileId, storage) {
    this.profileId = profileId;
    this.storage = storage;
    this.key = `assistant-panel-pending:${profileId}`;
    this.refreshMarker();
    this.cursor = null;
    this.pagingStarted = false;
    this.drafts = new Map();
  }
  pollPage(cursor) { if (!this.pagingStarted) this.cursor = cursor; }
  nextPage(cursor) { this.pagingStarted = true; this.cursor = cursor; }
  saveDraft(task, text) {
    const previous = this.drafts.get(task.taskId);
    this.drafts.set(task.taskId, { revision: previous?.revision ?? task.revision, inputRevision: previous?.inputRevision ?? task.inputRevision, text });
  }
  draft(task) { return this.drafts.get(task.taskId) ?? { revision: task.revision, inputRevision: task.inputRevision, text: '' }; }
  rebaseDraft(task) {
    const draft = this.drafts.get(task.taskId);
    if (draft) this.drafts.set(task.taskId, { ...draft, revision: task.revision, inputRevision: task.inputRevision });
  }
  clearDraft(taskId) { this.drafts.delete(taskId); }
  refreshMarker() {
    const saved = this.storage.getItem(this.key);
    this.marker = saved ? JSON.parse(saved) : null;
  }
  clearMarker(expected = this.marker) {
    this.refreshMarker();
    const current = this.marker;
    if (!expected || !current || current.requestId !== expected.requestId || current.action !== expected.action || current.taskId !== expected.taskId) return false;
    this.storage.removeItem(this.key); this.marker = null; return true;
  }
  reconcile(entries) {
    this.refreshMarker();
    if (!this.marker) return false;
    const found = entries.some(({ event }) => event.profileId === this.profileId && event.source?.sourceEventId === this.marker.requestId && (!this.marker.taskId || event.taskId === this.marker.taskId));
    return found && this.clearMarker();
  }
  reconcileLookup(expected, lookup) {
    this.refreshMarker();
    const current = this.marker;
    if (!expected || !current || current.requestId !== expected.requestId || current.action !== expected.action || current.taskId !== expected.taskId) {
      return { status: 'stale' };
    }
    if (lookup?.committed === true) {
      const event = lookup.entry?.event;
      if (!event || event.profileId !== this.profileId || event.source?.sourceEventId !== current.requestId || (current.taskId && (event.taskId !== current.taskId || lookup.entry?.task?.taskId !== current.taskId)) || lookup.entry?.operation !== current.action || !sameContent(current, lookup.entry.task)) {
        return { status: 'mismatch', marker: current };
      }
      this.clearMarker(current);
      return { status: 'committed', entry: lookup.entry };
    }
    if (lookup?.committed === false && lookup.cancelled === true) return { status: 'cancelled', marker: current };
    if (lookup?.committed === false) return { status: 'absent', marker: current };
    return { status: 'unknown', marker: current };
  }
  async write(marker, send, history) {
    this.refreshMarker();
    if (this.marker) throw new Error('pending mutation');

    const pending = {
      requestId: marker.requestId,
      action: marker.action,
      ...(marker.taskId ? { taskId: marker.taskId } : {}),
      ...(marker.path ? { path: marker.path } : {}),
      ...(marker.payload ? { payload: marker.payload } : {}),
    };
    this.storage.setItem(this.key, JSON.stringify(pending));
    this.marker = pending;
    let task;
    try { task = await send(); }
    catch (error) {

      if ([400, 401, 403, 404, 409].includes(error.status)) this.clearMarker(pending);
      throw error;
    }
    this.clearMarker(pending);
    try { await history(); return { task }; }
    catch (historyError) { return { task, historyError }; }
  }
  async replay(expected, send, history, lookup) {
    this.refreshMarker();
    const current = this.marker;
    if (!expected || !current || current.requestId !== expected.requestId || current.action !== expected.action || current.taskId !== expected.taskId) {
      throw new Error('marker changed');
    }
    let task;
    try { task = await send(current); }
    catch (error) {
      if (error.status === 409 && error.body?.cancelled !== true && lookup) task = await this.settleConflict(current, error, lookup);
      else {
        if ([400, 404, 409].includes(error.status)) this.clearMarker(current);
        throw error;
      }
    }
    this.clearMarker(current);
    try { await history(); return { task }; }
    catch (historyError) { return { task, historyError }; }
  }
  async settleConflict(current, conflict, lookup) {
    let result;
    try { result = this.reconcileLookup(current, await lookup(current)); } catch { throw new Error('conflict unverified'); }
    if (result.status === 'committed') return result.entry.task;
    if (result.status === 'absent' || result.status === 'cancelled') {
      this.clearMarker(current);
      throw result.status === 'cancelled' ? Object.assign(conflict, { body: { ...conflict.body, cancelled: true } }) : conflict;
    }
    throw new Error('conflict unverified');
  }
}
export async function coordinatedWrite(lifecycle, locks, marker, send, history) {
  if (!locks?.request) throw new Error('coordination unavailable');
  return locks.request(lifecycle.key, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('panel busy');
    return lifecycle.write(marker, send, history);
  });
}
export async function coordinatedReconcile(lifecycle, locks, entries) {
  if (!locks?.request) return false;
  return locks.request(lifecycle.key, { ifAvailable: true }, lock => lock ? lifecycle.reconcile(entries) : false);
}
export async function coordinatedVerify(lifecycle, locks, lookup) {
  if (!locks?.request) throw new Error('coordination unavailable');
  return locks.request(lifecycle.key, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('panel busy');
    lifecycle.refreshMarker();
    const expected = lifecycle.marker;
    if (!expected) return { status: 'none' };
    const result = await lookup(expected);
    return lifecycle.reconcileLookup(expected, result);
  });
}
export async function coordinatedReplay(lifecycle, locks, expected, send, history, lookup) {
  if (!locks?.request) throw new Error('coordination unavailable');
  return locks.request(lifecycle.key, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('panel busy');
    return lifecycle.replay(expected, send, history, lookup);
  });
}
/** Discards the marker only when the service, under the same lock, records the request as cancelled before any write used it. */
export async function coordinatedDiscardIfAbsent(lifecycle, locks, expected, cancel) {
  if (!locks?.request) throw new Error('coordination unavailable');
  return locks.request(lifecycle.key, { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('panel busy');
    lifecycle.refreshMarker();
    const current = lifecycle.marker;
    if (!expected || !current || current.requestId !== expected.requestId) return { status: 'stale' };
    const result = lifecycle.reconcileLookup(current, await cancel(current));
    if (result.status !== 'cancelled') return result;
    return lifecycle.clearMarker(current) ? { status: 'discarded' } : { status: 'stale' };
  });
}
export async function coordinatedDiscard(lifecycle, locks, expected = lifecycle.marker) {
  if (!locks?.request) throw new Error('coordination unavailable');
  return locks.request(lifecycle.key, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('panel busy');
    return lifecycle.clearMarker(expected);
  });
}
export const labels = {
  suggested: 'Sugestão', queued: 'Na fila', working: 'Em andamento', needs_input: 'Precisa de você',
  ready_for_review: 'Revisar resultado', succeeded: 'Concluída', failed: 'Falhou', cancelled: 'Cancelada', resolved: 'Arquivada',
};
export const actions = {
  suggested: [['queued', 'Iniciar'], ['cancelled', 'Recusar']], queued: [['cancelled', 'Cancelar']],
  working: [['cancelled', 'Cancelar']], needs_input: [['cancelled', 'Cancelar']],
  ready_for_review: [['succeeded', 'Aceitar resultado'], ['failed', 'Pedir correção']],
  succeeded: [['resolved', 'Arquivar']], failed: [['queued', 'Tentar novamente'], ['resolved', 'Arquivar']],
  cancelled: [['resolved', 'Arquivar']], resolved: [],
};
export function channelMark(name) {
  const trimmed = name.trim();
  let hash = 0;
  for (const char of trimmed) hash = (hash * 31 + char.codePointAt(0)) % 360;
  return { hue: hash, initial: trimmed ? [...trimmed][0].toLocaleUpperCase('pt-BR') : '#' };
}
const MAX_TASK_ID = 200;
export function taskLink(taskId) { return `#tarefa=${encodeURIComponent(taskId)}`; }
export function deepLinkTask(hash) {
  const match = /^#tarefa=([^&=#]+)$/.exec(hash);
  if (!match) return null;
  let taskId;
  try { taskId = decodeURIComponent(match[1]); } catch { return null; }
  return taskId.length <= MAX_TASK_ID && !/\p{Cc}/u.test(taskId) ? taskId : null;
}

export function originalAccess(reference) {
  return /^optchat:[A-Za-z0-9_.-]+:\d+$/.test(reference) ? { kind: 'chat', command: `/assistant original ${reference}` } : { kind: 'text' };
}
export class ResponseQueue {
  constructor() { this.items = []; }
  add({ taskId, text, revision, inputRevision }) {
    if (!text.trim()) throw new Error('empty response');
    const item = { id: crypto.randomUUID(), taskId, text, revision, inputRevision };
    this.items.push(item); return item;
  }
  pending() { return [...this.items]; }
  remove(id) { this.items = this.items.filter(item => item.id !== id); }

  async drain(send) {
    while (this.items.length) {
      const item = this.items.shift();
      if (!await send(item)) return false;
    }
    return true;
  }
}
class StoredNames {
  constructor(key, storage) {
    this.storage = storage; this.key = key;
    let saved = [];
    try { saved = JSON.parse(storage.getItem(this.key) ?? '[]'); } catch { saved = []; }
    this.names = new Set(Array.isArray(saved) ? saved.filter(name => typeof name === 'string') : []);
  }
  has(name) { return this.names.has(name); }
  add(name) { this.names.add(name); this.save(); }
  delete(name) { this.names.delete(name); this.save(); }
  save() { this.storage.setItem(this.key, JSON.stringify([...this.names])); }
}
export class ChannelArchive extends StoredNames {
  constructor(profileId, storage) { super(`assistant-panel-archived-channels:${profileId}`, storage); }
  archive(name) { this.add(name); }
  restore(name) { this.delete(name); }
}
/** Sources the operator answered "Agora não" for; only changes labels, never connects or disconnects anything. */
export class DeclinedSources extends StoredNames {
  constructor(profileId, storage) { super(`assistant-panel-declined:${profileId}`, storage); }
}
export const setupLabels = { ready: 'Pronto', not_verified: 'Não verificado', needs_setup: 'Precisa configurar' };
export function attention(task) { return ['needs_input', 'ready_for_review', 'suggested'].includes(task.status); }
