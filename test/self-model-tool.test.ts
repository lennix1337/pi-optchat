import assert from 'node:assert/strict';
import test from 'node:test';
import { selfModelTool, type SelfModelHost } from '../src/self-model-tool.ts';

const fake = (current: string, refuse = false, quota: unknown = {}) => {
  const calls: string[] = [];
  let model = current, thinking = 'high';
  const host: SelfModelHost = {
    models: () => [{ provider: 'anthropic', id: 'claude-opus-5-5' }, { provider: 'anthropic', id: 'claude-opus-5-6' }, { provider: 'openai-codex', id: 'gpt-6.2-sol' }, { provider: 'openai-codex-account-2', id: 'gpt-6.2-sol' }],
    current: () => model,
    quota: () => quota,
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

test('set_model goes to the account with the most quota left, or to the one named', async () => {
  const now = Date.now(), week = (used: number) => ({ fetchedAt: now, secondary: { usedPercent: used, resetAt: now + 1e8, windowMinutes: 10080 } });
  const quota = { usageByProvider: { 'openai-codex': week(42), 'openai-codex-account-2': week(33) } };
  const f = fake('anthropic/claude-opus-5-5', false, quota);
  await run(f.host, { model: 'sol', thinking: 'low' });
  await run(f.host, { model: 'openai-codex/gpt-6.2-sol' });
  assert.deepEqual(f.calls, ['openai-codex-account-2/gpt-6.2-sol', 'openai-codex/gpt-6.2-sol']);
  const hours = (usedPercent: number) => ({ fetchedAt: now, primary: { usedPercent, resetAt: now + 1e7, windowMinutes: 300 } });
  const g = fake('anthropic/claude-opus-5-5', false, { usageByProvider: { 'openai-codex': hours(95), 'openai-codex-account-2': hours(10) } });
  await run(g.host, { model: 'sol' });
  assert.deepEqual(g.calls, ['openai-codex-account-2/gpt-6.2-sol']);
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
