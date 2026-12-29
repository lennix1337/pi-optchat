import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import net from 'node:net';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import * as pinnedPi from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { readHeartbeat } from '../src/heartbeat.ts';
import { RUN_CONTEXT } from '../src/run-policy.ts';
import { textContent, withoutFullChat } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { WORKER_DELIVERY_MS, WORKER_WAIT_MS } from '../src/wake-workers.ts';
import { isCompaction, removeDir } from './support.ts';

const pi: typeof pinnedPi = process.env.OPTCHAT_TEST_PI_ENTRY
  ? await import(pathToFileURL(process.env.OPTCHAT_TEST_PI_ENTRY).href) : pinnedPi;


for (const criterion of ['second spawn', 'Slack final', 'Home idle', 'empty retry', 'human input', 'report in his turn', 'notice in his turn', 'failed child', 'lost report', 'end before its own shell'] as const) test(`owned wake worker: no premature ${criterion}`, { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-workers-')), previous = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  let fire: (() => void) | undefined, expireWorker: (() => void) | undefined;
  let now = Date.now();
  if (criterion === 'lost report') t.mock.method(Date, 'now', () => now);
  const releases: (() => void)[] = [];
  const shell = criterion === 'end before its own shell', flag = join(dir, 'done').replaceAll('\\', '/');
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((fn: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay === 60_000 && !fire) { fire = () => fn(...args); const h = timer(() => {}, 60_000); h.unref(); return h; }
    if (criterion === 'lost report' && delay === 30 * 60_000) { expireWorker = () => fn(...args); const h = timer(() => {}, delay); h.unref(); return h; }
    return timer(fn, delay, ...args);
  }) as typeof setTimeout);
  const requests: { path: string; body?: any }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== 'http://127.0.0.1:38123') throw new Error('external fetch forbidden');
    requests.push({ path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json(url.pathname === '/v1/slack/inbox' ? { messages: [] } : { parts: 1, ts: '1.1', channel: 'D1' });
  });
  const connect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (this: net.Socket, ...args: any[]) {
    const target = args[0];
    if (!(typeof target === 'string' && !/^\d+$/.test(target) || target && typeof target === 'object' && typeof target.path === 'string' && target.port === undefined && target.host === undefined)) throw new Error('network socket forbidden');
    return (connect as Function).apply(this, args);
  });
  let session: Awaited<ReturnType<typeof pinnedPi.createAgentSession>>['session'] | undefined;
  let mainCalls = 0, workerStarted = false, released = false, human = false;
  const his = ['human input', 'report in his turn', 'notice in his turn'].includes(criterion), inTurn = his && criterion !== 'human input';
  let waited = false;
  const deployed = new Set<string>();
  const tryDeploy = (id: string) => deployed.size < 2 && !deployed.has(id) && deployed.add(id)
    ? [{ type: 'toolCall' as const, id, name: 'bash', arguments: { command: 'false && npx wrangler deploy' } }] : undefined;
  const errors: string[] = [], observed: string[] = [];
  let settled!: () => void;
  const wakeSettled = new Promise<void>(resolve => { settled = resolve; });
  let finishWake!: () => void;
  const wakeFinished = new Promise<void>(resolve => { finishWake = resolve; });
  try {
    createProfile('fixture'); const profile = profilePath('fixture');
    writeFileSync(join(profile, 'assistant.json'), JSON.stringify({ version: 1, profileId: 'fixture', endpoint: 'http://127.0.0.1:38123', token: 'synthetic' }));
    const choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
    saveConfig(profile, { ...loadConfig(profile), heartbeatMinutes: 1, heartbeatAlways: true, heartbeatSweep: false, heartbeatWakes: 1, compactor: choice, subagent: { ...choice, model: 'child' } });
    const runtime = await pi.ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', { api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
      models: ['fixture', 'child'].map(id => ({ id, name: id, reasoning: false, input: ['text'] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 })),
      streamSimple(model, context) {
        const worker = model.id === 'child';
        const compression = isCompaction(context);
        const step = worker || compression ? -1 : mainCalls++;
        const wait = inTurn && human && step > 1 && deployed.has('human-deploy') && !waited;
        const deploy = human && step > 1 && !wait ? tryDeploy(released ? 'wake-deploy' : 'human-deploy') : undefined;
        if (wait) {
          waited = released = true;
          if (criterion === 'report in his turn') releases.splice(0).forEach(release => release());
          else void session!.sendCustomMessage({ customType: 'commitment-next', content: '[commitment c_1] merged. Planned next step: deploy', display: true }, { deliverAs: 'steer' });
        }
        const content: AssistantMessage['content'] = wait ? [{ type: 'toolCall', id: 'human-wait', name: 'bash', arguments: { command: 'sleep 2' } }] : deploy ?? (step === 1 || step === 3 && !released && !human
          ? [shell ? { type: 'toolCall', id: `spawn-${step === 1 ? 'one' : 'two'}`, name: 'shell_start', arguments: { command: `until [ -f '${flag}' ]; do sleep 0.1; done; echo finished`, notify: 'end' } }
            : { type: 'toolCall', id: step === 1 ? 'spawn-one' : 'spawn-two', name: 'spawn', arguments: { tasks: [{ task: 'SYNTHETIC CHILD TASK' }] } }]
          : [{ type: 'text', text: worker ? 'Child finished.' : step === 0 ? 'Initialized.' : released ? 'Worker report processed.' : 'Worker is running.' }]);
        const stopReason = worker && criterion === 'failed child' ? 'error' : content[0].type === 'toolCall' ? 'toolUse' : 'stop';
        const message: AssistantMessage = { role: 'assistant', content, stopReason, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: emptyUsage() };
        const stream = createAssistantMessageEventStream();
        const finish = () => { if (stopReason === 'error') stream.push({ type: 'error', reason: 'error', error: message }); else stream.push({ type: 'done', reason: stopReason, message }); stream.end(); };
        if (worker && !compression) { workerStarted = true; releases.push(finish); } else queueMicrotask(finish);
        return stream;
      } });
    const settingsManager = pi.SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
    const loader = new pi.DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true,
      disabledBuiltinExtensions: ['mcp', 'codemode'], extensionFactories: [optchat] });
    await loader.reload(); const manager = pi.SessionManager.create(dir, join(dir, 'sessions')); manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await pi.createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), settingsManager, resourceLoader: loader, sessionManager: manager, tools: [shell ? 'shell_start' : 'spawn', ...his ? ['bash'] : []] })).session;
    await session.bindExtensions({ mode: 'tui', onError: e => errors.push(e.error), uiContext: { ...session.extensionRunner!.getUIContext(), notify: () => {}, setStatus: () => {} } });
    session.subscribe(event => {
      if (event.type === 'message_end') {
        const m = event.message, text = textContent('content' in m ? m.content : undefined);
        observed.push(`${m.role}: ${text}`);
      }
      if (event.type === 'agent_settled' && mainCalls >= 3) timer(released ? finishWake : settled, 0);
    });
    await session.prompt('Initialize synthetic session.');
    assert.ok(fire); fire();
    await wakeSettled;
    const wakeReports = () => requests.filter(r => r.path === '/v1/slack/send' && r.body?.channel === 'wakes' && String(r.body.text).startsWith('*Wake*')).length;
    assert.ok(workerStarted || shell, `spawn did not launch worker: ${observed.join('\n')} / ${errors.join('\n')}`);
    const original = manager.getBranch().find(e => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolCallId === 'spawn-one');
    assert.ok(original && original.type === 'message' && original.message.role === 'toolResult' && !original.message.isError, 'the original spawn tool call must succeed');
    if (!shell) assert.match(textContent(original.message.content), /^Started: [a-z0-9-]+\./);
    else {
      assert.equal(existsSync(flag), false);
      assert.equal(observed.some(text => text.includes('This wake is about to end')), false, 'its shell still runs: the wake is working, not idle');
      assert.equal(wakeReports(), 0);
    }
    if (criterion === 'second spawn') assert.equal(manager.getBranch().filter(e => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolCallId === 'spawn-two').length, 0, 'retry must not lead to a second spawn');
    if (criterion === 'Slack final') assert.equal(wakeReports(), 0, 'wake is still in progress, not a final Slack report');
    if (criterion === 'Home idle') assert.notEqual(requests.filter(r => r.path === '/v1/slack/home').at(-1)?.body?.working, false, 'Home must not show idle while this wake is waiting');
    if (criterion === 'empty retry') assert.equal(observed.some(text => text.includes('This wake is about to end without delivering a change')), false, 'owned worker must hold this wake instead of injecting empty retry');
    if (his) {
      human = true;
      await session.prompt('[Slack] Human input during hold.');
      assert.ok(observed.some(text => text.includes('Human input during hold.')));
      assert.equal(wakeReports(), 0);
      if (!inTurn) assert.ok(requests.some(r => r.path === '/v1/slack/send' && r.body?.channel !== 'wakes' && JSON.stringify(r.body).includes('Worker is running.')), 'human receives a reply during the hold');
    }
    released = true;
    if (criterion === 'lost report') {
      assert.ok(expireWorker); now += 30 * 60_000; expireWorker();
    } else if (shell) writeFileSync(flag, ''); else releases.splice(0).forEach(release => release());
    await wakeFinished;
    assert.ok(observed.some(text => text.includes('Worker report processed.')));
    assert.equal(manager.getBranch().filter(e => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolCallId === 'spawn-two').length, 0);
    const told = criterion === 'lost report' ? 1 : 0;
    for (let waited = 0; waited < 5000 && wakeReports() < told; waited += 25) await new Promise(resolve => timer(resolve, 25));
    assert.equal(wakeReports(), told, 'a wake with no effect and nothing to say is not posted');
    assert.equal(requests.filter(r => r.path === '/v1/slack/send' && !r.body?.channel && /Child finished|terminou/.test(String(r.body?.text))).length, 0, 'the end of a wake job stays out of the DM');
    if (his) {
      const answer = (id: string) => { const e = manager.getBranch().find(e => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolCallId === id); return e?.type === 'message' && 'content' in e.message ? textContent(e.message.content) : undefined; };
      assert.doesNotMatch(answer('human-deploy') ?? 'missing Unattended wake', /Unattended wake/, 'he is here: the open wake does not fence his own turn');
      assert.match(answer('wake-deploy') ?? '', /Unattended wake: deploy is blocked/, 'the report of the wake worker is fenced again');
    }
    if (criterion === 'lost report') assert.match(JSON.stringify(requests), /Continuação do worker não verificada/);
  } finally {
    if (shell) writeFileSync(flag, '');
    for (const release of releases) release();
    if (session) { await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (previous === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = previous;
    removeDir(dir);
  }
});

