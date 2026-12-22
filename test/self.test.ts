import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupNames, renderSelf, SELF_BYTES, SELF_FILE, vaultNames, type SelfFacts } from '../src/self.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'self-'));
const facts = (extra: Partial<SelfFacts> = {}): SelfFacts => ({ name: 'Ada', dir: temp(), maxAgents: 8, secrets: [], model: { provider: 'anthropic', model: 'claude-opus-5-6', thinking: 'high' }, ...extra });

test('the agent reads its machine, model, workers and own notes, and the same facts give the same text', () => {
  const input = facts({ wake: { provider: 'anthropic', model: 'claude-sonnet-5-6', thinking: 'high' }, secrets: ['SHOP_USER', 'SHOP_PASSWORD'],
    routes: { code: [{ provider: 'anthropic', model: 'claude-sonnet-5-6', thinking: 'medium' }] } });
  writeFileSync(join(input.dir, SELF_FILE), '- Your e-mail is ada@example.com (SHOP_USER).\n');
  const text = renderSelf(input);
  assert.ok(text.includes(`You run on ${hostname()}`));
  assert.match(text, /You are Ada/);
  assert.match(text, /Your model is anthropic\/claude-opus-5-6 \(high\); automatic turns run on anthropic\/claude-sonnet-5-6 \(high\)/);
  assert.match(text, /up to 8 at once.*code: anthropic\/claude-sonnet-5-6 \(medium\)/);
  assert.match(text, /SHOP_\{USER,PASSWORD\}/);
  assert.match(text, /Your e-mail is ada@example\.com/);
  assert.equal(renderSelf(input), text);
});

test('without notes or secrets it says how to start them and lists none', () => {
  const text = renderSelf(facts());
  assert.match(text, /no SELF\.md yet/);
  assert.doesNotMatch(text, /Secrets you hold/);
});

test('notes over the limit are cut at a line and say so', () => {
  const input = facts();
  writeFileSync(join(input.dir, SELF_FILE), `${'x'.repeat(99)}\n`.repeat(100));
  const text = renderSelf(input);
  assert.match(text, /cut at 6 KB: shorten SELF\.md/);
  assert.ok(text.split('\n').filter(line => /^x+$/.test(line)).every(line => line.length === 99));
  assert.ok(Buffer.byteLength(text) < SELF_BYTES + 2048);
});

test('vault names come from vault.json and the secrets folder, never with a value', () => {
  const dir = temp();
  assert.deepEqual(vaultNames(dir), []);
  writeFileSync(join(dir, 'vault.json'), JSON.stringify({ version: 1, secrets: { SHOP_USER: { source: 'env', variable: 'SHOP_USER' } } }));
  mkdirSync(join(dir, 'secrets'));
  writeFileSync(join(dir, 'secrets', 'MAIL_PASSWORD'), 'hunter2');
  writeFileSync(join(dir, 'secrets', '.tmp-1'), 'hunter2');
  assert.deepEqual(vaultNames(dir), ['MAIL_PASSWORD', 'SHOP_USER']);
  assert.equal(groupNames(['A_ONE', 'A_TWO', 'TOKEN', 'B_KEY']), 'A_{ONE,TWO}, TOKEN, B_KEY');
});
