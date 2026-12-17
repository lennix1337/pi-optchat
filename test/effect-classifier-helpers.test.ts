import { test } from 'node:test';
import assert from 'node:assert/strict';
import { databaseDestructive, planModel, scriptCommands, productionWriteHost } from '../src/effect-classifier.ts';

test('databaseDestructive: flags destructive SQL and database commands', () => {
  for (const text of [
    'psql -c "DROP TABLE users"',
    'psql -c "truncate table orders"',
    'psql -c "DELETE FROM users"',
    'dropdb prod',
    'npx prisma migrate reset',
    'docker volume prune',
    'docker compose down -v',
    'psql <<EOF\nDROP DATABASE app;\nEOF',
  ]) assert.equal(databaseDestructive(text), true, text);
});

test('databaseDestructive: ignores safe SQL and text-only commands', () => {
  for (const text of [
    'psql -c "DELETE FROM users WHERE id = 1"',
    'psql -c "SELECT 1"',
    'echo "DROP TABLE users"',
    'git commit -m "drop table users"',
    'cat <<EOF\nDROP TABLE users;\nEOF',
    'docker compose down',
  ]) assert.equal(databaseDestructive(text), false, text);
});

test('planModel: accepts only the plan-covered providers', () => {
  for (const model of ['openai-codex/gpt-6.2-sol', 'openai-codex-account-2/gpt-6.2-sol', 'anthropic-account-2/claude-sonnet-5-5', 'agy/gemini']) assert.equal(planModel(model), true, model);
  for (const model of ['openrouter/gpt', 'google/gemini', 'my-openai-codex/x', 'gpt-6.2-sol']) assert.equal(planModel(model), false, model);
});

test('scriptCommands: extracts the command strings of a code-mode script and unescapes them', () => {
  const code = `await tools.bash({ command: "git status" }); await tools.bash({command:'echo \\'hi\\'\\nls'});`;
  assert.deepEqual(scriptCommands(code), ['git status', "echo 'hi'\nls"]);
  assert.deepEqual(scriptCommands('const x = 1;'), []);
});

test('productionWriteHost: names the ssh host only when something is written', () => {
  assert.equal(productionWriteHost('ssh prod ls /tmp'), undefined);
  assert.equal(productionWriteHost('ls /tmp'), undefined);
  assert.equal(productionWriteHost('ssh deploy@prod.example.com psql -c "DROP TABLE users"'), 'prod.example.com');
});
