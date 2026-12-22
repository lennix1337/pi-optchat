import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Memory, type Entry, type HiddenState } from '../src/memory.ts';
import { registerMemoryUndo } from '../src/memory-undo.ts';
import { SlackBridge } from '../src/slack-bridge.ts';
import { FileStore, type Saved, type Store } from '../src/store.ts';
import { readMemory, searchPage, searchPageAsync, searchTool } from '../src/tools.ts';
import { findInRange, findInRangeAsync } from '../src/zoom-navigation.ts';
import { removeDir } from './support.ts';

const line = (value: unknown) => JSON.stringify(value) + '\n';
const idleCompress = (_input: unknown, signal: AbortSignal) =>
  new Promise<string>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

function buildColdDir(total: number, days = 4, makeEntry?: (i: number, day: string) => Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-cold-scan-'));
  mkdirSync(join(dir, 'main'));
  mkdirSync(join(dir, 'tree'));
  const perDay = Math.ceil(total / days);
  const treeLines: string[] = [];
  for (let d = 0; d < days; d++) {
    const day = `2026-02-${String(d + 1).padStart(2, '0')}`;
    const start = d * perDay;
    const end = Math.min(total, start + perDay);
    if (start >= end) break;
    const mainLines: string[] = [];
    for (let i = start; i < end; i++) {
      const record = makeEntry
        ? makeEntry(i, day)
        : { i, kind: i % 2 === 0 ? 'user' : 'talk', text: `entry ${i} ${i % 13 === 0 ? 'TARGET_ALPHA' : 'filler'} payload`, date: `${day}T10:00:00.000Z` };
      mainLines.push(line(record));
      treeLines.push(line({ l: 0, i, text: `summary ${i}` }));
    }
    writeFileSync(join(dir, 'main', `${day}.jsonl`), mainLines.join(''));
  }
  for (let l = 1, count = Math.floor(total / 2); count >= 1; l++, count = Math.floor(count / 2)) {
    for (let i = 0; i < count; i++) treeLines.push(line({ l, i, text: `sum ${l}:${i}` }));
  }
  writeFileSync(join(dir, 'tree', '2026-02-01.jsonl'), treeLines.join(''));
  return dir;
}

function makeCustomColdStore(entries: Entry[]) {
  const reads = new Map<number, number>();
  let hidden: HiddenState | undefined;
  const coldRecords = entries.map(({ text, ...rest }) => ({ ...rest, size: Buffer.byteLength(`${rest.kind}: ${text}`) }));
  const saved: Saved = {
    entries: coldRecords,
    tree: entries.map(e => ({ l: 0, i: e.i, text: `s${e.i}`, size: 4 })),
  };
  const store: Store = {
    load: () => saved,
    append: () => undefined,
    appendNode: () => undefined,
    saveView: () => undefined,
    loadHidden: () => hidden,
    saveHidden: state => { hidden = state; },
    putImage: () => undefined,
    image: () => undefined,
    reader: (i: number) => {
      const entry = entries[i];
      if (!entry) return undefined;
      return () => {
        reads.set(i, (reads.get(i) ?? 0) + 1);
        return entry.text;
      };
    },
  };
  return { store, saved, reads };
}

async function openColdMemory(dir: string) {
  const store = new FileStore(dir, () => {});
  const saved = await store.loadAsync(1);
  return new Memory({ directory: dir, store, saved }, idleCompress, () => {});
}

