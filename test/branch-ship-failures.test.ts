import assert from 'node:assert/strict';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BODY, PENDING_CI, git, fixture, ship, commitFile, remoteSha, localSha } from './ship-fixture.ts';

test('a push the remote rejects fails without force, and opens no PR', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  git(fx.work, ['add', 'a.txt']);
  git(fx.work, ['commit', '-q', '-m', 'first']);
  git(fx.work, ['push', '-q', '-u', 'origin', 'feat/x']);
  const other = join(fx.dir, 'other');
  git(fx.dir, ['clone', '-q', fx.origin, other]);
  git(other, ['switch', '-q', 'feat/x']);
  writeFileSync(join(other, 'c.txt'), 'remote\n');
  git(other, ['add', 'c.txt']);
  git(other, ['commit', '-q', '-m', 'remote work']);
  git(other, ['push', '-q', 'origin', 'feat/x']);
  const remoteBefore = remoteSha(fx, 'feat/x');
  commitFile(fx, 'b.txt');
  const r = ship(fx, [...BODY, '-m', 'local work', 'b.txt']);
  assert.equal(r.code, 1);
  assert.equal(r.out.status, 'failed');
  assert.equal(r.out.stage, 'push');
  assert.equal(remoteSha(fx, 'feat/x'), remoteBefore, 'the remote branch is untouched');
  assert.ok(!fx.ghCalls().some(args => args[1] === 'create'));
});

test('a failing pre-commit hook stops before any push', t => {
  const fx = fixture(); t.after(fx.close);
  writeFileSync(join(fx.work, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "lint falhou" >&2\nexit 1\n');
  chmodSync(join(fx.work, '.git', 'hooks', 'pre-commit'), 0o755);
  commitFile(fx, 'a.txt');
  const before = remoteSha(fx, 'feat/x');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt']);
  assert.equal(r.code, 1);
  assert.equal(r.out.stage, 'commit');
  assert.equal(remoteSha(fx, 'feat/x'), before);
  assert.ok(!fx.ghCalls().some(args => args[1] === 'create' || args[1] === 'merge'), 'only the read-only PR lookup ran');
});

test('--direct-main pushes the default branch with no PR', t => {
  const fx = fixture(); t.after(fx.close);
  git(fx.work, ['switch', '-q', 'main']);
  commitFile(fx, 'a.txt');
  const r = ship(fx, ['-m', 'docs: a', 'a.txt', '--direct-main']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.status, 'pushed');
  assert.equal(r.out.branch, 'main');
  assert.equal(remoteSha(fx, 'main'), localSha(fx));
  assert.deepEqual(fx.ghCalls(), []);
});

test('a PR create that times out is reconciled and not replayed', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ createHangs: true });
  const hook = join(fx.work, '.git', 'hooks', 'pre-push');
  writeFileSync(hook, '#!/bin/sh\nsleep 2\n');
  chmodSync(hook, 0o755);
  commitFile(fx, 'a.txt');

  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt'], { SHIP_CREATE_TIMEOUT_MS: '1500' });
  assert.equal(r.code, 4);
  assert.equal(r.out.status, 'uncertain');
  assert.equal(r.out.stage, 'pr_create');
  assert.equal(fx.ghCalls().filter(args => args[1] === 'create').length, 1, 'the create ran once, not replayed');
});

test('a slow pre-commit hook is not killed by the short local timeout', t => {
  const fx = fixture(); t.after(fx.close);
  const hook = join(fx.work, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\nsleep 3\n');
  chmodSync(hook, 0o755);
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt'], { SHIP_TIMEOUT_MS: '1500' });
  assert.notEqual(r.out.stage, 'commit', r.raw + r.err);
  assert.equal(git(fx.work, ['log', '-1', '--format=%s']), 'feat: a');
});

test('a commit that outlives its own timeout stays uncertain', t => {
  const fx = fixture();
  const hook = join(fx.work, '.git', 'hooks', 'pre-commit');
  const finished = join(fx.work, '.git', 'hook-finished');
  // external: On Windows a hook child can hold a worktree directory after its parent is killed.
  t.after(() => {
    for (let i = 0; i < 100 && !existsSync(finished); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    fx.close();
  });
  writeFileSync(hook, '#!/bin/sh\nsleep 5\ntouch "$(git rev-parse --git-dir)/hook-finished"\n');
  chmodSync(hook, 0o755);
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt'], { SHIP_COMMIT_TIMEOUT_MS: '1500' });
  assert.equal(r.code, 4);
  assert.equal(r.out.stage, 'commit');
});

test('dry-run prints the plan and runs no effect', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  const before = remoteSha(fx, 'feat/x');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.status, 'dry_run');
  assert.match(r.out.plan, /stage a\.txt > commit > push feat\/x > abrir PR > auto-merge/);
  assert.equal(git(fx.work, ['diff', '--cached', '--name-only']), '');
  assert.equal(remoteSha(fx, 'feat/x'), before);
  assert.ok(!fx.ghCalls().some(args => args[1] === 'create' || args[1] === 'merge'));
});

