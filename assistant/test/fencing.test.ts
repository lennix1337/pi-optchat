import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRuntime as realCreateRuntime, type InternalHandler, type RuntimeOptions } from '../src/runtime/worker.ts';
import { withDir } from './runtime-support.ts';

type Create = typeof realCreateRuntime;

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}


async function staleOwnerScenario(dir: string, createRuntime: Create) {
  let now = 1000;
  const gates = { a: deferred(), b: deferred() }; const started = { a: deferred(), b: deferred() };
  const handlers = (label: 'a' | 'b'): Record<string, InternalHandler> => ({
    task: async () => { started[label].release(); await gates[label].promise; return { by: label }; },
  });
  const base: Omit<RuntimeOptions, 'owner' | 'handlers'> = { databasePath: join(dir, 'runtime.db'), now: () => now, leaseMs: 100 };
  const a = createRuntime({ ...base, owner: 'a', handlers: handlers('a') });
  const b = createRuntime({ ...base, owner: 'b', handlers: handlers('b') });
  try {
    a.enqueue('job-1', 'task', {});
    assert.equal(await a.acquire(), true);
    assert.equal(await b.acquire(), false, 'a live lease is exclusive');
    const aRun = a.runOnce();
    await started.a.promise;
    now += 101;
    assert.equal(await b.acquire(), true, 'an expired lease can be taken over');
    assert.equal(b.job('job-1')!.state, 'queued', 'takeover recovers the in-flight idempotent job');
    const bRun = b.runOnce();
    await started.b.promise;

    gates.a.release();
    const staleError = await aRun.then(() => null, (error: Error) => error.message);
    gates.b.release(); await bRun;
    return { staleError, job: b.job('job-1')!, staleRunOnce: await a.runOnce().then(() => null, (error: Error) => error.message) };
  } finally { a.close(); b.close(); }
}

test('a stale owner cannot write after takeover', () => withDir('runtime-fence-', async dir => {
  const { staleError, job, staleRunOnce } = await staleOwnerScenario(dir, realCreateRuntime);
  assert.equal(staleError, 'lease_lost');
  assert.equal(staleRunOnce, 'lease_lost');
  assert.equal(job.state, 'done');
  assert.deepEqual(job.result, { by: 'b' }, 'the stale owner result must not overwrite the current owner');
}));

test('disposable mutant without the fencing check lets the stale owner overwrite the result', () => withDir('runtime-fence-mutant-', async dir => {
  const source = readFileSync(fileURLToPath(new URL('../src/runtime/worker.ts', import.meta.url)), 'utf8');
  const anchor = "lease.token !== this.token) throw new Error('lease_lost');";
  assert.equal(source.split(anchor).length, 2);

  cpSync(fileURLToPath(new URL('../src', import.meta.url)), join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'src', 'runtime', 'worker.ts'), source.replace(anchor, 'lease.token !== this.token) void 0;'));
  const mutant = await import(pathToFileURL(join(dir, 'src', 'runtime', 'worker.ts')).href) as { createRuntime: Create };
  const { job } = await staleOwnerScenario(join(dir, 'src'), mutant.createRuntime);
  assert.notDeepEqual(job.result, { by: 'b' }, 'the mutant must let the stale write land, proving the test detects it');
}));

test('clean stop refuses new work, children and effects, requeues the job and releases the lease', () => withDir('runtime-stop-', async dir => {
  const gate = deferred(); const started = deferred(); let childError = '';
  const runtime = createRuntimeFor(dir, 'a', {
    parent: async (_input, context) => {
      started.release(); await gate.promise;
      try { context.spawnChild('child-1', 'parent', {}); } catch (error) { childError = (error as Error).message; }
      if (context.signal.aborted) throw new Error('aborted');
    },
  });
  const other = createRuntimeFor(dir, 'b', { parent: () => undefined });
  try {
    runtime.enqueue('job-1', 'parent', {});
    assert.equal(await runtime.acquire(), true);
    const run = runtime.runOnce();
    await started.promise;
    const stopping = runtime.stop();
    gate.release();
    await stopping; await run;
    assert.equal(childError, 'worker_stopped');
    assert.deepEqual(runtime.jobs().map(job => job.id), ['job-1'], 'a stopped worker creates no child');
    assert.equal(runtime.job('job-1')!.state, 'queued', 'an interrupted job resumes later');
    assert.throws(() => runtime.enqueue('job-2', 'parent', {}), /worker_stopped/);
    await assert.rejects(runtime.runOnce(), /worker_stopped/);
    assert.equal(await other.acquire(), true, 'the lease is released at once on clean stop');
  } finally { runtime.close(); other.close(); }
}));

