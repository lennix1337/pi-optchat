import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BODY, PENDING_CI, git, fixture, ship, commitFile, remoteSha, localSha, reviewModelSection } from './ship-fixture.ts';

test('commits only the selected paths, pushes, opens the PR and queues auto-merge', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  commitFile(fx, 'b.txt');
  git(fx.work, ['add', 'b.txt']);
  const trace = join(fx.dir, 'trace.log');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt'], { GIT_TRACE2_EVENT: trace });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.status, 'queued');
  assert.equal(r.out.branch, 'feat/x');
  assert.equal(r.out.pr, '1');
  assert.equal(r.out.url, '"https://github.com/acme/app/pull/1"', 'a URL holds colons, so it is quoted');
  assert.equal(r.out.auto_merge, 'queued');
  assert.equal(git(fx.work, ['show', '--name-only', '--format=', 'HEAD']), 'a.txt');
  assert.equal(git(fx.work, ['diff', '--cached', '--name-only']), 'b.txt', 'an unrelated staged file stays staged');
  assert.equal(remoteSha(fx, 'feat/x'), localSha(fx));
  const calls = fx.ghCalls().map(args => args.join(' '));
  assert.equal(calls[0], 'pr view feat/x --json number,url,state,mergeStateStatus,autoMergeRequest,statusCheckRollup,headRefOid,title,body,baseRefName,headRefName');
  const create = fx.ghCalls()[1];
  assert.deepEqual(create, ['pr', 'create', '--title', 'feat: a', '--body-file', create[5], '--base', 'main', '--head', 'feat/x']);
  const state = JSON.parse(readFileSync(fx.statePath, 'utf8'));
  assert.equal(state.prs[0].body, `Problema: a.txt faltava. Mudança: cria a.txt. Evidência: teste.\n\n${reviewModelSection(r.out.review_model)}\n`, 'the PR carries the description and reviewer model');
  assert.equal(existsSync(create[5]), false, 'the description file is removed');
  assert.match(git(fx.work, ['log', '-1', '--format=%b']), /Problema: a.txt faltava/, 'the commit carries it too');
  assert.equal(calls.at(-1), 'pr view 1 --json number,url,state,mergeStateStatus,autoMergeRequest,statusCheckRollup,headRefOid,title,body,baseRefName,headRefName');
  assert.ok(calls.includes(`pr merge 1 --squash --auto --match-head-commit ${localSha(fx)}`));
  assert.equal(r.out.gitwatch, 'requested');
  const follow = join(fx.dir, 'gitwatch', 'follow', 'acme__app#1.json');
  assert.deepEqual(JSON.parse(readFileSync(follow, 'utf8')), { repo: 'acme/app', pr: 1 }, 'the poller is asked to follow the PR, so its merge wakes the agent');
  const traced = existsSync(trace) ? readFileSync(trace, 'utf8') : '';
  assert.ok(traced.includes('"commit"'), 'git ran through the trace');
  for (const forbidden of ['--no-verify', '--force', '--admin']) assert.equal(traced.includes(forbidden) || calls.join(' ').includes(forbidden), false, forbidden);
});

test('--subscriber names the worker run in the follow request, so red CI of its PR goes back to it', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', '--subscriber', 'run-7f3', 'a.txt']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(readFileSync(join(fx.dir, 'gitwatch', 'follow', 'acme__app#1.json'), 'utf8')), { repo: 'acme/app', pr: 1, subscriber: 'run-7f3' });
});

test('--subscriber with an unsafe label is refused before anything is pushed', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', '--subscriber', 'a b;rm', 'a.txt']);
  assert.equal(r.code, 2);
  assert.equal(r.out.error, 'invalid_value');
  assert.deepEqual(fx.ghCalls(), []);
});

test('a description that closes an issue by keyword is refused: a fix not yet reproduced says refs #N', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  for (const body of ['Corrige o bug. Fixes #12', 'closes #3', 'Resolved #7', 'fixes lennix1337/Genexus18MCP#994']) {
    const r = ship(fx, ['-m', 'feat: a', '-b', body, 'a.txt']);
    assert.equal(r.code, 2, body);
    assert.equal(r.out.error, 'closing_keyword', body);
  }
  assert.equal(git(fx.work, ['ls-remote', 'origin', 'refs/heads/feat/x']), '');
  assert.ok(!fx.ghCalls().some(args => args[1] === 'create'));
  const ok = ship(fx, ['-m', 'feat: a', '-b', 'Problema: x. refs #12. Prefixes #4 não fecha.', 'a.txt']);
  assert.notEqual(ok.out.error, 'closing_keyword', 'refs #N is the sanctioned form');
  const proven = ship(fx, ['-m', 'feat: b', '--closes-verified', '-b', 'Fixes #12; reproduzido e passando em KBTeste.', '--no-auto', 'a.txt']);
  assert.notEqual(proven.out.error, 'closing_keyword', '--closes-verified acknowledges the reproduction');
});

