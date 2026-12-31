import assert from 'node:assert/strict';
import test from 'node:test';
import { selfModelTool, type SelfModelHost } from '../src/self-model-tool.ts';

const fake = (current: string, refuse = false) => {
  const calls: string[] = [];
  let model = current, thinking = 'high';
  const host: SelfModelHost = {
    models: () => [{ provider: 'anthropic', id: 'claude-opus-5-5' }, { provider: 'anthropic', id: 'claude-opus-5-6' }, { provider: 'openai-codex', id: 'gpt-6.2-sol' }],
    current: () => model,
    select: async ({ provider, id }) => { calls.push(`${provider}/${id}`); if (refuse) return false; model = `${provider}/${id}`; return true; },
    thinkingLevels: ({ id }) => id === 'claude-opus-5-6' ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'max'],
    setThinking: level => { thinking = level; return thinking; },
  };
  return { host, calls, state: () => ({ model, thinking }) };
};
const run = (host: SelfModelHost, args: { model: string; thinking?: string }) => selfModelTool(() => host).execute('t', args, undefined, undefined, undefined);
const text = (r: { content: { type: string; text?: string }[] }) => r.content.map(p => p.text ?? '').join('');

test('set_model switches the session to another model of the same account, with a thinking level', async () => {
  const f = fake('anthropic/claude-opus-5-5');
  const out = text(await run(f.host, { model: 'opus-5-6', thinking: 'medium' }));
  assert.deepEqual(f.calls, ['anthropic/claude-opus-5-6']);
  assert.deepEqual(f.state(), { model: 'anthropic/claude-opus-5-6', thinking: 'medium' });
  assert.match(out, /switched to anthropic\/claude-opus-5-6 · thinking medium/);
});

test('set_model refuses another account and leaves the model unchanged', async () => {
  const f = fake('anthropic/claude-opus-5-5');
  await assert.rejects(run(f.host, { model: 'gpt-6.2-sol' }), /another account.*modelo openai-codex\/gpt-6\.2-sol/);
  assert.deepEqual(f.calls, []);
});

test('set_model reports a refused switch, an ambiguous name and a thinking level the model lacks', async () => {
  await assert.rejects(run(fake('anthropic/claude-opus-5-5', true).host, { model: 'opus-5-6' }), /Pi refused anthropic\/claude-opus-5-6 \(no valid credential\?\); still on anthropic\/claude-opus-5-5/);
  await assert.rejects(run(fake('anthropic/claude-opus-5-5').host, { model: 'claude-opus' }), /vários modelos/);
  const f = fake('anthropic/claude-opus-5-5');
  await assert.rejects(run(f.host, { model: 'opus-5-6', thinking: 'max' }), /anthropic\/claude-opus-5-6 does not accept thinking "max"; it takes: low, medium, high\. Nothing changed\./);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.state(), { model: 'anthropic/claude-opus-5-5', thinking: 'high' });
  await assert.rejects(run(f.host, { model: 'opus-5-6', thinking: '' }), /does not accept thinking ""; .*Nothing changed/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.state(), { model: 'anthropic/claude-opus-5-5', thinking: 'high' });
});

test('set_model on the current model only changes the thinking level', async () => {
  const f = fake('anthropic/claude-opus-5-6');
  assert.match(text(await run(f.host, { model: 'opus-5-6', thinking: 'low' })), /Already on anthropic\/claude-opus-5-6 · thinking low/);
  assert.deepEqual(f.calls, []);
});
