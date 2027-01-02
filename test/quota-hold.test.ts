import { execFileSync } from 'node:child_process';
import './support.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { runToolCall, type AgentTool } from '@earendil-works/pi-agent-core';
import { createAgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children, PARK_NOTE_MS } from '../src/agents.ts';
import type { ModelChoice } from '../src/compactor.ts';
import { Memory } from '../src/memory.ts';
import { parkUntil, quotaError, QuotaOutage, untilText } from '../src/quota-hold.ts';
import { textContent } from '../src/transcript.ts';
import { retargetTool } from '../src/retarget-tool.ts';
import { emptyUsage } from '../src/usage.ts';
import { WaitingBoard } from '../src/waiting-board.ts';
import { removeDir } from './support.ts';


const START = Date.UTC(2025, 10, 10, 19, 0, 0);
const MIN = 60_000;
const HINT = '429 {"type":"error","error":{"type":"rate_limit_error","message":"Try again in ~60 min"}}';


mkdirSync(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
writeFileSync(join(process.env.PI_CODING_AGENT_DIR!, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));

const nap = (ms = 25) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(condition: () => boolean, label = 'condition') {
  const deadline = Date.now() + 6000;
  while (!condition()) { if (Date.now() > deadline) assert.fail(`Timed out: ${label}`); await nap(10); }
}


function fakeClock() {
  let now = START, seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const callbacks: (() => void)[] = [];
  return {
    callbacks,
    now: () => now,
    setTimer: (run: () => void, ms: number) => { const handle = ++seq; callbacks.push(run); timers.set(handle, { at: now + ms, run }); return handle; },
    clearTimer: (handle: unknown) => { timers.delete(handle as number); },
    get pending() { return timers.size; },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]); now = Math.max(now, next[1].at); next[1].run(); await nap();
      }
      now = end; await nap();
    },
  };
}

