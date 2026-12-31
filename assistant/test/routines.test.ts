import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRoutines } from '../src/routines/manager.ts';
import type { WorkerRuntime } from '../src/runtime/worker.ts';
import { daily, drain, rig, utc } from './routine-support.ts';
import { withDir } from './runtime-support.ts';

test('a routine is bound to profile, capabilities and authorization, and starts paused until activated', () => withDir('routines-', async dir => {
  const seen: unknown[] = [];
  const r = await rig(dir, '2026-10-28T08:00:00Z', { brief: input => { seen.push(input); return 'ok'; } });
  try {
    const created = r.routines.create(daily('morning', '09:00', { input: { topic: 'mail' } }));
    assert.deepEqual([created.state, created.pausedReason, created.nextRunAt], ['paused', 'not_activated', null]);
    assert.throws(() => r.routines.create(daily('morning')), /routine_exists/u);
    r.clock.now = utc('2026-10-28T09:30:00Z');
    assert.deepEqual(r.routines.tick().claimed, [], 'creation alone schedules nothing');
    assert.throws(() => r.routines.resume('morning', ''), /invalid_id/u, 'activation names the operator');
    const active = r.routines.resume('morning', 'operator');
    assert.deepEqual([active.state, active.activatedBy, active.nextRunAt], ['active', 'operator', utc('2026-10-29T09:00:00Z')], 'paused time is not missed time');
    r.clock.now = utc('2026-10-29T09:00:00Z');
    assert.deepEqual(r.routines.tick().enqueued, ['routine:morning:2026-10-29T09:00']);
    await drain(r.runtime);
    assert.deepEqual(seen, [{ routineId: 'morning', profileId: 'p', slot: '2026-10-29T09:00', scheduledAt: utc('2026-10-29T09:00:00Z'), missed: 0,
      capabilities: ['read.inbox'], authorization: 'grant-1', input: { topic: 'mail' } }]);
    r.routines.tick();
    assert.deepEqual(r.routines.history('morning').map(run => [run.slot, run.status]), [['2026-10-29T09:00', 'done']]);
    assert.equal(r.routines.get('morning').nextRunAt, utc('2026-10-30T09:00:00Z'), 'next time is visible');
  } finally { await r.close(); }
}));

test('edit, pause, resume and delete; widening what a routine may do needs re-activation', () => withDir('routines-', async dir => {
  const r = await rig(dir, '2026-10-28T08:00:00Z', { brief: () => 'ok', other: () => 'ok' });
  try {
    r.routines.create(daily('a'));
    r.routines.resume('a', 'operator');
    const moved = r.routines.edit('a', { schedule: { kind: 'daily', at: '10:15', timeZone: 'UTC' }, input: { v: 2 } });
    assert.deepEqual([moved.state, moved.nextRunAt, moved.input], ['active', utc('2026-10-28T10:15:00Z'), { v: 2 }], 'a schedule edit keeps it active');
    for (const patch of [{ capabilities: ['read.inbox', 'send.mail'] }, { authorization: 'grant-2' }, { kind: 'other' }, { profileId: 'q' }]) {
      const widened = r.routines.edit('a', patch);
      assert.deepEqual([widened.state, widened.pausedReason, widened.nextRunAt], ['paused', 'needs_reactivation', null], JSON.stringify(patch));
      r.routines.resume('a', 'operator');
    }
    assert.equal(r.routines.pause('a').pausedReason, 'operator');
    r.clock.now = utc('2026-10-30T12:00:00Z');
    assert.deepEqual(r.routines.tick().claimed, [], 'a paused routine does not run');
    r.routines.resume('a', 'operator');
    assert.deepEqual(r.routines.list('q').map(x => x.id), ['a']);
    assert.deepEqual(r.routines.list('p'), []);
    r.clock.now = utc('2026-10-31T10:15:00Z');
    r.routines.tick();
    r.routines.delete('a');
    assert.deepEqual(r.routines.list(), []);
    assert.throws(() => r.routines.get('a'), /unknown_routine/u);
    assert.equal(r.routines.history('a').length, 1, 'history survives deletion');
    r.clock.now = utc('2026-11-01T10:15:00Z');
    assert.deepEqual(r.routines.tick().claimed, []);
  } finally { await r.close(); }
}));

