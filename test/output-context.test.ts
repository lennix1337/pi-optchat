import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OutputStore } from '../src/output-store.ts';
import { OutputContext, outputReadTool } from '../src/output-context.ts';
import { tempDir } from './support.ts';
import { toolResultMessage } from './messages.ts';

const log = `${'build: compiling module successfully\n'.repeat(2000)}error CS0246: missing Type\nFAILED test one\nTests: 1 failed, 400 passed\nexit code 1\n`;
const message = (text = log) => toolResultMessage('call', 'bash', text, { isError: true, timestamp: 1 });
const fixture = () => tempDir('optchat-output-');
test('shell projection preserves original, diagnostics and error state; originals survive restart and search', () => {
  const f = fixture();
  try {
    const store = new OutputStore(f.dir, 'session-one'), context = new OutputContext(store);
    const original = message(), before = JSON.stringify(original);
    const projected = context.project([original])[0];
    assert.equal(JSON.stringify(original), before);
    assert.equal(projected.role === 'toolResult' && projected.isError, true);
    const text = JSON.stringify(projected);
    assert.ok(text.length < log.length / 4);
    assert.match(text, /CS0246/); assert.match(text, /400 passed/); assert.match(text, /omitted/);
    const ref = /output:([a-f0-9]{64})/.exec(text)![1];
    assert.equal(new OutputStore(f.dir, 'session-one').read(ref), log);
    assert.throws(() => new OutputStore(f.dir, 'session-two').read(ref), /unavailable/);
    assert.match(store.page(ref, { findText: 'CS0246' }), /missing Type/);
    assert.match(store.page(ref, { offset: log.length - 12, limit: 12 }), /exit code 1/);
    assert.deepEqual(context.project([original]), [projected]);
    assert.equal(context.stats().stored, 1);
  } finally { f.close(); }
});
test('a shell output requested whole (full_output) reaches the model whole', () => {
  const f = fixture();
  try {
    const context = new OutputContext(new OutputStore(f.dir, 's'));
    const call = (full: unknown) => ({ role: 'assistant', content: [{ type: 'toolCall', id: 'call', name: 'bash', arguments: { command: 'cat log', full_output: full } }] }) as never;
    const whole = message();
    assert.equal(context.project([call(true), whole])[1], whole);
    for (const other of [null, ['true'], { toString: null }]) {
      const compact = message();
      assert.notEqual(context.project([call(other), compact])[1], compact);
    }
  } finally { f.close(); }
});
test('small/unknown/image results stay exact; storage failures fail open', () => {
  const f = fixture();
  try {
    const store = new OutputStore(f.dir, 's', { maxBytes: 10 }), context = new OutputContext(store);
    const m = message(); assert.equal(context.project([m])[0], m);
    const small = message('error'); assert.equal(context.project([small])[0], small);
    const unknown = { ...message(), toolName: 'read' }; assert.equal(context.project([unknown])[0], unknown);
    const image = { ...message(), content: [{ type: 'image' as const, data: 'x', mimeType: 'image/png' }] };
    assert.equal(context.project([image])[0], image);
    assert.throws(() => store.read('../secrets'), /Invalid/);
  } finally { f.close(); }
});
test('cleanup uses record expiry, not restored filesystem timestamps', () => {
  const f = fixture();
  try {
    let now = Date.now();
    const store = new OutputStore(f.dir, 'one', { ttlMs: 1000, now: () => now });
    const ref = store.put('restored live output');
    const file = join(store.directory, `${ref}.json`);
    utimesSync(file, new Date(0), new Date(0));
    assert.equal(store.read(ref), 'restored live output');
    new OutputStore(f.dir, 'two', { ttlMs: 1000, now: () => now }).put('new output');
    assert.equal(store.read(ref), 'restored live output');
    now += 1001;
    utimesSync(file, new Date(now), new Date(now));
    store.put('cleanup expired output');
    assert.throws(() => store.read(ref), /unavailable/);
  } finally { f.close(); }
});
test('profile quota covers all sessions without evicting unexpired originals', () => {
  const f = fixture();
  try {
    const one = new OutputStore(f.dir, 'one', { maxBytes: 200 });
    const ref = one.put('a'.repeat(80));
    assert.throws(() => new OutputStore(f.dir, 'two', { maxBytes: 200 }).put('b'.repeat(80)), /full/);
    assert.equal(one.read(ref), 'a'.repeat(80));
  } finally { f.close(); }
});
test('unverifiable profile records still count against shared quota', () => {
  const f = fixture();
  try {
    const one = new OutputStore(f.dir, 'one', { maxBytes: 200 });
    const ref = one.put('a'.repeat(80));
    writeFileSync(join(one.directory, `${ref}.json`), 'invalid'.repeat(40));
    assert.throws(() => new OutputStore(f.dir, 'two', { maxBytes: 200 }).put('b'.repeat(80)), /full/);
  } finally { f.close(); }
});
test('quota scans reuse validated live metadata, but reads always validate the original', () => {
  const f = fixture();
  try {
    const store = new OutputStore(f.dir, 'one');
    const text = 'retained-original '.repeat(1000), ref = store.put(text);
    store.put('prime retention scan');
    let parses = 0;
    const parse = JSON.parse;
    const tracked = mock.method(JSON, 'parse', (source: string, ...args: unknown[]) => {
      if (source.includes(text)) parses++;
      return Reflect.apply(parse, JSON, [source, ...args]);
    });
    try {
      store.put('next tool result');
      assert.equal(parses, 0, 'unchanged live originals must not be decoded again for quota accounting');
      assert.equal(store.read(ref), text);
      assert.equal(parses, 1, 'retrieval must still validate the complete original');
    } finally { tracked.mock.restore(); }
  } finally { f.close(); }
});
test('retention metadata notices external replacements, quota changes and expiry without trusting mtime', () => {
  const f = fixture(); let now = 1000;
  try {
    const store = new OutputStore(f.dir, 'one', { ttlMs: 100, maxBytes: 2000, now: () => now });
    const ref = store.put('original'), file = join(store.directory, `${ref}.json`);
    store.put('prime retention scan');
    const before = statSync(file), saved = readFileSync(file, 'utf8');
    writeFileSync(file, saved.replace('original', 'tampered'));
    utimesSync(file, before.atime, before.mtime);
    store.put('after same-size overwrite');
    assert.throws(() => store.read(ref), /integrity/);
    now += 101;
    store.put('expiry must preserve invalid evidence');
    assert.equal(readFileSync(file, 'utf8'), saved.replace('original', 'tampered'));
    writeFileSync(`${file}.new`, saved);
    renameSync(`${file}.new`, file);
    store.put('expire restored valid original');
    assert.throws(() => store.read(ref), /unavailable/);
    const external = new OutputStore(f.dir, 'two', { now: () => now });
    external.put('x'.repeat(1000));
    assert.throws(() => store.put('y'.repeat(1000)), /full/);
  } finally { f.close(); }
});
test('live retention metadata invalidates when another writer restores mtime on an older valid record', () => {
  const f = fixture(); let now = 2000;
  try {
    const store = new OutputStore(f.dir, 'one', { ttlMs: 100, now: () => now });
    const ref = store.put('valid original'), file = join(store.directory, `${ref}.json`);
    store.put('prime retention scan');
    const stat = statSync(file), source = readFileSync(file, 'utf8');
    writeFileSync(file, source.replace('"created":2000', '"created":1000'));
    utimesSync(file, stat.atime, stat.mtime);
    now += 50;
    store.put('cleanup externally aged record');
    assert.throws(() => store.read(ref), /unavailable/);
  } finally { f.close(); }
});
test('expiry revalidates previously cached records before deleting them', () => {
  const f = fixture(); let now = 1000;
  try {
    const store = new OutputStore(f.dir, 'one', { ttlMs: 100, now: () => now });
    const ref = store.put('cached original');
    store.put('prime retention scan');
    const parse = JSON.parse;
    const tracked = mock.method(JSON, 'parse', (source: string, ...args: unknown[]) => {
      if (source.includes('cached original')) throw new Error('injected unreadable record');
      return Reflect.apply(parse, JSON, [source, ...args]);
    });
    try {
      now += 101;
      store.put('cleanup');
      assert.match(readFileSync(join(store.directory, `${ref}.json`), 'utf8'), /cached original/);
    } finally { tracked.mock.restore(); }
    store.put('cleanup after validation recovers');
    assert.throws(() => store.read(ref), /unavailable/);
  } finally { f.close(); }
});
test('omitted diagnostic matches remain recoverable, never silently treated as success', () => {
  const f = fixture();
  try {
    const context = new OutputContext(new OutputStore(f.dir, 'one'));
    const original = message(Array.from({ length: 120 }, (_, i) => `error diagnostic_${i}_ ${'detail '.repeat(40)}`).join('\n'));
    const projected = JSON.stringify(context.project([original]));
    const ref = /output:([a-f0-9]{64})/.exec(projected)![1];
    assert.match(projected, /120 diagnostic-pattern matches, not a verdict/);
    assert.ok(!projected.includes('diagnostic_60_'));
    assert.match(context.read(ref, { findText: 'diagnostic_60_', limit: 1000 }), /diagnostic_60_/);
  } finally { f.close(); }
});
test('output_read exposes structured retrieval with shared read metrics and rejects mixed modes', async () => {
  const f = fixture();
  try {
    const store = new OutputStore(f.dir, 'structured'), context = new OutputContext(store);
    const tool = outputReadTool(() => context);
    const ref = store.put(JSON.stringify({ result: { status: 'failed', details: 'original evidence' } }));
    const response = await tool.execute('json', { ref, query: { kind: 'json', path: '$.result', fields: ['status'] } });
    assert.match(response.content[0].text, /failed/);
    assert.ok(!response.content[0].text.includes('original evidence'));
    const lines = store.put('first\nsecond\nthird');
    assert.match((await tool.execute('lines', { ref: lines, query: { kind: 'lines', startLine: 2, endLine: 2 } })).content[0].text, /2: second/);
    await assert.rejects(tool.execute('mixed', { ref, offset: 0, query: { kind: 'json' } }), /not both/);
    assert.equal(context.stats().reads, 2);
    assert.match(store.read(ref), /original evidence/);
  } finally { f.close(); }
});
test('bounded retention, integrity and Unicode-safe paging', () => {
  const f = fixture(); let now = Date.now();
  try {
    const store = new OutputStore(f.dir, 's', { ttlMs: 1000, now: () => now });
    const ref = store.put('a😀b\nerror deep');
    assert.match(store.page(ref, { offset: 2, limit: 1 }), /😀/);
    assert.throws(() => store.page(ref, { limit: 25001 }), /Invalid/);
    writeFileSync(join(store.directory, `${ref}.json`), '{}');
    assert.throws(() => store.read(ref), /integrity/);
    const next = store.put('next'); now += 2000;
    assert.throws(() => store.read(next), /expired/);
    store.put('fresh');
    assert.throws(() => store.read(next), /unavailable/);
  } finally { f.close(); }
});

