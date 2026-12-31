import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  classifyJournalFailure,
  killNotice,
  MemoryKills,
  memoryKill,
  parseJournalLine,
  type MemoryKill,
  type MemoryKillsStatus,
} from '../src/machine/memory-kills.ts';
import { SETTINGS } from '../src/settings.ts';
import { tempDir } from './support.ts';

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  unreffed: boolean;
  kill: () => boolean;
  unref: () => void;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.unreffed = false;
  child.kill = () => { child.killed = true; return true; };
  child.unref = () => { child.unreffed = true; };
  return child;
}

const oomLine = (at: number, pid: number, name = 'node', kb = 1_048_576) =>
  JSON.stringify({ __REALTIME_TIMESTAMP: String(at), MESSAGE: `Out of memory: Killed process ${pid} (${name}) total-vm:2000000kB, anon-rss:${kb}kB` });

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('parseJournalLine skips blank, truncated, non-object, non-string MESSAGE, and invalid timestamp lines without throwing', () => {
  assert.equal(parseJournalLine(''), undefined);
  assert.equal(parseJournalLine('   \t  '), undefined);
  assert.equal(parseJournalLine('{"__REALTIME_TIMESTAMP":"1700000000000000","MESSAGE":"truncated'), undefined);
  assert.equal(parseJournalLine('not json at all'), undefined);
  assert.equal(parseJournalLine('null'), undefined);
  assert.equal(parseJournalLine('[]'), undefined);
  assert.equal(parseJournalLine('42'), undefined);
  assert.equal(parseJournalLine(JSON.stringify({ __REALTIME_TIMESTAMP: '1700000000000000', MESSAGE: [79, 79, 77] })), undefined);
  assert.equal(parseJournalLine(JSON.stringify({ __REALTIME_TIMESTAMP: '1700000000000000', MESSAGE: null })), undefined);
  assert.equal(parseJournalLine(JSON.stringify({ __REALTIME_TIMESTAMP: '1700000000000000' })), undefined);
  assert.equal(parseJournalLine(JSON.stringify({ __REALTIME_TIMESTAMP: '', MESSAGE: 'ok' })), undefined);
  assert.equal(parseJournalLine(JSON.stringify({ __REALTIME_TIMESTAMP: 'NaN', MESSAGE: 'ok' })), undefined);
  assert.equal(parseJournalLine(JSON.stringify({ __REALTIME_TIMESTAMP: '0', MESSAGE: 'ok' })), undefined);
  assert.deepEqual(
    parseJournalLine(`  ${JSON.stringify({ __REALTIME_TIMESTAMP: '1700000000000000', MESSAGE: 'hello' })}  `),
    { at: 1700000000000000, message: 'hello' },
  );
});

test('memoryKill and killNotice preserve their event format and notice wording', () => {
  const kernel = memoryKill('Out of memory: Killed process 4242 (python) total-vm:4000000kB, anon-rss:2097152kB')!;
  assert.deepEqual(kernel, { pid: 4242, name: 'python', mb: 2048, by: 'kernel' });
  assert.equal(
    killNotice(kernel, 'worker abc'),
    '[machine] The machine ran out of memory, so the kernel ended python (2.0 GB, worker abc). The rest kept running, but the work of that process is lost. Before you start it again, give it less memory or another machine.',
  );
  const early = memoryKill('sending SIGKILL to process 77 uid 1000 "node": VmRSS 1024 MiB')!;
  assert.deepEqual(early, { pid: 77, name: 'node', mb: 1024, by: 'earlyoom' });
});