test('existing wakes and dreams are adopted paused, without capabilities or authorization, and never run on adoption', () => withDir('routines-', async dir => {
  const r = await rig(dir, '2026-10-28T02:00:00Z', { dream: () => 'ok' });
  try {
    const legacy = { id: 'optchat-dream', profileId: 'p', kind: 'dream', schedule: { kind: 'daily' as const, at: '03:00', timeZone: 'America/Sao_Paulo' }, source: 'legacy-wake' };
    const adopted = r.routines.adopt(legacy);
    assert.deepEqual([adopted.state, adopted.pausedReason, adopted.capabilities, adopted.authorization, adopted.source], ['paused', 'not_activated', [], null, 'legacy-wake']);
    assert.deepEqual(r.routines.adopt({ ...legacy, schedule: { kind: 'daily', at: '04:00', timeZone: 'UTC' } }).schedule, legacy.schedule, 'adopting twice changes nothing');
    r.clock.now = utc('2026-10-30T12:00:00Z');
    assert.deepEqual(r.routines.tick().claimed, []);
    assert.deepEqual(r.runtime.jobs(), []);
  } finally { await r.close(); }
}));

test('a routine never overlaps itself: a slot due while its previous job is unfinished is skipped and recorded', () => withDir('routines-', async dir => {
  const r = await rig(dir, '2026-10-28T08:00:00Z', { brief: () => 'ok' });
  try {
    r.routines.create(daily('a'));
    r.routines.resume('a', 'operator');
    r.clock.now = utc('2026-10-28T09:00:00Z');
    r.routines.tick();
    r.clock.now = utc('2026-10-29T09:00:00Z');
    assert.deepEqual(r.routines.tick().claimed, [], 'the first job is still queued');
    assert.deepEqual(r.routines.history('a').map(run => [run.slot, run.status, run.detail]), [
      ['2026-10-29T09:00', 'skipped_overlap', 'routine:a:2026-10-28T09:00'], ['2026-10-28T09:00', 'enqueued', null]]);
    await drain(r.runtime);
    r.clock.now = utc('2026-10-30T09:00:00Z');
    assert.deepEqual(r.routines.tick().enqueued, ['routine:a:2026-10-30T09:00']);
  } finally { await r.close(); }
}));

test('a full worker queue keeps the claim and retries the same job id; it is not a failure', () => withDir('routines-', async dir => {
  const r = await rig(dir, '2026-10-28T08:00:00Z', { brief: () => 'ok' }, { maxQueued: 1 });
  try {
    r.runtime.enqueue('other', 'brief', {});
    r.routines.create(daily('a'));
    r.routines.resume('a', 'operator');
    r.clock.now = utc('2026-10-28T09:00:00Z');
    assert.deepEqual(r.routines.tick(), { claimed: ['routine:a:2026-10-28T09:00'], enqueued: [] });
    assert.deepEqual(r.routines.history('a').map(run => [run.status, run.detail]), [['claimed', 'queue_full']]);
    assert.equal(r.routines.get('a').failures, 0);
    await drain(r.runtime);
    assert.deepEqual(r.routines.tick().enqueued, ['routine:a:2026-10-28T09:00']);
    await drain(r.runtime);
    r.routines.tick();
    assert.equal(r.routines.history('a')[0].status, 'done');
  } finally { await r.close(); }
}));

test('consecutive failures suspend the routine with a visible reason; a success resets the count', () => withDir('routines-', async dir => {
  let fail = true;
  const r = await rig(dir, '2026-10-28T08:00:00Z', { brief: () => { if (fail) throw new Error('provider down'); return 'ok'; } }, { maxAttempts: 1 });
  try {
    r.routines.create(daily('a', '09:00', { maxFailures: 2 }));
    r.routines.resume('a', 'operator');
    const day = async (iso: string) => { r.clock.now = utc(iso); r.routines.tick(); await drain(r.runtime); r.routines.tick(); };
    await day('2026-10-28T09:00:00Z');
    assert.deepEqual([r.routines.get('a').failures, r.routines.get('a').state], [1, 'active']);
    fail = false;
    await day('2026-10-29T09:00:00Z');
    assert.equal(r.routines.get('a').failures, 0, 'a success resets consecutive failures');
    fail = true;
    await day('2026-10-30T09:00:00Z');
    await day('2026-10-31T09:00:00Z');
    const suspended = r.routines.get('a');
    assert.deepEqual([suspended.state, suspended.pausedReason, suspended.failures, suspended.nextRunAt], ['paused', 'consecutive_failures', 2, null]);
    assert.deepEqual(r.routines.history('a').map(run => [run.status, run.detail]).slice(0, 2), [['failed', 'attempts_exhausted'], ['failed', 'attempts_exhausted']]);
    r.clock.now = utc('2026-11-01T09:00:00Z');
    assert.deepEqual(r.routines.tick().claimed, [], 'a suspended routine stays suspended');
  } finally { await r.close(); }
}));