type Reply = string | { shell: string; id: string };
async function shellWake(t: TestContext, say: (last: string) => Reply | Promise<Reply>) {
  const dir = mkdtempSync(join(tmpdir(), 'wake-shells-')), previous = process.env.OPTCHAT_HOME, file = (name: string) => join(dir, name).replaceAll('\\', '/');
  process.env.OPTCHAT_HOME = dir;
  const timer = globalThis.setTimeout, clock = Date.now, flags: string[] = [], posts: string[] = [], inbox: object[] = [], calls: { last: string; model: string; ended: boolean }[] = [], errors: string[] = [];
  let late = 0, fire: (() => void) | undefined, deadline: { run: () => void; delay: number } | undefined;
  t.mock.method(Date, 'now', () => clock() + late);
  t.mock.method(globalThis, 'setTimeout', ((fn: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (String(fn).includes('wakeWorkers.expire')) { deadline = { run: () => fn(...args), delay: delay ?? 0 }; return timer(() => {}, 60_000).unref(); }
    if (delay === 60_000 && !fire) { fire = () => fn(...args); return timer(() => {}, 60_000).unref(); }
    return timer(fn, delay, ...args);
  }) as typeof setTimeout);
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)), body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.origin !== 'http://127.0.0.1:38123') throw new Error('external fetch forbidden');
    if (url.pathname === '/v1/slack/send' && body.channel === 'wakes') posts.push(body.text);
    return Response.json(url.pathname === '/v1/slack/inbox' ? { messages: inbox.splice(0) } : { parts: 1, ts: '1.1', channel: 'D1' });
  });
  const until = async (ready: () => boolean, what: string) => {
    for (const end = clock() + 20_000; !ready();) { if (clock() > end) assert.fail(`timed out: ${what}\n${calls.map(call => call.last.slice(-200)).join('\n---\n')}\n${errors.join('\n')}`); await new Promise(resolve => timer(resolve, 10)); }
  };
  createProfile('fixture'); const profile = profilePath('fixture'), choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
  writeFileSync(join(profile, 'assistant.json'), JSON.stringify({ version: 1, profileId: 'fixture', endpoint: 'http://127.0.0.1:38123', token: 'synthetic' }));
  saveConfig(profile, { ...loadConfig(profile), heartbeatMinutes: 1, heartbeatAlways: true, heartbeatSweep: false, heartbeatWakes: 1, compactor: choice, subagent: choice, wakeModel: { ...choice, model: 'wake' } });
  const runtime = await pi.ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  const wake = () => readHeartbeat(profile).wakeLog.at(-1);
  runtime.registerProvider('fixture', { api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
    models: ['fixture', 'wake'].map(id => ({ id, name: id, reasoning: false, input: ['text'] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream(), base = { role: 'assistant' as const, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: emptyUsage() };
      options?.signal?.addEventListener('abort', () => { stream.push({ type: 'error', reason: 'aborted', error: { ...base, content: [], stopReason: 'aborted' } }); stream.end(); }, { once: true });
      const last = context.messages.slice(context.messages.findLastIndex(m => m.role === 'assistant') + 1).map(m => withoutFullChat(textContent(m.content)).split('</chat>').at(-1)!.trim()).join('\n');
      if (!isCompaction(context)) calls.push({ last, model: model.id, ended: wake()?.endedAt !== undefined });
      void Promise.resolve(isCompaction(context) ? 'ok' : say(last)).then(reply => {
        const content: AssistantMessage['content'] = [typeof reply === 'string' ? { type: 'text', text: reply } : { type: 'toolCall', id: reply.id, name: 'shell_start', arguments: { command: reply.shell } }];
        const stopReason = typeof reply === 'string' ? 'stop' : 'toolUse';
        stream.push({ type: 'done', reason: stopReason, message: { ...base, content, stopReason } }); stream.end();
      });
      return stream;
    } });
  const settingsManager = pi.SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
  const loader = new pi.DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true,
    disabledBuiltinExtensions: ['mcp', 'codemode'], extensionFactories: [optchat] });
  await loader.reload(); const manager = pi.SessionManager.create(dir, join(dir, 'sessions')); manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
  const session = (await pi.createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), settingsManager, resourceLoader: loader, sessionManager: manager, tools: ['shell_start'] })).session;
  await session.bindExtensions({ mode: 'tui', onError: e => errors.push(e.error), uiContext: { ...session.extensionRunner!.getUIContext(), notify: () => {}, setStatus: () => {} } });
  t.after(async () => {
    for (const name of flags) writeFileSync(name, '');
    await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    if (previous === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = previous;
    removeDir(dir);
  });
  await session.prompt('Initialize synthetic session.');
  return { session, calls, posts, inbox, until, wake, deadline: () => deadline?.delay,
    start: () => { assert.ok(fire, 'the heartbeat is armed'); fire(); },
    overdue: (ms: number) => { assert.ok(deadline, 'the wake waits with a deadline'); late += ms; deadline.run(); },
    held: () => session.isIdle && wake()?.outcome === 'running' && deadline !== undefined,
    untilEnd: (name: string) => { flags.push(file(name)); return `until [ -f '${file(name)}' ]; do sleep 0.1; done; echo ${name} finished`; },
    end: (name: string) => writeFileSync(file(name), '') };
}
const isWake = (last: string) => last.includes('You have been idle for'), isNudge = (last: string) => last.includes('This wake is about to end');