test('MemoryKills skips malformed lines and reports two OOM events with the same reused PID at different timestamps', async () => {
  const { dir, close } = tempDir('optchat-oom-reuse-');
  const child = makeFakeChild();
  const kills: MemoryKill[] = [], errors: Error[] = [], statuses: MemoryKillsStatus[] = [];
  const watcher = new MemoryKills({
    dir,
    onKill: kill => kills.push(kill),
    failed: err => errors.push(err),
    onStatus: status => statuses.push(status),
    spawn: (() => child as unknown as ChildProcess) as typeof spawn,
    healthyMs: 60_000,
  });
  try {
    watcher.start();
    child.emit('spawn');
    assert.equal(watcher.status.state, 'running');
    assert.equal(child.unreffed, true);

    const t1 = 1_700_000_000_000_000;
    const t2 = 1_700_000_005_000_000;
    child.stdout.write('\n');
    child.stdout.write('   \n');
    child.stdout.write('{"__REALTIME_TIMESTAMP":"1700000000000000","MESSAGE":"torn\n');
    child.stdout.write(JSON.stringify({ __REALTIME_TIMESTAMP: String(t1), MESSAGE: [1, 2, 3] }) + '\n');
    child.stdout.write(oomLine(t1, 1234, 'node', 1_048_576) + '\n');
    child.stdout.write(oomLine(t1, 1234, 'node', 1_048_576) + '\n');
    child.stdout.write(oomLine(t2, 1234, 'python', 2_097_152) + '\n');
    await flush();

    assert.equal(errors.length, 0);
    assert.deepEqual(kills, [
      { pid: 1234, name: 'node', mb: 1024, by: 'kernel' },
      { pid: 1234, name: 'python', mb: 2048, by: 'kernel' },
    ]);
    assert.equal(JSON.parse(readFileSync(join(dir, 'memory-kills.json'), 'utf8')).at, t2);
  } finally {
    watcher.stop();
    close();
  }
});

test('MemoryKills bounds the deduplication cache by lookback window and max size', async () => {
  const { dir, close } = tempDir('optchat-oom-dedupe-');
  const child = makeFakeChild();
  const kills: MemoryKill[] = [];
  const watcher = new MemoryKills({
    dir,
    onKill: kill => kills.push(kill),
    failed: () => {},
    spawn: (() => child as unknown as ChildProcess) as typeof spawn,
    maxSeen: 3,
    seenWindowUs: 10_000_000,
    healthyMs: 60_000,
  });
  try {
    watcher.start();
    child.emit('spawn');
    const base = 1_700_000_000_000_000;
    for (let i = 1; i <= 5; i++) child.stdout.write(oomLine(base + i * 1_000_000, 100 + i) + '\n');
    await flush();
    assert.equal(kills.length, 5);
    assert.equal(watcher.seenCount, 3, 'cap bounds retained entries');

    child.stdout.write(oomLine(base + 30_000_000, 200) + '\n');
    await flush();
    assert.equal(kills.length, 6);
    assert.equal(watcher.seenCount, 1, 'entries outside seenWindowUs are evicted');
  } finally {
    watcher.stop();
    close();
  }
});