test('nothing to ship is refused, not sent as an empty PR', t => {
  const fx = fixture(); t.after(fx.close);
  const r = ship(fx, BODY);
  assert.equal(r.code, 2);
  assert.equal(r.out.error, 'nothing_to_ship');
  assert.ok(!fx.ghCalls().some(args => args[1] === 'create' || args[1] === 'merge'), 'only the read-only PR lookup ran');
});

test('nothing to ship on a branch already in its base points at the base PR', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ prs: [{ number: 9, url: 'https://github.com/acme/app/pull/9', state: 'OPEN', headRefName: 'main', baseRefName: 'release', mergeStateStatus: 'BLOCKED', statusCheckRollup: PENDING_CI }] });
  const r = ship(fx, [...BODY, '--base', 'main']);
  assert.equal(r.code, 2);
  assert.equal(r.out.error, 'nothing_to_ship');
  assert.match(r.out.hint, /PR #9.*--pr 9/);
});

test('help prints usage and exits 0', t => {
  const fx = fixture(); t.after(fx.close);
  const r = ship(fx, ['--help']);
  assert.equal(r.code, 0);
  assert.match(r.raw, /node scripts\/ship\.mjs/);
});

test('--branch creates the branch from the default branch with the working changes and ships through it', t => {
  const fx = fixture(); t.after(fx.close);
  git(fx.work, ['switch', '-q', 'main']);
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt', '--branch', 'feat/novo']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.branch, 'feat/novo');
  assert.equal(git(fx.work, ['branch', '--show-current']), 'feat/novo');
  assert.equal(git(fx.work, ['rev-parse', 'main']), git(fx.work, ['rev-parse', 'origin/main']), 'main stays untouched');
  assert.ok(remoteSha(fx, 'feat/novo'));
});

test('--branch carries commits made on the default branch and puts that branch back on origin', t => {
  const fx = fixture(); t.after(fx.close);
  git(fx.work, ['switch', '-q', 'main']);
  commitFile(fx, 'a.txt');
  git(fx.work, ['add', 'a.txt']);
  git(fx.work, ['commit', '-q', '-m', 'commit feito na main']);
  const committed = git(fx.work, ['rev-parse', 'HEAD']);
  const r = ship(fx, [...BODY, '--branch', 'feat/da-main']);
  assert.equal(r.code, 0, r.raw + r.err);
  assert.equal(git(fx.work, ['branch', '--show-current']), 'feat/da-main');
  assert.equal(remoteSha(fx, 'feat/da-main'), committed);
  assert.equal(git(fx.work, ['rev-parse', 'main']), git(fx.work, ['rev-parse', 'origin/main']), 'main is back on origin/main');
});

test('--branch dry-run plans the branch and creates nothing', t => {
  const fx = fixture(); t.after(fx.close);
  git(fx.work, ['switch', '-q', 'main']);
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt', '--branch', 'feat/novo', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out.plan, /^Revisor \(prévia determinística\) > criar branch feat\/novo > stage a\.txt/);
  assert.equal(git(fx.work, ['branch', '--show-current']), 'main');
});

test('--branch is refused off the default branch and when the name exists', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  const off = ship(fx, [...BODY, '-m', 'x', 'a.txt', '--branch', 'feat/outra']);
  assert.equal(off.code, 2);
  assert.equal(off.out.error, 'branch_flag_not_on_base');
  git(fx.work, ['switch', '-q', 'main']);
  const dup = ship(fx, [...BODY, '-m', 'x', 'a.txt', '--branch', 'feat/x']);
  assert.equal(dup.code, 2);
  assert.equal(dup.out.error, 'branch_exists');
  assert.equal(git(fx.work, ['branch', '--show-current']), 'main');
});

test('a leftover .git/index.lock is reported as a lock, not as bad paths', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  writeFileSync(join(fx.work, '.git', 'index.lock'), '');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt']);
  assert.equal(r.code, 1);
  assert.equal(r.out.stage, 'stage');
  assert.match(r.out.next, /index\.lock/);
  assert.match(r.out.next, /nenhum processo git|processo git/i);
  assert.doesNotMatch(r.out.next, /confira os nomes/);
});