test('safe native and explicitly allowed MCP reports project text while preserving protocol and readback', async () => {
  const f = fixture();
  try {
    const context = new OutputContext(new OutputStore(f.dir, 'safe'));
    const native = { ...message(Array.from({ length: 800 }, (_, i) => `src/file${i}.ts:${i + 1}: ordinary match`).join('\n')), toolName: 'grep', isError: false };
    const report = JSON.stringify({ dimensionHeaders: [{ name: 'country' }], metricHeaders: [{ name: 'sessions', type: 'TYPE_INTEGER' }], rows: Array.from({ length: 500 }, (_, i) => ({ dimensionValues: [{ value: `country${i}` }], metricValues: [{ value: '10' }] })), rowCount: 500, metadata: { currencyCode: 'USD' }, propertyQuota: { tokensPerDay: { remaining: 100 } } });
    const image = { type: 'image' as const, data: 'image-data', mimeType: 'image/png' };
    const mcp = { ...message(report), toolName: 'mcp__google_analytics__run_report', isError: false, details: { structuredContent: { retained: true } }, content: [{ type: 'text' as const, text: report }, image] };
    const [a, b] = context.project([native, mcp]);
    assert.notEqual(a, native); assert.notEqual(b, mcp);
    assert.equal(b.role, 'toolResult'); if (b.role !== 'toolResult') throw new Error('unexpected role');
    assert.equal(b.toolCallId, mcp.toolCallId); assert.equal(b.toolName, mcp.toolName); assert.equal(b.isError, false);
    assert.deepEqual(b.details, mcp.details); assert.deepEqual(b.content[1], image);
    const text = b.content[0].type === 'text' ? b.content[0].text : '';
    for (const field of ['dimensionHeaders', 'metricHeaders', 'rowCount', 'metadata', 'propertyQuota']) assert.match(text, new RegExp(field));
    const ref = /output:([a-f0-9]{64})/.exec(text)![1];
    assert.match((await outputReadTool(() => context).execute('read', { ref, findText: 'country250' })).content[0].text, /country250/);
    assert.equal(mcp.content[0].type === 'text' && mcp.content[0].text, report);
  } finally { f.close(); }
});

