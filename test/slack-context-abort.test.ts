import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Type } from 'typebox';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { estimatedContextTokens, inputTokenBudget } from '../src/run-context.ts';
import { SELF_RESTART_DIR } from '../src/slack-bridge.ts';
import { textContent } from '../src/transcript.ts';
import { assistantMessage } from './messages.ts';
import { tempDir } from './support.ts';

const endpoint = 'http://127.0.0.1:38123';
const original = 'Original de teste. '.repeat(1_000);
const privateError = 'PRIVATE_COMPACTOR_ERROR';
const window = 10_000, output = 1_000;

function overflowTool(pi: ExtensionAPI) {
  pi.registerTool({ name: 'large_result', label: 'Large result', description: 'Return a large uncompressed fixture.', parameters: Type.Object({}),
    async execute() { return { content: [{ type: 'text', text: original }], details: undefined }; } });
}

async function until(check: () => boolean, label: string | (() => string)) {
  const deadline = Date.now() + 12_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, typeof label === 'function' ? label() : label);
    await delay(10);
  }
}

test('Slack gets one scoped notice when over-budget context cannot refresh without summaries', { timeout: 45_000 }, async t => {
  const { dir, close } = tempDir('slack-context-abort-');
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  t.after(async () => {
    if (session) { await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    close();
  });
  createProfile('fixture');
  const profile = profilePath('fixture');
  writeFileSync(join(profile, 'assistant.json'), JSON.stringify({ version: 1, profileId: 'fixture', endpoint, token: 'synthetic' }));
  saveConfig(profile, { ...loadConfig(profile), refreshAt: 0, previousExchange: false, recoverableOutput: false,
    compactor: { provider: 'fixture', model: 'compact', thinking: 'off' } });
  const inbox: { seq: number; channel: string; channelName: string; ts: string; thread: string; text: string }[] = [];
  const queue = (seq: number, text: string) => inbox.push({ seq, channel: 'CH123', channelName: 'harness', ts: `${seq}.2`, thread: `${seq}.1`, text });
  const sends: { text: string; channel: string; threadTs: string; choices?: string[] }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.origin, endpoint, 'the fake Slack transport forbids external requests');
    if (url.pathname === '/v1/slack/inbox') return Response.json({ messages: inbox.splice(0) });
    if (url.pathname === '/v1/slack/send') sends.push(JSON.parse(String(init?.body)));
    return Response.json({ parts: 1, ts: '9.1', channel: 'CH123', text: 'Assunto de teste' });
  });
  const requests: { input: string; tokens: number }[] = [];
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
    models: [{ id: 'main', contextWindow: window }, { id: 'compact', contextWindow: 1_000_000 }].map(model => ({ ...model, name: model.id, reasoning: false,
      input: ['text'] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: output })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const compact = model.id === 'compact';
      const user = context.messages.findLast(message => message.role === 'user');
      const input = (user ? textContent(user.content) : '').split('[Slack #harness] ').at(-1) ?? '';
      if (!compact) requests.push({ input, tokens: estimatedContextTokens(context.messages) });
      const needsTool = !compact && input.includes('Estourar orçamento') && context.messages.filter(message => message.role === 'toolResult').length < 2;
      const cancel = !compact && input.startsWith('Cancelar manualmente');
      const restart = !compact && input.startsWith('Reiniciar sessão');
      const message = assistantMessage(needsTool ? [{ type: 'toolCall', id: `large-${requests.length}`, name: 'large_result', arguments: {} }]
        : compact || cancel || restart ? [] : [{ type: 'text', text: 'Resposta normal.' }], needsTool ? 'toolUse' : compact ? 'error' : cancel || restart ? 'aborted' : 'stop');
      message.provider = model.provider; message.model = model.id;
      if (compact || cancel || restart) {
        message.errorMessage = compact ? privateError : 'This operation was aborted';
        const fail = () => { stream.push({ type: 'error', reason: compact ? 'error' : 'aborted', error: message }); stream.end(); };
        if (cancel) options?.signal?.addEventListener('abort', fail, { once: true });
        else queueMicrotask(fail);
      } else queueMicrotask(() => { stream.push({ type: 'done', reason: needsTool ? 'toolUse' : 'stop', message }); stream.end(); });
      return stream;
    },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off' });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat, overflowTool] });
  await loader.reload();
  const manager = SessionManager.inMemory(dir);
  manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
  session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'main'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['large_result'] })).session;
  const errors: string[] = [];
  queue(1, 'Estourar orçamento');
  await session.bindExtensions({ onError: event => errors.push(event.error) });
  await until(() => sends.length >= 1, 'overflow did not answer');
  assert.equal(requests.length, 2, 'the first result fits; with the second, the first one has to leave and its summary is missing');
  assert.match(readFileSync(join(profile, 'context-faults.jsonl'), 'utf8'), /cannot refresh this run while summaries are missing/);
  const originals = join(profile, 'main');
  assert.ok(readdirSync(originals).some(file => readFileSync(join(originals, file), 'utf8').includes(JSON.stringify(`large_result: ${original}`))),
    'OptChat keeps the whole original tool result in memory');

  queue(2, 'Cancelar manualmente');
  await until(() => requests.some(request => request.input.startsWith('Cancelar manualmente')), 'manual request did not reach the model');
  await session.abort();
  await until(() => sends.length >= 2, 'manual cancel did not answer');

  const restartDir = join(process.env.PI_CODING_AGENT_DIR!, SELF_RESTART_DIR);
  mkdirSync(restartDir, { recursive: true });
  writeFileSync(join(restartDir, String(process.pid)), '');
  queue(3, 'Reiniciar sessão');
  await until(() => sends.length >= 3, 'restart fixture did not answer');
  queue(4, 'Próxima consulta');
  await until(() => sends.length >= 4, () => `next prompt did not answer (${requests.length} model requests): ${errors.join('; ')}`);
  await session.waitForIdle();
  assert.ok(requests.every(request => request.tokens <= inputTokenBudget(window, output)), 'no oversized context reaches the model');
  assert.deepEqual(sends.map(({ channel, threadTs }) => [channel, threadTs]), ['1.1', '2.1', '3.1', '4.1'].map(thread => ['harness', thread]));
  assert.doesNotMatch(JSON.stringify(sends), new RegExp(privateError));
  assert.match(sends[1]!.text, /parou sem resposta .*This operation was aborted/);
  assert.match(sends[2]!.text, /Reiniciando o Pi/);
  assert.equal(sends[3]!.text, 'Resposta normal.');
  assert.deepEqual(errors, []);
  assert.equal(sends[0]!.text, '⚠️ O contexto passou do limite e faltam resumos. Os originais foram mantidos.');
  assert.deepEqual(sends[0]!.choices, ['Compactar', 'Status']);

  const requestsBeforeCompact = requests.length;
  queue(5, 'Sobre "⚠️ O contexto passou do limite e faltam resumos. Os originais foram mantidos.": Compactar');
  await until(() => sends.length >= 5, 'compactar button tap did not answer');
  assert.equal(requests.length, requestsBeforeCompact, 'tapping Compactar must not invoke a model turn');
  assert.equal(sends[4]!.channel, 'harness');
  assert.equal(sends[4]!.threadTs, '5.1');
  assert.match(sends[4]!.text, /Não consegui concluir a compactação: ainda faltam resumos na memória/);
});