test('a failing npm check script is refused before staging, committing or pushing', t => {
  const fx = fixture(); t.after(fx.close);
  writeFileSync(join(fx.work, 'package.json'), JSON.stringify({ scripts: { check: 'node -e "console.error(\'lint: comment at a.ts:1\'); process.exit(1)"' } }));
  commitFile(fx, 'a.txt');
  const r = ship(fx, ['-m', 'feat: a', ...BODY, 'a.txt']);
  assert.equal(r.code, 1, r.raw);
  assert.equal(r.out.stage, 'check');
  assert.match(r.out.detail ?? '', /lint: comment at a\.ts:1/);
  assert.equal(git(fx.work, ['diff', '--cached', '--name-only']), '');
  assert.equal(git(fx.work, ['ls-remote', 'origin', 'refs/heads/feat/x']), '');
});

test('a new PR without a description is refused before staging, committing or pushing', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  const r = ship(fx, ['-m', 'feat: a', 'a.txt']);
  assert.equal(r.code, 2);
  assert.equal(r.out.error, 'body_required');
  assert.equal(git(fx.work, ['diff', '--cached', '--name-only']), '');
  assert.equal(git(fx.work, ['ls-remote', 'origin', 'refs/heads/feat/x']), '');
  assert.ok(!fx.ghCalls().some(args => args[1] === 'create'));
  assert.equal(ship(fx, ['-m', 'feat: a', '-b', '  ', 'a.txt']).out.error, 'body_required', 'a blank description is no description');
});

test('--title names the PR when it ships existing commits', t => {
  const fx = fixture(); t.after(fx.close);
  writeFileSync(join(fx.work, 'a.txt'), 'a\n');
  git(fx.work, ['add', 'a.txt']); git(fx.work, ['commit', '-q', '-m', 'wip: first']);
  writeFileSync(join(fx.work, 'b.txt'), 'b\n');
  git(fx.work, ['add', 'b.txt']); git(fx.work, ['commit', '-q', '-m', 'wip: second']);
  const r = ship(fx, ['--title', 'feat: relatório com dois commits', ...BODY]);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0].title, 'feat: relatório com dois commits');
  assert.equal(ship(fx, ['--title', '  ', ...BODY]).out.error, 'invalid_value');
  assert.equal(ship(fx, ['--title', 'x', '--pr', '1']).out.error, 'conflicting_args');
});

test('--title with shell metacharacters is refused when gh is a Windows .cmd shim, before any PR is created', t => {
  const fx = fixture(); t.after(fx.close);
  writeFileSync(join(fx.work, 'a.txt'), 'a\n');
  git(fx.work, ['add', 'a.txt']); git(fx.work, ['commit', '-q', '-m', 'wip: first']);
  const r = ship(fx, ['--title', 'feat: a & calc "b" %PATH%', ...BODY]);
  if (process.platform !== 'win32') return assert.equal(r.code, 0, r.err);
  assert.equal(r.out.error, 'unsafe_argument', 'the fixture gh.cmd runs through a shell');
  assert.ok(!fx.ghCalls().some(args => args[1] === 'create'));
});

test('a re-run reuses the open PR and creates nothing', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ prs: [{ number: 7, url: 'https://github.com/acme/app/pull/7', state: 'OPEN', headRefName: 'feat/x', mergeStateStatus: 'BLOCKED', autoMergeRequest: null, statusCheckRollup: PENDING_CI }] });
  git(fx.work, ['push', '-q', '-u', 'origin', 'feat/x']);
  const r = ship(fx, []);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.status, 'queued');
  assert.equal(r.out.pr, '7');
  assert.equal(r.out.push, 'up_to_date');
  assert.equal(r.out.commit, undefined);
  assert.ok(!fx.ghCalls().some(args => args[1] === 'create'));
});

test('--pr queues auto-merge of an existing PR without git or PR creation', t => {
  const fx = fixture(); t.after(fx.close);
  const sha = localSha(fx);
  fx.setGh({ prs: [{ number: 9, url: 'https://github.com/acme/app/pull/9', state: 'OPEN', headRefName: 'feat/y', headRefOid: sha, mergeStateStatus: 'BLOCKED', autoMergeRequest: null, statusCheckRollup: PENDING_CI }] });
  const r = ship(fx, ['--pr', '9']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.status, 'queued');
  const calls = fx.ghCalls();
  assert.deepEqual(calls.filter(args => args[0] === 'api'), [
    ['api', '--paginate', '--slurp', 'repos/acme/app/pulls/9/commits'],
    ['api', `repos/acme/app/commits/${sha}`, '--header=Accept:application/vnd.github.diff'],
    ['api', `repos/acme/app/commits/${sha}`],
  ]);
  assert.deepEqual(calls.filter(args => args[0] === 'pr').map(args => args.slice(0, 2).join(' ')), ['pr view', 'pr diff', 'pr diff', 'pr view', 'pr edit', 'pr view', 'pr view', 'pr merge', 'pr view']);
});

