import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import net from 'node:net';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import * as pinnedPi from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import optchat from '../src/index.ts';
import { readHeartbeat } from '../src/heartbeat.ts';
import { missionFile } from '../src/mission.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { RELOAD_ENTRY } from '../src/self-reload.ts';
import { textContent, withoutFullChat } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { isCompaction, loopLag, removeDir } from './support.ts';

const pi: typeof pinnedPi = process.env.OPTCHAT_TEST_PI_ENTRY
  ? await import(pathToFileURL(process.env.OPTCHAT_TEST_PI_ENTRY).href) : pinnedPi;

// external: a flush to a busy CI disk can block for hundreds of ms, and each case makes about a hundred.
fs.fsyncSync = () => {}; syncBuiltinESMExports();
process.env.GIT_TEST_FSYNC = 'false';

for (const mode of ['success', 'lost', 'partial'] as const) test(`a real scheduled wake arbitrates reload (${mode})`, { timeout: 15000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-reload-')), ownProfile = `fixture-${mode}`;
  let fire: (() => void) | undefined, scheduleHandle: ReturnType<typeof setTimeout> | undefined;
  const started = performance.now(), marks: Record<string, { firstMs: number; lastMs: number; count: number }> = {};
  const mark = (name: string) => {
    const ms = Math.round(performance.now() - started), previous = marks[name];
    marks[name] = { firstMs: previous?.firstMs ?? ms, lastMs: ms, count: (previous?.count ?? 0) + 1 };
  };
  const originalTimer = globalThis.setTimeout, originalClear = globalThis.clearTimeout;
  const recoveryTimers = new Map<ReturnType<typeof setTimeout>, { fire: () => void; active: boolean; delayMs?: number }>();
  let checkedLongContinuation = false;
  t.mock.method(globalThis, 'setTimeout', ((fn: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay === 60_000 && !fire) {
      mark('schedule-captured');
      fire = () => { mark('schedule-fire'); fn(...args); };
      scheduleHandle = originalTimer(() => {}, 60_000).unref();
      return scheduleHandle;
    }
    const handle = originalTimer(fn, delay, ...args);
    if (String(fn).includes('Wake continuation not verified')) {
      mark('recovery-armed');
      recoveryTimers.set(handle, { fire: () => { mark('recovery-fire'); fn(...args); }, active: true, delayMs: delay });
    }
    return handle;
  }) as typeof setTimeout);
  t.mock.method(globalThis, 'clearTimeout', ((handle: ReturnType<typeof setTimeout>) => {
    if (scheduleHandle !== undefined && handle === scheduleHandle) mark('schedule-cleared');
    const timer = recoveryTimers.get(handle);
    if (timer) { timer.active = false; mark('recovery-cleared'); }
    originalClear(handle);
  }) as typeof clearTimeout);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('external fetch forbidden'); });
  const connect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (this: net.Socket, ...args: any[]) {
    const target = args[0];
    const ipc = typeof target === 'string' && !/^\d+$/.test(target)
      || target && typeof target === 'object' && typeof target.path === 'string' && target.port === undefined && target.host === undefined;
    if (!ipc) throw new Error('network socket forbidden');
    return (connect as Function).apply(this, args);
  });
  let session: Awaited<ReturnType<typeof pinnedPi.createAgentSession>>['session'] | undefined;
  let calls = 0, reloads = 0, effects = 0, observedContinuation = false, wakeAt: number | undefined, shutdown = false;
  const events: { type: string; text: string }[] = [], errors: string[] = [];
  let done!: () => void, reloadAttempted!: () => void;
  const finished = new Promise<void>(resolve => { done = resolve; });

  const lag = loopLag();
  const diagnostics = () => ({ marks, maxLoopLagMs: lag.max(), calls, reloads, effects, shutdown, observedContinuation, wakeAt,
    recoveryTimers: [...recoveryTimers.values()].map(({ active, delayMs }) => ({ active, delayMs })), errors });
  let complete = false;
  t.after(() => {
    if (!complete || !marks['cleanup-end']) t.diagnostic(`wake-reload ${mode} failed: ${JSON.stringify(diagnostics())}`);
  });
  const hangDump = originalTimer(() => console.log(`# wake-reload ${mode} still running at 12 s ${JSON.stringify(diagnostics())}`), 12000);
  const reloadAttempt = new Promise<void>(resolve => { reloadAttempted = resolve; });
  try {
    createProfile(ownProfile); const profile = profilePath(ownProfile);
    saveConfig(profile, { ...loadConfig(profile), heartbeatMinutes: 1, heartbeatAlways: true, heartbeatSweep: false, heartbeatWakes: 1,
      compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
    const runtime = await pi.ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', { api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
      streamSimple(model, context) {
        const compression = isCompaction(context);
        const step = compression ? -1 : calls++;
        if (!compression && context.messages.some(m => textContent(m.content).includes('Native Pi reload completed.'))) {
          assert.ok(recoveryTimers.size >= 2, 'both old and fresh runtime armed recovery');
          let fired = 0;
          for (const timer of recoveryTimers.values()) if (timer.active) { fired++; timer.fire(); }
          assert.equal(fired, 0, 'after the original continuation starts, advancing past the deadline must not recover a long-running turn');
          checkedLongContinuation = true;
        }
        const content: AssistantMessage['content'] = step === 1
          ? [{ type: 'toolCall', id: 'effect', name: 'hand_off', arguments: {} }]
          : step === 2 ? [{ type: 'toolCall', id: 'reload', name: 'self_reload', arguments: { checkpoint: 'Continue this same synthetic wake without repeating the effect.' } }]
          : [{ type: 'text', text: step === 0 ? 'Initial user response.' : 'Continuing the same work.' }];
        const stopReason = content[0].type === 'toolCall' ? 'toolUse' : 'stop';
        const message: AssistantMessage = { role: 'assistant', content, stopReason, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: emptyUsage() };
        const stream = createAssistantMessageEventStream(); queueMicrotask(() => { stream.push({ type: 'done', reason: stopReason, message }); stream.end(); }); return stream;
      } });
    const settingsManager = pi.SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
    const loader = new pi.DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true,
      disabledBuiltinExtensions: ['mcp', 'codemode'], extensionFactories: [optchat, api => {
        api.registerTool({ name: 'hand_off', label: 'Disposable effect (a pass tool, which a wake may use)', description: 'Write one synthetic receipt.', parameters: Type.Object({}),
          async execute() { effects++; writeFileSync(join(dir, 'receipt.txt'), String(effects)); return { content: [{ type: 'text', text: 'receipt saved' }], details: {} }; } });
      }] });
    await loader.reload(); const manager = pi.SessionManager.create(dir, join(dir, 'sessions')); manager.appendCustomEntry('optchat.profile', { name: ownProfile });
    session = (await pi.createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), settingsManager, resourceLoader: loader, sessionManager: manager, tools: ['self_reload', 'hand_off'] })).session;
    await session.bindExtensions({ mode: 'tui', onError: e => errors.push(e.error), uiContext: { ...session.extensionRunner!.getUIContext(), notify: () => {}, setStatus: () => {} },
      commandContextActions: { reload: async () => {
        reloads++; mark('reload-attempt');
        if (mode === 'partial') {
          await session!.extensionRunner!.emit({ type: 'session_shutdown', reason: 'reload' });
          shutdown = true; mark('reload-shutdown');
        }
        reloadAttempted();
        if (mode !== 'success') { mark('fixture-throw'); throw new Error(`fixture reload ${mode}`); }
        await session!.reload(); mark('native-reload-return');
      } } as any });
    const reopen = async () => {
      mark('reopen-start');
      if (!shutdown) await session!.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' });
      mark('reopen-shutdown');
      session!.dispose(); await loader.reload();
      session = (await pi.createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), settingsManager, resourceLoader: loader, sessionManager: manager, tools: ['self_reload', 'hand_off'] })).session;
      await session.bindExtensions({ mode: 'tui', onError: e => errors.push(e.error), uiContext: { ...session.extensionRunner!.getUIContext(), notify: () => {}, setStatus: () => {} } });
      shutdown = false;
      const after = manager.getBranch().findLast(e => e.type === 'custom' && e.customType === RELOAD_ENTRY);
      assert.ok(after?.type === 'custom'); assert.equal((after.data as { state: string }).state, 'cancelled');
      const saved = JSON.parse(readFileSync(join(profile, 'heartbeat.json'), 'utf8'));
      assert.equal(saved.wakeLog.length, 1); assert.equal(saved.wakeLog[0].at, wakeAt);
      assert.notEqual(saved.wakeLog[0].outcome, 'running', `wake still running after reopen: ${JSON.stringify(saved.wakeLog[0])}`); assert.equal(saved.wakeLog[0].continuation, 'not-verified');
      if (mode === 'partial') assert.equal(saved.wakeLog[0].outcome, 'unsettled');
      assert.equal(manager.getBranch().filter(e => e.type === 'custom_message' && e.customType === 'optchat-reload-resume').length, 0);
      assert.equal(reloads, 1); assert.equal(effects, 1); assert.equal(readFileSync(join(dir, 'receipt.txt'), 'utf8'), '1');
      await session.prompt('Second synthetic human input.');
      const inputs = manager.getBranch().flatMap(e => e.type === 'message' && e.message.role === 'user' ? [textContent(e.message.content)] : []);
      assert.ok(inputs.some(text => text.includes('Initialize the synthetic session.')));
      assert.ok(inputs.some(text => text.includes('Second synthetic human input.')));
      assert.equal(reloads, 1, 'reopening and a human input never replay the reload');
      assert.equal(effects, 1); assert.equal(readFileSync(join(dir, 'receipt.txt'), 'utf8'), '1');
    };
    session.subscribe(event => {
      if (event.type === 'message_end') {
        const message = event.message;
        const text = textContent('content' in message ? message.content : undefined);
        if (message.role === 'toolResult' && message.toolCallId === 'reload') {
          const state = JSON.parse(readFileSync(join(profile, 'heartbeat.json'), 'utf8'));
          wakeAt = state.wakeLog.at(-1)?.at;
        }
        if (text.includes('This wake is about to end without delivering a change') || text.includes('The self-reload continuation was not observed within its deadline') || message.role === 'custom' && message.customType === 'optchat-reload-resume') {
          events.push({ type: message.role === 'custom' ? message.customType : message.role, text });
          observedContinuation = true; mark('continuation-observed');
        }
      }
      if (event.type === 'agent_settled') {
        mark('agent-settled');
        if (observedContinuation) { mark('continuation-settled-signal'); done(); }
      }
    });
    await session.prompt('Initialize the synthetic session.'); mark('initialized');
    assert.ok(fire, 'heartbeat must have been armed'); fire();
    if (mode !== 'success') await reloadAttempt;
    if (mode === 'partial') {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(shutdown, true, 'failure happens after the old runtime shuts down');
      assert.equal(recoveryTimers.size, 1, 'the old runtime armed a wake recovery deadline');
      assert.equal([...recoveryTimers.values()].filter(timer => timer.active).length, 0,
        'session_shutdown must cancel the old runtime’s wake recovery deadline');
      const before = manager.getBranch().findLast(e => e.type === 'custom' && e.customType === RELOAD_ENTRY);
      assert.ok(before?.type === 'custom'); assert.equal((before.data as { state: string }).state, 'reloading');
      await reopen();
      complete = true;
      return;
    }
    if (mode === 'lost') {
      const active = [...recoveryTimers.values()].filter(timer => timer.active);
      assert.equal(active.length, 1, 'one bounded recovery is armed');
      active[0].active = false; active[0].fire();
    }
    mark('waiting-for-continuation'); await finished; mark('finished-resolved');
    const requested = manager.getBranch().find(e => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolCallId === 'reload');
    assert.ok(requested && requested.type === 'message' && requested.message.role === 'toolResult' && !requested.message.isError, 'self_reload must actually accept the request');
    const ticket = manager.getBranch().findLast(e => e.type === 'custom' && e.customType === RELOAD_ENTRY);
    assert.ok(ticket?.type === 'custom', 'ticket must be recorded in the session');
    if (mode === 'lost') assert.equal((ticket.data as { state: string }).state, 'reloading', 'after a possibly partial reload the old runtime must not rewrite the ticket');
    assert.equal(events.some(e => e.text.includes('This wake is about to end without delivering a change')), false, 'an accepted reload must own the next continuation, not an empty-wake retry');
    assert.equal(reloads, 1, 'neither recovery nor reload is replayed');
    assert.equal(checkedLongContinuation, mode === 'success');
    assert.equal(manager.getBranch().filter(e => e.type === 'custom_message' && e.customType === 'optchat-reload-resume').length, mode === 'success' ? 1 : 0);
    assert.deepEqual(errors, []);
    const saved = JSON.parse(readFileSync(join(profile, 'heartbeat.json'), 'utf8'));
    assert.equal(saved.wakeLog.length, 1);
    assert.equal(saved.wakeLog[0].at, wakeAt, 'the continuation belongs to the original persisted wake');
    assert.equal(saved.wakeLog[0].continuation, mode === 'success' ? 'started' : 'not-verified');
    if (mode === 'lost') { await session.agent.waitForIdle(); mark('agent-idle'); await reopen(); }
    complete = true;
  } finally {
    mark('cleanup-start'); originalClear(hangDump); lag.stop();
    if (session) { await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    removeDir(dir); mark('cleanup-end');
  }
});