test('findInRange and findInRangeAsync read each examined cold entry at most once (custom store fallback & zero readAt on FileStore)', async () => {
  const entries: Entry[] = [
    { i: 0, kind: 'user', text: 'first user message with NEEDLE inside', date: '2026-02-01T00:00:00.000Z', size: 40 },
    { i: 1, kind: 'talk', text: 'second talk message with no match', date: '2026-02-01T00:01:00.000Z', size: 38 },
    { i: 2, kind: 'tool', text: 'zoom {"id":0,"n":1} NEEDLE', date: '2026-02-01T00:02:00.000Z', size: 32 },
    { i: 3, kind: 'echo', text: 'search: NEEDLE copy', date: '2026-02-01T00:03:00.000Z', size: 25 },
  ];
  const { store, saved, reads } = makeCustomColdStore(entries);
  const memory = new Memory({ directory: tmpdir(), store, saved }, idleCompress, () => {});
  try {
    const syncRes = findInRange(memory, { id: 0, n: 4, findText: 'needle' });
    for (const [id, count] of reads) {
      assert.equal(count, 1, `sync findInRange read cold entry ${id} ${count} times instead of 1`);
    }
    assert.equal(reads.size, 4);

    reads.clear();
    const asyncRes = await findInRangeAsync(memory, { id: 0, n: 4, findText: 'needle' });
    assert.deepEqual(asyncRes, syncRes);
    for (const [id, count] of reads) {
      assert.equal(count, 1, `async findInRangeAsync read cold entry ${id} ${count} times instead of 1`);
    }

    reads.clear();
    const singleSync = findInRange(memory, { id: 0, n: 1, findText: 'needle', offset: 5 });
    assert.equal(reads.get(0), 1, 'n=1 with offset must read entry.text once, not twice');

    reads.clear();
    const singleAsync = await findInRangeAsync(memory, { id: 0, n: 1, findText: 'needle', offset: 5 });
    assert.deepEqual(singleAsync, singleSync);
    assert.equal(reads.get(0), 1, 'async n=1 with offset must read entry.text once');
  } finally { await memory.close(); }

  const dir = buildColdDir(256, 4);
  try {
    const fileMem = await openColdMemory(dir);
    try {
      const fsStore = fileMem.store as unknown as { readAt: (...args: unknown[]) => Buffer };
      let readAtCalls = 0;
      const origReadAt = fsStore.readAt.bind(fsStore);
      fsStore.readAt = (...args: unknown[]) => { readAtCalls++; return origReadAt(...args); };

      const syncOut = findInRange(fileMem, { id: 0, n: 256, findText: 'TARGET_ALPHA' });
      assert.equal(readAtCalls, 0, 'FileStore sync findInRange must use batch scanTexts, not per-message readAt');

      const asyncOut = await findInRangeAsync(fileMem, { id: 0, n: 256, findText: 'TARGET_ALPHA' });
      assert.equal(readAtCalls, 0, 'FileStore async findInRangeAsync must use scanTextsAsync, not per-message readAt');
      assert.deepEqual(asyncOut, syncOut);
    } finally { await fileMem.close(); }
  } finally { removeDir(dir); }
});

test('searchPage and searchPageAsync read each displayed cold hit once instead of three times', async () => {
  const entries: Entry[] = Array.from({ length: 30 }, (_, i) => ({
    i,
    kind: i % 2 === 0 ? 'user' : 'talk',
    text: `${'pad '.repeat(40)}banner item ${i}${' tail'.repeat(40)}`,
    date: '2026-02-01T00:00:00.000Z',
    size: 400,
  }));
  const { store, saved, reads } = makeCustomColdStore(entries);
  const memory = new Memory({ directory: tmpdir(), store, saved }, idleCompress, () => {});
  try {
    memory.search('banner');
    reads.clear();

    const syncPage = searchPage(memory, 'banner');
    assert.equal(reads.size, 20, 'one page displays 20 hits');
    for (const [id, count] of reads) {
      assert.equal(count, 1, `searchPage read displayed cold hit ${id} ${count} times instead of 1`);
    }

    reads.clear();
    const asyncPage = await searchPageAsync(memory, 'banner');
    assert.equal(asyncPage, syncPage);
    assert.equal(reads.size, 20);
    for (const [id, count] of reads) {
      assert.equal(count, 1, `searchPageAsync read displayed cold hit ${id} ${count} times instead of 1`);
    }
  } finally { await memory.close(); }
});

