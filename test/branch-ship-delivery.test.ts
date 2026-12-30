import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
  assert.match(r.out.timing ?? '', /^"?commit \d+ms, push \d+ms, gh \d+ms, total \d+ms"?$/, r.raw);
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