test('cancellation, backpressure, concurrency and idempotent enqueue', () => withDir('runtime-limits-', async dir => {
  let running = 0; let peak = 0; const seen: string[] = [];
  const gate = deferred(); const started = deferred();
  const runtime = createRuntimeFor(dir, 'a', {
    slow: async (input) => { running++; peak = Math.max(peak, running); seen.push((input as { n: number }).n.toString()); await new Promise(resolve => setTimeout(resolve, 20)); running--; },
    hold: async (_input, context) => { started.release(); await gate.promise; if (context.signal.aborted) throw new Error('aborted'); return 'finished'; },
  }, { maxConcurrent: 2, maxQueued: 4 });
  try {
    assert.equal(await runtime.acquire(), true);
    for (let n = 0; n < 4; n++) runtime.enqueue(`slow-${n}`, 'slow', { n });
    assert.throws(() => runtime.enqueue('slow-4', 'slow', { n: 4 }), /queue_full/);
    assert.equal(runtime.enqueue('slow-0', 'slow', { n: 0 }).id, 'slow-0', 'same id and input is idempotent');
    assert.throws(() => runtime.enqueue('slow-0', 'slow', { n: 9 }), /job_conflict/);
    assert.equal(runtime.cancel('slow-3'), 'cancelled');
    while (await runtime.runOnce());
    assert.equal(peak, 2);
    assert.deepEqual(seen.sort(), ['0', '1', '2']);
    assert.equal(runtime.job('slow-3')!.state, 'cancelled');

    runtime.enqueue('hold-1', 'hold', {});
    const run = runtime.runOnce();
    await started.promise;
    assert.equal(runtime.cancel('hold-1'), 'running');
    gate.release(); await run;
    assert.equal(runtime.job('hold-1')!.state, 'cancelled');
    assert.equal(runtime.job('hold-1')!.result, null);
  } finally { runtime.close(); }
}));

test('WorkerRuntime creates jobs_state_seq and outbox_channel_state_seq on new and existing databases and uses them for queries', () => withDir('runtime-indexes-', dir => {
  const freshPath = join(dir, 'fresh.db');
  const existingPath = join(dir, 'existing.db');

  const legacy = new DatabaseSync(existingPath);
  legacy.exec(`CREATE TABLE lease (name TEXT PRIMARY KEY, owner TEXT NOT NULL, token INTEGER NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE jobs (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, parent_id TEXT, input TEXT NOT NULL,
      state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, cancel_requested INTEGER NOT NULL DEFAULT 0, fence INTEGER NOT NULL DEFAULT 0, result TEXT, error TEXT);
    CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, channel TEXT NOT NULL, body TEXT NOT NULL,
      state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, UNIQUE (id, channel));`);
  legacy.close();

  for (const databasePath of [freshPath, existingPath]) {
    const runtime = realCreateRuntime({ databasePath, owner: 'a' });
    runtime.close();
    const db = new DatabaseSync(databasePath);
    try {
      const jobIndexes = (db.prepare("PRAGMA index_list('jobs')").all() as { name: string }[]).map(row => row.name);
      assert.ok(jobIndexes.includes('jobs_state_seq'), `missing jobs_state_seq in ${databasePath}`);
      assert.deepEqual((db.prepare("PRAGMA index_info('jobs_state_seq')").all() as { name: string }[]).map(row => row.name), ['state', 'seq']);

      const outboxIndexes = (db.prepare("PRAGMA index_list('outbox')").all() as { name: string }[]).map(row => row.name);
      assert.ok(outboxIndexes.includes('outbox_channel_state_seq'), `missing outbox_channel_state_seq in ${databasePath}`);
      assert.deepEqual((db.prepare("PRAGMA index_info('outbox_channel_state_seq')").all() as { name: string }[]).map(row => row.name), ['channel', 'state', 'seq']);

      const cases: [string, RegExp, boolean][] = [
        ["SELECT 1 FROM jobs WHERE state = 'queued' ORDER BY seq LIMIT 1", /SEARCH jobs USING COVERING INDEX jobs_state_seq/u, true],
        ["SELECT * FROM jobs WHERE state = 'queued' ORDER BY seq LIMIT 4", /SEARCH jobs USING INDEX jobs_state_seq/u, true],
        ["SELECT COUNT(*) AS n FROM jobs WHERE state IN ('queued', 'running', 'dispatching')", /SEARCH jobs USING (?:COVERING )?INDEX jobs_state_seq/u, true],
        ["SELECT id, body, attempts FROM outbox WHERE channel = 'slack' AND state = 'pending' ORDER BY seq LIMIT 50", /SEARCH outbox USING INDEX outbox_channel_state_seq/u, true],
        ["SELECT * FROM jobs WHERE state IN ('running', 'dispatching') ORDER BY seq", /SEARCH jobs USING INDEX jobs_state_seq/u, false],
      ];
      for (const [sql, pattern, forbidTempSort] of cases) {
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(row => row.detail);
        assert.ok(plan.some(line => pattern.test(line)), `${sql} plan: ${plan.join('; ')}`);
        assert.ok(!plan.some(line => /\bSCAN\b/u.test(line)), `${sql} must not SCAN: ${plan.join('; ')}`);
        if (forbidTempSort) assert.ok(!plan.some(line => /USE TEMP B-TREE FOR ORDER BY/u.test(line)), `${sql} must not sort via temp B-tree: ${plan.join('; ')}`);
      }
    } finally { db.close(); }
  }
}));