test('an uncertain effect suspends the routine for reconciliation instead of counting as a retryable failure', () => withDir('routines-', async dir => {
  const jobs = new Map<string, { state: string; error: string | null }>();
  const runtime = {
    enqueue(id: string) { jobs.set(id, { state: 'queued', error: null }); return {}; },
    job(id: string) { return jobs.get(id); },
  } as unknown as WorkerRuntime;
  let now = utc('2026-10-28T08:00:00Z');
  const routines = createRoutines({ databasePath: `${dir}/routines.db`, runtime, now: () => now });
  try {
    routines.create(daily('send', '09:00', { kind: 'effect', maxFailures: 5 }));
    routines.resume('send', 'operator');
    now = utc('2026-10-28T09:00:00Z');
    const [jobId] = routines.tick().enqueued;
    jobs.set(jobId, { state: 'effect_uncertain', error: 'effect_uncertain' });
    routines.tick();
    const routine = routines.get('send');
    assert.deepEqual([routine.state, routine.pausedReason], ['paused', 'effect_uncertain']);
    assert.deepEqual(routines.history('send').map(run => [run.status, run.detail]), [['failed', 'effect_uncertain']]);
  } finally { routines.close(); }
}));

test('invalid routine specs are refused before anything is stored', () => withDir('routines-', async dir => {
  const r = await rig(dir, '2026-10-28T08:00:00Z', { brief: () => 'ok' });
  try {
    for (const bad of [
      daily('bad id'), daily('a', '09:00', { profileId: '' }), daily('a', '25:00'), daily('a', '09:00', { capabilities: ['ok', 'not ok'] }),
      daily('a', '09:00', { missed: 'replay' as never }), daily('a', '09:00', { maxFailures: 0 }), daily('a', '09:00', { input: 'x'.repeat(20_000) }),
    ]) assert.throws(() => r.routines.create(bad), /invalid_/u, bad.id);
    assert.deepEqual(r.routines.list(), []);
  } finally { await r.close(); }
}));

test('RoutineManager creates routine_runs_status_at on new and existing databases and uses it for polling queries', () => withDir('routines-index-', dir => {
  const runtime = { enqueue() { return {}; }, job() { return undefined; } } as unknown as WorkerRuntime;
  const freshPath = join(dir, 'fresh.db');
  const existingPath = join(dir, 'existing.db');

  const legacy = new DatabaseSync(existingPath);
  legacy.exec(`CREATE TABLE routines (id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, kind TEXT NOT NULL, input TEXT NOT NULL, schedule TEXT NOT NULL,
      capabilities TEXT NOT NULL, authorization TEXT, missed TEXT NOT NULL, grace_ms INTEGER NOT NULL, max_failures INTEGER NOT NULL, source TEXT NOT NULL,
      state TEXT NOT NULL, paused_reason TEXT, activated_by TEXT, next_run INTEGER, failures INTEGER NOT NULL DEFAULT 0, last_tick INTEGER NOT NULL DEFAULT 0, current_job TEXT);
    CREATE TABLE routine_runs (routine_id TEXT NOT NULL, slot TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL,
      job_id TEXT, missed INTEGER NOT NULL DEFAULT 0, detail TEXT, input TEXT, PRIMARY KEY (routine_id, slot));`);
  legacy.close();

  for (const databasePath of [freshPath, existingPath]) {
    const routines = createRoutines({ databasePath, runtime });
    routines.close();
    const db = new DatabaseSync(databasePath);
    try {
      const indexes = (db.prepare("PRAGMA index_list('routine_runs')").all() as { name: string }[]).map(row => row.name);
      assert.ok(indexes.includes('routine_runs_status_at'), `missing routine_runs_status_at in ${databasePath}`);
      const cols = (db.prepare("PRAGMA index_info('routine_runs_status_at')").all() as { name: string }[]).map(row => row.name);
      assert.deepEqual(cols, ['status', 'at']);

      for (const sql of [
        "SELECT * FROM routine_runs WHERE status = 'enqueued'",
        "SELECT * FROM routine_runs WHERE status = 'claimed' ORDER BY at",
      ]) {
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(row => row.detail);
        assert.ok(plan.some(line => /SEARCH routine_runs USING INDEX routine_runs_status_at/u.test(line)), `${sql} plan: ${plan.join('; ')}`);
        assert.ok(!plan.some(line => /\bSCAN\b/u.test(line)), `${sql} must not SCAN: ${plan.join('; ')}`);
        assert.ok(!plan.some(line => /USE TEMP B-TREE FOR ORDER BY/u.test(line)), `${sql} must not sort via temp B-tree: ${plan.join('; ')}`);
      }
    } finally { db.close(); }
  }
}));