test('unsafe shapes, errors, control tools and unapproved MCP tools remain exact', () => {
  const f = fixture();
  try {
    const context = new OutputContext(new OutputStore(f.dir, 'safe'));
    const values = [
      { ...message(), toolName: 'grep' },
      { ...message(), toolName: 'mcp__unknown__run_report', isError: false },
      { ...message(), toolName: 'output_read', isError: false },
      { ...message(log), toolName: 'mcp__google_analytics__run_report', isError: false },
    ];
    assert.deepEqual(context.project(values), values);
  } finally { f.close(); }
});

test('report projection renews expired references and rejects unknown row shapes', () => {
  const f = fixture(); let now = 1000;
  try {
    const context = new OutputContext(new OutputStore(f.dir, 'expiry', { ttlMs: 100, now: () => now }));
    const rows = Array.from({ length: 200 }, (_, i) => ({ dimensionValues: [{ value: `country${i}` }], metricValues: [{ value: '10' }] }));
    const report = { dimensionHeaders: [{ name: 'country' }], metricHeaders: [{ name: 'sessions' }], rowCount: 200, rows };
    const original = { ...message(JSON.stringify(report)), toolName: 'mcp__google_analytics__run_realtime_report', isError: false };
    const first = JSON.stringify(context.project([original]));
    const ref = /output:([a-f0-9]{64})/.exec(first)![1];
    now += 101;
    assert.throws(() => context.read(ref, {}), /expired/);
    const second = JSON.stringify(context.project([original]));
    const renewed = /output:([a-f0-9]{64})/.exec(second)![1];
    assert.match(context.read(renewed, { findText: 'country100' }), /country100/);
    const unsafe = { ...original, content: [{ type: 'text' as const, text: JSON.stringify({ ...report, rows: [{ ...rows[0], control: 'retry' }, ...rows.slice(1)] }) }] };
    assert.equal(context.project([unsafe])[0], unsafe);
  } finally { f.close(); }
});