test('checks not reported yet, and a merge that would land at once: reported, not queued', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ defaults: { mergeStateStatus: 'CLEAN', checks: [] } });
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt', '--wait', '1']);
  assert.equal(r.code, 3);
  assert.equal(r.out.status, 'not_queued');
  assert.equal(r.out.reason, 'checks_not_reported');
  assert.equal(r.out.checks, 'none reported');
  assert.match(r.out.next, /--pr 1/);
  assert.ok(!fx.ghCalls().some(args => args[1] === 'merge'), 'no merge request is sent');
});

test('a PR whose checks show up a moment after it opens is re-read within a second, not after a long pause', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ defaults: { mergeStateStatus: 'CLEAN', checks: [] }, settleAfterViews: { count: 1, patch: { mergeStateStatus: 'BLOCKED', statusCheckRollup: PENDING_CI } } });
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt']);
  assert.equal(r.out.status, 'queued', r.err);
  const times: number[] = JSON.parse(readFileSync(fx.statePath, 'utf8')).viewTimes;
  assert.ok(times.length >= 2, 'the PR was read again');
  assert.ok(times[1] - times[0] < 1800, `second read came ${times[1] - times[0]} ms after the first`);
});

test('a dropped connection on the PR lookup is retried once instead of failing after the commit', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ viewDrops: 1 });
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt']);
  assert.equal(r.out.status, 'queued', r.raw + r.err);
  assert.ok(fx.ghCalls().filter(args => args[1] === 'view').length >= 2, 'the lookup ran again');
});

test('CLEAN with checks still running would merge at once, so it is not queued', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ defaults: { mergeStateStatus: 'CLEAN', checks: PENDING_CI } });
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt']);
  assert.equal(r.code, 3);
  assert.equal(r.out.reason, 'merge_would_be_immediate');
  assert.equal(r.out.checks, '0 pass / 1 pending / 0 fail');
  assert.ok(!fx.ghCalls().some(args => args[1] === 'merge'));

  // external: GitHub auto-merge cannot queue without a required check.
  assert.doesNotMatch(r.out.next, /ship\.mjs --pr/);
  assert.match(r.out.next, /gh pr merge 1 --squash/);
});

test('CLEAN with every check already green merges now: auto-merge cannot queue and nothing is left to validate', t => {
  const fx = fixture(); t.after(fx.close);
  const green = [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }];
  fx.setGh({ defaults: { mergeStateStatus: 'CLEAN', checks: green } });
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.status, 'merged');
  assert.ok(fx.ghCalls().some(args => args[1] === 'merge' && args.includes('--squash') && !args.includes('--auto')), 'a direct squash merge ran');
});

test('a failing check is reported and blocks the queue', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ defaults: { mergeStateStatus: 'BLOCKED', checks: [{ __typename: 'CheckRun', name: 'billing', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }] } });
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt']);
  assert.equal(r.code, 3);
  assert.equal(r.out.reason, 'checks_failed');
  assert.equal(r.out.detail, 'billing');
  assert.ok(!fx.ghCalls().some(args => args[1] === 'merge'));
});

test('a repository that disables auto-merge is reported as not queued', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ autoMerge: 'disabled' });
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt']);
  assert.equal(r.code, 3);
  assert.equal(r.out.status, 'not_queued');
  assert.equal(r.out.reason, 'auto_merge_disabled');
  assert.equal(r.out.pr, '1', 'the PR is open even though auto-merge is not queued');
});

test('--no-auto opens the PR and leaves auto-merge alone', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt', '--no-auto']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.status, 'pr_open');
  assert.equal(r.out.auto_merge, 'skipped');
  assert.ok(!fx.ghCalls().some(args => args[1] === 'merge'));
});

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

test('a shipped branch reports where the time went: commit, push, gh', t => {
  const fx = fixture(); t.after(fx.close);
  git(fx.work, ['switch', '-c', 'feat/timing']);
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'feat: a', 'a.txt']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out.timing ?? '', /^"?commit \d+ms, push \d+ms, gh \d+ms, total \d+ms"?$/, r.raw);
});