type Verdict = 'limit' | 'ok';
type TestControl = { wait?: Promise<void>; hold?: Promise<void>; secondHold?: Promise<void>; waitAlternate?: Promise<void>; fail?: boolean; secondLimit?: boolean; opens?: number; disposed?: string[]; thinking?: string[]; events?: string[] };
function syntheticStream(provider: string, control: TestControl, seen: string[][], routes: string[], calls: Map<string, number>, verdict: (task: string, call: number) => Verdict): NonNullable<Parameters<ModelRuntime['registerProvider']>[1]['streamSimple']> {
  return (model, context) => {
      routes.push(model.provider);
      const task = textContent(context.messages.find(m => m.role === 'user')?.content).split('Your task:\n').at(-1) ?? '';
      const call = (calls.get(task) ?? 0) + 1; calls.set(task, call);
      seen.push(context.messages.map(m => `${m.role}:${textContent(m.role === 'toolResult' ? [] : m.content as never).slice(0, 60)}`));
      const stream = createAssistantMessageEventStream();
      const base = { api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: emptyUsage() };
      const limited = provider !== 'quota-test' ? control.secondLimit : verdict(task, call) === 'limit';
      const message: AssistantMessage = limited ? { ...base, role: 'assistant', content: [], stopReason: 'error', errorMessage: HINT }
        : provider === 'quota-test' && task === 'tooly' && call === 1 ? { ...base, role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'date', arguments: {} }], stopReason: 'toolUse' }
        : { ...base, role: 'assistant', content: [{ type: 'text', text: `Finished ${task}` }], stopReason: 'stop' };
      queueMicrotask(() => { void ((provider === 'quota-test' ? control.hold : control.secondHold ?? control.hold) ?? Promise.resolve()).then(() => {
        if (message.stopReason === 'error') stream.push({ type: 'error', reason: 'error', error: message });
        else stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
        stream.end();
      }); });
      return stream;
  };
}
function installProviders(runtime: ModelRuntime, control: TestControl, seen: string[][], routes: string[], calls: Map<string, number>, verdict: (task: string, call: number) => Verdict) {
  const oauth = { name: 'Synthetic OAuth', login: async () => { throw new Error('No login in test'); },
    refreshToken: async () => { throw new Error('No token refresh in test'); }, getApiKey: (credential: { access: string }) => credential.access };
  for (const provider of ['quota-test', 'quota-test-2', 'quota-reasoning', 'openai-codex-account-2', 'anthropic-account-2', 'openai-codex-account-4']) runtime.registerProvider(provider, { baseUrl: provider === alternate ? 'http://127.0.0.1:1/v1' : 'https://invalid.local', api: 'openai-completions',
    ...(provider === 'anthropic-account-2' ? { oauth } : { apiKey: 'synthetic' }),
    models: [{ id: 'child', name: 'Synthetic child', reasoning: provider === 'quota-reasoning', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple: syntheticStream(provider, control, seen, routes, calls, verdict) });
}

async function rig(t: { after(fn: () => void | Promise<void>): void }, block: { until?: number } = {}, verdict: (task: string, call: number) => Verdict = () => 'limit', extra: { quotaState?: () => unknown; onPark?: (ids: string[]) => void; kindRoutes?: () => ModelChoice[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-quota-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const reports: string[] = [], warnings: string[] = [], calls = new Map<string, number>(), seen: string[][] = [], routes: string[] = [];
  const control: TestControl = {};
  const authPath = join(dir, 'auth.json');
  const credential = { type: 'oauth', access: 'synthetic', refresh: 'synthetic', expires: Date.now() + 60 * MIN };
  writeFileSync(authPath, JSON.stringify({ 'anthropic-account-2': credential }));
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  installProviders(runtime, control, seen, routes, calls, verdict);
  if (extra.quotaState) await runtime.refresh({ allowNetwork: false });
  const build = (clock: ReturnType<typeof fakeClock>) => {
    const made = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'quota-test', model: 'child', thinking: 'off' }), () => '',
      async text => { reports.push(text); }, text => warnings.push(text), dir,
      { ...extra, settings: () => ({ subagentLevels: 2, maxAgents: 8 }), parentSession: 'parent', clock,
        quotaBlock: provider => provider === 'quota-test' && block.until !== undefined && block.until > clock.now() ? block.until : undefined,
        createSession: async options => {
          control.opens = (control.opens ?? 0) + 1;
          (control.thinking ??= []).push(options?.thinkingLevel ?? 'off');
          if (control.wait) await control.wait;
          if (options?.model?.provider === alternate && control.waitAlternate) await control.waitAlternate;
          if (control.fail) throw new Error('synthetic session failure');
          const made = await createAgentSession({ ...options, modelRuntime: runtime });
          const prompt = made.session.prompt.bind(made.session);
          made.session.prompt = (...args) => { (control.events ??= []).push(`prompt:${options?.model?.provider}`); return prompt(...args); };
          const dispose = made.session.dispose.bind(made.session);
          made.session.dispose = () => { (control.disposed ??= []).push(options?.model?.provider ?? 'unknown'); dispose(); };
          return made;
        } });
    opened.push(made);
    return made;
  };
  const opened: Children[] = [], clock = fakeClock(), children = build(clock);
  t.after(async () => { for (const made of opened) await made.close(); removeDir(dir); });
  return { children, clock, reports, warnings, calls, seen, routes, dir, build, control, runtime };
}

const failures = (reports: string[]) => reports.filter(text => /Task error|failed|Task aborted/i.test(text));
async function dispatchRetarget(children: Children, id: string, route: { model: string; thinking?: string } = { model: 'quota-test-2/child' }, launched: () => void = () => { throw new Error('must not report launch'); }) {
  const tool = retargetTool(() => children, launched) as unknown as AgentTool;
  const assistantMessage = { role: 'assistant' as const, content: [], api: 'openai-completions', provider: 'fixture', model: 'fixture', usage: emptyUsage(), stopReason: 'stop' as const, timestamp: 1 };
  return runToolCall({ type: 'toolCall', id: 'retarget-call', name: 'retarget', arguments: { id, message: 'continue', ...route } },
    { tools: [tool], assistantMessage, context: { messages: [], tools: [tool] } });
}

test('four workers that hit 429 on their first request are parked, not reported as failed, and run again after the reset', async t => {
  let limited = true;
  const h = await rig(t, {}, () => limited ? 'limit' : 'ok');
  const ids = await h.children.spawn([{ task: 'a' }, { task: 'b' }, { task: 'c' }, { task: 'd' }], h.dir);
  await until(() => ids.every(id => h.children.history.records.get(id)?.parked), 'all four parked');
  assert.deepEqual(failures(h.reports), [], 'no failure report');
  assert.ok(ids.every(id => h.children.history.records.get(id)?.state === 'interrupted'));
  assert.equal(h.reports.length, 0, 'nothing is told while more workers may still park');
  await h.clock.advance(PARK_NOTE_MS);
  assert.equal(h.reports.length, 1, 'one message for the four workers');
  assert.match(h.reports[0], /^\[quota\]/);
  for (const id of ids) assert.ok(h.reports[0].includes(id), `names ${id}`);
  assert.match(h.reports[0], /17:0\d \(Bras/, 'the hinted reset (60 min, plus the margin), in Brasília time');
  const calls = [...h.calls.values()].reduce((sum, n) => sum + n, 0);
  limited = false;
  await h.clock.advance(55 * MIN);
  assert.equal([...h.calls.values()].reduce((sum, n) => sum + n, 0), calls, 'nothing runs before the reset');
  await h.clock.advance(7 * MIN);
  await until(() => ids.every(id => h.children.history.records.get(id)?.state === 'completed'), 'all four completed after the reset');
  assert.deepEqual(failures(h.reports), []);
  assert.equal(h.reports.length, 5, 'the outage note and one report per worker');
  for (const id of ids) assert.ok(h.reports.some(text => text.startsWith(`[${id}]`) && text.includes('Finished')), `${id} reported its result under its own id`);
  assert.ok(ids.every(id => h.children.history.records.get(id)?.parked === undefined));
});

test('a quota-parked writer can resume itself but excludes another writer', async t => {
  let limited = true;
  const h = await rig(t, {}, () => limited ? 'limit' : 'ok');
  const main = join(h.dir, 'main-checkout'), repo = join(h.dir, 'repo');
  const git = (...args: string[]) => execFileSync('git', ['-C', main, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { stdio: 'pipe' }).toString();
  mkdirSync(main); git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'base'); git('worktree', 'add', '-q', repo);
  const task = 'Goal: test\nAcceptance: done\nEvidence: test\nAuthority: local only';
  const [id] = await h.children.spawn([{ task, kind: 'code', model: 'quota-test/child', cwd: repo }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'writer parked');
  await until(() => !!h.children.history.records.get(id)?.parked?.locked, 'worktree locked');
  assert.throws(() => git('worktree', 'remove', '--force', repo), /waits for quota/);
  await assert.rejects(() => h.children.spawn([{ task, kind: 'code', model: 'quota-test/child', cwd: repo }], h.dir), /One writer per repo/);
  limited = false;
  await h.children.tell(id, 'continue');
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'same writer completed');
  // external: `git worktree list` dies when the lock file is removed between its existence check and its read.
  await until(() => !existsSync(join(main, '.git', 'worktrees', 'repo', 'locked')), 'worktree unlocked');
});

test('a parked writer whose worktree was removed does not hold the parent repo', async t => {
  const h = await rig(t, {}, () => 'limit');
  const repo = join(h.dir, 'repo'), worktree = join(repo, 'worktrees', 'gone');
  mkdirSync(join(repo, '.git'), { recursive: true }); mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, '.git'), 'gitdir: ../../.git/worktrees/gone\n');
  const task = 'Goal: test\nAcceptance: done\nEvidence: test\nAuthority: local only';
  const [id] = await h.children.spawn([{ task, kind: 'code', model: 'quota-test/child', cwd: worktree }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'writer parked');
  await assert.rejects(() => h.children.spawn([{ task, kind: 'code', model: 'quota-test/child', cwd: worktree }], h.dir), /One writer per repo/);
  rmSync(worktree, { recursive: true });
  const [other] = await h.children.spawn([{ task, kind: 'code', model: 'quota-test/child', cwd: repo }], h.dir);
  assert.ok(other, 'the repo is free once the parked writer\'s worktree is gone');
});

test('explicit unavailable routing leaves the parked worker and its wake intact', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'route-validation' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  const before = structuredClone(h.children.history.records.get(id));
  const tell = h.children.tell.bind(h.children) as (...args: unknown[]) => Promise<string>;
  await assert.rejects(() => tell(id, 'continue', 'manager', undefined, false, { model: 'missing-provider/missing' }), /not available/i);
  assert.deepEqual(h.children.history.records.get(id), before);
  assert.ok(h.clock.pending > 0);
});