test('RoutineManager creates routines_state_next_run on new and existing databases, and indexes due-routine queries', () => withDir('routines-due-index-', dir => {
  const runtime = { enqueue() { return {}; }, job() { return undefined; } } as unknown as WorkerRuntime;
  const freshPath = join(dir, 'fresh.db');
  const existingPath = join(dir, 'existing.db');

  const legacy = new DatabaseSync(existingPath);
  legacy.exec(`CREATE TABLE routines (id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, kind TEXT NOT NULL, input TEXT NOT NULL, schedule TEXT NOT NULL,
      capabilities TEXT NOT NULL, authorization TEXT, missed TEXT NOT NULL, grace_ms INTEGER NOT NULL, max_failures INTEGER NOT NULL, source TEXT NOT NULL,
      state TEXT NOT NULL, paused_reason TEXT, activated_by TEXT, next_run INTEGER, failures INTEGER NOT NULL DEFAULT 0, last_tick INTEGER NOT NULL DEFAULT 0, current_job TEXT);
    CREATE TABLE routine_runs (routine_id TEXT NOT NULL, slot TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL,
      job_id TEXT, missed INTEGER NOT NULL DEFAULT 0, detail TEXT, input TEXT, PRIMARY KEY (routine_id, slot));`);
  legacy.close();

  for (const databasePath of [freshPath, existingPath]) {
    const routines = createRoutines({ databasePath, runtime });
    routines.close();

    const db = new DatabaseSync(databasePath);
    try {
      const indexes = (db.prepare("PRAGMA index_list('routines')").all() as { name: string }[]).map(row => row.name);
      assert.ok(indexes.includes('routines_state_next_run'), `missing routines_state_next_run in ${databasePath}`);
      const cols = (db.prepare("PRAGMA index_info('routines_state_next_run')").all() as { name: string }[]).map(row => row.name);
      assert.deepEqual(cols, ['state', 'next_run']);

      for (const sql of [
        "SELECT id FROM routines WHERE state = 'active' AND next_run IS NOT NULL AND next_run <= ? ORDER BY next_run",
        "SELECT COALESCE(MAX(last_tick), 0) AS last_tick FROM routines WHERE state = 'active' AND next_run IS NOT NULL",
      ]) {
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(row => row.detail);
        assert.ok(plan.some(line => /SEARCH routines USING INDEX routines_state_next_run/u.test(line)), `${sql} plan: ${plan.join('; ')}`);
        assert.ok(!plan.some(line => /\bSCAN\b/u.test(line)), `${sql} must not SCAN: ${plan.join('; ')}`);
        assert.ok(!plan.some(line => /USE TEMP B-TREE FOR ORDER BY/u.test(line)), `${sql} must not sort via temp B-tree: ${plan.join('; ')}`);
      }
    } finally { db.close(); }
  }
}));