test('a wake that started a server ends with its own report instead of waiting for it', { timeout: 60_000 }, async t => {
  const w = await shellWake(t, last => isWake(last) ? { id: 'server', shell: 'tail -f /dev/null' } : isNudge(last) ? 'Nada mais.' : 'Página conferida.');
  w.start();
  await w.until(() => w.wake()?.outcome === 'done' && w.session.isIdle, 'the wake settles while the server runs');
  assert.equal(w.deadline(), undefined);
});

test('a shell that outlives the wait closes the wake as usual, and its end arrives later as a notice', { timeout: 60_000 }, async t => {
  let command = '';
  const w = await shellWake(t, last => isWake(last) ? { id: 'render', shell: command } : isNudge(last) ? 'Nada mais.' : 'Renderizando.');
  command = w.untilEnd('render'); w.start();
  await w.until(w.held, 'the wake waits for the render');
  w.overdue(WORKER_WAIT_MS);
  await w.until(() => w.wake()?.outcome === 'done' && w.session.isIdle, 'the wake settles without the render');
  assert.ok(w.calls.some(call => isNudge(call.last)), 'it goes on to its next work first');
  assert.equal(w.calls.some(call => call.last.includes('Worker continuation not verified')), false);
  assert.equal(w.wake()?.tools, 1, 'a held turn is counted once');
  assert.doesNotMatch(w.wake()?.reply ?? '', /não verificada/); assert.doesNotMatch(w.posts.join('\n'), /não verificada/);
  w.end('render');
  await w.until(() => w.calls.some(call => call.last.includes('render finished')) && w.session.isIdle, 'the end is delivered');
});