test('retarget keeps the transcript, fences old quota callbacks and persists the selected route', async t => {
  const h = await rig(t, {}, (task, call) => task === 'tooly' && call === 1 ? 'ok' : 'limit');
  const [id] = await h.children.spawn([{ task: 'tooly' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked after tool');
  const before = structuredClone(h.children.history.records.get(id));
  const wake = h.clock.callbacks[0];
  const internals = h.children as unknown as { parkGeneration: Map<string, number>; retryPark(id: string, error: unknown, generation: number): Promise<void> };
  const oldGeneration = internals.parkGeneration.get(id)!;
  await assert.rejects(() => h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child', thinking: 'high' }), /Thinking level/);
  assert.deepEqual(h.children.history.records.get(id), before);
  const answer = await h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child', thinking: 'off' });
  assert.match(answer, /quota-test-2\/child \(off\)/);
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'retarget completed');
  assert.equal(h.children.history.records.get(id)?.model, 'quota-test-2/child');
  assert.ok(h.seen.at(-1)?.some(line => line.startsWith('toolResult')), 'earlier tool result survives');
  const saved = structuredClone(h.children.history.records.get(id));
  const count = h.routes.length;
  wake();
  await internals.retryPark(id, new Error('stale'), oldGeneration);
  await nap();
  assert.equal(h.routes.length, count, 'old callback did not dispatch');
  assert.deepEqual(h.children.history.records.get(id), saved, 'old retry did not mutate the new run');
  await h.children.close();
  const reloaded = h.build(h.clock);
  assert.equal(reloaded.history.records.get(id)?.model, 'quota-test-2/child');
  assert.equal(reloaded.history.records.get(id)?.thinking, 'off');
  await reloaded.tell(id, 'after reload');
  await until(() => reloaded.history.records.get(id)?.state === 'completed', 'completed after reload');
  assert.equal(h.routes.at(-1), 'quota-test-2');
});

test('retarget changes thinking off to high and preserves it on explicit continuation after reload', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'reasoning' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  assert.equal(h.children.history.records.get(id)?.thinking, 'off');
  const result = await dispatchRetarget(h.children, id, { model: 'quota-reasoning/child', thinking: 'high' }, () => {});
  assert.equal(result.isError, false, JSON.stringify(result.result.content));
  assert.match(JSON.stringify(result.result.content), /quota-reasoning\/child \(high\)/);
  assert.equal(h.control.thinking?.at(-1), 'high');
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'reasoning completed');
  const file = join(h.dir, 'runs', `${id}.optchat.json`);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).thinking, 'high');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).explicitRecovery, true);

  h.children.history.save({ ...h.children.history.records.get(id)!, state: 'running' });
  await h.children.close();
  const reloaded = h.build(h.clock);
  assert.equal(reloaded.history.records.get(id)?.thinking, 'high');
  assert.equal(reloaded.history.records.get(id)?.state, 'interrupted');
  const count = h.routes.length;
  reloaded.resumeParked();
  await reloaded.resumeCutOff();
  await h.clock.advance(62 * MIN);
  assert.equal(h.routes.length, count, 'legitimate retargeted cut requires explicit continuation');
  await reloaded.tell(id, 'continue explicitly');
  await until(() => reloaded.history.records.get(id)?.state === 'completed', 'continued');
  assert.equal(h.control.thinking?.at(-1), 'high');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).thinking, 'high');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).explicitRecovery, true, 'explicit continuation retains the recovery policy');
});

test('a retargeted worker parked at restart waits for explicit continuation', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'retarget parked' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'old route parked');
  h.control.secondLimit = true;
  await h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' });
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'new route parked');
  assert.equal(h.children.history.records.get(id)?.explicitRecovery, true);
  const board = (children: Children) => new WaitingBoard({ runs: () => children.runs(), live: () => undefined, shells: () => [], waiting: () => [], requiresExplicitRecovery: id => children.requiresExplicitRecovery(id), now: () => h.clock.now() });
  assert.match(board(h.children).view().lines.map(line => line.text).join('\n'), /volta às/);
  assert.match(h.children.history.records.get(id)!.report!, /resumes by itself/);
  await h.children.close();
  const reloaded = h.build(h.clock), count = h.routes.length;
  assert.match(reloaded.history.records.get(id)!.report!, /continue explicitly.*No automatic quota retry/);
  assert.match(board(reloaded).view().lines.map(line => line.text).join('\n'), /aguarda retomada explícita/);
  await reloaded.reportExplicitRecovery();
  assert.ok(h.reports.some(report => report.includes(id) && report.includes('explicit continuation')));
  reloaded.resumeParked();
  await reloaded.resumeCutOff();
  await h.clock.advance(62 * MIN);
  assert.equal(h.routes.length, count);
  h.control.secondLimit = false;
  await reloaded.tell(id, 'continue explicitly');
  await until(() => reloaded.history.records.get(id)?.state === 'completed', 'explicit continuation');
  assert.equal(h.routes.at(-1), 'quota-test-2');
});

test('the board shows an automatic quota resume opening rather than requiring manual recovery', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'opening after quota' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'old route parked');
  h.control.secondLimit = true;
  await h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' });
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'retarget parked');
  let release!: () => void;
  h.control.wait = new Promise<void>(resolve => { release = resolve; });
  h.control.secondLimit = false;
  const opens = h.control.opens!;
  let openingNotice = false;
  const unsubscribe = h.children.subscribe(() => { if (h.children.parkOpening(id)) openingNotice = true; });
  try {
    await h.clock.advance(62 * MIN);
    await until(() => h.control.opens! > opens, 'automatic opening suspended');
    const board = new WaitingBoard({ runs: () => h.children.runs(), live: () => undefined, shells: () => [], waiting: () => [], now: () => h.clock.now(),
      requiresExplicitRecovery: id => h.children.requiresExplicitRecovery(id), parkOpening: id => h.children.parkOpening(id) });
    const text = board.view().lines.map(line => line.text).join('\n');
    assert.match(text, /retomando após cota/);
    assert.doesNotMatch(text, /retomada explícita|volta às/);
    assert.equal(h.children.requiresExplicitRecovery(id), false);
    assert.equal(openingNotice, true, 'the board is notified of the opening state');
    const reports = h.reports.length;
    await h.children.reportExplicitRecovery();
    assert.equal(h.reports.length, reports);
  } finally { unsubscribe(); release(); }
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'automatic resume completed');
});

test('an explicit no-op route continues once with the same identity and conversation', async t => {
  const h = await rig(t, {}, () => 'ok');
  const [id] = await h.children.spawn([{ task: 'no-op' }], h.dir);
  await until(() => h.children.history.records.get(id)?.state === 'completed' && !h.children.live(id), 'completed');
  const before = structuredClone(h.children.history.records.get(id)!);
  await h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test/child', thinking: 'off' });
  await until(() => h.children.history.records.get(id)?.state === 'completed' && !h.children.live(id), 'continued');
  const after = h.children.history.records.get(id)!;
  assert.equal(after.id, before.id); assert.equal(after.cwd, before.cwd); assert.equal(after.sessionFile, before.sessionFile);
  assert.equal(h.routes.length, 2);
  assert.ok(h.seen.at(-1)?.some(line => line.includes('Finished no-op')));
});

test('an old retry cannot change a new generation parked on the replacement account', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'two outages' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'first outage');
  const internals = h.children as unknown as { parkGeneration: Map<string, number>; retryPark(id: string, error: unknown, generation: number): Promise<void> };
  const oldGeneration = internals.parkGeneration.get(id)!;
  h.control.secondLimit = true;
  await h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' });
  await until(() => h.children.history.records.get(id)?.parked?.provider === 'quota-test-2' && !h.children.live(id), 'second outage');
  const before = structuredClone(h.children.history.records.get(id));
  await internals.retryPark(id, new Error('stale retry'), oldGeneration);
  assert.deepEqual(h.children.history.records.get(id), before);
});

