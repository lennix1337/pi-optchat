import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { readSlackCursor } from '../src/slack-cursor.ts';
import { SLACK_EVENT_TYPE, textContent } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { heldInbox, isCompaction, removeDir } from './support.ts';

const agentDir = process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'optchat-slack-passive-agent-'));
after(() => removeDir(agentDir));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error(`Timed out: ${what}`); await sleep(20); }
}

test('enabled passive Slack lifecycle event arriving while idle starts zero turns, leaves App Home idle, and is readable on the next interactive turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-slack-passive-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const mainRequests: Context[] = [];
  let homes = 0, lastHomeAt = 0;
  const inbox: Record<string, unknown>[] = [];
  const token = 'a'.repeat(64);
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/v1/slack/inbox') {
        const after = Number(url.searchParams.get('after') ?? '0');
        const gone = new AbortController();
        res.on('close', () => gone.abort());
        try { await heldInbox(() => inbox.some(m => Number(m.seq) > after), gone.signal); } catch { return; }
        const messages = inbox.filter(m => Number(m.seq) > after);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ messages }));
        return;
      }
      if (url.pathname === '/v1/slack/home') {
        homes++; lastHomeAt = performance.now();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };

  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const profileDir = profilePath('fixture');
    const config = loadConfig(profileDir);
    saveConfig(profileDir, {
      ...config,
      compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' },
      slack: { events: { reactions: true } },
    });
    writeFileSync(join(profileDir, 'assistant.json'), JSON.stringify({ version: 1, profileId: 'fixture', endpoint: `http://127.0.0.1:${port}`, token }));

    const runtime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'), modelsPath: null,
      modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false,
    });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
      streamSimple(model, context) {
        const compression = isCompaction(context);
        if (!compression) mainRequests.push(structuredClone(context));
        const reply: AssistantMessage = {
          role: 'assistant',
          content: [{ type: 'text', text: compression ? 'Summary.' : 'Done.' }],
          timestamp: Date.now(), stopReason: 'stop', api: model.api, provider: model.provider, model: model.id, usage: emptyUsage(),
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'done', reason: 'stop', message: reply });
        stream.end();
        return stream;
      },
    });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({
      cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat],
    });
    await loader.reload();
    const manager = SessionManager.create(dir, join(dir, 'sessions'));
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({
      modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'),
      resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom', 'date'],
    })).session;
    await session.bindExtensions({});

    await session.prompt('First turn.');
    await session.agent.waitForIdle();
    const turnsAfterFirst = mainRequests.length;
    await until(() => homes > 0 && performance.now() - lastHomeAt > 1_000, 'App Home settles after the first turn');
    const homesBefore = homes;
    assert.equal(session.isStreaming, false);

    inbox.push({
      seq: 1, ts: '1793000001.000300', thread: null, channel: 'C0DENTAI', channelName: 'dentai', text: '',
      lifecycleEvent: { kind: 'reaction_added', emoji: 'thumbsup', targetTs: '1793000000.000100', user: 'U0OWNER', itemUser: 'U0BOT' },
    });

    await until(() => readSlackCursor(profileDir) === 1, 'SlackBridge to consume passive reaction_added event');
    await sleep(300);
    assert.equal(mainRequests.length, turnsAfterFirst, 'passive Slack notice starts zero turns on the primary model');
    assert.equal(session.isStreaming, false);
    assert.equal(homes, homesBefore, 'passive Slack notice does not refresh App Home');

    const branchNotices = manager.getBranch().filter(e => e.type === 'custom_message' && e.customType === SLACK_EVENT_TYPE);
    assert.equal(branchNotices.length, 1, 'passive Slack notice is recorded in the session branch');

    await session.prompt('Second turn.');
    await session.agent.waitForIdle();
    assert.equal(mainRequests.length, turnsAfterFirst + 1);
    const nextTurnTexts = mainRequests[turnsAfterFirst]!.messages.map(m => textContent(m.content));
    assert.ok(nextTurnTexts.some(text => text.includes('reaction_added in #dentai')), 'passive Slack notice is available in context on the next interactive turn');

    const mainDir = join(profileDir, 'main');
    const logged = readdirSync(mainDir).flatMap(file => readFileSync(join(mainDir, file), 'utf8').trim().split('\n')).map(line => JSON.parse(line) as { kind: string; text: string });
    assert.ok(logged.some(e => e.kind === 'work' && e.text.includes('reaction_added in #dentai')), 'passive Slack notice is logged in memory as work, not as user speech');
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});
