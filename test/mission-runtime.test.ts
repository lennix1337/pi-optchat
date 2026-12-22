import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import * as pi from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { missionFile } from '../src/mission.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { textContent } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { isCompaction, removeDir } from './support.ts';

test('a project signal wakes the agent on the mission, and a result with no commit sends it to the next task', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mission-runtime-')), previous = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  let fire: (() => void) | undefined;
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((fn: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay === 10 * 60_000 && !fire) { fire = () => fn(...args); const h = timer(() => {}, 60_000); h.unref(); return h; }
    return timer(fn, delay, ...args);
  }) as typeof setTimeout);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('external fetch forbidden'); });
  let session: Awaited<ReturnType<typeof pi.createAgentSession>>['session'] | undefined;
  const asked: string[] = [], systems: string[] = [];
  let done!: () => void;
  const finished = new Promise<void>(resolve => { done = resolve; });
  try {
    createProfile('fixture'); const profile = profilePath('fixture'), file = missionFile(profile);
    writeFileSync(join(dir, 'numbers.txt'), '0 sales, 13 carts\n');
    writeFileSync(file, `Goal: Pay for the next invoice\nNumbers: \`cat '${join(dir, 'numbers.txt').replaceAll('\\', '/')}'\`\n\n## Tasks\n- [ ] Shorten the checkout\n- [ ] Write the second ad\n\n## Results\n`);
    const choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
    saveConfig(profile, { ...loadConfig(profile), heartbeatMinutes: 30, heartbeatAlways: true, heartbeatSweep: false, heartbeatWakes: 1, wakeTriage: { buildMinutes: 30 }, compactor: choice, subagent: choice });
    writeFileSync(join(profile, 'heartbeat.json'), JSON.stringify({ wakes: [], checks: [], wakeLog: [], escalations: [{ project: 'global', line: 'synthetic signal' }], projectDigests: { 'global:stop': 'old' } }));
    const runtime = await pi.ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', { api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
      models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
      streamSimple(model, context) {
        if (!isCompaction(context)) {
          const last = context.messages.findLast(m => m.role === 'user');
          asked.push(textContent(last?.content)); systems.push(JSON.stringify(context));
          if (asked.length === 2) writeFileSync(file, `${readFileSync(file, 'utf8').replace('- [ ] Shorten', '- [x] Shorten')}- 22/12 12:05 checkout live with 2 fields\n`);
        }
        const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Sigo na missão.' }], stopReason: 'stop', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: emptyUsage() };
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
        return stream;
      } });
    const settingsManager = pi.SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
    const loader = new pi.DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true,
      disabledBuiltinExtensions: ['mcp', 'codemode'], extensionFactories: [optchat] });
    await loader.reload(); const manager = pi.SessionManager.create(dir, join(dir, 'sessions')); manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await pi.createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), settingsManager, resourceLoader: loader, sessionManager: manager, tools: [] })).session;
    await session.bindExtensions({ mode: 'tui', onError: () => {}, uiContext: { ...session.extensionRunner!.getUIContext(), notify: () => {}, setStatus: () => {} } });
    session.subscribe(event => { if (event.type === 'agent_settled' && asked.length >= 3) timer(done, 0); });
    await session.prompt('Initialize synthetic session.');
    assert.ok(fire, 'an open task shortens the 30-minute interval to 10'); fire();
    await finished;
    assert.match(asked[1]!, /This wake works on his mission[^]*Pay for the next invoice[^]*0 sales, 13 carts[^]*Shorten the checkout/);
    assert.match(asked[2]!, /goes on in this same wake[^]*Next open task: Write the second ad/);
    assert.match(systems[0]!, /Your mission, which every automatic turn works on: Pay for the next invoice/);
    const wake = JSON.parse(readFileSync(join(profile, 'heartbeat.json'), 'utf8')).wakeLog.at(-1);
    assert.deepEqual(wake.commits, ['result 22/12 12:05 checkout live with 2 fields']);
  } finally {
    if (session) { await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (previous === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = previous;
    removeDir(dir);
  }
});
