import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const scripts = ['delegation-stats', 'foreign-id-rate', 'tool-batching-stats'];

for (const name of scripts) {
  test(`${name} --help prints the usage on stdout and exits 0, with no stack trace`, () => {
    const run = spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', `scripts/${name}.mjs`, '--help'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, new RegExp(`usage: ${name}\\.mjs`, 'i'));
    assert.equal(run.stderr, '');
  });
}

test('delegation-stats without a sessions dir exits 2 with the usage line, not a stack trace', () => {
  const run = spawnSync(process.execPath, ['scripts/delegation-stats.mjs'], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /^usage: delegation-stats\.mjs/);
  assert.doesNotMatch(run.stderr, /at .*\.mjs:\d+/);
});

test('repair-ai-memory --help prints the usage on stdout and exits 0, with no stack trace', () => {
  const run = spawnSync(process.execPath, ['scripts/repair-ai-memory.mjs', '--help'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^usage: .*repair-ai-memory\.mjs/i);
  assert.equal(run.stderr, '');
});

test('assistant-checks --help prints the usage and exits 0 without running any check', () => {
  const run = spawnSync(process.execPath, ['scripts/assistant-checks.mjs', '--help'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, `${run.error?.message ?? ''}${run.stderr}`);
  assert.match(run.stdout, /^usage: assistant-checks\.mjs/i);
  assert.doesNotMatch(run.stdout, /=== assistant-/);
});

test('assistant-checks --only rejects unknown, machine-dependent, and missing check names', () => {
  const unknown = spawnSync(process.execPath, ['scripts/assistant-checks.mjs', '--only', 'assistant-does-not-exist'], { encoding: 'utf8', timeout: 10_000 });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /unknown check/i);
  assert.doesNotMatch(unknown.stdout, /=== /);

  const machine = spawnSync(process.execPath, ['scripts/assistant-checks.mjs', '--only', 'assistant-computer'], { encoding: 'utf8', timeout: 10_000 });
  assert.notEqual(machine.status, 0);
  assert.match(machine.stderr, /machine-dependent/i);
  assert.doesNotMatch(machine.stdout, /=== /);

  const missing = spawnSync(process.execPath, ['scripts/assistant-checks.mjs', '--only'], { encoding: 'utf8', timeout: 10_000 });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--only requires/i);
  assert.doesNotMatch(missing.stdout, /=== /);

  const empty = spawnSync(process.execPath, ['scripts/assistant-checks.mjs', '--only=assistant-privacy,'], { encoding: 'utf8', timeout: 10_000 });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /empty check name/i);
  assert.doesNotMatch(empty.stdout, /=== /);
});

test('turn-start-benchmark --help prints the usage and exits 0 without running the benchmark', () => {
  const run = spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', 'scripts/turn-start-benchmark.ts', '--help'], { encoding: 'utf8', timeout: 8_000 });
  assert.equal(run.status, 0, `${run.error?.message ?? ''}${run.stderr}`);
  assert.match(run.stdout, /^usage: turn-start-benchmark\.ts/i);
  assert.doesNotMatch(run.stdout, /wholeTurn/);
});

test('worktree --help prints the usage and exits 0 without creating a worktree', () => {
  const run = spawnSync(process.execPath, ['scripts/worktree.mjs', '--help'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, `${run.error?.message ?? ''}${run.stderr}`);
  assert.match(run.stdout, /^usage: worktree\.mjs/i);
  assert.doesNotMatch(run.stdout, /status: refused/);
});
