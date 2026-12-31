import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelId, olderIds } from '../src/model-family.ts';

const at = (provider: string, ...ids: string[]) => ids.map(id => ({ provider, id }));
const MODELS = [
  ...at('anthropic', 'claude-sonnet-5-9', 'claude-sonnet-5-10-20270101', 'claude-sonnet-5-10', 'claude-sonnet-4-20250514', 'claude-sonnet-5', 'claude-sonnet-6-fast'),
  ...at('openai-codex', 'gpt-6.9-terra', 'gpt-6.10-terra', 'gpt-6-terra'),
];

test('a family name is its newest version by number, and its older versions follow newest first', () => {
  assert.equal(modelId(MODELS, 'anthropic', 'sonnet'), 'claude-sonnet-5-10');
  assert.equal(modelId(MODELS, 'openai-codex', 'terra'), 'gpt-6.10-terra');
  assert.equal(modelId(MODELS, 'openai-codex', 'sonnet'), 'sonnet', 'a family the provider lacks stays as asked');
  assert.equal(modelId(MODELS, 'anthropic', 'claude-sonnet-5'), 'claude-sonnet-5', 'an exact id stays');
  assert.deepEqual(olderIds(MODELS, 'anthropic', 'claude-sonnet-5-10'), ['claude-sonnet-5-9', 'claude-sonnet-5', 'claude-sonnet-4-20250514']);
});
