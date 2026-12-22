import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import * as pi from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { readHeartbeat } from '../src/heartbeat.ts';
import { missionFile } from '../src/mission.ts';
import { readPredictions, recordPrediction } from '../src/predictions.ts';
import { createProfile, loadConfig, profilePath, saveConfig, type ProfileConfig } from '../src/profiles.ts';
import { QUOTA_FILE } from '../src/quota-health.ts';
import { textContent } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { isCompaction, removeDir } from './support.ts';

const DAY = 24 * 60 * 60_000;

interface Setup { mission: (dir: string) => string; config?: (dir: string) => Partial<ProfileConfig>; prepare?: (profile: string, dir: string) => void; said?: (turn: number, file: string) => void }
async function missionWake(t: TestContext, { mission, config, prepare, said }: Setup) {
  const dir = mkdtempSync(join(tmpdir(), 'mission-runtime-')), previous = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const timer = globalThis.setTimeout, clock = Date.now, asked: string[] = [], systems: string[] = [], checks: string[] = [];
  let fire: (() => void) | undefined, late = 0;
  t.mock.method(Date, 'now', () => clock() + late);
  t.mock.method(globalThis, 'setTimeout', ((fn: (...args: any[]) => void, delay?: number, ...args: any[]) => {
    if (delay === 10 * 60_000 && !fire) { fire = () => fn(...args); return timer(() => {}, 60_000).unref(); }
    return timer(fn, delay, ...args);
  }) as typeof setTimeout);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('external fetch forbidden'); });
  createProfile('fixture'); const profile = profilePath('fixture'), file = missionFile(profile);
  writeFileSync(file, mission(dir));
  const choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
  saveConfig(profile, { ...loadConfig(profile), heartbeatMinutes: 30, heartbeatAlways: true, heartbeatSweep: false, heartbeatWakes: 1, compactor: choice, subagent: choice, ...config?.(dir) });
  prepare?.(profile, dir);
  const runtime = await pi.ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', { api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
    models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context) {
      const all = JSON.stringify(context), check = all.includes('You are the heartbeat of an autonomous coding assistant');
      if (check) checks.push(textContent(context.messages.at(-1)?.content));
      else if (!isCompaction(context)) { asked.push(textContent(context.messages.findLast(m => m.role === 'user')?.content)); systems.push(all); said?.(asked.length, file); }
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: check ? 'WAKE: resume the export that died on quota' : 'Sigo na missão.' }], stopReason: 'stop', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    } });
  const settingsManager = pi.SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
  const loader = new pi.DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true,
    disabledBuiltinExtensions: ['mcp', 'codemode'], extensionFactories: [optchat] });
  await loader.reload(); const manager = pi.SessionManager.create(dir, join(dir, 'sessions')); manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
  const session = (await pi.createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), settingsManager, resourceLoader: loader, sessionManager: manager, tools: [] })).session;
  await session.bindExtensions({ mode: 'tui', onError: () => {}, uiContext: { ...session.extensionRunner!.getUIContext(), notify: () => {}, setStatus: () => {} } });
  t.after(async () => {
    await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    if (previous === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = previous;
    removeDir(dir);
  });
  await session.prompt('Initialize synthetic session.');
  const wake = () => readHeartbeat(profile).wakeLog.at(-1);
  return { asked, systems, checks, profile, wake, later: (ms: number) => { late += ms; },
    run: async () => {
      assert.ok(fire, 'an open task shortens the 30-minute interval to 10'); fire();
      for (const end = clock() + 20_000; wake()?.endedAt === undefined || !session.isIdle;) {
        if (clock() > end) assert.fail(`the wake did not end:\n${asked.map(text => text.slice(-300)).join('\n---\n')}`);
        await new Promise(resolve => timer(resolve, 10));
      }
    } };
}
const TASKS = 'Goal: Pay for the next invoice\n\n## Tasks\n- [ ] Shorten the checkout\n- [ ] Write the second ad\n\n## Results\n';
const deliver = (file: string) => writeFileSync(file, `${readFileSync(file, 'utf8').replace('- [ ] Shorten', '- [x] Shorten')}- 22/12 12:05 checkout live with 2 fields\n`);

