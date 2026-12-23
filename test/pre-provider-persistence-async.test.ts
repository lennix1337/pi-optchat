import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Inbox } from '../src/inbox.ts';
import { createHeadWriter } from '../src/index.ts';
import { Memory, type Entry } from '../src/memory.ts';
import { FileStore, localDay } from '../src/store.ts';
import { removeDir } from './support.ts';

const entry = (i: number, text: string): Entry => ({
  i,
  kind: 'user',
  text,
  size: Buffer.byteLength(`user: ${text}`, 'utf8'),
  date: '2026-10-09T12:00:00.000Z',
});

function interceptFsyncSync<T>(run: () => Promise<T>): Promise<{ result: T; calls: number }> {
  const original = fs.fsyncSync;
  let calls = 0;
  fs.fsyncSync = ((fd: number) => {
    calls++;
    return original(fd);
  }) as typeof fs.fsyncSync;
  syncBuiltinESMExports();
  return run().then(
    result => ({ result, calls }),
    error => { throw error; },
  ).finally(() => {
    fs.fsyncSync = original;
    syncBuiltinESMExports();
  });
}

test('pre-provider persistence paths execute zero synchronous fsyncSync calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-no-fsync-'));
  try {
    const store = new FileStore(dir, () => {});
    store.load();
    const inbox = new Inbox(dir, () => {});
    const headWriter = createHeadWriter(() => {});

    const { calls } = await interceptFsyncSync(async () => {
      const id = inbox.record('turn-start user prompt');
      const appendPromise = store.append(entry(0, 'turn-start user prompt'));
      const viewPromise = store.saveView(JSON.stringify({ parts: [[0, 0]], merging: false }));
      inbox.acknowledge(id, appendPromise);
      headWriter.write(dir, 'session-1', { model: 'fixture/fixture', system: 'sys', messages: [] } as never);
      await Promise.all([appendPromise, viewPromise, inbox.flush(), headWriter.flush()]);
    });

    assert.equal(calls, 0, `expected zero fsyncSync calls on pre-provider persistence paths, got ${calls}`);
    const savedHead = JSON.parse(readFileSync(join(dir, 'head.json'), 'utf8')) as { sessionId: string };
    assert.equal(savedHead.sessionId, 'session-1');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'pending-inputs.json'), 'utf8')), []);
  } finally {
    removeDir(dir);
  }
});

test('FileStore.append serves un-flushed entries from reader and readRecord before disk completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-pending-read-'));
  try {
    const store = new FileStore(dir, () => {});
    store.load();
    const pending = store.append(entry(0, 'in-flight message'));
    assert.equal(store.reader(0)?.(), 'in-flight message');
    assert.equal(store.readRecord(0)?.text, 'in-flight message');
    await pending;
    assert.equal(store.reader(0)?.(), 'in-flight message');
    assert.equal(store.readRecord(0)?.text, 'in-flight message');

    const file = join(dir, 'main', `${localDay()}.jsonl`);
    appendFileSync(file, '{"i":1,"kind":"us');
    const reopened = new FileStore(dir, () => {});
    reopened.load();
    await reopened.append(entry(1, 'after torn tail'));
    assert.deepEqual(new FileStore(dir, () => {}).load().entries.map(e => (e as Entry).text), ['in-flight message', 'after torn tail']);
  } finally {
    removeDir(dir);
  }
});

test('FileStore.saveView coalesces rapid updates and writes the latest snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-coalesce-view-'));
  try {
    const store = new FileStore(dir, () => {});
    store.load();
    const p1 = store.saveView('{"parts":[[0,0]],"merging":false}');
    const p2 = store.saveView('{"parts":[[0,0],[0,1]],"merging":false}');
    const p3 = store.saveView('{"parts":[[0,0],[0,1],[0,2]],"merging":true}');
    assert.equal(p2, p3, 'queued view saves share the coalesced write promise');
    await Promise.all([p1, p2, p3]);
    assert.equal(readFileSync(join(dir, 'view.json'), 'utf8'), '{"parts":[[0,0],[0,1],[0,2]],"merging":true}');
  } finally {
    removeDir(dir);
  }
});

test('Inbox.acknowledge never removes an item on disk before its log append settles, and recover replays unlogged items once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-inbox-gate-'));
  const inbox = new Inbox(dir, () => {});
  try {
    const firstId = inbox.record('first prompt');
    await inbox.flush();

    let resolveAppend!: () => void;
    const appendGate = new Promise<void>(resolve => { resolveAppend = resolve; });
    inbox.acknowledge(firstId, appendGate);
    assert.equal(inbox.claim('first prompt'), undefined, 'acknowledged item is removed from in-memory inbox immediately');

    const secondId = inbox.record('second prompt');
    await new Promise(resolve => setTimeout(resolve, 40));

    const whilePending = JSON.parse(readFileSync(join(dir, 'pending-inputs.json'), 'utf8')) as Array<{ id: string; text: string }>;
    assert.deepEqual(whilePending.map(item => item.id), [firstId, secondId], 'first item remains on disk until its log append settles');

    resolveAppend();
    await inbox.flush();

    const afterSettle = JSON.parse(readFileSync(join(dir, 'pending-inputs.json'), 'utf8')) as Array<{ id: string; text: string }>;
    assert.deepEqual(afterSettle.map(item => item.id), [secondId], 'first item is removed from disk once its log append settles');

    const memory = new Memory(dir, async () => 'summary', () => {});
    try {
      const restarted = new Inbox(dir, () => {});
      assert.equal(restarted.recover(memory), 1);
      await memory.flushed();
      await restarted.flush();
      assert.deepEqual(memory.root.map(e => e.text), ['second prompt']);
      assert.equal(new Inbox(dir, () => {}).recover(memory), 0);
    } finally {
      await memory.close();
    }
  } finally {
    await inbox.flush();
    removeDir(dir);
  }
});

test('Inbox.acknowledge keeps an item on disk if its log append fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-inbox-fail-gate-'));
  const inbox = new Inbox(dir, () => {});
  try {
    const id = inbox.record('must survive failed append');
    await inbox.flush();
    inbox.acknowledge(id, Promise.reject(new Error('disk full')));
    await inbox.flush();
    const persisted = JSON.parse(readFileSync(join(dir, 'pending-inputs.json'), 'utf8')) as Array<{ id: string }>;
    assert.deepEqual(persisted.map(item => item.id), [id]);
  } finally {
    await inbox.flush();
    removeDir(dir);
  }
});

test('createHeadWriter coalesces rapid updates and persists the latest head on flush', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-head-writer-'));
  try {
    const writer = createHeadWriter(() => {});
    writer.write(dir, 's1', { model: 'm1', system: 'one', messages: [] } as never);
    writer.write(dir, 's1', { model: 'm2', system: 'two', messages: [] } as never);
    writer.write(dir, 's1', { model: 'm3', system: 'three', messages: [] } as never);
    await writer.flush();
    const saved = JSON.parse(readFileSync(join(dir, 'head.json'), 'utf8')) as { sessionId: string; head: { system: string } };
    assert.equal(saved.sessionId, 's1');
    assert.equal(saved.head.system, 'three');
  } finally {
    removeDir(dir);
  }
});
