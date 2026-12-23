import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import * as pi from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { Crew } from '../src/crew.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { textContent } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { isCompaction, removeDir, writeAreas } from './support.ts';

type Reply = string | { write: string };
async function opened(t: TestContext, replies: Reply[], managerMode = false) {
  const dir = mkdtempSync(join(tmpdir(), 'question-hold-')), previous = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('external fetch forbidden'); });
  const asked: string[] = [];
  let settled = 0, open = true;
  createProfile('fixture'); const profile = profilePath('fixture'), choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
  saveConfig(profile, { ...loadConfig(profile), compactor: choice, subagent: choice, managerMode });
  writeAreas(profile);
  const runtime = await pi.ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', { api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
    models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context) {
      const reply = isCompaction(context) ? 'Resumo.' : replies[asked.push(textContent(context.messages.findLast(m => m.role === 'user')?.content)) - 1] ?? 'Fim.';
      const done = typeof reply === 'string';
      const message: AssistantMessage = { role: 'assistant', content: done ? [{ type: 'text', text: reply }] : [{ type: 'toolCall', id: `call-${asked.length}`, name: 'write', arguments: { path: reply.write, content: 'x' } }],
        stopReason: done ? 'stop' : 'toolUse', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'done', reason: done ? 'stop' : 'toolUse', message }); stream.end(); });
      return stream;
    } });
  const settingsManager = pi.SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
  const loader = new pi.DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true,
    disabledBuiltinExtensions: ['mcp', 'codemode'], extensionFactories: [optchat] });
  await loader.reload(); const manager = pi.SessionManager.create(dir, join(dir, 'sessions')); manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
  const { session } = await pi.createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), settingsManager, resourceLoader: loader, sessionManager: manager, tools: ['write'] });
  await session.bindExtensions({ mode: 'tui', onError: () => {}, uiContext: { ...session.extensionRunner!.getUIContext(), notify: () => {}, setStatus: () => {} } });
  session.subscribe(event => { if (event.type === 'agent_settled') settled++; });
  const settle = async (calls: number, turns: number, why: string) => {
    while (asked.length < calls || settled < turns) await sleep(20);
    await sleep(300);
    assert.equal(asked.length, calls, why);
  };
  return { dir, profile, asked, session,
    run: async (text: string, calls: number, turns = calls) => { await session.prompt(text); await settle(calls, turns, text); },
    notice: async (text: string, calls: number, turns: number) => { await session.sendCustomMessage({ customType: 'gitwatch', content: text, display: false }, { triggerTurn: true }); await settle(calls, turns, text); },
    close: async () => {
      if (!open) return;
      open = false;
      await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
      if (previous === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = previous;
    } };
}

test('an answer asking for free work goes back once, never twice, and one with no question is not touched', { timeout: 60_000 }, async t => {
  const { asked, run, close, dir } = await opened(t, ['Mesclo a #12?', 'Posso mesclar a #12 agora?', 'Mesclo a #12?', 'A #12 está mesclável.', 'Publico a página nova?']);
  try {
    await run('Como está a #12?', 2);
    assert.match(asked[1]!, /\[OptChat claim check\] Your reply asks permission: "Mesclo a #12\?"/);
    await run('E agora?', 3);
    await run('Certo.', 4);
    await run('[WhatsApp] Como está a página?', 5);
  } finally { await close(); removeDir(dir); }
});

test('a turn the operator opened that changed one area becomes one entry of its history, after its claim check too; a mixed turn and a notice leave none', { timeout: 60_000 }, async t => {
  const tools = { write: 'projetos/pi-optchat/a.txt' }, app = { write: 'projetos/dentai-mono/b.txt' };
  const { run, notice, close, dir, profile } = await opened(t, [tools, 'Mesclo a #12?', 'Troquei o texto.', tools, app, 'Troquei nos dois.', tools, 'Troquei por conta do aviso.', 'Nada mudou.'], true);
  const crew = new Crew(join(profile, 'crew'));
  try {
    await run('Troca o texto do painel', 3, 2);
    await run('Troca nos dois', 6, 3);
    await notice('A CI ficou verde', 8, 4);
    await run('Como está?', 9, 5);
    await close();
    const entries = (area: string) => crew.memory(area).root.map(entry => entry.text.replace(/\S+Z\]/, 'DATE]'));
    assert.deepEqual(entries('harness'), ['[turn DATE] The manager did this itself for the operator: "Troca o texto do painel"\nTroquei o texto.']);
    assert.deepEqual(entries('dentai'), []);
  } finally { await close(); await crew.closeAll(); removeDir(dir); }
});