test('retarget rejects an active worker without changing its route', async t => {
  const h = await rig(t, {}, () => 'ok');
  let release!: () => void;
  h.control.hold = new Promise<void>(resolve => { release = resolve; });
  try {
    const [id] = await h.children.spawn([{ task: 'active' }], h.dir);
    await until(() => h.routes.length === 1, 'request active');
    await assert.rejects(() => h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' }), /active/);
    assert.equal(h.children.history.records.get(id)?.model, 'quota-test/child');
    assert.deepEqual(h.routes, ['quota-test']);
    release();
    await until(() => h.children.history.records.get(id)?.state === 'completed', 'completed');
  } finally { release(); }
});

test('a throwing listener does not undo a persisted and dispatched retarget', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'listener' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  const unsubscribe = h.children.subscribe(() => { throw new Error('listener failure'); });
  await h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' });
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'completed');
  unsubscribe();
  const file = join(h.dir, 'runs', `${id}.optchat.json`);
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(h.children.history.records.get(id)));
  assert.ok(h.warnings.some(w => w.includes('listener failure')));
  await h.children.close();
  assert.equal(h.build(h.clock).history.records.get(id)?.model, 'quota-test-2/child');
});

test('listener and warning failures use a visible fallback without escaping', async t => {
  const h = await rig(t);
  const internals = h.children as unknown as { warn(message: string): void; changed(): void };
  internals.warn = () => { throw new Error('warning failure'); };
  const unsubscribe = h.children.subscribe(() => { throw new Error('listener failure'); });
  const original = console.error, messages: string[] = [];
  try {
    console.error = message => { messages.push(String(message)); };
    assert.doesNotThrow(() => internals.changed());
  } finally { console.error = original; unsubscribe(); }
  assert.match(messages.join('\n'), /listener failure.*warning failure/);
});

test('a pre-write failure leaves the old parked route on disk and recoverable', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'pre-write' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  const file = join(h.dir, 'runs', `${id}.optchat.json`), before = readFileSync(file, 'utf8');
  const save = h.children.history.save.bind(h.children.history);
  h.children.history.save = info => {
    if (info.model !== 'quota-test-2/child') return save(info);
    const write = fs.writeFileSync;
    try {
      fs.writeFileSync = (() => { throw new Error('before write'); }) as typeof fs.writeFileSync;
      syncBuiltinESMExports();
      save(info);
    } finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
  };
  await assert.rejects(h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' }), /before write/);
  h.children.history.save = save;
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(JSON.stringify(h.children.history.records.get(id)), before);
  await h.children.close();
  const reloaded = h.build(h.clock);
  assert.deepEqual(reloaded.history.records.get(id), JSON.parse(before));
  reloaded.resumeParked();
  await h.clock.advance(62 * MIN);
  await until(() => h.routes.length === 2, 'old route resumed after reload');
  assert.deepEqual(h.routes, ['quota-test', 'quota-test']);
});

for (const failRecovery of ['none', 'post-rename', 'pre-write'] as const) test(`directory fsync failure after rename fails closed (recovery failure: ${failRecovery})`, async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'post-rename' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  const file = join(h.dir, 'runs', `${id}.optchat.json`);
  const save = h.children.history.save.bind(h.children.history);
  let injected = 0;
  h.children.history.save = info => {
    if (injected === 0 && info.model !== 'quota-test-2/child' || injected >= (failRecovery === 'none' ? 1 : 2)) return save(info);
    injected++;
    if (injected === 2 && failRecovery === 'pre-write') throw new Error('compensation before write');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!, open = fs.openSync, fsync = fs.fsyncSync;
    let flushes = 0;
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      fs.openSync = ((path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => String(path) === join(h.dir, 'runs') && flags === 'r' ? open(file, 'r+') : open(path, flags, mode)) as typeof fs.openSync;
      fs.fsyncSync = fd => { if (++flushes === 2) throw new Error('directory fsync failed'); fsync(fd); };
      syncBuiltinESMExports();
      save(info);
    } finally {
      fs.openSync = open; fs.fsyncSync = fsync; Object.defineProperty(process, 'platform', platform); syncBuiltinESMExports();
    }
  };
  const dispatched = await dispatchRetarget(h.children, id);
  assert.equal(dispatched.isError, true);
  assert.match(JSON.stringify(dispatched.result.content), /not started.*(?:durability was not confirmed|durability and recovery are uncertain)/);
  assert.equal(injected, failRecovery === 'none' ? 1 : 2);
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(h.children.history.records.get(id)));
  assert.equal(h.children.history.records.get(id)?.state, failRecovery === 'pre-write' ? 'running' : 'stopped');
  assert.deepEqual(h.routes, ['quota-test'], 'new route never dispatched');
  if (failRecovery !== 'none') await assert.rejects(h.children.tell(id, 'again'), /blocked.*uncertain/);
  h.children.resumeParked();
  await h.clock.advance(62 * MIN);
  assert.deepEqual(h.routes, ['quota-test'], 'no automatic wake in this process');
  h.children.history.save = save;
  await h.children.close();
  const reloaded = h.build(h.clock);
  assert.equal(reloaded.history.records.get(id)?.model, failRecovery === 'pre-write' ? 'quota-test-2/child' : 'quota-test/child');
  if (failRecovery === 'pre-write') {
    assert.equal(reloaded.history.records.get(id)?.state, 'interrupted');
    assert.equal(reloaded.history.records.get(id)?.explicitRecovery, true);
    assert.equal(reloaded.history.records.get(id)?.cutOff, undefined);
  }
  reloaded.resumeParked();
  await reloaded.resumeCutOff();
  await h.clock.advance(62 * MIN);
  assert.deepEqual(h.routes, ['quota-test'], 'neither startup recovery path dispatched');
  if (failRecovery === 'pre-write') {
    await reloaded.tell(id, 'explicit continuation');
    await until(() => h.routes.length === 2, 'explicit continuation after uncertain transition');
    assert.equal(h.routes.at(-1), 'quota-test-2');
  }
  if (failRecovery === 'none') {
    await reloaded.tell(id, 'explicitly continue');
    await until(() => h.routes.length === 2, 'explicit continuation');
    assert.equal(h.routes.at(-1), 'quota-test');
  }
});

test('unreadable state after rename fails closed and compensates before ordinary reload', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'unreadable' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  const file = join(h.dir, 'runs', `${id}.optchat.json`), save = h.children.history.save.bind(h.children.history);
  const matches = h.children.history.matchesStored.bind(h.children.history);
  let injected = false, readFailed = false;
  h.children.history.save = info => {
    save(info);
    if (!injected && info.model === 'quota-test-2/child') { injected = true; throw new Error('post-rename fsync'); }
  };
  h.children.history.matchesStored = info => {
    const read = fs.readFileSync;
    try {
      fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
        if (String(args[0]) === file) { readFailed = true; throw new Error('transient read failure'); }
        return read(...args);
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      return matches(info);
    } finally { fs.readFileSync = read; syncBuiltinESMExports(); }
  };
  const dispatched = await dispatchRetarget(h.children, id);
  assert.equal(dispatched.isError, true);
  assert.match(JSON.stringify(dispatched.result.content), /not started.*could not be read.*durability/);
  assert.ok(injected && readFailed);
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(h.children.history.records.get(id)));
  assert.equal(h.children.history.records.get(id)?.state, 'stopped');
  assert.deepEqual(h.routes, ['quota-test']);
  h.children.history.save = save; h.children.history.matchesStored = matches;
  await h.children.close();
  const reloaded = h.build(h.clock);
  reloaded.resumeParked(); await h.clock.advance(62 * MIN);
  assert.deepEqual(h.routes, ['quota-test']);
  assert.equal(reloaded.history.records.get(id)?.state, 'stopped');
});

