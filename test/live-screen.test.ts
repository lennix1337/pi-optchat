import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { atomicWriteEphemeral } from '../src/store.ts';
import { LiveFile, type LiveAnswer, type LiveScreen, type LiveTalk } from '../src/live-screen.ts';
import { CrewFaceCache } from '../src/projects.ts';
import { SlackBridge } from '../src/slack-bridge.ts';
import type { RunInfo } from '../src/runs.ts';
import { removeDir, withTempDir } from './support.ts';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function writeCharter(dir: string, slug: string, name: string, icon?: string, repos?: string) {
  const folder = join(dir, 'crew', slug);
  mkdirSync(folder, { recursive: true });
  const lines = ['---', `name: ${name}`, ...(icon ? [`icon: ${icon}`] : []), ...(repos ? [`repos: ${repos}`] : []), '---', '', `Charter for ${name}.`];
  writeFileSync(join(folder, 'charter.md'), lines.join('\n'));
}

test('atomicWriteEphemeral writes atomically without fsyncSync and cleans up temp files on error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-ephemeral-'));
  try {
    const fsyncSpy = mock.method(fs, 'fsyncSync', () => { throw new Error('fsyncSync must not run'); });
    syncBuiltinESMExports();
    const target = join(dir, 'nested', 'agora.json');
    await atomicWriteEphemeral(target, '{"at":1}');
    assert.equal(fsyncSpy.mock.callCount(), 0);
    assert.equal(readFileSync(target, 'utf8'), '{"at":1}');
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['agora.json']);

    const occupied = join(dir, 'occupied');
    mkdirSync(occupied);
    await assert.rejects(() => atomicWriteEphemeral(occupied, 'payload'));
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    removeDir(dir);
  }
});

test('atomicWriteEphemeral retries Windows rename locks asynchronously without Atomics.wait', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-ephemeral-win-'));
  const realRename = fsp.rename;
  try {
    const file = join(dir, 'agora.json');
    await atomicWriteEphemeral(file, 'initial');
    let refusals = 0;
    const waitSpy = mock.method(Atomics, 'wait', () => { throw new Error('Atomics.wait must not run'); });
    mock.method(fsp, 'rename', async (from: string, to: string) => {
      if (refusals < 3) {
        const code = ['EPERM', 'EACCES', 'EBUSY'][refusals++]!;
        throw Object.assign(new Error(`${code}: rename`), { code });
      }
      return realRename(from, to);
    });
    syncBuiltinESMExports();
    await atomicWriteEphemeral(file, 'updated');
    assert.equal(refusals, 3);
    assert.equal(waitSpy.mock.callCount(), 0);
    assert.equal(readFileSync(file, 'utf8'), 'updated');
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    removeDir(dir);
  }
});

