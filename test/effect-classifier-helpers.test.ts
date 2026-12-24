import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyEffectsAsync, databaseDestructive, noRepo, planModel, productionWriteHost, scriptCommands, segments, unquote } from '../src/effect-classifier.ts';
import { scanShellHeredocs, stripHeredocBodies } from '../src/shell-heredoc.ts';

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
    "echo '<<EOF'\ndropdb mydb",
    '# <<EOF\ndropdb mydb',
    'echo ok && psql <<EOF\nDROP TABLE users;\nEOF',
    'cat <<EOF\nDROP TABLE users;',
  ]) assert.equal(databaseDestructive(text), true, text);
});

test('databaseDestructive: ignores safe SQL and text-only commands', () => {
  for (const text of [
    'psql -c "DELETE FROM users WHERE id = 1"',
    'psql -c "SELECT 1"',
    'echo "DROP TABLE users"',
    'git commit -m "drop table users"',
    'cat <<EOF\nDROP TABLE users;\nEOF',
    'cat <<-EOF\n\tDROP TABLE users;\n\tEOF',
    'docker compose down',
  ]) assert.equal(databaseDestructive(text), false, text);
});

test('scanShellHeredocs: ignores quoted, escaped, commented << tokens and <<< here-strings', async () => {
  for (const command of [
    'echo "<<EOF"\nwrangler deploy',
    "echo '<<EOF'\nwrangler deploy",
    "echo $'<<EOF'\nwrangler deploy",
    'echo \\<<EOF\nwrangler deploy',
    'echo <\\<EOF\nwrangler deploy',
    '# <<EOF\nwrangler deploy',
    'echo ok # <<EOF\nwrangler deploy',
    'cat <<<EOF\nwrangler deploy',
    'cat <<< "EOF"\nwrangler deploy',
  ]) {
    assert.deepEqual(scanShellHeredocs(command).heredocs, [], command);
    assert.ok(segments(command, '/repo').some(s => s.command === 'wrangler deploy'), command);
    const effects = await classifyEffectsAsync({ tool: 'bash', input: { command }, cwd: '/repo' }, noRepo);
    assert.ok(effects.some(e => e.action === 'deploy'), command);
  }
});

test('scanShellHeredocs: supports multiple queued heredocs in order, <<- tab-only stripping, and fail-closed unclosed bodies', () => {
  const multi = 'cat <<A <<B # inline comment\nbody-a\nA\nbody-b\nB\necho after';
  const scanned = scanShellHeredocs(multi);
  assert.deepEqual(scanned.heredocs.map(h => [h.delimiter, h.body]), [['A', 'body-a'], ['B', 'body-b']]);
  assert.deepEqual(segments(multi, '/repo').map(s => s.command), ['cat', 'echo after']);

  const tabStripped = 'cat <<-EOF\n\twrangler deploy\n\t\tEOF\necho done';
  assert.deepEqual(scanShellHeredocs(tabStripped).heredocs.map(h => h.body), ['\twrangler deploy']);
  assert.deepEqual(segments(tabStripped, '/repo').map(s => s.command), ['cat', 'echo done']);

  const spaceNotStripped = 'cat <<-EOF\nwrangler deploy\n  EOF';
  assert.deepEqual(scanShellHeredocs(spaceNotStripped).heredocs, []);
  assert.ok(segments(spaceNotStripped, '/repo').some(s => s.command === 'wrangler deploy'));

  const exactNoTab = 'cat <<EOF\nwrangler deploy\n\tEOF';
  assert.deepEqual(scanShellHeredocs(exactNoTab).heredocs, []);
  assert.ok(segments(exactNoTab, '/repo').some(s => s.command === 'wrangler deploy'));

  const partialUnclosed = 'cat <<A <<B\nsafe\nA\nwrangler deploy';
  const partial = scanShellHeredocs(partialUnclosed);
  assert.deepEqual(partial.heredocs.map(h => [h.delimiter, h.body]), [['A', 'safe']]);
  assert.ok(segments(partialUnclosed, '/repo').some(s => s.command === 'wrangler deploy'));

  const strayDelimiter = 'cat <<EOF\nsafe\nEOF\nwrangler deploy\nEOF';
  assert.equal(stripHeredocBodies(stripHeredocBodies(strayDelimiter)), stripHeredocBodies(strayDelimiter));
  assert.ok(segments(strayDelimiter, '/repo').some(s => s.command === 'wrangler deploy'));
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

test('unquote: strips matching outer quotes and preserves other tokens', () => {
  assert.equal(unquote("'hello'"), 'hello');
  assert.equal(unquote('"hello"'), 'hello');
  assert.equal(unquote('"line 1\nline 2"'), 'line 1\nline 2');
  assert.equal(unquote("'line 1\nline 2'"), 'line 1\nline 2');
  assert.equal(unquote(`"mismatched'`), `"mismatched'`);
  assert.equal(unquote(`'mismatched"`), `'mismatched"`);
  assert.equal(unquote('plain'), 'plain');
  assert.equal(unquote('""'), '');
  assert.equal(unquote("''"), '');
  assert.equal(unquote('"'), '"');
  assert.equal(unquote("'"), "'");
  assert.equal(unquote(`'"nested"'`), '"nested"');
});