for (const via of ['terminal', 'Slack'] as const) test(`the operator speaking on ${via} ends a wake that only waits for a shell, before his own turn`, { timeout: 60_000 }, async t => {
  let command = '', build = '';
  const w = await shellWake(t, last => isWake(last) ? { id: 'suite', shell: command } : last.includes('Cadê a página?') ? { id: 'build', shell: build } : 'Testes rodando.');
  const context = () => (w.session.sessionManager.getEntries().findLast(e => e.type === 'custom' && e.customType === RUN_CONTEXT) as { data?: { sourceRef?: string } } | undefined)?.data?.sourceRef ?? '';
  command = w.untilEnd('suite'); build = w.untilEnd('build'); w.start();
  await w.until(w.held, 'the wake waits for the suite');
  if (via === 'terminal') await w.session.prompt('Cadê a página?'); else w.inbox.push({ seq: 1, ts: '1.0', thread: null, channel: 'D0TEST', text: 'Cadê a página?' });
  await w.until(() => w.calls.some(call => call.last.includes('Cadê a página?')) && w.session.isIdle, 'he is answered');
  const his = w.calls.find(call => call.last.includes('Cadê a página?'))!;
  assert.equal(his.ended, true, 'his turn is not a turn of the wake: the unattended fence is off');
  assert.equal(his.model, 'fixture', 'and runs on the main model');
  assert.doesNotMatch(his.last, /continue the current work/, 'no work goes on behind his message');
  assert.equal(w.wake()?.reply, 'Testes rodando.');
  w.end('build');
  await w.until(() => w.calls.some(call => call.last.includes('build finished')) && w.session.isIdle, 'the end of his own shell is delivered');
  assert.match(context(), via === 'terminal' ? /^terminal$/ : /^slack:/, 'what he asked for goes on as his');
  w.end('suite');
  await w.until(() => w.calls.some(call => call.last.includes('suite finished')) && w.session.isIdle, 'the end is delivered');
  assert.equal(context(), 'wake', 'the work of the wake goes on behind its fence');
});

