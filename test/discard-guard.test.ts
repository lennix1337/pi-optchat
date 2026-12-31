import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discardRefusal } from '../src/discard-guard.ts';
import { registerEffectApprovals } from '../src/authorization-hooks.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { fromTemplate, git as gitIn } from './git-fixture.ts';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'discard-guard-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fromTemplate('discard-guard', dir, root => {
    const seed = (...args: string[]) => gitIn(root, args);
    seed('init', '-q'); seed('config', 'user.email', 'test@example.test'); seed('config', 'user.name', 'Test');
    writeFileSync(join(root, 'file'), 'one'); seed('add', 'file'); seed('commit', '-q', '-m', 'initial');
    seed('update-ref', 'refs/remotes/origin/main', seed('rev-parse', 'HEAD'));
  });
  return { dir, git, dirty: () => writeFileSync(join(dir, 'file'), 'changed'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

for (const command of ['git reset --hard', 'git checkout -- file', 'git checkout .', 'git restore file', 'git clean -fd', 'git stash drop', 'git stash clear']) {
  test(`dirty tracked files block ${command}`, async () => {
    const f = fixture(); try {
      f.dirty();
      assert.match(await discardRefusal(command, f.dir) ?? '', /alterações/i, command);
    } finally { f.cleanup(); }
  });
}

test('unpushed commits block hard reset but not when target or origin contains HEAD', async () => {
  const f = fixture(); try {
    f.dirty(); f.git('add', 'file'); f.git('commit', '-m', 'local');
    assert.match(await discardRefusal('git reset --hard HEAD~1', f.dir) ?? '', /commit/i);
    assert.equal(await discardRefusal('git reset --hard HEAD', f.dir), undefined);
    f.git('update-ref', 'refs/remotes/origin/other', f.git('rev-parse', 'HEAD'));
    assert.equal(await discardRefusal('git reset --hard HEAD~1', f.dir), undefined);
  } finally { f.cleanup(); }
});

test('clean tree allows destructive commands and stash-first protects edits', async () => {
  const f = fixture(); try {
    assert.equal(await discardRefusal('git reset --hard', f.dir), undefined);
    assert.equal(await discardRefusal('git checkout -- file', f.dir), undefined);
    f.dirty();
    assert.equal(await discardRefusal('git stash && git reset --hard', f.dir), undefined);
    assert.equal(await discardRefusal('git diff HEAD > saved.patch && git reset --hard', f.dir), undefined);
    assert.match(await discardRefusal('git diff HEAD > file && git reset --hard', f.dir) ?? '', /alterações/i);
    assert.match(await discardRefusal('git diff HEAD > saved.patch && git clean -fd', f.dir) ?? '', /alterações/i);
    assert.match(await discardRefusal('git stash; git reset --hard', f.dir) ?? '', /alterações/i);
    assert.match(await discardRefusal('git stash && git stash drop', f.dir) ?? '', /alterações/i);
    assert.match(await discardRefusal('git stash push -- file && git reset --hard', f.dir) ?? '', /alterações/i);
    assert.match(await discardRefusal(`git -C "${f.dir}" checkout -- file`, tmpdir()) ?? '', /alterações/i);
    assert.equal(await discardRefusal('git restore --staged file', f.dir), undefined);
  } finally { f.cleanup(); }
});

test('bash hook refuses dirty resets even when approvals are disabled', async () => {
  const f = fixture(); try {
    f.dirty();
    const hooks = new Map<string, (...args: any[]) => any>();
    registerEffectApprovals({ on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); } } as unknown as ExtensionAPI, { enabled: false });
    const result = await hooks.get('tool_call')!({ toolName: 'bash', input: { command: 'git reset --hard' } }, { cwd: f.dir, sessionManager: { getSessionId: () => 'test' } });
    assert.equal(result.block, true);
    assert.match(result.reason, /alterações/i);
  } finally { f.cleanup(); }
});

test('branch -D refuses a branch whose commits no origin ref contains; pushed, missing or plain -d stay allowed', async () => {
  const f = fixture(); try {
    f.git('checkout', '-b', 'feat/x'); writeFileSync(join(f.dir, 'file'), 'two'); f.git('commit', '-am', 'local only'); f.git('checkout', '-');
    for (const command of ['git branch -D feat/x', 'git branch -d -f feat/x', 'git branch --delete --force feat/x', 'git branch -fd feat/x', 'git --no-pager branch -D feat/x'])
      assert.match(await discardRefusal(command, f.dir) ?? '', /commits.*não publicados/i, command);
    assert.match(await discardRefusal(`git --git-dir=${join(f.dir, '.git')} --work-tree=${f.dir} branch -D feat/x`, tmpdir()) ?? '', /commits.*não publicados/i);
    assert.equal(await discardRefusal('git branch -d feat/x', f.dir), undefined);
    assert.equal(await discardRefusal('git branch -D no-such-branch', f.dir), undefined);
    f.git('update-ref', 'refs/remotes/origin/feat/x', f.git('rev-parse', 'feat/x'));
    assert.equal(await discardRefusal('git branch -D feat/x', f.dir), undefined);
    assert.equal(await discardRefusal('git --no-pager branch -D feat/x', f.dir), undefined);
  } finally { f.cleanup(); }
});