test('MemoryKills retries transient exits with backoff, resumes from last timestamp, resets counter after healthy interval, and transitions to failed after exhausting retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { dir, close } = tempDir('optchat-oom-retry-');
  const children: FakeChild[] = [];
  const argsHistory: string[][] = [];
  const kills: MemoryKill[] = [], errors: Error[] = [], statuses: MemoryKillsStatus[] = [];

  const watcher = new MemoryKills({
    dir,
    onKill: kill => kills.push(kill),
    failed: err => errors.push(err),
    onStatus: status => statuses.push(status),
    spawn: ((_cmd: string, args: readonly string[]) => {
      argsHistory.push([...args]);
      const child = makeFakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    }) as typeof spawn,
    maxRestarts: 2,
    retryBaseMs: 1_000,
    healthyMs: 5_000,
  });

  try {
    watcher.start();
    assert.equal(children.length, 1);
    assert.ok(argsHistory[0]!.includes('--since=-10min'));
    children[0]!.emit('spawn');

    const t1 = 1_700_000_123_456_789;
    children[0]!.stdout.write(oomLine(t1, 555) + '\n');
    await flush();
    assert.equal(kills.length, 1);

    children[0]!.stderr.write('temporary journal hiccup\n');
    children[0]!.emit('close', 1, null);
    assert.equal(watcher.status.state, 'restarting');
    assert.match(watcher.status.detail ?? '', /retry 1\/2/);

    t.mock.timers.tick(999);
    assert.equal(children.length, 1, 'waits full backoff before restarting');
    t.mock.timers.tick(1);
    assert.equal(children.length, 2);
    assert.ok(argsHistory[1]!.includes('--since=@1700000123'), 'resumes from last recorded timestamp');

    t.mock.timers.tick(5_000);
    assert.equal(watcher.status.state, 'running', 'healthy interval resets restarts and restores running');

    children[1]!.emit('close', 1, null);
    assert.equal(watcher.status.state, 'restarting');
    assert.match(watcher.status.detail ?? '', /retry 1\/2/, 'restart counter was reset after healthy run');

    t.mock.timers.tick(1_000);
    assert.equal(children.length, 3);
    children[2]!.emit('close', 1, null);
    assert.equal(watcher.status.state, 'restarting');
    assert.match(watcher.status.detail ?? '', /retry 2\/2/);

    t.mock.timers.tick(2_000);
    assert.equal(children.length, 4);
    children[3]!.emit('close', 1, null);
    assert.equal(watcher.status.state, 'failed');
    assert.match(watcher.status.detail ?? '', /3 times in a row/);

    t.mock.timers.tick(60_000);
    assert.equal(children.length, 4, 'no further restarts after failed');
    assert.ok(errors.length >= 4);
  } finally {
    watcher.stop();
    assert.equal(watcher.status.state, 'stopped');
    close();
  }
});

test('MemoryKills transitions immediately to unavailable on ENOENT or permission-denied stderr without retrying', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { dir, close } = tempDir('optchat-oom-unavail-');
  try {
    let spawns = 0;
    const errors1: Error[] = [];
    const child1 = makeFakeChild();
    const w1 = new MemoryKills({
      dir,
      onKill: () => {},
      failed: err => errors1.push(err),
      spawn: (() => { spawns++; return child1 as unknown as ChildProcess; }) as typeof spawn,
      retryBaseMs: 1_000,
    });
    w1.start();
    child1.emit('error', Object.assign(new Error('spawn journalctl ENOENT'), { code: 'ENOENT' }));
    assert.equal(w1.status.state, 'unavailable');
    assert.match(w1.status.detail ?? '', /journalctl not found/);
    assert.equal(errors1.length, 1);
    t.mock.timers.tick(60_000);
    assert.equal(spawns, 1, 'no retry loop on ENOENT');
    w1.stop();

    let spawns2 = 0;
    const errors2: Error[] = [];
    const child2 = makeFakeChild();
    const w2 = new MemoryKills({
      dir,
      onKill: () => {},
      failed: err => errors2.push(err),
      spawn: (() => { spawns2++; return child2 as unknown as ChildProcess; }) as typeof spawn,
      retryBaseMs: 1_000,
    });
    w2.start();
    child2.stderr.write('Hint: You are currently not seeing messages from other users and the system.\nPermission denied\n');
    child2.emit('close', 1, null);
    assert.equal(w2.status.state, 'unavailable');
    assert.match(w2.status.detail ?? '', /not seeing messages|Permission denied/i);
    assert.equal(errors2.length, 1);
    t.mock.timers.tick(60_000);
    assert.equal(spawns2, 1, 'no retry loop on permission denied');
    w2.stop();

    assert.equal(classifyJournalFailure(undefined, 1, null, 'No journal files were found.').permanent, true);
  } finally {
    close();
  }
});

test('SETTINGS.situationDigest describes Windows and Linux main sessions', () => {
  assert.match(SETTINGS.situationDigest.description, /Windows and Linux, main session only\./);
});