test('retarget supersedes an automatic quota resume already opening', async t => {
  const h = await rig(t, {}, () => 'limit');
  const repo = join(h.dir, 'race-repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const task = 'Goal: test\nAcceptance: done\nEvidence: test\nAuthority: local only';
  const [id] = await h.children.spawn([{ task, kind: 'code', model: 'quota-test/child', cwd: repo }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  let release!: () => void;
  h.control.wait = new Promise<void>(resolve => { release = resolve; });
  const opens = h.control.opens!, disposals = h.control.disposed?.length ?? 0;
  h.clock.callbacks[0]();
  await until(() => h.control.opens! > opens, 'old route opening');
  await assert.rejects(h.children.spawn([{ task, kind: 'code', model: 'quota-test/child', cwd: repo }], h.dir), /One writer per repo/);
  const attempt = h.children.tell(id, 'new route', 'manager', undefined, false, { model: 'quota-test-2/child' });
  const outcome = attempt.then(value => ({ value }), error => ({ error }));
  release();
  const result = await outcome;
  assert.ok('value' in result, `retarget failed: ${'error' in result && String(result.error)}`);
  assert.ok(h.control.disposed?.slice(disposals).includes('quota-test'), 'the old opening session was disposed');
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'new route completed');
  assert.deepEqual(h.routes, ['quota-test', 'quota-test-2']);
  assert.equal(h.children.history.records.get(id)?.model, 'quota-test-2/child');
});

test('invalid retarget does not cancel an automatic resume already opening', async t => {
  const h = await rig(t, {}, (_task, call) => call === 1 ? 'limit' : 'ok');
  const [id] = await h.children.spawn([{ task: 'invalid race' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  const before = structuredClone(h.children.history.records.get(id));
  let release!: () => void;
  h.control.wait = new Promise<void>(resolve => { release = resolve; });
  const opens = h.control.opens!;
  h.clock.callbacks[0]();
  await until(() => h.control.opens! > opens, 'old route opening');
  try {
    await assert.rejects(h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child', thinking: 'high' }), /Thinking level/);
    assert.deepEqual(h.children.history.records.get(id), before);
  } finally { release(); }
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'old route completed');
  assert.deepEqual(h.routes, ['quota-test', 'quota-test']);
});

test('deleting a parked worker while retarget opens prevents its continuation', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'delete during retarget' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  let release!: () => void;
  h.control.wait = new Promise<void>(resolve => { release = resolve; });
  const attempt = h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' });
  const rejected = assert.rejects(attempt, /worker or route changed/);
  const removal = h.children.remove(id);
  release();
  await rejected;
  await removal;
  assert.equal(h.children.history.records.has(id), false);
  assert.deepEqual(h.routes, ['quota-test']);
});

test('deletion queued by the save listener cannot dispatch an unregistered retarget', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'delete after save' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  let removal: Promise<void> | undefined, scheduled = false;
  const unsubscribe = h.children.subscribe(() => {
    const run = h.children.history.records.get(id);
    if (!scheduled && run?.state === 'running' && run.model === 'quota-test-2/child') {
      scheduled = true;
      queueMicrotask(() => { (h.control.events ??= []).push('delete'); removal = h.children.remove(id); });
    }
  });
  await h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' }).catch(() => {});
  await until(() => !!removal, 'deletion scheduled');
  await removal;
  unsubscribe();
  assert.deepEqual(h.routes, ['quota-test'], 'delete prevents the replacement provider dispatch');
  assert.ok(h.control.events!.indexOf('prompt:quota-test-2') < h.control.events!.indexOf('delete'), 'the prompt is registered before the queued deletion');
  assert.equal(h.children.history.records.has(id), false);
});

test('provider revocation queued by the save listener happens after prompt registration', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'revoke after save' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  let scheduled = false;
  const unsubscribe = h.children.subscribe(() => {
    const run = h.children.history.records.get(id);
    if (!scheduled && run?.state === 'running' && run.model === 'quota-test-2/child') {
      scheduled = true;
      queueMicrotask(() => { (h.control.events ??= []).push('revoke'); h.runtime.unregisterProvider('quota-test-2'); });
    }
  });
  await h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' });
  await until(() => h.control.events?.includes('revoke') ?? false, 'revocation');
  unsubscribe();
  assert.ok(h.control.events!.indexOf('prompt:quota-test-2') < h.control.events!.indexOf('revoke'));
});

test('parent stop queued by the save listener happens after child prompt registration', async t => {
  const h = await rig(t, {}, () => 'ok');
  let release!: () => void;
  h.control.hold = new Promise<void>(resolve => { release = resolve; });
  const [parent] = await h.children.spawn([{ task: 'parent holds' }], h.dir);
  await until(() => h.routes.length === 1, 'parent active');
  h.control.hold = undefined;
  let id: string;
  try { [id] = await h.children.spawn([{ task: 'child completes' }], h.dir, undefined, parent); }
  catch (error) { release(); throw error; }
  await until(() => h.children.history.records.get(id)?.state === 'completed' && !h.children.live(id), 'child completed');
  let stopped: Promise<void> | undefined, scheduled = false;
  const unsubscribe = h.children.subscribe(() => {
    const run = h.children.history.records.get(id);
    if (!scheduled && run?.state === 'running' && run.model === 'quota-test-2/child') {
      scheduled = true;
      queueMicrotask(() => { (h.control.events ??= []).push('parent stop'); stopped = h.children.stop(parent); release(); });
    }
  });
  await h.children.tell(id, 'continue', 'manager', parent, false, { model: 'quota-test-2/child' });
  await until(() => !!stopped, 'parent stop');
  await stopped;
  unsubscribe();
  assert.ok(h.control.events!.indexOf('prompt:quota-test-2') < h.control.events!.indexOf('parent stop'));
});

test('retarget revalidates a provider removed while its session is opening', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'removed provider' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  const before = structuredClone(h.children.history.records.get(id));
  let release!: () => void;
  h.control.wait = new Promise<void>(resolve => { release = resolve; });
  const attempt = h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' });
  const rejected = assert.rejects(attempt, /route changed/);
  try { h.runtime.unregisterProvider('quota-test-2'); } finally { release(); }
  await rejected;
  assert.deepEqual(h.children.history.records.get(id), before);
  assert.deepEqual(h.routes, ['quota-test']);
  assert.ok(h.clock.pending > 0);
});

test('failed retarget after the quota timer fires leaves the old route recoverable', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'failure' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked && !h.children.live(id), 'parked');
  const before = structuredClone(h.children.history.records.get(id));
  let release!: () => void;
  h.control.wait = new Promise<void>(resolve => { release = resolve; });
  h.control.fail = true;
  const attempt = h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' });
  const rejected = assert.rejects(attempt, /synthetic session failure/);
  try {
    await h.clock.advance(62 * MIN);
    assert.equal(h.routes.length, 1, 'the old timer cannot start while retarget is reserved');
  } finally { release(); }
  await rejected;
  assert.deepEqual(h.children.history.records.get(id), before);
  assert.ok(h.clock.pending > 0, 'old wake is restored');
  h.control.fail = false; h.control.wait = undefined;
  await h.children.tell(id, 'continue', 'manager', undefined, false, { model: 'quota-test-2/child' });
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'retry completed');
  assert.equal(h.routes.filter(route => route === 'quota-test-2').length, 1);
});