test('idle runOnce and deliver avoid SQLite writes until lease renewal threshold and still reject lost leases', () => withDir('runtime-read-first-', async dir => {
  const databasePath = join(dir, 'runtime.db');
  let now = 10_000;
  const leaseMs = 1_000;
  const a = realCreateRuntime({ databasePath, owner: 'a', now: () => now, leaseMs, handlers: { task: () => 'ok' } });
  const b = realCreateRuntime({ databasePath, owner: 'b', now: () => now, leaseMs, handlers: { task: () => 'ok' } });
  const observer = new DatabaseSync(databasePath);
  try {
    const dataVersion = () => (observer.prepare('PRAGMA data_version').get() as { data_version: number }).data_version;
    const leaseExpires = () => (observer.prepare("SELECT expires FROM lease WHERE name = 'worker'").get() as { expires: number }).expires;
    const walSize = () => existsSync(`${databasePath}-wal`) ? statSync(`${databasePath}-wal`).size : 0;

    await assert.rejects(a.runOnce(), /lease_lost/);
    await assert.rejects(a.deliver('tui', () => undefined), /lease_lost/);

    assert.equal(await a.acquire(), true);
    assert.equal(leaseExpires(), 11_000);
    const dvAfterAcquire = dataVersion();
    const walAfterAcquire = walSize();

    for (const step of [100, 200, 199]) {
      now += step;
      assert.equal(await a.runOnce(), 0);
      assert.deepEqual(await a.deliver('tui', () => undefined), { delivered: 0, failed: 0 });
      assert.equal(dataVersion(), dvAfterAcquire, 'idle polling above renewal threshold must not commit SQLite writes');
      assert.equal(walSize(), walAfterAcquire, 'idle polling above renewal threshold must not grow WAL');
      assert.equal(leaseExpires(), 11_000);
    }

    now += 1;
    assert.equal(await a.runOnce(), 0);
    const dvAfterRenew = dataVersion();
    assert.notEqual(dvAfterRenew, dvAfterAcquire, 'reaching half leaseMs must renew via a fenced write');
    assert.equal(leaseExpires(), now + leaseMs);

    const walAfterRenew = walSize();
    now += 499;
    assert.deepEqual(await a.deliver('tui', () => undefined), { delivered: 0, failed: 0 });
    assert.equal(dataVersion(), dvAfterRenew, 'deliver above renewal threshold must not commit SQLite writes');
    assert.equal(walSize(), walAfterRenew);

    now += 1;
    assert.deepEqual(await a.deliver('tui', () => undefined), { delivered: 0, failed: 0 });
    const dvAfterDeliverRenew = dataVersion();
    assert.notEqual(dvAfterDeliverRenew, dvAfterRenew, 'deliver at half leaseMs must renew via a fenced write');
    assert.equal(leaseExpires(), now + leaseMs);

    a.enqueue('job-1', 'task', {});
    assert.equal(await a.runOnce(), 1);
    assert.equal(a.job('job-1')!.state, 'done');

    now += leaseMs + 1;
    assert.equal(await b.acquire(), true);
    await assert.rejects(a.runOnce(), /lease_lost/);
    await assert.rejects(a.deliver('tui', () => undefined), /lease_lost/);
  } finally { observer.close(); a.close(); b.close(); }
}));

function createRuntimeFor(dir: string, owner: string, handlers: Record<string, InternalHandler>, extra: Partial<RuntimeOptions> = {}) {
  return realCreateRuntime({ databasePath: join(dir, 'runtime.db'), owner, handlers, ...extra });
}