test('sync and async search, undoMatch, findInRange, and searchPage match exactly across multi-day cold logs', async () => {
  const total = 512;
  const dirA = buildColdDir(total, 4, (i, day) => {
    const kind = i % 11 === 0 ? 'tool' : i % 11 === 1 ? 'echo' : i % 2 === 0 ? 'user' : 'talk';
    const copy = kind === 'tool' && i % 22 === 0 ? 'zoom {"id":0,"n":1} TARGET_ALPHA' : undefined;
    const text = copy ?? `msg ${i} ${i % 17 === 0 ? 'TARGET_ALPHA Ünïcödé 😀' : 'ordinary'} end`;
    return { i, kind, text, date: `${day}T08:00:00.000Z` };
  });
  const dirB = buildColdDir(total, 4, (i, day) => {
    const kind = i % 11 === 0 ? 'tool' : i % 11 === 1 ? 'echo' : i % 2 === 0 ? 'user' : 'talk';
    const copy = kind === 'tool' && i % 22 === 0 ? 'zoom {"id":0,"n":1} TARGET_ALPHA' : undefined;
    const text = copy ?? `msg ${i} ${i % 17 === 0 ? 'TARGET_ALPHA Ünïcödé 😀' : 'ordinary'} end`;
    return { i, kind, text, date: `${day}T08:00:00.000Z` };
  });
  try {
    const memA = await openColdMemory(dirA);
    const memB = await openColdMemory(dirB);
    try {
      const syncHits = memA.search('target_alpha');
      const asyncHits = await memB.searchAsync('target_alpha');
      assert.deepEqual(asyncHits.map(e => e.i), syncHits.map(e => e.i));
      assert.equal(memB.searchScans, memA.searchScans);

      assert.equal(await searchPageAsync(memB, 'target_alpha'), searchPage(memA, 'target_alpha'));
      assert.equal(await searchPageAsync(memB, 'target_alpha', 200), searchPage(memA, 'target_alpha', 200));

      const tool = searchTool(() => memB);
      const toolOut = await tool.execute('call-1', { text: 'target_alpha' });
      assert.equal(toolOut.content[0].text, searchPage(memA, 'target_alpha'));

      const readOut = await readMemory(memB, 0, { n: 512, findText: 'ünïcödé' });
      const firstBlock = readOut.content[0];
      assert.equal(firstBlock.type === 'text' ? firstBlock.text : '', findInRange(memA, { id: 0, n: 512, findText: 'ünïcödé' }).text);

      const syncRanges = memA.undoMatch('target_alpha');
      const asyncRanges = await memB.undoMatchAsync('target_alpha');
      assert.deepEqual(asyncRanges, syncRanges);
    } finally {
      await memA.close();
      await memB.close();
    }
  } finally {
    removeDir(dirA);
    removeDir(dirB);
  }
});

test('async interleaving: Memory.append during in-flight searchAsync and undoMatchAsync preserves snapshot and cache integrity', async () => {
  const dir = buildColdDir(64, 2);
  try {
    const memory = await openColdMemory(dir);
    try {
      const store = memory.store as FileStore;
      const origScan = store.scanTextsAsync!.bind(store);
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const reached = new Promise<void>(r => { started = r; });

      store.scanTextsAsync = async (indexes, onText) => {
        started();
        await gate;
        return origScan(indexes, onText);
      };

      const searchPromise = memory.searchAsync('TARGET_ALPHA');
      await reached;
      memory.append('user', 'late TARGET_ALPHA after snapshot');
      release();

      const firstHits = await searchPromise;
      assert.ok(!firstHits.some(e => e.i === 64), 'in-flight searchAsync respects snapshotted upper bound');

      store.scanTextsAsync = origScan;
      const scansBefore = memory.searchScans;
      const secondHits = await memory.searchAsync('TARGET_ALPHA');
      assert.equal(secondHits[0].i, 64, 'next search extends searchCache over the entry appended during await');
      assert.equal(memory.searchScans - scansBefore, 1);

      let releaseUndo!: () => void;
      let startedUndo!: () => void;
      const gateUndo = new Promise<void>(r => { releaseUndo = r; });
      const reachedUndo = new Promise<void>(r => { startedUndo = r; });
      store.scanTextsAsync = async (indexes, onText) => {
        startedUndo();
        await gateUndo;
        return origScan(indexes, onText);
      };

      const undoPromise = memory.undoMatchAsync('entry 0 ');
      await reachedUndo;
      memory.append('talk', 'appended during undoMatchAsync');
      releaseUndo();

      const ranges = await undoPromise;
      assert.ok(ranges && ranges.length > 0);
      assert.equal(memory.isHidden(0), true);
      assert.equal(memory.isHidden(65), false, 'post-snapshot appended entry is not hidden');
    } finally { await memory.close(); }
  } finally { removeDir(dir); }
});