const alternate = 'openai-codex-account-2';
const quotaSnapshot = { family: 'codex', plan: 'team', fetchedAt: START, serviceable: true };

test('on a quota error a worker resumes immediately with the same model and conversation on a same-family account', async t => {
  const parked: string[] = [];
  const state = { usageByProvider: { 'quota-test': { family: 'codex' }, [alternate]: quotaSnapshot } };
  const h = await rig(t, {}, (_task, call) => call === 1 ? 'ok' : 'limit', { quotaState: () => state, onPark: ids => parked.push(...ids) });
  let release!: () => void;
  h.control.secondHold = new Promise<void>(resolve => { release = resolve; });
  const [id] = await h.children.spawn([{ task: 'tooly' }], h.dir);
  try {
    await until(() => (h.children.history.records.get(id)?.parked && !h.children.parkOpening(id)) || h.routes.includes(alternate), 'quota handled');
    const run = h.children.history.records.get(id)!;
    assert.equal(run.model, `${alternate}/child`);
    assert.match(run.report ?? '', /Moved to openai-codex-account-2 after quota-test ran out of quota/);
    assert.equal(run.parked, undefined);
  } finally { release(); }
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'same worker completed without advancing time');
  assert.equal(h.clock.now(), START);
  assert.deepEqual(h.routes, ['quota-test', 'quota-test', alternate]);
  assert.ok(h.seen.at(-1)?.some(line => line.startsWith('toolResult')), 'replacement saw the original tool result');
  assert.deepEqual(parked, [], 'the wake still waits on this worker');
  assert.equal(h.clock.pending, 0);
  assert.match(h.reports.find(text => text.startsWith(`[${id}]`)) ?? '', /Finished tooly/);
});

test('with its whole family out of quota a contract worker goes on at its kind\'s route of another family, same conversation', async t => {
  const state = { usageByProvider: { 'quota-test': { family: 'codex' }, 'anthropic-account-2': { ...quotaSnapshot, family: 'anthropic', plan: 'max', fetchedAt: START, secondary: { usedPercent: 20, windowSeconds: 604_800, resetAt: START + 5 * 24 * 60 * MIN } } } };
  const h = await rig(t, {}, (_task, call) => call === 1 ? 'ok' : 'limit', { quotaState: () => state, kindRoutes: () => [{ provider: 'anthropic-account-2', model: 'child', thinking: 'off' }] });
  const [id] = await h.children.spawn([{ task: 'tooly' }], h.dir);
  h.children.history.records.get(id)!.kind = 'plan';
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'completed without advancing time');
  assert.equal(h.clock.now(), START);
  assert.deepEqual(h.routes, ['quota-test', 'quota-test', 'anthropic-account-2']);
  assert.ok(h.seen.at(-1)?.some(line => line.startsWith('toolResult')), 'the replacement saw the original tool result');
});

test('a new task on a spent account starts on another family, and a conversation with pictures only moves to a model that sees them', async t => {
  const state = { usageByProvider: { 'quota-test': { family: 'codex' }, 'anthropic-account-2': { ...quotaSnapshot, family: 'anthropic', plan: 'max', fetchedAt: START, secondary: { usedPercent: 20, windowSeconds: 604_800, resetAt: START + 5 * 24 * 60 * MIN } } } };
  const h = await rig(t, { until: START + 30 * MIN }, () => 'ok', { quotaState: () => state, kindRoutes: () => [{ provider: 'anthropic-account-2', model: 'child', thinking: 'off' }] });
  await h.children.start([{ task: 'Goal: move\nAcceptance: moved\nEvidence: route\nAuthority: none', kind: 'plan', model: 'quota-test/child' }], h.dir);
  await until(() => h.routes.length === 1, 'started without advancing time');
  assert.deepEqual(h.routes, ['anthropic-account-2']);
  const moves = (sessionFile: string) => (h.children as unknown as { quotaMoves(run: object): unknown[] }).quotaMoves({ model: 'quota-test/child', thinking: 'off', kind: 'plan', sessionFile });
  const pictured = join(h.dir, 'pictured.jsonl'), plain = join(h.dir, 'plain.jsonl');
  writeFileSync(pictured, '{"type": "image"}\n');
  writeFileSync(plain, '{"type":"text","text":"x"}\n');
  assert.equal(moves(plain).length, 1);
  assert.equal(moves(pictured).length, 0, 'text-only model');
  assert.equal(moves(join(h.dir, 'missing.jsonl')).length, 0, 'unreadable conversation');
});

test('a quota move that becomes blocked during open falls back to the original timer without making a request', async t => {
  const state = { usageByProvider: { 'quota-test': { family: 'codex' }, [alternate]: quotaSnapshot }, exhaustedUntilByModel: {} as Record<string, number> };
  const parked: string[] = [];
  const h = await rig(t, {}, (_task, call) => call === 1 ? 'limit' : 'ok', { quotaState: () => state, onPark: ids => parked.push(...ids) });
  let release!: () => void;
  h.control.waitAlternate = new Promise<void>(resolve => { release = resolve; });
  const [id] = await h.children.spawn([{ task: 'blocked during open' }], h.dir);
  try {
    await until(() => h.control.opens === 2, 'replacement is opening');
    state.exhaustedUntilByModel[`${alternate}/child`] = START + 30 * MIN;
  } finally { release(); }
  await until(() => parked.includes(id), 'worker fell back to parking');
  assert.deepEqual(h.routes, ['quota-test']);
  assert.deepEqual(h.control.disposed, ['quota-test', alternate]);
  assert.equal(h.children.history.records.get(id)?.parked?.provider, 'quota-test');
  await h.clock.advance(61 * MIN);
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'original timer resumed the worker');
  assert.deepEqual(h.routes, ['quota-test', 'quota-test']);
});