test('a mission wake that reloads itself keeps its results, its next task and the check of its report', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-reload-mission-')), previous = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const timer = globalThis.setTimeout, asked: string[] = [], posts: string[] = [], errors: string[] = [];
  let fire: (() => void) | undefined;
  t.mock.method(globalThis, 'setTimeout', ((fn: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay === 60_000 && !fire) { fire = () => fn(...args); return timer(() => {}, 60_000).unref(); }
    return timer(fn, delay, ...args);
  }) as typeof setTimeout);
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)), body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.origin !== 'http://127.0.0.1:38123') throw new Error('external fetch forbidden');
    if (url.pathname === '/v1/slack/send' && body.channel === 'wakes') posts.push(body.text);
    return Response.json(url.pathname === '/v1/slack/inbox' ? { messages: [] } : { parts: 1, ts: '1.1', channel: 'C1' });
  });
  createProfile('fixture'); const profile = profilePath('fixture'), file = missionFile(profile), choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
  writeFileSync(join(profile, 'assistant.json'), JSON.stringify({ version: 1, profileId: 'fixture', endpoint: 'http://127.0.0.1:38123', token: 'synthetic' }));
  writeFileSync(file, 'Goal: Pay for the next invoice\n\n## Tasks\n- [ ] Task A\n- [ ] Task B\n\n## Results\n');
  saveConfig(profile, { ...loadConfig(profile), heartbeatMinutes: 1, heartbeatAlways: true, heartbeatSweep: false, heartbeatWakes: 1, slackEveryAnswer: true, compactor: choice });
  const runtime = await pi.ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', { api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context) {
      const last = context.messages.slice(context.messages.findLastIndex(m => m.role === 'assistant') + 1).map(m => withoutFullChat(textContent(m.content)).split('</chat>').at(-1)!).join('\n');
      let reply = 'Pronto.', reload = false;
      if (!isCompaction(context)) {
        asked.push(last);
        if (last.includes('Native Pi reload completed.')) { writeFileSync(file, `${readFileSync(file, 'utf8').replace('- [ ] Task A', '- [x] Task A')}- 22/12 12:05 task A done\n`); reply = 'Tarefa A feita.'; }
        else if (last.includes('[OptChat claim check]')) reply = 'Ainda não confirmei o merge.';
        else if (last.includes('Next open task') || last.includes('This wake is about to end')) reply = 'PR #123 mesclado e a página está no ar.';
        else reload = last.includes('You have been idle for');
      }
      const content: AssistantMessage['content'] = [reload ? { type: 'toolCall', id: 'reload', name: 'self_reload', arguments: { checkpoint: 'Finish task A.' } } : { type: 'text', text: reply }], stopReason = reload ? 'toolUse' : 'stop';
      const message: AssistantMessage = { role: 'assistant', content, stopReason, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: emptyUsage() };
      const stream = createAssistantMessageEventStream(); queueMicrotask(() => { stream.push({ type: 'done', reason: stopReason, message }); stream.end(); }); return stream;
    } });
  const settingsManager = pi.SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
  const loader = new pi.DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true,
    disabledBuiltinExtensions: ['mcp', 'codemode'], extensionFactories: [optchat] });
  await loader.reload(); const manager = pi.SessionManager.create(dir, join(dir, 'sessions')); manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
  const session = (await pi.createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), settingsManager, resourceLoader: loader, sessionManager: manager, tools: ['self_reload'] })).session;
  await session.bindExtensions({ mode: 'tui', onError: e => errors.push(e.error), uiContext: { ...session.extensionRunner!.getUIContext(), notify: () => {}, setStatus: () => {} },
    commandContextActions: { reload: () => session.reload() } as any });
  t.after(async () => {
    await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    if (previous === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = previous;
    removeDir(dir);
  });
  await session.prompt('Initialize the synthetic session.');
  assert.ok(fire, 'heartbeat must have been armed'); fire();
  const wake = () => readHeartbeat(profile).wakeLog.at(-1);
  for (const end = Date.now() + 20_000; !posts.length && (wake()?.endedAt === undefined || !session.isIdle || Date.now() < wake()!.endedAt! + 500);) {
    if (Date.now() > end) assert.fail(`the wake did not end:\n${asked.map(text => text.slice(-300)).join('\n---\n')}\n${errors.join('\n')}`);
    await new Promise(resolve => timer(resolve, 10));
  }
  assert.ok(asked.some(text => text.includes('goes on in this same wake') && text.includes('Next open task: Task B')), 'the mission goes on after the reload');
  assert.equal(asked.some(text => text.includes('This wake is about to end')), false);
  assert.deepEqual(wake()?.commits, ['result 22/12 12:05 task A done']);
  assert.ok(asked.some(text => /\[OptChat claim check\][^]*#123/.test(text)), 'what goes to #wakes is checked, also after a reload');
  assert.match(posts.join('\n'), /Ainda não confirmei o merge/);
  assert.deepEqual(errors, []);
});
