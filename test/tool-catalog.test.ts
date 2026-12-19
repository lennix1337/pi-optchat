import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { inventory, onDemandIndex } from '../src/tool-inventory.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

const previous = 'Read a managed background shell state and bounded output, or list current session shells. Reading never waits for completion. A shell that ends is reported to you automatically, so read it only when you need more of its output.';
const DEFERRED_SPECIALIZED = ['slack_send', 'operational_state', 'ideas', 'predictions', 'retarget'] as const;

test('actual default provider catalog is stable and shell status description is smaller', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-catalog-'));
  const requests: any[] = [];
  let discover: () => any[] = () => { throw new Error('extension not registered'); };
  let activeTools: () => string[] = () => { throw new Error('extension not registered'); };
  let activateTools: (names: string[]) => void = () => { throw new Error('extension not registered'); };
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', { baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } }],
    streamSimple(model, context) {
      requests.push(structuredClone(context));
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'OK' }], api: model.api, provider: model.provider, model: model.id, timestamp: 1, stopReason: 'stop', usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message }); stream.end(); return stream;
    } });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat, api => {
    discover = () => api.getAllTools();
    activeTools = () => api.getActiveTools();
    activateTools = names => { api.setActiveTools([...new Set([...api.getActiveTools(), ...names])]); };
  }] });
  await loader.reload();
  const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: SessionManager.create(dir, join(dir, 'sessions')) });
  try {
    await session.bindExtensions({ mode: 'print' });
    await session.prompt('fixture one');
    const discovered = discover();
    for (const name of ['context_metrics', ...DEFERRED_SPECIALIZED]) {
      assert.ok(discovered.some(tool => tool.name === name && tool.exposure === 'deferred'), `${name} is discoverable with deferred exposure`);
    }
    const index = onDemandIndex(inventory(discovered, activeTools(), ''));
    for (const name of ['context_metrics', ...DEFERRED_SPECIALIZED]) {
      assert.match(index, new RegExp(`^- ${name} \\(`, 'm'), `${name} appears in onDemandIndex`);
    }
    await session.prompt('fixture two');
    const catalog = (request: any) => request.messages.flatMap((m: any) => m.role === 'system' ? m.toolsAdded ?? [] : []);
    const first = catalog(requests[0]), second = catalog(requests[1]);
    assert.deepEqual(second, first, 'provider tool ordering and schemas remain stable across discovery');
    assert.deepEqual(requests[1].messages[0], requests[0].messages[0], 'discovery does not mutate the cached system prefix');
    const shell = first.find((tool: any) => tool.name === 'shell_status');
    assert.ok(shell, 'real default provider catalog contains shell_status');
    for (const name of ['context_metrics', ...DEFERRED_SPECIALIZED]) {
      assert.ok(!first.some((tool: any) => tool.name === name), `deferred tool ${name} stays out of default catalog`);
    }
    const before = JSON.stringify(first).replace(shell.description, previous);
    const after = JSON.stringify(first);
    console.log(`provider catalog JSON chars: before=${before.length} after=${after.length}; UTF-8 bytes: before=${Buffer.byteLength(before)} after=${Buffer.byteLength(after)}`);
    assert.ok(after.length < before.length, 'default provider catalog must shrink');
    assert.match(shell.description, /never waits/);
    assert.match(shell.description, /automatically/);
    activateTools(['context_metrics', ...DEFERRED_SPECIALIZED]);
    await session.prompt('fixture with deferred tools enabled');
    assert.deepEqual(requests[2].messages[0], requests[0].messages[0], 'deferred activation preserves the original system/catalog prefix');
    for (const name of ['context_metrics', ...DEFERRED_SPECIALIZED]) {
      const additions = catalog(requests[2]).filter((tool: any) => tool.name === name);
      assert.equal(additions.length, 1, `deferred tool ${name} is appended once after activation`);
    }
  } finally { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); removeDir(dir); }
});

test('deferred specialized tools execute identically after activation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-deferred-exec-'));
  const profile = `deferred-exec-${Date.now()}`;
  createProfile(profile);
  saveConfig(profilePath(profile), {
    ...loadConfig(profilePath(profile)),
    compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' },
    subagent: { provider: 'fixture', model: 'fixture', thinking: 'off' },
  });
  let activateTools: (names: string[]) => void = () => { throw new Error('extension not registered'); };
  let turn = 0;
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', { baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } }],
    streamSimple(model) {
      turn++;
      const content: AssistantMessage['content'] = turn === 1
        ? [
            { type: 'toolCall', id: 'tc_op', name: 'operational_state', arguments: {} },
            { type: 'toolCall', id: 'tc_ideas', name: 'ideas', arguments: { action: 'list' } },
            { type: 'toolCall', id: 'tc_pred', name: 'predictions', arguments: {} },
            { type: 'toolCall', id: 'tc_retarget', name: 'retarget', arguments: { id: 'w1', message: 'continue' } },
            { type: 'toolCall', id: 'tc_slack', name: 'slack_send', arguments: { text: 'status update' } },
          ]
        : [{ type: 'text', text: 'done' }];
      const stopReason = turn === 1 ? 'toolUse' : 'stop';
      const message: AssistantMessage = { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, timestamp: turn, stopReason, usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'done', reason: stopReason, message }); stream.end(); });
      return stream;
    } });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat, api => {
    activateTools = names => { api.setActiveTools([...new Set([...api.getActiveTools(), ...names])]); };
  }] });
  await loader.reload();
  const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: SessionManager.create(dir, join(dir, 'sessions')) });
  try {
    session.extensionRunner.setFlagValue('optchat-profile', profile);
    await session.bindExtensions({ mode: 'print' });
    activateTools([...DEFERRED_SPECIALIZED]);
    await session.prompt('run deferred tools');
    const results = new Map(session.state.messages.filter((m: any) => m.role === 'toolResult').map((m: any) => [m.toolName, m]));
    const textOf = (name: string) => results.get(name)?.content?.map((c: any) => c.text ?? '').join('') ?? '';
    assert.equal(results.get('operational_state')?.isError, false, textOf('operational_state'));
    assert.deepEqual(JSON.parse(textOf('operational_state')), { version: 1, entries: [] });
    assert.equal(results.get('ideas')?.isError, false, textOf('ideas'));
    assert.match(textOf('ideas'), /No ideas/i);
    assert.equal(results.get('predictions')?.isError, false, textOf('predictions'));
    assert.deepEqual(JSON.parse(textOf('predictions')), []);
    assert.equal(results.get('retarget')?.isError, true);
    assert.match(textOf('retarget'), /Specify model or thinking/);
    assert.equal(results.get('slack_send')?.isError, true);
    assert.doesNotMatch(textOf('slack_send'), /not found|unknown tool/i, 'slack_send executes its own handler after activation');
  } finally { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); removeDir(dir); removeDir(profilePath(profile)); }
});
