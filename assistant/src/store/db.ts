/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite';
import { realpathSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { immediate } from './transaction.ts';
import { parseEvent, type Event } from '../contracts/events.ts';
import { assertTaskTransition, parseTask, parseTaskResponse, type Task, type TaskResponse, type TaskStatus } from '../contracts/tasks.ts';

export type StoredEvent = { event: Event; operation: 'create' | 'transition' | 'respond'; task: Task };
export type TaskPage = { tasks: Task[]; nextCursor: string | null };
export type TaskListFilter = { q?: string | undefined; status?: TaskStatus | readonly TaskStatus[] | undefined };
export type BulkTransitionItem = { taskId: string; expectedRevision: number; nextStatus: TaskStatus };
export type BulkTransitionConflict = { taskId: string; expectedRevision: number; currentRevision: number; task: Task };
export type BulkTransitionResult =
  | { ok: true; tasks: Task[] }
  | { ok: false; reason: 'not_found'; taskId: string }
  | { ok: false; reason: 'invalid_transition' }
  | { ok: false; reason: 'conflict'; conflicts: BulkTransitionConflict[]; tasks: Task[] };
export type RestoreHold = { taskId: string; revision: number; title: string; status: 'queued' | 'working' };
const TASK_STATUSES = new Set<string>(['suggested', 'queued', 'working', 'needs_input', 'ready_for_review', 'succeeded', 'failed', 'cancelled', 'resolved']);
/**
 * Task revisions that were queued or working in a restored backup. The original may have generated or dispatched them
 * after the snapshot, so no worker starts new work for a held revision until the operator reconciles it.
 */
export const RESTORE_HOLDS_TABLE = 'CREATE TABLE IF NOT EXISTS restore_holds (profile TEXT NOT NULL, task_id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(profile,task_id))';
/**
 * Request IDs the operator cancelled before any write used them. `append` refuses them in the same transaction that
 * records them, so an original request that reaches the service late cannot create or change anything.
 */
export const CANCELLED_REQUESTS_TABLE = 'CREATE TABLE IF NOT EXISTS cancelled_requests (profile TEXT NOT NULL, request_id TEXT NOT NULL, PRIMARY KEY(profile,request_id))';
/** SHA-256 of the canonical mutation body recorded with each panel request, so a lookup can compare content without returning it. */
export const REQUEST_BODIES_TABLE = 'CREATE TABLE IF NOT EXISTS request_bodies (profile TEXT NOT NULL, request_id TEXT NOT NULL, body_hash TEXT NOT NULL, PRIMARY KEY(profile,request_id))';
/** A write used a request ID that was cancelled first. */
export class RequestCancelled extends Error {}
/**
 * Finds the event that created a task. The executor asks this for every active task on every pass, so it goes through
 * TASK_CREATION_INDEX (same expressions, same `create` filter) instead of parsing the JSON of every stored event.
 */
export const TASK_CREATION_SQL = "SELECT payload FROM events WHERE profile = ? AND json_extract(payload, '$.event.taskId') = ? AND json_extract(payload, '$.operation') = 'create' LIMIT 1";
export const TASK_CREATION_INDEX = "CREATE INDEX IF NOT EXISTS events_task_creation ON events (profile, json_extract(payload, '$.event.taskId')) WHERE json_extract(payload, '$.operation') = 'create'";
export const TASK_ACTIVE_PREDICATE = "json_extract(snapshot, '$.status') IN ('queued', 'working')";
export const TASK_OPEN_PREDICATE = "json_extract(snapshot, '$.status') IN ('suggested', 'queued', 'working', 'needs_input', 'ready_for_review', 'failed')";
export const TASK_ACTIVE_INDEX = `CREATE INDEX IF NOT EXISTS tasks_active ON tasks (profile, id) WHERE ${TASK_ACTIVE_PREDICATE}`;
export const TASK_OPEN_INDEX = `CREATE INDEX IF NOT EXISTS tasks_open ON tasks (profile, id) WHERE ${TASK_OPEN_PREDICATE}`;
/** Restore runs this on the snapshot's task database: every task revision that was queued or working is held. */
export const RESTORE_HOLDS_FENCE = "INSERT OR REPLACE INTO restore_holds (profile, task_id, revision) SELECT profile, id, json_extract(snapshot, '$.revision') FROM tasks WHERE json_extract(snapshot, '$.status') IN ('queued', 'working')";

export class TaskStore {
  private readonly db: DatabaseSync;
  private readonly profileId: string;
  constructor(path: string, profileId: string) {
    if (typeof profileId !== 'string' || !profileId.length) throw new TypeError('Invalid profile');
    this.profileId = profileId;
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
        if (version > 1) throw new Error('Unsupported database version');
        if (version === 0) {
          if (this.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get()) throw new Error('Unknown database schema');
          this.db.exec(`CREATE TABLE tasks (profile TEXT NOT NULL, id TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(profile,id));
            CREATE TABLE events (profile TEXT NOT NULL, sequence INTEGER NOT NULL, event_id TEXT NOT NULL, source_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(profile,sequence), UNIQUE(profile,event_id), UNIQUE(profile,source_id));
            CREATE TABLE responses (profile TEXT NOT NULL, task_id TEXT NOT NULL, input_revision INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY(profile,task_id,input_revision));
            PRAGMA user_version = 1`);
        }
        this.db.exec('CREATE TABLE IF NOT EXISTS task_store_identity (id TEXT PRIMARY KEY)');
        if (!this.db.prepare('SELECT id FROM task_store_identity LIMIT 1').get()) this.db.prepare('INSERT INTO task_store_identity VALUES (?)').run(randomUUID());
        this.db.exec(RESTORE_HOLDS_TABLE);
        this.db.exec(CANCELLED_REQUESTS_TABLE);
        this.db.exec(REQUEST_BODIES_TABLE);
        this.db.exec(TASK_CREATION_INDEX);
        this.db.exec(TASK_ACTIVE_INDEX);
        this.db.exec(TASK_OPEN_INDEX);
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    } catch (error) { this.db.close(); throw error; }
  }
  matchesProfile(profileId: string): boolean { return this.profileId === profileId; }
  /** Compare the open SQLite file, not its contents: copied databases are distinct. */
  matchesDatabase(path: string): boolean {
    const row = this.db.prepare('PRAGMA database_list').all().find(entry => entry.name === 'main');
    if (!row || typeof row.file !== 'string' || !row.file || !path || path === ':memory:') return false;
    try {
      const a = realpathSync(row.file), b = realpathSync(path);
      const x = statSync(a), y = statSync(b);
      if (a !== b || x.dev !== y.dev || x.ino !== y.ino) return false;
      const other = new DatabaseSync(b, { readOnly: true });
      try {
        const own = this.db.prepare('SELECT id FROM task_store_identity LIMIT 1').get();
        const candidate = other.prepare('SELECT id FROM task_store_identity LIMIT 1').get();
        return typeof own?.id === 'string' && own.id === candidate?.id;
      } finally { other.close(); }
    } catch { return false; }
  }
  nextSequence(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM events WHERE profile = ?').get(this.profileId)!;
    return Number(row.sequence) + 1;
  }
  private transaction<T>(fn: () => T): T { return immediate(this.db, fn); }
  private append(eventInput: Event, task: Task, operation: StoredEvent['operation'], bodyHash?: string): void {
    const event = parseEvent(eventInput);
    if (event.profileId !== this.profileId || event.taskId !== task.taskId) throw new TypeError('Event identity mismatch');
    if (event.sequence !== this.nextSequence()) throw new TypeError('Invalid event sequence');
    if (this.isRequestCancelled(event.source.sourceEventId) || this.isRequestCancelled(event.correlationId)) throw new RequestCancelled();
    const payload: StoredEvent = { event, operation, task };
    this.db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?)').run(this.profileId, event.sequence, event.eventId, event.source.sourceEventId, JSON.stringify(payload));
    if (bodyHash) this.db.prepare('INSERT INTO request_bodies VALUES (?, ?, ?)').run(this.profileId, event.source.sourceEventId, bodyHash);
  }
  /** Whether the body recorded for this request is the one the caller hashed; `unknown` when no hash was recorded or given. */
  bodyMatch(requestId: string, bodyHash: string | null): 'match' | 'mismatch' | 'unknown' {
    const row = this.db.prepare('SELECT body_hash FROM request_bodies WHERE profile = ? AND request_id = ?').get(this.profileId, requestId);
    if (!row || !bodyHash) return 'unknown';
    return row.body_hash === bodyHash ? 'match' : 'mismatch';
  }
  create(taskInput: Task, event: Event, bodyHash?: string): Task {
    return this.transaction(() => {
      const task = parseTask(taskInput);
      if (task.profileId !== this.profileId || !['suggested', 'queued'].includes(task.status) || task.revision !== 1 || task.inputRevision !== 1 || task.verification !== 'not_verified' || task.sourceEventId !== parseEvent(event).source.sourceEventId) throw new TypeError('Invalid initial task');
      this.append(event, task, 'create', bodyHash);
      this.db.prepare('INSERT INTO tasks VALUES (?, ?, ?)').run(this.profileId, task.taskId, JSON.stringify(task));
      return structuredClone(task);
    });
  }
  /** One row of this profile's task; `sql` binds profile, task ID, then `params`. */
  private taskRow(sql: string, taskId: string, ...params: number[]) {
    if (typeof taskId !== 'string' || !taskId.length) throw new TypeError('Invalid task ID');
    return this.db.prepare(sql).get(this.profileId, taskId, ...params);
  }
  get(taskId: string): Task | null {
    const row = this.taskRow('SELECT snapshot FROM tasks WHERE profile = ? AND id = ?', taskId);
    return row ? parseTask(JSON.parse(String(row.snapshot))) : null;
  }
  private listPage(cursor: string | null, limit: number, filter = ''): TaskPage {
    this.checkLimit(limit);
    if (cursor !== null && (typeof cursor !== 'string' || !cursor.length)) throw new TypeError('Invalid task cursor');
    const extra = filter ? ` AND ${filter}` : '';
    const rows = cursor === null
      ? this.db.prepare(`SELECT snapshot FROM tasks WHERE profile = ?${extra} ORDER BY id LIMIT ?`).all(this.profileId, limit + 1)
      : this.db.prepare(`SELECT snapshot FROM tasks WHERE profile = ?${extra} AND id > ? ORDER BY id LIMIT ?`).all(this.profileId, cursor, limit + 1);
    const tasks = rows.slice(0, limit).map(row => parseTask(JSON.parse(String(row.snapshot))));
    return { tasks, nextCursor: rows.length > limit ? tasks[tasks.length - 1].taskId : null };
  }
  private searchPage(cursor: string | null, limit: number, filter: TaskListFilter): TaskPage {
    this.checkLimit(limit);
    if (cursor !== null && (typeof cursor !== 'string' || !cursor.length)) throw new TypeError('Invalid task cursor');
    const clauses = ['t.profile = ?'];
    const params: (string | number)[] = [this.profileId];
    if (cursor !== null) {
      clauses.push('t.id > ?');
      params.push(cursor);
    }
    if (filter?.status !== undefined) {
      const list = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (list.length < 1 || list.length > TASK_STATUSES.size || !list.every(status => typeof status === 'string' && TASK_STATUSES.has(status))) {
        throw new TypeError('Invalid status filter');
      }
      clauses.push(`json_extract(t.snapshot, '$.status') IN (${list.map(() => '?').join(', ')})`);
      params.push(...list);
    }
    if (filter?.q !== undefined) {
      if (typeof filter.q !== 'string' || !filter.q.isWellFormed() || !filter.q.trim().length || filter.q.length > 200) {
        throw new TypeError('Invalid search query');
      }
      const needle = filter.q.trim().toLowerCase();
      clauses.push(`(instr(lower(t.id), ?) > 0 OR instr(lower(json_extract(t.snapshot, '$.title')), ?) > 0 OR EXISTS (SELECT 1 FROM events e WHERE e.profile = t.profile AND json_extract(e.payload, '$.operation') = 'create' AND json_extract(e.payload, '$.event.taskId') = +t.id AND instr(lower(json_extract(e.payload, '$.event.channelId')), ?) > 0))`);
      params.push(needle, needle, needle);
    }
    params.push(limit + 1);
    const rows = this.db.prepare(`SELECT t.snapshot FROM tasks t WHERE ${clauses.join(' AND ')} ORDER BY t.id LIMIT ?`).all(...params);
    const tasks = rows.slice(0, limit).map(row => parseTask(JSON.parse(String(row.snapshot))));
    return { tasks, nextCursor: rows.length > limit ? tasks[tasks.length - 1].taskId : null };
  }
  list(cursor: string | null = null, limit = 50, filter?: TaskListFilter): TaskPage { return filter ? this.searchPage(cursor, limit, filter) : this.listPage(cursor, limit); }
  listActive(cursor: string | null = null, limit = 50): TaskPage { return this.listPage(cursor, limit, TASK_ACTIVE_PREDICATE); }
  listOpen(cursor: string | null = null, limit = 50): TaskPage { return this.listPage(cursor, limit, TASK_OPEN_PREDICATE); }
  events(afterSequence = 0, limit = 50): StoredEvent[] {
    this.checkLimit(limit);
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) throw new TypeError('Invalid event cursor');
    return this.db.prepare('SELECT payload FROM events WHERE profile = ? AND sequence > ? ORDER BY sequence LIMIT ?').all(this.profileId, afterSequence, limit).map(row => JSON.parse(String(row.payload)) as StoredEvent);
  }
  eventBySourceId(sourceId: string): StoredEvent | null {
    if (typeof sourceId !== 'string' || !sourceId.length) throw new TypeError('Invalid source event ID');
    const row = this.db.prepare('SELECT payload FROM events WHERE profile = ? AND source_id = ?').get(this.profileId, sourceId);
    if (row) return JSON.parse(String(row.payload)) as StoredEvent;
    const bulk = this.db.prepare("SELECT payload FROM events WHERE profile = ? AND source_id >= ? AND source_id < ? AND json_extract(payload, '$.event.correlationId') = ? ORDER BY sequence LIMIT 1").get(this.profileId, `${sourceId}:`, `${sourceId};`, sourceId);
    return bulk ? JSON.parse(String(bulk.payload)) as StoredEvent : null;
  }
  /**
   * Atomically settles a request that may still be in flight: the event it already wrote, or null after recording it as
   * cancelled so that no later write can use it.
   */
  cancelRequest(requestId: string): StoredEvent | null {
    if (typeof requestId !== 'string' || !requestId.length) throw new TypeError('Invalid request ID');
    return this.transaction(() => {
      const written = this.eventBySourceId(requestId);
      if (!written) this.db.prepare('INSERT OR IGNORE INTO cancelled_requests VALUES (?, ?)').run(this.profileId, requestId);
      return written;
    });
  }
  /** Whether `cancelRequest` recorded this request before any write used it. */
  private refuseCancelled(event: Event): void {
    if (this.isRequestCancelled(event.source.sourceEventId) || this.isRequestCancelled(event.correlationId)) throw new RequestCancelled();
  }
  isRequestCancelled(requestId: string): boolean {
    if (typeof requestId !== 'string' || !requestId.length) throw new TypeError('Invalid request ID');
    return Boolean(this.db.prepare('SELECT 1 FROM cancelled_requests WHERE profile = ? AND request_id = ?').get(this.profileId, requestId));
  }
  private checkLimit(limit: number): void { if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Invalid page limit'); }
  private update(task: Task, event: Event, operation: StoredEvent['operation'], bodyHash?: string): Task {
    this.append(event, task, operation, bodyHash);
    this.db.prepare('UPDATE tasks SET snapshot = ? WHERE profile = ? AND id = ?').run(JSON.stringify(task), this.profileId, task.taskId);
    return structuredClone(task);
  }
  transition(taskId: string, expectedRevision: number, nextStatus: TaskStatus, event: Event, bodyHash?: string): Task {
    return this.transaction(() => {
      this.refuseCancelled(event);
      const current = this.get(taskId);
      assertTaskTransition(current, nextStatus, this.profileId, expectedRevision);
      const task = parseTask({ ...current!, status: nextStatus, revision: current!.revision + 1, inputRevision: current!.inputRevision + (nextStatus === 'needs_input' ? 1 : 0) });
      return this.update(task, event, 'transition', bodyHash);
    });
  }
  /** Validates and applies all transitions inside one SQLite transaction, rolling back on any conflict or invalid transition. */
  bulkTransition(
    items: readonly BulkTransitionItem[],
    buildEvent: (item: BulkTransitionItem, sequence: number) => Event,
    allowedTransitions?: Readonly<Record<TaskStatus, readonly TaskStatus[]>>,
    bodyHash?: string,
  ): BulkTransitionResult {
    if (!Array.isArray(items) || items.length < 1 || items.length > 100) throw new TypeError('Invalid bulk transition batch');
    const seen = new Set<string>();
    for (const item of items) {
      if (typeof item.taskId !== 'string' || !item.taskId.length || seen.has(item.taskId)) throw new TypeError('Invalid or duplicate task ID');
      if (!Number.isSafeInteger(item.expectedRevision) || item.expectedRevision < 1) throw new TypeError('Invalid expected revision');
      if (!TASK_STATUSES.has(item.nextStatus)) throw new TypeError('Invalid task status');
      seen.add(item.taskId);
    }
    return this.transaction(() => {
      this.refuseCancelled(buildEvent(items[0], this.nextSequence()));
      const currentTasks = new Map<string, Task>();
      const conflicts: BulkTransitionConflict[] = [];
      let disallowed = false;
      for (const item of items) {
        const current = this.get(item.taskId);
        if (!current) return { ok: false, reason: 'not_found', taskId: item.taskId };
        currentTasks.set(item.taskId, current);
        if (current.revision !== item.expectedRevision) {
          conflicts.push({ taskId: item.taskId, expectedRevision: item.expectedRevision, currentRevision: current.revision, task: current });
        } else if (allowedTransitions && !allowedTransitions[current.status].includes(item.nextStatus)) {
          disallowed = true;
        }
      }
      if (conflicts.length) return { ok: false, reason: 'conflict', conflicts, tasks: conflicts.map(entry => entry.task) };
      if (disallowed) return { ok: false, reason: 'invalid_transition' };
      const updated: Task[] = [];
      let recordedHash = false;
      for (const item of items) {
        const current = currentTasks.get(item.taskId)!;
        assertTaskTransition(current, item.nextStatus, this.profileId, item.expectedRevision);
        const task = parseTask({ ...current, status: item.nextStatus, revision: current.revision + 1, inputRevision: current.inputRevision + (item.nextStatus === 'needs_input' ? 1 : 0) });
        const event = buildEvent(item, this.nextSequence());
        updated.push(this.update(task, event, 'transition'));
        if (bodyHash && !recordedHash) {
          this.db.prepare('INSERT INTO request_bodies VALUES (?, ?, ?)').run(this.profileId, event.correlationId, bodyHash);
          recordedHash = true;
        }
      }
      return { ok: true, tasks: updated };
    });
  }
  /** Projection and the executor lease check commit in the same task database transaction. */
  transitionWithLease(taskId: string, expectedRevision: number, nextStatus: TaskStatus, event: Event, lease: { owner: string; token: number }): Task {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT owner, token FROM lease WHERE name = 'worker'").get() as { owner: string; token: number } | undefined;
      if (!lease.token || row?.owner !== lease.owner || row.token !== lease.token) throw new Error('lease_lost');
      const current = this.get(taskId);
      assertTaskTransition(current, nextStatus, this.profileId, expectedRevision);
      const task = parseTask({ ...current!, status: nextStatus, revision: current!.revision + 1, inputRevision: current!.inputRevision + (nextStatus === 'needs_input' ? 1 : 0) });
      return this.update(task, event, 'transition');
    });
  }
  respond(responseInput: TaskResponse, event: Event, bodyHash?: string): Task {
    return this.transaction(() => {
      this.refuseCancelled(event);
      if (!responseInput || responseInput.profileId !== this.profileId) throw new TypeError('Invalid response profile');
      const current = this.get(responseInput.taskId);
      const response = parseTaskResponse(responseInput, current);
      const task = parseTask({ ...current!, status: 'working', revision: current!.revision + 1 });
      this.db.prepare('INSERT INTO responses VALUES (?, ?, ?, ?)').run(this.profileId, task.taskId, response.inputRevision, response.text);
      return this.update(task, event, 'respond', bodyHash);
    });
  }
  /** Exact accepted answer, never a different input round or profile's text. */
  getResponse(taskId: string, inputRevision: number): string | null {
    if (!Number.isSafeInteger(inputRevision) || inputRevision < 1) throw new TypeError('Invalid response identity');
    const row = this.taskRow('SELECT text FROM responses WHERE profile = ? AND task_id = ? AND input_revision = ?', taskId, inputRevision);
    return row ? String(row.text) : null;
  }
  /** True while this exact revision is still held by a restore; a later revision is never held. */
  restoreHeld(taskId: string, revision: number): boolean {
    return !!this.taskRow('SELECT 1 FROM restore_holds WHERE profile = ? AND task_id = ? AND revision = ?', taskId, revision);
  }
  /** Read-only: held revisions that are still the task's current queued or working revision. */
  restoreHolds(limit = 100): RestoreHold[] {
    this.checkLimit(limit);
    return this.db.prepare(`SELECT h.task_id AS taskId, h.revision AS revision, json_extract(t.snapshot, '$.title') AS title, json_extract(t.snapshot, '$.status') AS status
      FROM restore_holds h JOIN tasks t ON t.profile = h.profile AND t.id = h.task_id
      WHERE h.profile = ? AND json_extract(t.snapshot, '$.revision') = h.revision AND json_extract(t.snapshot, '$.status') IN ('queued', 'working') ORDER BY h.task_id LIMIT ?`)
      .all(this.profileId, limit).map(row => ({ taskId: String(row.taskId), revision: Number(row.revision), title: String(row.title), status: row.status as RestoreHold['status'] }));
  }
  /**
   * The operator's reconciliation of one held revision: it ends as failed without running again (a queued one passes
   * through working, as the executor's own refusal does). Requeueing the failed task is a new, unheld revision.
   */
  reconcileRestored(taskId: string, revision: number, event: (sequence: number, note: string) => Event): Task {
    return this.transaction(() => {
      if (!this.restoreHeld(taskId, revision)) throw new TypeError('Task revision is not held by a restore');
      let current = this.get(taskId);
      if (current?.status === 'queued') {
        assertTaskTransition(current, 'working', this.profileId, revision);
        current = this.update(parseTask({ ...current, status: 'working', revision: current.revision + 1 }), event(this.nextSequence(), 'Restaurada do backup; conferida pelo operador.'), 'transition');
      }
      assertTaskTransition(current, 'failed', this.profileId, current?.revision ?? revision);
      const task = this.update(parseTask({ ...current!, status: 'failed', revision: current!.revision + 1 }),
        event(this.nextSequence(), 'Restaurada do backup e encerrada pelo operador sem repetir. Recoloque na fila para gerar de novo.'), 'transition');
      this.db.prepare('DELETE FROM restore_holds WHERE profile = ? AND task_id = ?').run(this.profileId, taskId);
      return task;
    });
  }
  /** taskId -> the channel the task was created in, for one listed page (at most 100 ids). */
  creationChannels(taskIds: readonly string[]): Record<string, string> {
    if (taskIds.length === 0) return {};
    if (taskIds.length > 100) throw new TypeError('Invalid page limit');
    const rows = this.db.prepare(`SELECT json_extract(payload, '$.event.taskId') AS task, json_extract(payload, '$.event.channelId') AS channel FROM events WHERE profile = ? AND json_extract(payload, '$.operation') = 'create' AND json_extract(payload, '$.event.taskId') IN (${taskIds.map(() => '?').join(', ')})`).all(this.profileId, ...taskIds);
    return Object.fromEntries(rows.map(row => [String(row.task), String(row.channel)]));
  }
  /** The newest event in which `actorId` itself put a task in a result state (a draft to review or a question). */
  latestResult(actorId: string): StoredEvent | null {
    const row = this.db.prepare("SELECT payload FROM events WHERE profile = ? AND json_extract(payload, '$.event.source.actorId') = ? AND json_extract(payload, '$.operation') = 'transition' AND json_extract(payload, '$.task.status') IN ('ready_for_review', 'needs_input') ORDER BY sequence DESC LIMIT 1").get(this.profileId, actorId);
    return row ? JSON.parse(String(row.payload)) as StoredEvent : null;
  }
  /** The event that created the task: its channel and source decide what may act on it. */
  creation(taskId: string): StoredEvent | null {
    const row = this.taskRow(TASK_CREATION_SQL, taskId);
    return row ? JSON.parse(String(row.payload)) as StoredEvent : null;
  }
  close(): void { this.db.close(); }
}