test('a worker still parks when alternatives are outside its family, blocked, paid, or lack the model', async t => {
  const cases = [
    ['other family', 'anthropic-account-2', { ...quotaSnapshot, family: 'anthropic', plan: 'max' }, undefined],
    ['blocked model', alternate, quotaSnapshot, START + 30 * MIN],
    ['paid route', alternate, { ...quotaSnapshot, plan: 'api-key' }, undefined],
    ['outside the plan', 'quota-test-2', quotaSnapshot, undefined],
    ['API key despite a subscription reading', 'openai-codex-account-4', quotaSnapshot, undefined],
    ['missing model', 'openai-codex-account-3', quotaSnapshot, undefined],
  ] as const;
  for (const [name, provider, snapshot, blocked] of cases) await t.test(name, async t => {
    const state = { usageByProvider: { 'quota-test': { family: 'codex' }, [provider]: snapshot }, exhaustedUntilByModel: { [`${provider}/child`]: blocked } };
    const h = await rig(t, {}, undefined, { quotaState: () => state });
    const [id] = await h.children.spawn([{ task: name }], h.dir);
    await until(() => (h.children.history.records.get(id)?.parked && !h.children.parkOpening(id)) || h.routes.length > 1, 'park decision');
    const run = h.children.history.records.get(id)!;
    assert.equal(run.parked?.provider, 'quota-test');
    assert.equal(run.model, 'quota-test/child');
    assert.deepEqual(h.routes, ['quota-test']);
    assert.equal(h.control.opens, 1, 'no alternative session was opened');
  });
});

test('a quota reset that moves while a worker is parked updates its report and the new timer resumes it', async t => {
  const block: { until?: number } = {};
  const h = await rig(t, block, (_task, call) => call === 1 ? 'limit' : 'ok');
  const [id] = await h.children.spawn([{ task: 'moving reset' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked, 'parked');
  const run = h.children.history.records.get(id)!;
  assert.match(run.report ?? '', /17:01 \(Brasília\)/);
  block.until = START + 75 * MIN;
  await h.clock.advance(61 * MIN);
  assert.equal(h.routes.length, 1);
  assert.equal(run.parked?.until, START + 76 * MIN);
  assert.equal(h.clock.pending, 1);
  assert.match(run.report ?? '', /17:16 \(Brasília\)/);
  await h.clock.advance(15 * MIN);
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'new timer resumed the worker');
});

test('a failed plain tell that overlaps the quota timer does not leave the worker parked forever', async t => {
  const h = await rig(t, {}, (_task, call) => call === 1 ? 'limit' : 'ok');
  const [id] = await h.children.spawn([{ task: 'tell overlap' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked, 'parked');
  let release!: () => void;
  h.control.wait = new Promise<void>(resolve => { release = resolve; });
  h.control.fail = true;
  const rejected = assert.rejects(h.children.tell(id, 'continue'), /synthetic session failure/);
  try {
    await h.clock.advance(62 * MIN);
    assert.equal(h.clock.pending, 0, 'the original timer fired during the manual open');
    assert.deepEqual(h.routes, ['quota-test']);
  } finally { release(); }
  await rejected;
  assert.equal(h.clock.pending, 1, 'failed tell re-armed the expired timer');
  h.control.fail = false;
  await h.clock.advance(0);
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'restored timer resumed the worker');
});

test('a worker that already used a tool and then hits the limit resumes with its conversation', async t => {
  let limited = false;
  const h = await rig(t, {}, (task, call) => task === 'tooly' && call === 2 && !limited ? (limited = true, 'limit') : limited ? 'limit' : 'ok');
  const [id] = await h.children.spawn([{ task: 'tooly' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked, 'parked after the tool call');
  assert.deepEqual(failures(h.reports), []);
  limited = false;
  await h.clock.advance(62 * MIN);
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'completed after the reset');
  const last = h.seen.at(-1)!;
  assert.ok(last.some(line => line.startsWith('toolResult')), `the resumed request still holds the earlier tool result: ${JSON.stringify(last)}`);
  assert.ok(last.at(-1)!.startsWith('user:Your model account was out of quota'), `and ends with the resume note: ${last.at(-1)}`);
  assert.ok(h.reports.some(text => text.startsWith(`[${id}]`) && text.includes('Finished tooly')));
});

test('a spawn on an account known to be out of quota is queued until the reset, then starts under the same id', async t => {
  const block = { until: START + 30 * MIN };
  const h = await rig(t, block, () => 'ok');
  const answer = await h.children.start([{ task: 'later' }], h.dir);
  assert.match(answer, /Queued until 16:3\d/, answer);
  const [id] = [...h.children.history.records.keys()];
  assert.ok(answer.includes(id));
  assert.equal(h.calls.size, 0, 'no model request before the reset');
  assert.equal(h.children.history.records.get(id)?.parked?.queued, true);
  await assert.rejects(() => h.children.tell(id, 'hello'), /queued until/);
  await h.clock.advance(20 * MIN);
  assert.equal(h.calls.size, 0);
  await h.clock.advance(12 * MIN);
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'started and completed');
  assert.equal(h.calls.get('later'), 1);
  assert.ok(h.reports.some(text => text.startsWith(`[${id}]`) && text.includes('Finished later')));
  assert.equal(h.children.history.records.get(id)?.parked, undefined);
});

test('a spawn on an account known to be out of quota starts at once on a same-family account with quota', async t => {
  const state = { usageByProvider: { 'quota-test': { family: 'codex' }, [alternate]: quotaSnapshot } };
  const h = await rig(t, { until: START + 30 * MIN }, () => 'ok', { quotaState: () => state });
  const answer = await h.children.start([{ task: 'now' }], h.dir);
  assert.doesNotMatch(answer, /Queued until/, answer);
  const [id] = [...h.children.history.records.keys()];
  await until(() => h.children.history.records.get(id)?.state === 'completed', 'started on the alternate and completed');
  assert.equal(h.clock.now(), START);
  assert.deepEqual(h.routes, [alternate]);
  assert.equal(h.children.history.records.get(id)?.model, `${alternate}/child`);
});

test('a worker whose account stays out of quota is reported as failed only after the park limit', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'stubborn' }], h.dir);
  for (let i = 0; i < 12 && !failures(h.reports).length; i++) {
    await until(() => !!h.children.history.records.get(id)?.parked || failures(h.reports).length > 0, `park ${i}`);
    await h.clock.advance(250 * MIN);
  }
  assert.equal(failures(h.reports).length, 1, 'finally one failure report');
  assert.match(failures(h.reports)[0], /429/);
  assert.equal(h.children.history.records.get(id)?.state, 'failed');
});