test('a project signal wakes the agent on the mission, and a result with no commit sends it to the next task', { timeout: 60_000 }, async t => {
  const w = await missionWake(t, {
    mission: dir => { writeFileSync(join(dir, 'numbers.txt'), '0 sales, 13 carts\n'); return TASKS.replace('\n\n', `\nNumbers: \`cat '${join(dir, 'numbers.txt').replaceAll('\\', '/')}'\`\n\n`); },
    config: () => ({ wakeTriage: { buildMinutes: 30 } }),
    prepare: profile => writeFileSync(join(profile, 'heartbeat.json'), JSON.stringify({ wakes: [], checks: [], wakeLog: [], escalations: [{ project: 'global', line: 'synthetic signal' }], projectDigests: { 'global:stop': 'old' } })),
    said: (turn, file) => { if (turn === 2) deliver(file); } });
  await w.run();
  assert.match(w.asked[1]!, /This wake works on his mission[^]*Pay for the next invoice[^]*0 sales, 13 carts[^]*Shorten the checkout/);
  assert.match(w.asked[2]!, /goes on in this same wake[^]*Next open task: Write the second ad/);
  assert.match(w.systems[0]!, /Your mission, which every automatic turn works on: Pay for the next invoice/);
  assert.deepEqual(w.wake()?.commits, ['result 22/12 12:05 checkout live with 2 fields']);
});

test('a result written after midnight of the last day still counts for the wake that began before it', { timeout: 60_000 }, async t => {
  const today = new Date(Date.now() - 3 * 60 * 60_000).toISOString().slice(0, 10);
  const w = await missionWake(t, { mission: () => TASKS.replace('\n\n', `\nUntil: ${today}\n\n`),
    said: (turn, file) => { if (turn === 2) { deliver(file); w.later(DAY); } } });
  await w.run();
  assert.match(w.asked[2]!, /goes on in this same wake/);
  assert.deepEqual(w.wake()?.commits, ['result 22/12 12:05 checkout live with 2 fields']);
});

test('the cheap check knows the next mission task, and what it asked for reaches the wake', { timeout: 60_000 }, async t => {
  const w = await missionWake(t, { mission: () => TASKS, config: () => ({ heartbeatAlways: false }) });
  await w.run();
  assert.match(w.checks[0]!, /work queue candidate[^\n]*: Shorten the checkout/);
  assert.match(w.asked[1]!, /This wake works on his mission[^]*suggests: resume the export that died on quota/);
});

test('a mission wake leaves the nightly prediction for an ordinary wake, since its prompt never asks to build it', { timeout: 60_000 }, async t => {
  const w = await missionWake(t, { mission: () => TASKS,
    config: dir => ({ heartbeatPace: false, wakeTriage: { buildMinutes: 1 }, shadowRepos: [join(dir, 'sample-app')], workerModels: { code: [{ provider: 'fixture', model: 'fixture', thinking: 'off' }] } }),
    prepare: (profile, dir) => {
      mkdirSync(join(dir, 'sample-app', '.git'), { recursive: true });
      recordPrediction(profile, { day: new Date().toLocaleDateString('sv-SE'), text: 'Fix the retry in sample-app', status: 'predicted' });
      writeFileSync(QUOTA_FILE, JSON.stringify({ usageByProvider: { fixture: { fetchedAt: Date.now(), primary: { usedPercent: 20, resetAt: Date.now() + DAY } } } }));
      t.after(() => rmSync(QUOTA_FILE, { force: true }));
    } });
  w.later(2 * 60_000);
  await w.run();
  assert.equal(w.wake()?.trigger, 'build');
  assert.deepEqual(readPredictions(w.profile).map(row => row.status), ['predicted']);
});