test('async interleaving: Memory.close during in-flight searchAsync, undoMatchAsync, and findInRangeAsync aborts cleanly', async () => {
  for (const mode of ['search', 'undo', 'find'] as const) {
    const dir = buildColdDir(64, 2);
    try {
      const memory = await openColdMemory(dir);
      const store = memory.store as FileStore;
      const origScan = store.scanTextsAsync!.bind(store);
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const reached = new Promise<void>(r => { started = r; });

      store.scanTextsAsync = async (indexes, onText) => {
        started();
        await gate;
        return origScan(indexes, onText);
      };

      const op = mode === 'search'
        ? memory.searchAsync('TARGET_ALPHA')
        : mode === 'undo'
          ? memory.undoMatchAsync('TARGET_ALPHA')
          : findInRangeAsync(memory, { id: 0, n: 64, findText: 'TARGET_ALPHA' });
      const rejection = assert.rejects(op, /Memory is closed/);

      await reached;
      const closing = memory.close();
      release();
      await Promise.all([closing, rejection]);
    } finally { removeDir(dir); }
  }
});

test('async interleaving: concurrent hidden mutation during undoMatchAsync is re-checked before changeHidden', async () => {
  const dir = buildColdDir(64, 2);
  try {
    const memory = await openColdMemory(dir);
    try {
      const store = memory.store as FileStore;
      const origScan = store.scanTextsAsync!.bind(store);
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const reached = new Promise<void>(r => { started = r; });

      store.scanTextsAsync = async (indexes, onText) => {
        started();
        await gate;
        return origScan(indexes, onText);
      };

      const undoPromise = memory.undoMatchAsync('entry 0 ');
      await reached;
      memory.undoMatch('entry 0 ');
      assert.equal(memory.isHidden(0), true);
      release();

      const ranges = await undoPromise;
      assert.deepEqual(ranges, [], 'already-hidden entries are not hidden a second time');
    } finally { await memory.close(); }
  } finally { removeDir(dir); }
});

test('registerMemoryUndo command handler and SlackBridge work with async undoMatchAsync on cold history', async () => {
  const dir = buildColdDir(64, 2);
  try {
    const memory = await openColdMemory(dir);
    try {
      type Handler = (args: string, ctx: { ui: { notify(text: string): void } }) => Promise<void>;
      const handlers = new Map<string, Handler>();
      const notices: string[] = [];
      const use = registerMemoryUndo(
        { registerCommand: ((name: string, cmd: { handler: Handler }) => handlers.set(name, cmd.handler)) as never },
        () => memory,
      );

      await handlers.get('undo')!('match entry 0 ', { ui: { notify: text => { notices.push(text); } } });
      assert.equal(notices.length, 1);
      assert.match(notices[0], /ocultada/);
      assert.equal(memory.isHidden(0), true);

      const sends: string[] = [];
      const bridge = new SlackBridge(
        { sendUserMessage: (() => assert.fail('undo must not start a model turn')) as never },
        () => ({ dir, name: 'fake', bot: true }),
        {
          memoryUndo: use.async,
          request: async (_owner, path, body) => {
            if (path.startsWith('/v1/slack/inbox')) {
              return { messages: [{ seq: 1, ts: '100.1', thread: null, channel: 'CATLAS', channelName: 'atlas', text: 'undo match entry 2 ' }] };
            }
            sends.push((body as { text: string }).text);
            return { parts: 1, ts: '101.1' };
          },
        },
      );
      await bridge.poll();
      assert.equal(sends.length, 1);
      assert.match(sends[0], /ocultada/);
      assert.equal(memory.isHidden(2), true);
    } finally { await memory.close(); }
  } finally { removeDir(dir); }
});
