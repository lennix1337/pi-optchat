#!/usr/bin/env node
// Offline replay: no tool is executed and no model/network is called. All writes are in a disposable directory.
// node --experimental-transform-types scripts/profile-turn2.mjs SESSION.jsonl
import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

// Count fsync separately, including directory fsyncs, without changing durability.
let phase = '';
const fsync = fs.fsyncSync;
fs.fsyncSync = (...args) => { const start = performance.now(); try { return fsync(...args); } finally { if (phase) record(`${phase} fsync`, performance.now() - start); } };
syncBuiltinESMExports();
const { OperationJournal } = await import('../src/operations.ts');
const { registerEffectApprovals } = await import('../src/authorization-hooks.ts');
const { Memory } = await import('../src/memory.ts');
const { Sync } = await import('../src/sync.ts');

const file = process.argv[2];
if (!file) throw new Error('Pass a session JSONL file');
const entries = readFileSync(file, 'utf8').split('\n').slice(0, 8000).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
const calls = [], messages = [];
for (const { message: m } of entries) {
  if (m?.role === 'assistant' && Array.isArray(m.content)) for (const c of m.content) if (c.type === 'toolCall') calls.push(c);
  if ((m?.role === 'user' || m?.role === 'assistant' && m.stopReason === 'stop') && typeof m.content !== 'undefined') {
    const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.filter(x => x.type === 'text').map(x => x.text).join('\n') : '';
    if (text) messages.push({ kind: m.role === 'user' ? 'user' : 'talk', text });
  }
}
if (!calls.length || !messages.length) throw new Error('No tool calls or messages');
const dir = mkdtempSync(join(tmpdir(), 'optchat-perf-'));
const originalPath = process.env.PATH;
// Some safety checks consult git/gh. Do not let a replay spawn them on real paths or contact GitHub.
process.env.PATH = dir;
const results = new Map();
function record(name, duration) { const times = results.get(name) ?? []; times.push(duration); results.set(name, times); }
function report() {
  for (const [name, times] of results) {
    times.sort((a, b) => a - b);
    const fmt = n => n.toFixed(3);
    console.log(`${name}: n=${times.length} p50=${fmt(times[Math.floor(times.length * .5)])} p95=${fmt(times[Math.floor(times.length * .95)])} max=${fmt(times.at(-1))} ms`);
  }
}
try {
  const journal = new OperationJournal(dir);
  for (const [i, c] of calls.slice(0, 500).entries()) {
    phase = 'journal start'; let at = performance.now(); journal.start('replay', String(i), c.name, c.arguments); record('journal start', performance.now() - at);
    phase = 'journal finish'; at = performance.now(); journal.finish('replay', String(i), false, true); record('journal finish', performance.now() - at); phase = '';
  }
  const hooks = new Map();
  const pi = { on(name, fn) { hooks.set(name, fn); } };
  registerEffectApprovals(pi, { enabled: true, mode: 'risk', bell() {} });
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 'replay' }, ui: { setWidget() {}, notify() {} } };
  for (const c of calls.slice(0, 500)) {
    const at = performance.now();
    await hooks.get('tool_call')({ toolName: c.name, input: c.arguments }, ctx);
    record('authorization hook (risk, git/gh unavailable)', performance.now() - at);
  }
  const memory = new Memory(join(dir, 'memory'), async ({ source }) => source.slice(0, 300), () => {});
  const sync = new Sync({ profile: 'replay', dir, memory, statusFile: join(dir, 'status.md'), model: () => 'stub', status: () => true, optmem: () => false, aimemory: () => true, writePage: async () => {}, warn: () => {} });
  for (const { kind, text } of messages.slice(0, 128)) {
    phase = 'memory append'; let at = performance.now(); memory.append(kind, text); record('memory append (sync portion)', performance.now() - at);
    phase = 'memory settle'; at = performance.now(); await memory.settle(undefined, 'tree'); record('memory settle tree (wall, stub compressor)', performance.now() - at);
    phase = 'status'; at = performance.now(); sync.writeStatus(); record('status sync (sync portion)', performance.now() - at);
    phase = 'ai-memory'; at = performance.now(); await sync.writePages(); record('ai-memory sync (wall, stub writer)', performance.now() - at); phase = '';
  }
  await sync.close(); await memory.close();
  report();
} finally {
  process.env.PATH = originalPath;
  rmSync(dir, { recursive: true, force: true });
}
