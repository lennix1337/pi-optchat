import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { withTempDir } from './support.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOK_SOURCE = join(REPO_ROOT, '.githooks', 'pre-commit');
const LINTER_SOURCE = join(REPO_ROOT, 'scripts', 'lint-comments.mjs');
const PACKAGE_JSON = join(REPO_ROOT, 'package.json');

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Hook Test',
  GIT_AUTHOR_EMAIL: 'hook@test.invalid',
  GIT_COMMITTER_NAME: 'Hook Test',
  GIT_COMMITTER_EMAIL: 'hook@test.invalid',
};

function hookEnv() {
  const env: Record<string, string> = { ...process.env, ...GIT_IDENTITY } as Record<string, string>;
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = dirname(process.execPath) + delimiter + (env[pathKey] ?? '');
  return env;
}

function runGit(cwd: string, args: string[]) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: hookEnv() });
}

function initHookRepo(dir: string) {
  assert.equal(runGit(dir, ['init', '-q', '-b', 'main']).status, 0);
  mkdirSync(join(dir, '.githooks'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  copyFileSync(HOOK_SOURCE, join(dir, '.githooks', 'pre-commit'));
  if (process.platform !== 'win32') chmodSync(join(dir, '.githooks', 'pre-commit'), 0o755);
  copyFileSync(LINTER_SOURCE, join(dir, 'scripts', 'lint-comments.mjs'));
  assert.equal(runGit(dir, ['config', 'core.hooksPath', '.githooks']).status, 0);
}

test('package.json defines repository-local hooks:install and .githooks/pre-commit is executable', () => {
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as { scripts?: Record<string, string> };
  assert.equal(pkg.scripts?.['hooks:install'], 'git config core.hooksPath .githooks');
  if (process.platform !== 'win32') {
    assert.notEqual(statSync(HOOK_SOURCE).mode & 0o111, 0, '.githooks/pre-commit must be executable');
  }
});

test('.githooks/pre-commit exits 0 on clean files and 1 on disallowed comments', () => {
  withTempDir('pre-commit-hook-', dir => {
    initHookRepo(dir);

    writeFileSync(join(dir, 'src', 'clean.ts'), 'export const value = 1;\n');
    assert.equal(runGit(dir, ['add', 'src/clean.ts']).status, 0);
    const cleanCommit = runGit(dir, ['commit', '-m', 'clean file']);
    assert.equal(cleanCommit.status, 0, `${cleanCommit.stdout}\n${cleanCommit.stderr}`);
    assert.match(`${cleanCommit.stdout}\n${cleanCommit.stderr}`, /lint:comments: ok/);

    writeFileSync(join(dir, 'src', 'bad.ts'), '// disallowed comment\nexport const bad = 1;\n');
    assert.equal(runGit(dir, ['add', 'src/bad.ts']).status, 0);
    const badCommit = runGit(dir, ['commit', '-m', 'disallowed comment']);
    assert.equal(badCommit.status, 1, `${badCommit.stdout}\n${badCommit.stderr}`);
    assert.match(badCommit.stderr, /src\/bad\.ts:1:1/);
    assert.match(badCommit.stderr, /lint:comments: 1 comment\(s\)/);
  });
});