test('LiveFile preserves payload shape, minute-rollover heartbeats, and disk talks/said', async () => {
  await withTempDir('optchat-live-shape-', async dir => {
    const existingTalk: LiveTalk = { at: 1000, job: 'j0', kind: 'order', worker: 'Alice', about: 'task 0', text: 'start' };
    const existingAnswer: LiveAnswer = { at: 2000, about: 'prev', text: 'done' };
    writeFileSync(join(dir, 'agora.json'), JSON.stringify({ at: 2000, agents: [], talks: [existingTalk], said: existingAnswer }));

    const writes: string[] = [];
    const live = new LiveFile({
      writeFile: async (file, text) => { writes.push(text); await atomicWriteEphemeral(file, text); },
    });

    const newTalk: LiveTalk = { at: 3000, job: 'j1', kind: 'report', worker: 'Bob', icon: ':wrench:', about: 'task 1', text: 'finished' };
    live.said(dir, newTalk);

    const baseState: LiveScreen = {
      run: { since: 1000, about: 'check build', origin: 'dm', asked: 1500, steps: [{ at: 2000, text: 'running tests' }] },
      agents: [{ id: 'a1', since: 1200, name: 'Bob', icon: ':wrench:', model: 'sonnet', task: 'fix tests', step: 'edit' }],
      caption: 'all green',
      down: ['service-a'],
    };

    live.write(dir, 60_000, baseState);
    await live.whenIdle();
    assert.equal(writes.length, 1);

    const first = JSON.parse(readFileSync(join(dir, 'agora.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(first), ['at', 'run', 'agents', 'caption', 'down', 'said', 'talks']);
    assert.equal(first.at, 60_000);
    assert.deepEqual(first.said, existingAnswer);
    assert.deepEqual(first.talks, [existingTalk, newTalk]);
    assert.deepEqual(readdirSync(dir), ['agora.json']);

    live.write(dir, 65_000, baseState);
    await live.whenIdle();
    assert.equal(writes.length, 1, 'identical state in same minute is skipped');

    live.write(dir, 120_000, baseState);
    await live.whenIdle();
    assert.equal(writes.length, 2, 'minute rollover triggers heartbeat rewrite');
    assert.equal((JSON.parse(readFileSync(join(dir, 'agora.json'), 'utf8')) as { at: number }).at, 120_000);

    const updatedAnswer: LiveAnswer = { at: 125_000, about: 'next', text: 'shipped' };
    live.answered(dir, updatedAnswer);
    live.write(dir, 126_000, baseState);
    await live.whenIdle();
    assert.equal(writes.length, 3);
    assert.deepEqual((JSON.parse(readFileSync(join(dir, 'agora.json'), 'utf8')) as { said: LiveAnswer }).said, updatedAnswer);
  });
});

test('LiveFile coalesces writes single-flight under slow disk I/O without overlapping writes', async () => {
  await withTempDir('optchat-live-coalesce-', async dir => {
    let active = 0;
    let maxActive = 0;
    const written: number[] = [];
    const started = [deferred(), deferred()];
    const gates = [deferred(), deferred()];
    let call = 0;

    const live = new LiveFile({
      writeFile: async (_file, text) => {
        active++;
        maxActive = Math.max(maxActive, active);
        const index = call++;
        written.push((JSON.parse(text) as { at: number }).at);
        started[index]?.resolve();
        try {
          await (gates[index]?.promise ?? Promise.resolve());
        } finally {
          active--;
        }
      },
    });

    const state = (caption: string): LiveScreen => ({ agents: [], caption });

    live.write(dir, 60_000, state('s1'));
    await started[0]!.promise;
    assert.equal(written.length, 1);

    live.write(dir, 61_000, state('s2'));
    live.write(dir, 62_000, state('s3'));
    live.write(dir, 63_000, state('s4'));
    assert.equal(written.length, 1, 'subsequent writes wait while first write is active');

    gates[0]!.resolve();
    await started[1]!.promise;
    assert.equal(written.length, 2, 'intermediate snapshots coalesced into newest');
    assert.deepEqual(written, [60_000, 63_000]);

    gates[1]!.resolve();
    await live.whenIdle();
    assert.equal(maxActive, 1, 'never overlaps two writes');
  });
});

test('LiveFile delivers async write errors to onError and ignores stale writes after stop or directory switch', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'optchat-live-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'optchat-live-b-'));
  try {
    const errors: string[] = [];
    let fail = true;
    const live = new LiveFile({
      onError: error => errors.push(error instanceof Error ? error.message : String(error)),
      writeFile: async (file, text) => {
        if (fail) throw new Error('disk full');
        await atomicWriteEphemeral(file, text);
      },
    });

    live.write(dirA, 60_000, { agents: [], caption: 'a' });
    await live.whenIdle();
    assert.deepEqual(errors, ['disk full']);

    fail = false;
    live.write(dirA, 60_000, { agents: [], caption: 'a' });
    await live.whenIdle();
    assert.equal(existsSync(join(dirA, 'agora.json')), true, 'failed snapshot retries on next tick');

    const slowStarted = deferred();
    const slowGate = deferred();
    const staleErrors: string[] = [];
    const writtenFiles: string[] = [];
    const switcher = new LiveFile({
      onError: error => staleErrors.push(error instanceof Error ? error.message : String(error)),
      writeFile: async (file, text) => {
        writtenFiles.push(file);
        if (file.startsWith(dirA)) {
          slowStarted.resolve();
          await slowGate.promise;
          throw new Error('stale failure');
        }
        await atomicWriteEphemeral(file, text);
      },
    });

    switcher.write(dirA, 60_000, { agents: [], caption: 'old' });
    await slowStarted.promise;
    switcher.write(dirB, 61_000, { agents: [], caption: 'new' });
    slowGate.resolve();
    await switcher.whenIdle();
    assert.deepEqual(staleErrors, [], 'stale write error from previous dir is ignored');
    assert.equal((JSON.parse(readFileSync(join(dirB, 'agora.json'), 'utf8')) as { caption: string }).caption, 'new');

    const stopStarted = deferred();
    const stopGate = deferred();
    const stopErrors: string[] = [];
    const stopper = new LiveFile({
      onError: error => stopErrors.push(error instanceof Error ? error.message : String(error)),
      writeFile: async () => {
        stopStarted.resolve();
        await stopGate.promise;
        throw new Error('after stop');
      },
    });
    stopper.write(dirA, 60_000, { agents: [], caption: 'stopping' });
    await stopStarted.promise;
    stopper.stop();
    stopGate.resolve();
    await stopper.whenIdle();
    assert.deepEqual(stopErrors, [], 'stale write error after stop() is ignored');
  } finally {
    removeDir(dirA);
    removeDir(dirB);
  }
});

test('CrewFaceCache refreshes asynchronously on TTL expiry and picks up edited charters without sync fs', async () => {
  await withTempDir('optchat-crew-cache-', async dir => {
    writeCharter(dir, 'alpha', 'Alpha One', ':rocket:', 'alpha-repo');
    writeCharter(dir, 'ajudante', 'Helper One', ':robot_face:');

    let clock = 10_000;
    const cache = new CrewFaceCache(5_000, () => clock);
    const crewDir = join(dir, 'crew');

    await cache.refresh(crewDir);
    assert.deepEqual(cache.face(crewDir, 'alpha'), { name: 'Alpha One', icon: ':rocket:' });
    assert.deepEqual(cache.face(crewDir, 'ajudante'), { name: 'Helper One', icon: ':robot_face:' });
    assert.equal(cache.face(crewDir, 'missing'), undefined);

    writeCharter(dir, 'alpha', 'Alpha Two', ':sparkles:', 'alpha-repo');
    writeCharter(dir, 'beta', 'Beta One', ':gear:', 'beta-repo');

    clock += 2_000;
    assert.deepEqual(cache.face(crewDir, 'alpha'), { name: 'Alpha One', icon: ':rocket:' });

    clock += 4_000;
    assert.deepEqual(cache.face(crewDir, 'alpha'), { name: 'Alpha One', icon: ':rocket:' });
    await cache.refresh(crewDir);
    assert.deepEqual(cache.face(crewDir, 'alpha'), { name: 'Alpha Two', icon: ':sparkles:' });
    assert.deepEqual(cache.face(crewDir, 'beta'), { name: 'Beta One', icon: ':gear:' });

    cache.clear();
    assert.equal(cache.face(crewDir, 'alpha'), undefined);
  });
});

test('SlackBridge.writeLive runs zero synchronous fs calls on warm ticks and routes async write errors to warn', async () => {
  await withTempDir('optchat-bridge-live-', async dir => {
    for (let i = 0; i < 15; i++) {
      writeCharter(dir, `area-${i}`, `Specialist ${i}`, `:icon_${i}:`, `repo-${i}`);
    }
    writeCharter(dir, 'ajudante', 'Ajudante Custom', ':helper:');

    let clock = 120_000;
    const warnings: string[] = [];
    const agents: { info: RunInfo; tool?: { name: string; args: unknown } }[] = Array.from({ length: 8 }, (_, i) => ({
      info: {
        id: `job-${i}`,
        project: i === 7 ? 'ajudante' : `area-${i}`,
        model: 'anthropic/claude-sonnet-4-6',
        task: `Work on task ${i}`,
        started: 100_000 + i,
        state: 'running',
        agent: 'worker',
        cwd: dir,
      } as RunInfo,
      tool: { name: 'bash', args: { command: `echo ${i}` } },
    }));

    const bridge = new SlackBridge(
      { sendUserMessage: () => {} },
      () => ({ name: 'work', dir, token: 'tok', url: 'http://127.0.0.1:1', bot: false }),
      {
        now: () => clock,
        warn: text => warnings.push(text),
        agents: () => agents,
      },
    );

    const internal = bridge as unknown as {
      writeLive(): void;
      live: LiveFile;
      crewFaces: CrewFaceCache;
    };

    await internal.crewFaces.refresh(join(dir, 'crew'));
    internal.writeLive();
    await internal.live.whenIdle();

    const syncCalls: string[] = [];
    const syncNames = [
      'readdirSync', 'readFileSync', 'openSync', 'writeFileSync',
      'fsyncSync', 'renameSync', 'mkdirSync', 'existsSync', 'statSync', 'lstatSync',
    ] as const;
    for (const name of syncNames) {
      const original = fs[name] as (...args: unknown[]) => unknown;
      mock.method(fs, name, (...args: unknown[]) => {
        syncCalls.push(name);
        return original.apply(fs, args);
      });
    }
    syncBuiltinESMExports();

    try {
      const samples: number[] = [];
      for (let i = 0; i < 25; i++) {
        clock += 2_000;
        agents[0]!.info = { ...agents[0]!.info, task: `Work on task 0 iteration ${i}` };
        const t0 = performance.now();
        internal.writeLive();
        samples.push(performance.now() - t0);
        await internal.live.whenIdle();
      }
      assert.deepEqual(syncCalls, [], `writeLive() must not invoke sync fs calls, saw: ${syncCalls.join(', ')}`);
      samples.sort((a, b) => a - b);
      const p50 = samples[Math.floor(samples.length * 0.5)]!;
      assert.ok(p50 < 2, `expected writeLive() main-thread blocking p50 < 2ms, got ${p50.toFixed(3)}ms`);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }

    const panel = JSON.parse(readFileSync(join(dir, 'agora.json'), 'utf8')) as {
      at: number;
      agents: { id: string; name: string; icon?: string }[];
    };
    assert.equal(panel.at, clock);
    assert.equal(panel.agents.length, 8);
    assert.equal(panel.agents[0]!.name, 'Specialist 0');
    assert.equal(panel.agents[0]!.icon, ':icon_0:');
    assert.equal(panel.agents[7]!.name, 'Ajudante Custom');
    assert.equal(panel.agents[7]!.icon, ':helper:');

    bridge.stop();
    const brokenDir = join(dir, 'broken');
    mkdirSync(join(brokenDir, 'agora.json'), { recursive: true });
    const failingBridge = new SlackBridge(
      { sendUserMessage: () => {} },
      () => ({ name: 'broken', dir: brokenDir, token: 'tok', url: 'http://127.0.0.1:1', bot: false }),
      {
        now: () => clock,
        warn: text => warnings.push(text),
        agents: () => [],
      },
    );
    const failingInternal = failingBridge as unknown as { writeLive(): void; live: LiveFile };
    failingInternal.writeLive();
    await failingInternal.live.whenIdle();
    failingBridge.stop();
    assert.ok(warnings.some(w => w.startsWith('Panel file not written:')), `expected warning, got: ${JSON.stringify(warnings)}`);
  });
});