test('git global options cannot bypass discard refusal on dirty repositories', async () => {
  const f = fixture(); try {
    f.dirty();
    for (const command of [
      'git --no-pager reset --hard',
      'git -c advice.detachedHead=false reset --hard',
      'git -cadvice.detachedHead=false reset --hard',
      'git --config-env=advice.detachedHead=ENV_VAR reset --hard',
      'git -P checkout -- file',
      'git -p --no-optional-locks --no-advice checkout .',
      'git --namespace=ns --super-prefix=sub/ --exec-path=/usr/lib/git-core --list-cmds=main --no-replace-objects --literal-pathspecs --glob-pathspecs --noglob-pathspecs --icase-pathspecs --paginate reset --hard',
      'git --unknown-future-flag reset --hard',
    ]) assert.match(await discardRefusal(command, f.dir) ?? '', /alterações/i, command);

    for (const command of [
      `git -C${f.dir} restore file`,
      `git --git-dir=${join(f.dir, '.git')} --work-tree=${f.dir} clean -fd`,
      `git --git-dir "${join(f.dir, '.git')}" --work-tree "${f.dir}" reset --hard`,
      `git -C "${f.dir}" --git-dir=.git --work-tree=. clean -fd`,
    ]) assert.match(await discardRefusal(command, tmpdir()) ?? '', /alterações/i, command);

    assert.equal(await discardRefusal('git --no-pager restore --staged file', f.dir), undefined);
    assert.equal(await discardRefusal('git -- reset --hard', f.dir), undefined);
    assert.equal(await discardRefusal('git -C', f.dir), undefined);
    assert.equal(await discardRefusal('git --git-dir', f.dir), undefined);
    assert.equal(await discardRefusal('git --work-tree', f.dir), undefined);
  } finally { f.cleanup(); }
});

test('git global options preserve clean-tree allow cases and stash-first repo matching', async () => {
  const f = fixture();
  const other = fixture();
  try {
    assert.equal(await discardRefusal('git --no-pager reset --hard', f.dir), undefined);
    assert.equal(await discardRefusal('git -c advice.detachedHead=false reset --hard', f.dir), undefined);
    assert.equal(await discardRefusal(`git --git-dir=${join(f.dir, '.git')} --work-tree=${f.dir} clean -fd`, tmpdir()), undefined);

    f.dirty();
    assert.equal(await discardRefusal('git --no-pager stash && git reset --hard', f.dir), undefined);
    assert.equal(await discardRefusal(`git -C "${f.dir}" stash && git -C "${f.dir}" reset --hard`, tmpdir()), undefined);
    assert.equal(await discardRefusal(`git --git-dir=${join(f.dir, '.git')} --work-tree=${f.dir} stash && git --git-dir=${join(f.dir, '.git')} --work-tree=${f.dir} reset --hard`, tmpdir()), undefined);
    assert.match(await discardRefusal(`git -C "${other.dir}" stash && git -C "${f.dir}" reset --hard`, tmpdir()) ?? '', /alterações/i);
    assert.match(await discardRefusal(`git --git-dir=${join(other.dir, '.git')} --work-tree=${other.dir} stash && git --git-dir=${join(f.dir, '.git')} --work-tree=${f.dir} reset --hard`, tmpdir()) ?? '', /alterações/i);
  } finally {
    f.cleanup();
    other.cleanup();
  }
});

test('bash hook refuses global-option discard variants when approvals are disabled', async () => {
  const f = fixture(); try {
    f.dirty();
    const hooks = new Map<string, (...args: any[]) => any>();
    registerEffectApprovals({ on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); } } as unknown as ExtensionAPI, { enabled: false });
    const toolCall = hooks.get('tool_call')!;
    const ctx = { cwd: f.dir, sessionManager: { getSessionId: () => 'test' } };
    for (const command of [
      'git reset --hard',
      'git --no-pager reset --hard',
      'git -c advice.detachedHead=false reset --hard',
      'git -P checkout -- file',
      `git --git-dir=${join(f.dir, '.git')} --work-tree=${f.dir} clean -fd`,
    ]) {
      const result = await toolCall({ toolName: 'bash', input: { command } }, ctx);
      assert.equal(result?.block, true, command);
      assert.match(result?.reason ?? '', /alterações/i, command);
    }
  } finally { f.cleanup(); }
});
