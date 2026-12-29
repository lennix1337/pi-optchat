import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import * as pi from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { briefView } from '../src/brief-view.ts';
import { Memory } from '../src/memory.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { textContent, viewFromContext } from '../src/transcript.ts';
import { assistantMessage } from './messages.ts';
import { isCompaction, removeDir } from './support.ts';

const NOTICE = '[shell s1] ended: exit 0, the invented export is ready', HIS = '[Slack] and what did the sample shop decide?';
async function chat(t: TestContext, callsTool: (request: number, api: pi.ExtensionAPI) => boolean, carryTurnsK = 64) {
  const dir = mkdtempSync(join(tmpdir(), 'brief-view-runtime-')), previous = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  createProfile('fixture'); const profile = profilePath('fixture'), choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
  saveConfig(profile, { ...loadConfig(profile), compactor: choice, subagent: choice, carryTurnsK });
  const memory = new Memory(profile, async ({ part }) => `merged ${part.l}:${part.i} ${'detail '.repeat(40)}`, () => {});
  for (let i = 0; i < 300; i++) memory.append('user', `invented note ${i} ${'about the sample shop '.repeat(12)}`, '2026-01-02T12:00:00.000Z');
  await memory.settle(undefined, 'tree');
  const full = memory.render(), brief = briefView(memory); await memory.close();
  const requests: AgentMessage[][] = [];
  let api!: pi.ExtensionAPI;
  const runtime = await pi.ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', { api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
    models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 1000 }],
    streamSimple(model, context) {
      const compaction = isCompaction(context);
      if (!compaction) requests.push(structuredClone(context.messages.filter(m => m.role !== 'system')) as AgentMessage[]);
      const n = requests.length, more = !compaction && callsTool(n, api);
      const message = { ...assistantMessage(more ? [{ type: 'toolCall', id: `zoom-${n}`, name: 'zoom', arguments: { id: n, n: 1 } }] : [{ type: 'text', text: 'Feito.' }], more ? 'toolUse' : 'stop'), provider: model.provider, model: model.id };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'done', reason: more ? 'toolUse' : 'stop', message }); stream.end(); });
      return stream;
    } });
  const settingsManager = pi.SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
  const loader = new pi.DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true,
    disabledBuiltinExtensions: ['mcp', 'codemode'], extensionFactories: [optchat, given => { api = given; }] });
  await loader.reload();
  const manager = pi.SessionManager.inMemory(dir); manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
  const session = (await pi.createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), settingsManager, resourceLoader: loader, sessionManager: manager, tools: ['zoom'] })).session;
  await session.bindExtensions({ onError: error => assert.fail(error.error) });
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    if (previous === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = previous;
    removeDir(dir);
  });
  return { full, brief, requests, view: (n: number) => viewFromContext(requests[n]),
    say: (text: string) => session.sendUserMessage(text) };
}
const open = (view: string) => view.slice(0, -'\n</chat>'.length);

test('a notice opens its turn on the brief view, and the full one comes back when he speaks inside it', { timeout: 60_000 }, async t => {
  const c = await chat(t, (n, api) => { if (n === 2) api.sendUserMessage(HIS, { deliverAs: 'steer' }); return n < 5; });
  await c.say(NOTICE);
  assert.ok(c.full.length > 2 * c.brief.length, `${c.full.length} against ${c.brief.length}`);
  assert.deepEqual([0, 1, 2, 3, 4].map(n => c.view(n) === c.brief ? 'brief' : c.view(n) === c.full ? 'full' : 'other'), ['brief', 'brief', 'full', 'full', 'full']);
  const after = c.requests[2], last = after.at(-1)!;
  assert.ok(last.role === 'user' && textContent(last.content) === HIS, 'his words close the request as he wrote them');
  assert.deepEqual(after.slice(1, 5), [...c.requests[1].slice(1), ...after.slice(3, 5)], 'the steps before them stay word for word');
  assert.deepEqual(c.requests[4].slice(0, after.length), after, 'and what was sent stays in place');
});

test('with no turn kept word for word, his own turn gets the full view, also right after an automatic one', { timeout: 60_000 }, async t => {
  const c = await chat(t, () => false, 0);
  await c.say(HIS); await c.say(NOTICE); await c.say(HIS);
  assert.equal(c.view(0), c.full);
  assert.ok(c.view(1)!.startsWith(open(c.brief)), 'the notice after it is brief');
  assert.ok(c.view(2)!.startsWith(open(c.full)), 'and his next turn is full again');
});

const times = (request: AgentMessage[], text: string) => JSON.stringify(request).split(text).length - 1;
test('a turn goes on from the last request word for word, tells each turn once, and he never gets the brief view', { timeout: 60_000 }, async t => {
  const c = await chat(t, n => n === 1 || n === 4);
  await c.say(NOTICE); await c.say(HIS); await c.say('and the second question'); await c.say(NOTICE.replace('s1', 's2'));
  const [notice, , his, second, more, last] = c.requests as [AgentMessage[], AgentMessage[], AgentMessage[], AgentMessage[], AgentMessage[], AgentMessage[]];
  assert.equal(viewFromContext(notice), c.brief);
  assert.ok(viewFromContext(his)!.startsWith(open(c.full)), 'his turn after a brief one starts from the full view');
  assert.equal(times(his, 'the invented export is ready'), 1, 'which tells the turn before it');
  assert.deepEqual(second.slice(0, his.length), his);
  assert.deepEqual(more.slice(0, second.length), second);
  assert.deepEqual(last.slice(0, more.length), more, 'every later request adds at the end');
  assert.deepEqual([HIS, 'and the second question', '[shell s2]'].map(text => times(last, text)), [1, 1, 1]);
});

test('what reaches the memory outside a turn is told once to the next one, also when that one goes on from the last request', { timeout: 60_000 }, async t => {
  const append = t.mock.method(Memory.prototype, 'append');
  const c = await chat(t, (n, api) => { if (n === 2) (append.mock.calls.at(-1)!.this as Memory).append('work', 'the invented worker finished the draft mid-turn'); return n === 2; });
  await c.say(HIS);
  (append.mock.calls.at(-1)!.this as Memory).append('work', 'the invented worker left a quiet note');
  await c.say('and the second question'); await c.say('and the third');
  const [first, second, , third] = c.requests as [AgentMessage[], AgentMessage[], AgentMessage[], AgentMessage[]];
  assert.deepEqual(second.slice(0, first.length), first, 'the second turn went on');
  assert.deepEqual([times(second, 'left a quiet note'), times(third, 'left a quiet note'), times(third, 'finished the draft mid-turn')], [1, 1, 1]);
  assert.equal(third.filter(m => viewFromContext([m])).length, 1, 'one view');
});
