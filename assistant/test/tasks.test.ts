import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { TaskStore } from '../src/store/db.ts';

const task = { version: 1 as const, profileId: 'p', taskId: '__proto__', title: 'Title', status: 'queued' as const, verification: 'not_verified' as const, revision: 1, inputRevision: 1, sourceEventId: 'source1' };
function event(sequence: number) { return { version: 1 as const, eventId: `event${sequence}`, profileId: 'p', sessionId: 'session', channelId: 'channel', taskId: task.taskId, runId: 'run', source: { actorId: 'actor', sourceKind: 'model' as const, sourceEventId: `source${sequence}` }, observedAt: '2026-10-28T12:00:00Z', sequence, correlationId: 'correlation', evidence: { kind: 'observed' as const, reference: 'original' } }; }
test('task journey and detached replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-')); const path = join(dir, 'db');
  try {
    let store = new TaskStore(path, 'p');
    store.create(task, event(1)); store.transition(task.taskId, 1, 'working', event(2)); store.transition(task.taskId, 2, 'needs_input', event(3));
    const response = { version: 1 as const, profileId: 'p', taskId: task.taskId, revision: 3, inputRevision: 2, text: 'private answer' };
    store.respond(response, event(4)); assert.throws(() => store.respond(response, event(5)));
    store.transition(task.taskId, 4, 'succeeded', event(5));
    const copy = store.get(task.taskId)!; copy.title = 'changed'; assert.equal(store.get(task.taskId)!.title, 'Title');
    assert.equal(JSON.stringify(store.events(0, 20)).includes('private answer'), false);
    store.close();
    const moduleUrl = new URL('../src/store/db.ts', import.meta.url).href;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `import { TaskStore } from ${JSON.stringify(moduleUrl)}; const s = new TaskStore(process.argv[1], 'p'); console.log(JSON.stringify(s.get('__proto__'))); s.close();`, path], { encoding: 'utf8' });
    assert.equal(JSON.parse(output).revision, 5);
    store = new TaskStore(path, 'p'); assert.equal(store.get(task.taskId)!.sourceEventId, 'source1'); assert.equal(store.events(0, 20)[0].event.evidence.reference, 'original'); store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stale response revisions independently reject on a later needs_input cycle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-revisions-')); const path = join(dir, 'db');
  try {
    const store = new TaskStore(path, 'p'); const observer = new DatabaseSync(path);
    try {
    store.create(task, event(1)); store.transition(task.taskId, 1, 'working', event(2)); store.transition(task.taskId, 2, 'needs_input', event(3));
    store.respond({ version: 1, profileId: 'p', taskId: task.taskId, revision: 3, inputRevision: 2, text: 'first' }, event(4));
    store.transition(task.taskId, 4, 'needs_input', event(5));
    const before = store.get(task.taskId)!; const beforeEvents = store.events(0, 100);
    const beforeResponses = observer.prepare('SELECT * FROM responses ORDER BY input_revision').all();
    const response = { version: 1 as const, profileId: 'p', taskId: task.taskId, revision: 5, inputRevision: 3, text: 'second' };
    assert.throws(() => store.respond({ ...response, revision: 3 }, event(6)), /Stale or mismatched/);
    assert.deepEqual(store.get(task.taskId), before); assert.deepEqual(store.events(0, 100), beforeEvents);
    assert.deepEqual(observer.prepare('SELECT * FROM responses ORDER BY input_revision').all(), beforeResponses);
    assert.throws(() => store.respond({ ...response, inputRevision: 1 }, event(6)), /Stale or mismatched/);
    assert.deepEqual(store.get(task.taskId), before); assert.deepEqual(store.events(0, 100), beforeEvents);
    assert.deepEqual(observer.prepare('SELECT * FROM responses ORDER BY input_revision').all(), beforeResponses);
    store.respond(response, event(6));
    } finally { observer.close(); store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('event snapshots replay to the live projection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-replay-')); const path = join(dir, 'db');
  try {
    const store = new TaskStore(path, 'p');
    store.create(task, event(1)); store.transition(task.taskId, 1, 'working', event(2)); store.transition(task.taskId, 2, 'needs_input', event(3));
    store.respond({ version: 1, profileId: 'p', taskId: task.taskId, revision: 3, inputRevision: 2, text: 'private' }, event(4));
    store.transition(task.taskId, 4, 'succeeded', event(5));
    const projection = new Map<string, typeof task | ReturnType<typeof store.get>>();
    for (const entry of store.events(0, 100)) projection.set(entry.task.taskId, entry.task);
    assert.deepEqual([...projection.values()], store.list(null, 100).tasks);
    assert.deepEqual(projection.get(task.taskId), store.get(task.taskId)); store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('list, listActive, and listOpen use sargable index plans and filter statuses cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-indexes-')); const path = join(dir, 'db');
  try {
    const store = new TaskStore(path, 'p');
    const other = new TaskStore(path, 'q');
    const statuses = ['suggested', 'queued', 'working', 'needs_input', 'ready_for_review', 'succeeded', 'failed', 'cancelled', 'resolved'] as const;
    try {
      const raw = new DatabaseSync(path);
      try {
        assert.equal(raw.prepare('PRAGMA user_version').get()!.user_version, 1);
        const insert = raw.prepare('INSERT INTO tasks (profile, id, snapshot) VALUES (?, ?, ?)');
        for (const [index, status] of statuses.entries()) {
          const id = `t-${String(index).padStart(2, '0')}-${status}`;
          insert.run('p', id, JSON.stringify({ ...task, taskId: id, title: `Task ${status}`, status, sourceEventId: `src-${id}` }));
        }
        insert.run('q', 't-00-other', JSON.stringify({ ...task, profileId: 'q', taskId: 't-00-other', status: 'queued', sourceEventId: 'src-other' }));

        const explainCaptured = (call: () => void): string => {
          const internalDb = (store as unknown as { db: DatabaseSync }).db;
          const originalPrepare = internalDb.prepare.bind(internalDb);
          let captured: { sql: string; args: SQLInputValue[] } | undefined;
          internalDb.prepare = ((sql: string) => {
            const stmt = originalPrepare(sql);
            const originalAll = stmt.all.bind(stmt);
            stmt.all = ((...args: SQLInputValue[]) => {
              captured = { sql, args };
              return originalAll(...args);
            }) as typeof stmt.all;
            return stmt;
          }) as typeof internalDb.prepare;
          try { call(); } finally { internalDb.prepare = originalPrepare; }
          assert.ok(captured, 'expected store call to execute a prepared query');
          return raw.prepare(`EXPLAIN QUERY PLAN ${captured.sql}`).all(...captured.args as never[]).map(row => String(row.detail)).join(' | ');
        };

        const listFirstPlan = explainCaptured(() => store.list(null, 5));
        assert.match(listFirstPlan, /SEARCH tasks USING INDEX sqlite_autoindex_tasks_1 \(profile=\?\)/, listFirstPlan);

        const listAfterPlan = explainCaptured(() => store.list('t-02-working', 5));
        assert.match(listAfterPlan, /SEARCH tasks USING INDEX sqlite_autoindex_tasks_1 \(profile=\? AND id>\?\)/, listAfterPlan);

        const activeFirstPlan = explainCaptured(() => store.listActive(null, 5));
        assert.match(activeFirstPlan, /SEARCH tasks USING INDEX tasks_active \(profile=\?\)/, activeFirstPlan);

        const activeAfterPlan = explainCaptured(() => store.listActive('t-01-queued', 5));
        assert.match(activeAfterPlan, /SEARCH tasks USING INDEX tasks_active \(profile=\? AND id>\?\)/, activeAfterPlan);

        const openFirstPlan = explainCaptured(() => store.listOpen(null, 5));
        assert.match(openFirstPlan, /SEARCH tasks USING INDEX tasks_open \(profile=\?\)/, openFirstPlan);

        const openAfterPlan = explainCaptured(() => store.listOpen('t-01-queued', 5));
        assert.match(openAfterPlan, /SEARCH tasks USING INDEX tasks_open \(profile=\? AND id>\?\)/, openAfterPlan);

        const activeIds: string[] = [];
        let cursor: string | null = null;
        do {
          const page = store.listActive(cursor, 1);
          activeIds.push(...page.tasks.map(item => item.taskId));
          cursor = page.nextCursor;
        } while (cursor !== null);
        assert.deepEqual(activeIds, ['t-01-queued', 't-02-working']);

        const openIds: string[] = [];
        cursor = null;
        do {
          const page = store.listOpen(cursor, 2);
          openIds.push(...page.tasks.map(item => item.taskId));
          cursor = page.nextCursor;
        } while (cursor !== null);
        assert.deepEqual(openIds, ['t-00-suggested', 't-01-queued', 't-02-working', 't-03-needs_input', 't-04-ready_for_review', 't-06-failed']);

        assert.deepEqual(other.listActive(null, 10).tasks.map(item => item.taskId), ['t-00-other']);
        assert.deepEqual(other.listOpen(null, 10).tasks.map(item => item.taskId), ['t-00-other']);

        for (const method of ['list', 'listActive', 'listOpen'] as const) {
          assert.throws(() => store[method](null, 0), TypeError);
          assert.throws(() => store[method](null, 101), TypeError);
          assert.throws(() => store[method]('', 10), TypeError);
        }

        raw.exec('DROP INDEX tasks_active; DROP INDEX tasks_open;');
      } finally { raw.close(); }
    } finally { other.close(); store.close(); }

    const upgraded = new TaskStore(path, 'p');
    try {
      const check = new DatabaseSync(path, { readOnly: true });
      try {
        assert.equal(check.prepare('PRAGMA user_version').get()!.user_version, 1);
        const indexes = check.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN ('tasks_active', 'tasks_open') ORDER BY name").all().map(row => String(row.name));
        assert.deepEqual(indexes, ['tasks_active', 'tasks_open']);
      } finally { check.close(); }
    } finally { upgraded.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('searchPage uses sargable cursor seeks and events_task_creation index across filters, numeric IDs, pagination, and profiles', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-search-')); const path = join(dir, 'db');
  try {
    const store = new TaskStore(path, 'p');
    const other = new TaskStore(path, 'q');
    try {
      const seed = (target: TaskStore, profileId: string, entries: Array<{ id: string; title: string; status: 'queued' | 'suggested'; channelId: string; transitionTo?: 'working' }>) => {
        let seq = 1;
        for (const item of entries) {
          const sourceEventId = `${profileId}-src-${item.id}-create`;
          target.create(
            { ...task, profileId, taskId: item.id, title: item.title, status: item.status, sourceEventId },
            { ...event(seq), eventId: `${profileId}-ev-${seq}`, profileId, channelId: item.channelId, taskId: item.id, source: { actorId: 'actor', sourceKind: 'model', sourceEventId } },
          );
          seq += 1;
          if (item.transitionTo) {
            const trSource = `${profileId}-src-${item.id}-tr`;
            target.transition(
              item.id,
              1,
              item.transitionTo,
              { ...event(seq), eventId: `${profileId}-ev-${seq}`, profileId, channelId: 'other-transition-channel', taskId: item.id, source: { actorId: 'actor', sourceKind: 'model', sourceEventId: trSource } },
            );
            seq += 1;
          }
        }
      };

      seed(store, 'p', [
        { id: '007', title: 'Alpha Briefing', status: 'queued', channelId: 'slack-ops' },
        { id: '123', title: 'Beta Report', status: 'queued', channelId: 'telegram-vip', transitionTo: 'working' },
        { id: 'task-a', title: 'Invoice Audit', status: 'suggested', channelId: 'slack-ops' },
        { id: 'task-b', title: 'Quarterly Review', status: 'queued', channelId: 'web-panel' },
        { id: 'task-c', title: 'Invoice Followup', status: 'queued', channelId: 'web-panel' },
      ]);
      seed(other, 'q', [
        { id: '007', title: 'Other Profile Secret', status: 'queued', channelId: 'slack-ops' },
        { id: 'task-q', title: 'Invoice Foreign', status: 'queued', channelId: 'telegram-vip' },
      ]);

      const raw = new DatabaseSync(path, { readOnly: true });
      try {
        const explainCaptured = (call: () => void): string => {
          const internalDb = (store as unknown as { db: DatabaseSync }).db;
          const originalPrepare = internalDb.prepare.bind(internalDb);
          let captured: { sql: string; args: SQLInputValue[] } | undefined;
          internalDb.prepare = ((sql: string) => {
            const stmt = originalPrepare(sql);
            const originalAll = stmt.all.bind(stmt);
            stmt.all = ((...args: SQLInputValue[]) => {
              captured = { sql, args };
              return originalAll(...args);
            }) as typeof stmt.all;
            return stmt;
          }) as typeof internalDb.prepare;
          try { call(); } finally { internalDb.prepare = originalPrepare; }
          assert.ok(captured, 'expected store call to execute a prepared query');
          return raw.prepare(`EXPLAIN QUERY PLAN ${captured.sql}`).all(...captured.args as never[]).map(row => String(row.detail)).join(' | ');
        };

        const firstQueryPlan = explainCaptured(() => store.list(null, 5, { q: 'slack' }));
        assert.match(firstQueryPlan, /SEARCH t USING INDEX sqlite_autoindex_tasks_1 \(profile=\?\)/, firstQueryPlan);
        assert.match(firstQueryPlan, /SEARCH e USING INDEX events_task_creation \(profile=\? AND <expr>=\?\)/, firstQueryPlan);

        const pagedQueryPlan = explainCaptured(() => store.list('007', 5, { q: 'slack' }));
        assert.match(pagedQueryPlan, /SEARCH t USING INDEX sqlite_autoindex_tasks_1 \(profile=\? AND id>\?\)/, pagedQueryPlan);
        assert.match(pagedQueryPlan, /SEARCH e USING INDEX events_task_creation \(profile=\? AND <expr>=\?\)/, pagedQueryPlan);

        const pagedCombinedPlan = explainCaptured(() => store.list('007', 5, { status: ['queued', 'working'], q: 'telegram' }));
        assert.match(pagedCombinedPlan, /SEARCH t USING INDEX sqlite_autoindex_tasks_1 \(profile=\? AND id>\?\)/, pagedCombinedPlan);
        assert.match(pagedCombinedPlan, /SEARCH e USING INDEX events_task_creation \(profile=\? AND <expr>=\?\)/, pagedCombinedPlan);

        const pagedStatusPlan = explainCaptured(() => store.list('007', 5, { status: 'queued' }));
        assert.match(pagedStatusPlan, /SEARCH t USING INDEX sqlite_autoindex_tasks_1 \(profile=\? AND id>\?\)/, pagedStatusPlan);
      } finally { raw.close(); }

      assert.deepEqual(store.list(null, 10, { q: '007' }).tasks.map(t => t.taskId), ['007']);
      assert.deepEqual(store.list(null, 10, { q: '123' }).tasks.map(t => t.taskId), ['123']);

      assert.deepEqual(store.list(null, 10, { q: 'TELEGRAM-VIP' }).tasks.map(t => t.taskId), ['123']);
      assert.deepEqual(store.list(null, 10, { q: 'SLACK-OPS' }).tasks.map(t => t.taskId), ['007', 'task-a']);
      assert.deepEqual(store.list(null, 10, { q: 'other-transition-channel' }).tasks.map(t => t.taskId), []);

      const invoicePage1 = store.list(null, 1, { q: 'invoice' });
      assert.deepEqual(invoicePage1.tasks.map(t => t.taskId), ['task-a']);
      assert.equal(invoicePage1.nextCursor, 'task-a');
      const invoicePage2 = store.list(invoicePage1.nextCursor, 1, { q: 'invoice' });
      assert.deepEqual(invoicePage2.tasks.map(t => t.taskId), ['task-c']);
      assert.equal(invoicePage2.nextCursor, null);

      assert.deepEqual(store.list(null, 10, { q: 'invoice', status: 'queued' }).tasks.map(t => t.taskId), ['task-c']);
      assert.deepEqual(store.list(null, 10, { q: 'slack-ops', status: 'queued' }).tasks.map(t => t.taskId), ['007']);

      const queuedIds: string[] = [];
      let cursor: string | null = null;
      do {
        const page = store.list(cursor, 1, { status: 'queued' });
        queuedIds.push(...page.tasks.map(t => t.taskId));
        cursor = page.nextCursor;
      } while (cursor !== null);
      assert.deepEqual(queuedIds, ['007', 'task-b', 'task-c']);

      assert.deepEqual(other.list(null, 10, { q: 'slack-ops' }).tasks.map(t => t.taskId), ['007']);
      assert.deepEqual(other.list(null, 10, { q: 'telegram-vip' }).tasks.map(t => t.taskId), ['task-q']);
      assert.deepEqual(store.list(null, 10, { q: 'foreign' }).tasks.map(t => t.taskId), []);

      assert.throws(() => store.list('', 10, { q: '007' }), TypeError);
      assert.throws(() => store.list(null, 10, { q: '   ' }), TypeError);
    } finally { other.close(); store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