test('a parked worker is stopped without running again', async t => {
  const h = await rig(t, {}, () => 'limit');
  const [id] = await h.children.spawn([{ task: 'dropme' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked, 'parked');
  await h.children.stop(id);
  assert.equal(h.children.history.records.get(id)?.state, 'stopped');
  assert.equal(h.clock.pending <= 1, true, 'only the outage note timer may be left');
  const before = h.calls.get('dropme');
  await h.clock.advance(300 * MIN);
  assert.equal(h.calls.get('dropme'), before);
});

test('quotaError tells quota and rate limits from real failures and reads the reset hints', () => {
  const now = START;
  assert.deepEqual(quotaError('Task error: 429 rate_limit_error', now), {});
  assert.deepEqual(quotaError('You have hit your usage limit. Try again in ~1129 min.', now), { retryAt: now + 1129 * MIN });
  assert.deepEqual(quotaError('429 Too Many Requests, retry-after: 30', now), { retryAt: now + 30_000 });
  assert.deepEqual(quotaError('Your credit balance is too low to access the API', now), {});
  assert.deepEqual(quotaError('RESOURCE_EXHAUSTED: quota exceeded; resets at 2025-11-10T22:20:00Z', now), { retryAt: Date.UTC(2025, 10, 10, 22, 20) });
  assert.equal(quotaError('Task error: 400 invalid_request_error: messages.1: tool_use ids must be unique', now), undefined);
  assert.equal(quotaError('connection reset by peer', now), undefined);
  assert.equal(quotaError(undefined, now), undefined);
});

test('parkUntil waits for the latest known reset plus a margin, else backs off', () => {
  assert.equal(parkUntil(START, 0, START + 30 * MIN, START + 10 * MIN), START + 31 * MIN);
  assert.equal(parkUntil(START, 0, START - MIN, undefined), START + 5 * MIN, 'a reset in the past says nothing');
  assert.equal(parkUntil(START, 3), START + 60 * MIN);
  assert.equal(parkUntil(START, 99), START + 240 * MIN, 'backoff is capped');
  assert.equal(untilText(START + 31 * MIN, START), '16:31');
  assert.equal(untilText(START + 24 * 60 * MIN, START), '11/11 16:00');
});

test('while every manager model is out of quota, items are held, one notice is given, and one release carries them all', async () => {
  const clock = fakeClock();
  let returns: number | undefined = START + 90 * MIN;
  const notices: string[] = [], sent: string[][] = [];
  const outage = new QuotaOutage<string>({ now: clock.now, until: () => returns, notice: text => notices.push(text), send: items => sent.push(items),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  assert.equal(outage.offer('report 1'), true);
  assert.equal(outage.offer('report 2'), true);
  await clock.advance(MIN);
  assert.equal(outage.offer('report 3'), true);
  assert.deepEqual(sent, [], 'no turn while out');
  assert.deepEqual(notices, ['cota esgotada em todas as contas; volto às 17:30 (Brasília)'], 'one notice for the outage');
  await clock.advance(80 * MIN);
  assert.deepEqual(sent, [], 'still out of quota');
  returns = undefined;
  await clock.advance(10 * MIN);
  assert.deepEqual(sent, [['report 1', 'report 2', 'report 3']], 'one release, in order');
  assert.equal(notices.length, 1);
  assert.equal(outage.offer('report 4'), false, 'back to normal: items go straight through');
  returns = START + 400 * MIN;
  assert.equal(outage.offer('report 5'), true);
  assert.equal(notices.length, 2, 'a new outage gets its own notice');
  outage.close();
  assert.equal(clock.pending, 0);
});


const hintsOnly = (routes: string[]) => (learned: Readonly<Record<string, number>>) => {
  const ends = routes.map(provider => learned[provider]);
  return ends.every(at => at !== undefined) ? Math.min(...ends as number[]) : undefined;
};

test('an outage learned only from a failed turn holds items until the retry hint passes', async () => {
  const clock = fakeClock();
  const notices: string[] = [], sent: string[][] = [];
  const outage = new QuotaOutage<string>({ now: clock.now, until: hintsOnly(['main']), notice: text => notices.push(text), send: items => sent.push(items),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  assert.equal(outage.offer('early'), false);
  outage.note('Agent error: You have hit your usage limit. Try again in ~1129 min.', 'main');
  assert.equal(outage.offer('report'), true);
  assert.equal(notices[0], 'cota esgotada em todas as contas; volto às 11/11 10:49 (Brasília)', 'the hint is 1129 min from 16:00, so tomorrow');
  await clock.advance(1100 * MIN);
  assert.deepEqual(sent, []);
  await clock.advance(40 * MIN);
  assert.deepEqual(sent, [['report']]);
});

test('a retry hint from another provider does not hold items while the manager\'s own account has quota', async () => {
  const clock = fakeClock();
  const notices: string[] = [], sent: string[][] = [];
  let cached: number | undefined = START + 30 * MIN;
  const until = (learned: Readonly<Record<string, number>>) => {
    const ends = [cached, learned.main].filter((at): at is number => at !== undefined && at > clock.now());
    return ends.length ? Math.max(...ends) : undefined;
  };
  const outage = new QuotaOutage<string>({ now: clock.now, until, notice: text => notices.push(text), send: items => sent.push(items), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  assert.equal(outage.offer('report'), true, 'the manager\'s account is out');

  outage.note('You have hit your ChatGPT usage limit (team plan). Try again in ~998 min.', 'other');
  cached = undefined;
  await clock.advance(40 * MIN);
  assert.deepEqual(sent, [['report']], 'released when the manager\'s own account returns');
  assert.equal(outage.offer('next'), false, 'and new items go straight through');
  outage.note('You have hit your usage limit. Try again in ~60 min.', 'main');
  assert.equal(outage.offer('after its own hint'), true, 'a hint from the manager\'s own account still holds');
});

test('switching the manager to a model with quota releases what was held for the old one, without waiting for its timer', async () => {
  const clock = fakeClock();
  const sent: string[][] = [];
  let returns: number | undefined = START + 10 * MIN;
  const outage = new QuotaOutage<string>({ now: clock.now, until: () => returns, notice: () => {}, send: items => sent.push(items), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  assert.equal(outage.offer('report'), true);
  returns = START + 600 * MIN;
  await clock.advance(11 * MIN);
  assert.deepEqual(sent, [], 'the first timer found the new main model still out and re-armed for the later time');
  outage.recheck();
  assert.deepEqual(sent, [], 'a model switch that leaves everything out holds on');
  returns = undefined;
  outage.recheck();
  assert.deepEqual(sent, [['report']], 'released at once');
  assert.equal(clock.pending, 0, 'and the old timer is gone');
  outage.recheck();
  assert.equal(sent.length, 1, 'nothing held, nothing to do');
});

test('a parked worker survives a reload: the next profile re-arms it and it resumes at its time', async t => {
  let limited = true;
  const h = await rig(t, {}, () => limited ? 'limit' : 'ok');
  const [id] = await h.children.spawn([{ task: 'persist' }], h.dir);
  await until(() => !!h.children.history.records.get(id)?.parked, 'parked');
  await h.children.close();
  const later = fakeClock(); await later.advance(10 * MIN);
  const reopened = h.build(later);
  assert.equal(reopened.history.records.get(id)?.state, 'interrupted');
  assert.ok(reopened.history.records.get(id)?.parked, 'the park is in the saved record');
  assert.equal(later.pending, 0, 'nothing runs before the profile asks');
  reopened.resumeParked();
  assert.equal(later.pending, 1);
  limited = false;
  await later.advance(80 * MIN);
  await until(() => reopened.history.records.get(id)?.state === 'completed', 'completed in the new profile');
  assert.ok(h.reports.some(text => text.startsWith(`[${id}]`) && text.includes('Finished persist')));
  assert.deepEqual(failures(h.reports), []);
});