test('analytics report rejects unknown nested value objects beyond preview rows', () => {
  const f = fixture();
  try {
    const context = new OutputContext(new OutputStore(f.dir, 'nested'));
    const rows = Array.from({ length: 200 }, (_, i) => ({ dimensionValues: [{ value: `country${i}` }], metricValues: [{ value: '10' }] }));
    for (const [field, value] of [
      ['dimensionValues', { value: 'country10', control: { next: 'retry' } }],
      ['metricValues', { value: { number: '10' } }],
      ['metricValues', { value: '10', note: 'continue' }],
    ] as const) {
      const modified = rows.map((row, i) => i === 10 ? { ...row, [field]: [value] } : row);
      const text = JSON.stringify({ dimensionHeaders: [{ name: 'country' }], metricHeaders: [{ name: 'sessions' }], rowCount: 200, rows: modified });
      const original = { ...message(text), toolName: 'mcp__google_analytics__run_report', isError: false };
      assert.equal(context.project([original])[0], original, `unsafe ${field} must not be projected`);
    }
  } finally { f.close(); }
});
test('a referenced original is renewed at half its lifetime, not on every provider call', () => {
  const f = fixture(); let now = 1_000_000;
  try {
    const store = new OutputStore(f.dir, 'lease', { ttlMs: 10 * 60_000, now: () => now });
    const context = new OutputContext(store), messages = [message()];
    const ref = /output:([a-f0-9]{64})/.exec(JSON.stringify(context.project(messages)))![1];
    const stored = context.stats().stored;
    for (let call = 0; call < 4; call++) { now += 60_000; context.project(messages); }
    assert.equal(context.stats().stored, stored, 'a provider call within the first half-life writes nothing');
    now += 2 * 60_000;
    context.project(messages);
    assert.equal(context.stats().stored, stored + 1, 'the record is renewed once its half-life has passed');
    now += 9 * 60_000;
    assert.equal(store.read(ref), log, 'the renewed original stays readable for its full lifetime');
  } finally { f.close(); }
});
test('a burst of puts scans the shared quota once and still counts its own writes', () => {
  const f = fixture();
  try {
    const store = new OutputStore(f.dir, 'burst', { maxBytes: 4000 });
    store.inBurst(() => { for (let i = 0; i < 5; i++) store.put(`output ${i} ${'a'.repeat(200)}`); });
    assert.equal(store.scans, 1);
    assert.throws(() => store.inBurst(() => { for (let i = 5; i < 40; i++) store.put(`output ${i} ${'a'.repeat(200)}`); }), /full/);
    assert.equal(store.scans, 2);
    store.put('outside a burst'); store.put('scans every time');
    assert.equal(store.scans, 4);
  } finally { f.close(); }
});
test('projecting many outputs scans the quota once', () => {
  const f = fixture();
  try {
    const store = new OutputStore(f.dir, 'many'), context = new OutputContext(store);
    const many = Array.from({ length: 6 }, (_, i) => toolResultMessage(`c${i}`, 'bash', log.replace('CS0246', `CS${i}`), { isError: true, timestamp: i }));
    context.project(many);
    assert.equal(context.stats().stored, 6);
    assert.equal(store.scans, 1);
  } finally { f.close(); }
});
test('shell outputs under 16 KB stay whole in context', () => {
  const f = fixture();
  try {
    const store = new OutputStore(f.dir, 'whole'), context = new OutputContext(store);
    const table = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({
      id: i,
      status: i === 12 ? 'failed' : 'ok',
      detail: `entry_${i}_${'x'.repeat(60)}`,
    })), null, 2);
    assert.ok(Buffer.byteLength(table) > 8192 && Buffer.byteLength(table) < 16_384);
    const original = toolResultMessage('call', 'bash', table, { isError: false, timestamp: 1 });
    const [projected] = context.project([original]);
    assert.equal(projected, original);
  } finally { f.close(); }
});
test('put and putAsync seed retention immediately without needing a priming scan', async () => {
  const f = fixture();
  try {
    const store = new OutputStore(f.dir, 'seed');
    const syncText = 'sync-seeded-original '.repeat(500);
    const asyncText = 'async-seeded-original '.repeat(500);
    const syncRef = store.put(syncText);
    const asyncRef = await store.putAsync(asyncText);
    let syncParses = 0, asyncParses = 0;
    const parse = JSON.parse;
    const tracked = mock.method(JSON, 'parse', (source: string, ...args: unknown[]) => {
      if (source.includes(syncText)) syncParses++;
      if (source.includes(asyncText)) asyncParses++;
      return Reflect.apply(parse, JSON, [source, ...args]);
    });
    try {
      store.put('next sync write');
      await store.putAsync('next async write');
      assert.equal(syncParses, 0, 'put must seed retention so subsequent scans do not re-parse');
      assert.equal(asyncParses, 0, 'putAsync must seed retention so subsequent scans do not re-parse');
      assert.equal(store.read(syncRef), syncText);
      assert.equal(store.read(asyncRef), asyncText);
      assert.equal(syncParses, 1, 'read must still validate the full sync-written record');
      assert.equal(asyncParses, 1, 'read must still validate the full async-written record');
    } finally { tracked.mock.restore(); }
  } finally { f.close(); }
});
test('putAsync and projectAsync enforce cross-session quotas, tamper detection, and expiry revalidation', async () => {
  const f = fixture(); let now = 1000;
  try {
    const one = new OutputStore(f.dir, 'one', { ttlMs: 100, maxBytes: 200, now: () => now });
    const two = new OutputStore(f.dir, 'two', { ttlMs: 100, maxBytes: 200, now: () => now });
    const ref = await one.putAsync('a'.repeat(80));
    await assert.rejects(() => two.putAsync('b'.repeat(80)), /full/);
    assert.equal(one.read(ref), 'a'.repeat(80));

    const roomy = new OutputStore(f.dir, 'one', { ttlMs: 100, maxBytes: 2000, now: () => now });
    const file = join(one.directory, `${ref}.json`);
    const saved = readFileSync(file, 'utf8');
    writeFileSync(file, saved.replace('aaaaaaaa', 'tampered'));
    await assert.rejects(() => roomy.putAsync('a'.repeat(80)), /integrity/);
    now += 101;
    await roomy.putAsync('c');
    assert.equal(readFileSync(file, 'utf8'), saved.replace('aaaaaaaa', 'tampered'));

    writeFileSync(file, saved);
    const parse = JSON.parse;
    const tracked = mock.method(JSON, 'parse', (source: string, ...args: unknown[]) => {
      if (source.includes('a'.repeat(80))) throw new Error('injected unreadable record');
      return Reflect.apply(parse, JSON, [source, ...args]);
    });
    try {
      await roomy.putAsync('d');
      assert.equal(readFileSync(file, 'utf8'), saved);
    } finally { tracked.mock.restore(); }
    await roomy.putAsync('e');
    assert.throws(() => roomy.read(ref), /unavailable/);

    const projStore = new OutputStore(f.dir, 'proj');
    const context = new OutputContext(projStore);
    const many = Array.from({ length: 4 }, (_, i) => toolResultMessage(`a${i}`, 'bash', log.replace('CS0246', `ASYNC${i}`), { isError: true, timestamp: i }));
    const projected = await context.projectAsync(many);
    assert.equal(context.stats().stored, 4);
    assert.equal(projStore.scans, 1);
    const projectedRef = /output:([a-f0-9]{64})/.exec(JSON.stringify(projected[0]))![1];
    assert.equal(projStore.read(projectedRef), log.replace('CS0246', 'ASYNC0'));
  } finally { f.close(); }
});
test('concurrent putAsync calls serialize quota accounting without collisions or double-counting', async () => {
  const f = fixture();
  try {
    const store = new OutputStore(f.dir, 'concurrent', { maxBytes: 1200 });
    const payloads = Array.from({ length: 10 }, (_, i) => `item-${i}-${'x'.repeat(180)}`);
    const settled = await store.inBurstAsync(burst =>
      Promise.allSettled(payloads.map(text => store.putAsync(text, burst))));
    const ok = settled.filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled');
    const failed = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.ok(ok.length >= 3 && ok.length < payloads.length);
    assert.ok(failed.length > 0 && failed.every(r => /full/.test(String(r.reason))));
    assert.equal(store.scans, 1);
    let totalBytes = 0;
    for (const entry of ok) {
      const file = join(store.directory, `${entry.value}.json`);
      totalBytes += statSync(file).size;
      assert.ok(store.read(entry.value).startsWith('item-'));
    }
    assert.ok(totalBytes <= 1200, `stored ${totalBytes} bytes exceeding 1200-byte quota`);

    const sameFixture = fixture();
    try {
      const sameStore = new OutputStore(sameFixture.dir, 'same');
      const sameText = 'same-concurrent-payload';
      const sameRefs = await Promise.all(Array.from({ length: 5 }, () => sameStore.putAsync(sameText)));
      assert.equal(new Set(sameRefs).size, 1);
      assert.equal(sameStore.read(sameRefs[0]), sameText);
    } finally { sameFixture.close(); }
  } finally { f.close(); }
});
test('putAsync yields to event-loop timers during large multi-session scans', async () => {
  const f = fixture();
  try {
    const seedStore = new OutputStore(f.dir, 'seed-0', { now: () => 1 });
    for (let s = 0; s < 10; s++) {
      const sStore = new OutputStore(f.dir, `seed-${s}`, { now: () => 1 });
      for (let i = 0; i < 30; i++) {
        const text = `session-${s}-item-${i}-${'y'.repeat(1024)}`;
        const ref = sStore.put(text);
        const file = join(sStore.directory, `${ref}.json`);
        utimesSync(file, new Date(1000 + i * 1000), new Date(1000 + i * 1000));
      }
    }
    assert.ok(seedStore.directory.length > 0);
    const store = new OutputStore(f.dir, 'reader-session', { now: () => 1 });
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    try {
      const ref = await store.putAsync('async-non-blocking-payload');
      assert.equal(store.read(ref), 'async-non-blocking-payload');
    } finally { clearInterval(timer); }
    assert.ok(ticks > 0, `expected event-loop timers to fire during async scan, got ${ticks} ticks`);
  } finally { f.close(); }
});
