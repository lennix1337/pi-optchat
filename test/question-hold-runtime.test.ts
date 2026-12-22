import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import * as pi from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { textContent } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { isCompaction, removeDir } from './support.ts';

test('an answer asking for free work goes back once, never twice, and one with no question is not touched', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'question-hold-')), previous = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('external fetch forbidden'); });
  let session: Awaited<ReturnType<typeof pi.createAgentSession>>['session'] | undefined, settled = 0;
  const asked: string[] = [], replies = ['Mesclo a #12?', 'Posso mesclar a #12 agora?', 'Mesclo a #12?', 'A #12 está mesclável.', 'Publico a página nova?'];
  try {
    createProfile('fixture'); const profile = profilePath('fixture'), choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
    saveConfig(profile, { ...loadConfig(profile), compactor: choice, subagent: choice });
    const runtime = await pi.ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', { api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
      models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
      streamSimple(model, context) {
        const text = isCompaction(context) ? 'Resumo.' : replies[asked.push(textContent(context.messages.findLast(m => m.role === 'user')?.content)) - 1] ?? 'Fim.';
        const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: emptyUsage() };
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
    session.subscribe(event => { if (event.type === 'agent_settled') settled++; });
    const run = async (text: string, calls: number) => {
      await session!.prompt(text);
      while (asked.length < calls || settled < calls) await sleep(20);
      await sleep(300);
      assert.equal(asked.length, calls, text);
    };
    await run('Como está a #12?', 2);
    assert.match(asked[1]!, /\[OptChat claim check\] Your reply asks permission: "Mesclo a #12\?"/);
    await run('E agora?', 3);
    await run('Certo.', 4);
    await run('[WhatsApp] Como está a página?', 5);
  } finally {
    if (session) { await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (previous === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = previous;
    removeDir(dir);
  }
});