test('Esc ends a wake even while a shell it started runs', { timeout: 60_000 }, async t => {
  let command = '', thinking = false;
  const w = await shellWake(t, last => isWake(last) ? { id: 'suite', shell: command } : last.includes('started. Inspect') ? new Promise<Reply>(() => { thinking = true; }) : 'Pronto.');
  command = w.untilEnd('suite'); w.start();
  await w.until(() => thinking, 'the wake goes on after the shell started');
  await w.session.abort();
  await w.until(() => w.wake()?.endedAt !== undefined, 'the wake ends');
  assert.equal(w.wake()?.outcome, 'interrupted');
});

test('a shell that ends during a long step of the resumed wake is not taken for a lost report', { timeout: 60_000 }, async t => {
  let release!: () => void, busy = false, started = 0, suite = '', build = '';
  const step = new Promise<void>(resolve => { release = resolve; });
  const w = await shellWake(t, async last => {
    if (isWake(last)) return { id: 'suite', shell: suite };
    if (last.includes('started. Inspect')) return ++started === 1 ? { id: 'build', shell: build } : 'Rodando.';
    if (last.includes('Last output:\nsuite finished')) { busy = true; await step; return 'Testes ok.'; }
    return last.includes('Last output:\nbuild finished') ? 'Build ok.' : isNudge(last) ? 'Nada mais.' : 'Rodando.';
  });
  suite = w.untilEnd('suite'); build = w.untilEnd('build'); w.start();
  await w.until(w.held, 'the wake waits for both');
  w.end('suite'); await w.until(() => busy, 'the suite resumes the wake');
  w.end('build'); await w.until(() => (w.deadline() ?? Infinity) <= WORKER_DELIVERY_MS, 'the build report is queued behind the step');
  w.overdue(WORKER_DELIVERY_MS); release();
  await w.until(() => w.wake()?.outcome === 'done' && w.session.isIdle, 'the wake settles');
  assert.ok(w.calls.some(call => call.last.includes('Last output:\nbuild finished')), 'the report reached the model after the step');
  assert.equal(w.calls.some(call => call.last.includes('Worker continuation not verified')), false);
  assert.doesNotMatch(w.wake()?.reply ?? '', /não verificada/);
});