test('idle ticks with 100 active routines commit zero SQLite writes and add zero WAL bytes', () => withDir('routines-idle-writes-', async dir => {
  const r = await rig(dir, '2026-10-28T08:00:00Z', { brief: () => 'ok' });
  const dbPath = join(dir, 'assistant.db');
  const walPath = `${dbPath}-wal`;
  const observer = new DatabaseSync(dbPath);
  const walSize = () => (existsSync(walPath) ? statSync(walPath).size : 0);
  const dataVersion = () => (observer.prepare('PRAGMA data_version').get() as { data_version: number }).data_version;
  try {
    for (let i = 0; i < 100; i++) {
      const id = `r-${String(i).padStart(3, '0')}`;
      r.routines.create(daily(id, '09:00'));
      r.routines.resume(id, 'operator');
    }

    const versionBefore = dataVersion();
    const walBefore = walSize();
    for (let i = 0; i < 10; i++) {
      r.clock.now += 1000;
      assert.deepEqual(r.routines.tick(), { claimed: [], enqueued: [] });
    }
    assert.equal(dataVersion(), versionBefore, 'idle ticks must not commit SQLite write transactions');
    assert.equal(walSize() - walBefore, 0, 'idle ticks must not grow the WAL');
    const touched = (observer.prepare('SELECT COUNT(*) AS count FROM routines WHERE last_tick != 0').get() as { count: number }).count;
    assert.equal(touched, 0, 'idle ticks must not update routines.last_tick');

    r.clock.now = utc('2026-10-28T09:00:00Z');
    const dueTick = r.routines.tick();
    assert.equal(dueTick.claimed.length, 100, 'due routines are claimed when next_run <= now');
    await drain(r.runtime);
    r.routines.tick();

    const versionAfterDue = dataVersion();
    const walAfterDue = walSize();
    for (let i = 0; i < 10; i++) {
      r.clock.now += 1000;
      assert.deepEqual(r.routines.tick(), { claimed: [], enqueued: [] });
    }
    assert.equal(dataVersion(), versionAfterDue, 'post-run idle ticks must not commit SQLite write transactions');
    assert.equal(walSize() - walAfterDue, 0, 'post-run idle ticks must not grow the WAL');
  } finally { observer.close(); await r.close(); }
}));

test('RoutineManager.runNow creates an idempotent manual: slot, skips overlap, and preserves nextRunAt', () => withDir('routines-run-now-', async dir => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let ran = 0;
  const r = await rig(dir, '2026-10-28T08:00:00Z', {
    brief: async () => { ran++; if (ran === 1) await gate; return 'ok'; },
  });
  try {
    r.routines.create(daily('morning', '09:00'));
    r.routines.resume('morning', 'operator');
    const scheduledNext = r.routines.get('morning').nextRunAt;
    assert.ok(scheduledNext && scheduledNext > r.clock.now);

    const first = r.routines.runNow('morning', 'tap-1');
    assert.equal(first.status, 'claimed');
    assert.equal(first.slot, 'manual:tap-1');
    assert.equal(first.jobId, 'routine:morning:manual:tap-1');
    assert.equal(r.routines.get('morning').nextRunAt, scheduledNext, 'manual run must not alter nextRunAt');

    const dup = r.routines.runNow('morning', 'tap-1');
    assert.equal(dup.status, 'duplicate');
    assert.equal(dup.jobId, first.jobId);

    const overlapBeforeTick = r.routines.runNow('morning', 'tap-2');
    assert.equal(overlapBeforeTick.status, 'skipped_overlap');
    assert.equal(overlapBeforeTick.detail, first.jobId);

    const ticked = r.routines.tick();
    assert.deepEqual(ticked.enqueued, [first.jobId]);
    const runPromise = r.runtime.runOnce();
    const overlapWhileRunning = r.routines.runNow('morning', 'tap-3');
    assert.equal(overlapWhileRunning.status, 'skipped_overlap');

    release();
    await runPromise;
    r.routines.tick();
    assert.equal(r.routines.get('morning').nextRunAt, scheduledNext);
    assert.equal(r.routines.history('morning')[0]!.status, 'skipped_overlap');
    assert.ok(r.routines.history('morning').some(h => h.slot === 'manual:tap-1' && h.status === 'done'));

    const second = r.routines.runNow('morning', 'tap-4');
    assert.equal(second.status, 'claimed');
    r.routines.tick();
    await drain(r.runtime);
    r.routines.tick();
    assert.equal(ran, 2);

    assert.throws(() => r.routines.runNow('missing', 'k'), /unknown_routine/);
  } finally { release(); await r.close(); }
}));

