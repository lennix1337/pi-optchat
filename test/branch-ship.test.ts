import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REVISOR_DAY, BODY, PENDING_CI, type Fixture, git, fixture, envFor, ship, commitFile, remoteSha, localSha, reviewModelSection, historicalValue, syntheticPassword, openFixturePr, readReviewPrompt, OFFER_DIFF } from './ship-fixture.ts';

for (const viaHook of [false, true]) test(`Dogfood: refuses a secret in ${viaHook ? 'the final hook-written message' : 'an earlier commit message'}`, { skip: viaHook && process.platform === 'win32' }, t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'history.txt', 'start\n');
  if (viaHook) {
    const hook = join(fx.work, '.git', 'hooks', 'commit-msg');
    writeFileSync(hook, `#!/bin/sh\nprintf '\\n%s\\n' '${syntheticPassword}' >> "$1"\n`);
    chmodSync(hook, 0o755);
  } else {
    git(fx.work, ['add', 'history.txt']);
    git(fx.work, ['commit', '-qm', 'neutral subject', '-m', syntheticPassword]);
  }
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'neutral', 'a.txt']);
  assert.equal(r.code, 2, r.raw + r.err);
  assert.match(r.raw, /plaintext_password.*[Cc]ommit/);
  assert.ok(!r.raw.includes(historicalValue) && !r.err.includes(historicalValue));
  assert.equal(remoteSha(fx, 'feat/x'), '');
});

test('Dogfood: --pr reviews intermediate patches even though the final diff is clean', t => {
  const fx = fixture(); t.after(fx.close);
  const sha = 'a'.repeat(40);
  fx.setGh({ prs: [openFixturePr(fx, { commits: [
    { sha, patch: `diff --git a/transient.txt b/transient.txt\n--- /dev/null\n+++ b/transient.txt\n@@ -0,0 +1 @@\n+${syntheticPassword}\n` },
    { sha: localSha(fx), patch: 'diff --git a/transient.txt b/transient.txt\n--- a/transient.txt\n+++ /dev/null\n' },
  ] })] });
  const r = ship(fx, ['--pr', '7']);
  assert.equal(r.code, 2, r.raw + r.err);
  assert.match(r.raw, /plaintext_password.*transient\.txt/);
  assert.ok(!fx.ghCalls().some(args => args[1] === 'merge'));
});

test('Dogfood: --pr refuses a title change after review', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ prs: [openFixturePr(fx)], settleAfterViews: { count: 1, patch: { title: 'Título diferente' } } });
  const r = ship(fx, ['--pr', '7']);
  assert.equal(r.code, 2, r.raw + r.err);
  assert.equal(r.out.error, 'review_head_changed');
  assert.ok(!fx.ghCalls().some(args => ['edit', 'merge'].includes(args[1])));
});

test('Dogfood: model secret and PII are replaced before printing and saving the finding', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt', 'neutral change\n');
  const email = ['modelo', 'example.invalid'].join('@');
  const r = ship(fx, [...BODY, '-m', 'fixture', 'a.txt'], { FAKE_REVISOR_ANSWER: JSON.stringify({ verdict: 'changes', findings: [
    { kind: 'verification', severity: 'major', file: 'a.txt', line: 1, text: `Anotação: ${email}`, fix: syntheticPassword },
  ] }) });
  assert.equal(r.code, 3, r.raw + r.err);
  const prBody = JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0].body;
  for (const output of [r.raw, prBody]) {
    assert.match(output, /a\.txt:1.*conteúdo sensível omitido/i);
    assert.ok(!output.includes(historicalValue) && !output.includes(email) && !output.includes('example.invalid'));
  }
});

test('Dogfood: a hypothetical write after review is minor, not a model veto', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt', 'neutral change\n');
  const r = ship(fx, [...BODY, '-m', 'fixture', 'a.txt', '--no-auto'], { FAKE_REVISOR_ANSWER: JSON.stringify({ verdict: 'block', findings: [
    { kind: 'hypothetical', severity: 'blocker', file: 'a.txt', line: 1, text: '[hypothetical] Alguém com escrita poderia trocar o head mais tarde.' },
  ] }) });
  assert.equal(r.code, 0, r.raw + r.err);
  assert.equal(r.out.review, 'approve');
  assert.match(r.raw, /model_review:minor/);
});

test('Dogfood: ongoing or stale CI cannot prove an all-green head, while a missing click is advisory', t => {
  const fx = fixture(); t.after(fx.close);
  const current = localSha(fx), stale = 'a'.repeat(40);
  const good = { status: 'COMPLETED', conclusion: 'SUCCESS' };
  fx.setGh({ prs: [
    { number: 1, headRefOid: current, mergedAt: '2026-01-31T12:00:00Z', statusCheckRollup: [good, ...PENDING_CI] },
    { number: 2, headRefOid: current, mergedAt: '2026-01-31T12:00:00Z', statusCheckRollup: [{ ...good, headSha: stale }] },
    { number: 3, headRefOid: current, mergedAt: '2026-01-31T12:00:00Z', statusCheckRollup: [good, { state: 'SUCCESS' }], diff: OFFER_DIFF, names: 'offer.html' },
  ] });
  const r = spawnSync(process.execPath, [REVISOR_DAY, '2026-01-31'], { cwd: fx.work, encoding: 'utf8', env: envFor(fx) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PR #1: \[merge_without_evidence:major\]/);
  assert.match(r.stdout, /PR #2: \[merge_without_evidence:major\]/);
  assert.doesNotMatch(r.stdout, /PR #3: \[merge_without_evidence:/);
  assert.match(r.stdout, /PR #3: \[click_evidence_missing:minor\]/);
});

test('a full local model dry-run neither consults GitHub nor changes Git state', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt', 'Texto da revisão local.\n');
  const head = localSha(fx);
  const index = git(fx.work, ['write-tree']);
  const log = join(fx.dir, 'reviewer.log');
  const r = ship(fx, [...BODY, '-m', 'fixture', 'a.txt', '--dry-run', '--review-model'], { FAKE_REVISOR_LOG: log });
  assert.equal(r.code, 0, r.raw + r.err);
  assert.equal(r.out.review, 'approve');
  assert.match(readReviewPrompt(log).payload.diff, /\+Texto da revisão local\./);
  assert.deepEqual(fx.ghCalls(), []);
  assert.equal(localSha(fx), head);
  assert.equal(git(fx.work, ['write-tree']), index);
  assert.equal(remoteSha(fx, 'feat/x'), '');
  assert.equal(ship(fx, [...BODY, '--review-model']).code, 2);
});

test('Ship hardening: --pr with --body-file names gh pr edit for changing the description', t => {
  const fx = fixture(); t.after(fx.close);
  const body = join(fx.dir, 'body.md');
  writeFileSync(body, 'Problema, mudança e evidência.');
  const r = ship(fx, ['--pr', '12', '--body-file', body]);
  assert.equal(r.code, 2);
  assert.equal(r.out.error, 'conflicting_args');
  assert.match(JSON.stringify(r.out), /gh pr edit 12 --body-file/);
});

test('Ship hardening: --review-model with --pr names the local route in the refusal', t => {
  const fx = fixture(); t.after(fx.close);
  const r = ship(fx, ['--dry-run', '--review-model', '--pr', '12']);
  assert.equal(r.code, 2);
  assert.equal(r.out.error, 'conflicting_args');
  assert.match(String(r.out.hint), /sem --pr.*worktree da branch.*--dry-run --review-model.*-m.*-b/s);
});

for (const staged of [false, true]) test(`Ship hardening: model dry-run refuses check changes to ${staged ? 'index bytes with the same porcelain' : 'porcelain status'}`, t => {
  const fx = fixture(); t.after(fx.close);
  const script = staged ? 'git update-index --assume-unchanged README.md' : 'node check-fixture.cjs';
  writeFileSync(join(fx.work, 'check-fixture.cjs'), "require('node:fs').writeFileSync('generated.txt', 'generated')\n");
  writeFileSync(join(fx.work, 'package.json'), JSON.stringify({ scripts: { check: script } }));
  commitFile(fx, 'a.txt');
  const before = git(fx.work, ['status', '--porcelain']);
  const log = join(fx.dir, 'reviewer.log');
  const r = ship(fx, [...BODY, '-m', 'fixture', 'a.txt', '--dry-run', '--review-model'], { FAKE_REVISOR_LOG: log });
  assert.equal(r.code, 2, r.raw + r.err);
  assert.equal(r.out.error, 'dry_run_check_changed_git');
  assert.equal(existsSync(log), false);
  assert.deepEqual(fx.ghCalls(), []);
  if (staged) assert.equal(git(fx.work, ['status', '--porcelain']), before);
});

test('Ship hardening: reviews and publishes the subject of an existing local commit as the title', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  git(fx.work, ['add', 'a.txt']);
  git(fx.work, ['commit', '-qm', 'Reviewed-subject']);
  const log = join(fx.dir, 'reviewer.log');
  const r = ship(fx, [...BODY, '--no-auto'], { FAKE_REVISOR_LOG: log });
  assert.equal(r.code, 0, r.raw + r.err);
  assert.equal(readReviewPrompt(log).payload.title, 'Reviewed-subject');
  assert.equal(JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0].title, 'Reviewed-subject');
});

test('Ship hardening: refuses a new PR whose commit has no subject', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  git(fx.work, ['add', 'a.txt']);
  git(fx.work, ['commit', '-q', '--allow-empty-message', '-m', '']);
  const r = ship(fx, [...BODY, '--no-auto']);
  assert.equal(r.code, 2, r.raw + r.err);
  assert.equal(r.out.error, 'review_title_missing');
  assert.equal(remoteSha(fx, 'feat/x'), '');
  assert.ok(!fx.ghCalls().some(args => args[1] === 'create'));
});

for (const verdict of ['changes', 'block'] as const) test(`Ship hardening: --pr ${verdict} cancels existing auto-merge`, t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ prs: [openFixturePr(fx, { autoMergeRequest: { enabledAt: '2026-01-31T12:00:00Z' } })] });
  const finding = verdict === 'block' ? { severity: 'blocker', text: '[pii] Dado sensível.' } : { severity: 'major', text: '[verification] Falta verificação.' };
  const r = ship(fx, ['--pr', '7'], { FAKE_REVISOR_ANSWER: JSON.stringify({ verdict, findings: [finding] }) });
  assert.equal(r.code, verdict === 'block' ? 2 : 3, r.raw + r.err);
  assert.equal(r.out.previous_auto_merge, 'disabled');
  assert.deepEqual(fx.ghCalls().filter(args => args[1] === 'merge'), [['pr', 'merge', '7', '--disable-auto']]);
  const pr = JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0];
  assert.equal(pr.autoMergeRequest, null);
  assert.equal(pr.state, 'OPEN');
});

test('Ship hardening: a hook-rewritten neutral message is not pushed', { skip: process.platform === 'win32' }, t => {
  const fx = fixture(); t.after(fx.close);
  const hook = join(fx.work, '.git', 'hooks', 'commit-msg');
  writeFileSync(hook, '#!/bin/sh\nprintf "Assunto reescrito pelo hook\\n" > "$1"\n');
  chmodSync(hook, 0o755);
  commitFile(fx, 'a.txt');
  const log = join(fx.dir, 'reviewer.log');
  const r = ship(fx, [...BODY, '-m', 'fixture', 'a.txt'], { FAKE_REVISOR_LOG: log });
  assert.equal(r.code, 2, r.raw + r.err);
  assert.equal(r.out.error, 'review_commit_message_changed');
  assert.equal(readReviewPrompt(log).payload.commitMessage, `fixture\n\n${BODY[1]}\n`);
  assert.equal(git(fx.work, ['log', '-1', '--format=%s']), 'Assunto reescrito pelo hook');
  assert.equal(remoteSha(fx, 'feat/x'), '');
  assert.ok(!fx.ghCalls().some(args => args[1] === 'create'));
});

test('refuses the default branch without --direct-main, before any effect', t => {
  const fx = fixture(); t.after(fx.close);
  git(fx.work, ['switch', '-q', 'main']);
  commitFile(fx, 'a.txt');
  const before = git(fx.work, ['rev-parse', 'origin/main']);
  const r = ship(fx, ['-m', 'mexe no main', 'a.txt']);
  assert.equal(r.code, 2);
  assert.equal(r.out.status, 'refused');
  assert.equal(r.out.error, 'default_branch');

  assert.equal(r.out.also, 'body_required');
  assert.match(String(r.out.hint), /--branch NOME.*--body-file ARQ/);
  assert.equal(ship(fx, ['-m', 'mexe no main', '-b', 'corpo', 'a.txt']).out.also, undefined, 'with a description only the branch is missing');
  assert.equal(git(fx.work, ['diff', '--cached', '--name-only']), '');
  assert.equal(git(fx.work, ['rev-parse', 'origin/main']), before);
  assert.deepEqual(fx.ghCalls(), []);
});

test('the last output line carries the exit code, so a piped run (| tail) still shows it', t => {
  const fx = fixture(); t.after(fx.close);
  git(fx.work, ['switch', '-q', 'main']);
  commitFile(fx, 'a.txt');
  const refused = ship(fx, ['-m', 'mexe no main', 'a.txt']);
  assert.equal(refused.code, 2);
  assert.equal(refused.raw.trimEnd().split('\n').at(-1), 'rc: 2');
  const dry = ship(fx, ['--dry-run', '-m', 'x', '-b', 'corpo', '--branch', 'feat/rc', 'a.txt']);
  assert.equal(dry.code, 0);
  assert.equal(dry.raw.trimEnd().split('\n').at(-1), 'rc: 0');
});

test('--sync returns to the default branch, fast-forwards it and drops the merged local branch', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  git(fx.work, ['add', '-A']); git(fx.work, ['commit', '-q', '-m', 'feat']);
  git(fx.work, ['push', '-q', 'origin', 'feat/x:main']);
  const r = ship(fx, ['--sync']);
  assert.equal(r.code, 0);
  assert.equal(r.out.status, 'synced');
  assert.equal(r.out.local_branch, 'deleted feat/x');
  assert.equal(git(fx.work, ['branch', '--show-current']), 'main');
  assert.equal(localSha(fx), git(fx.work, ['rev-parse', 'origin/main']));
  assert.equal(r.raw.trimEnd().split('\n').at(-1), 'rc: 0');
});

test('--sync keeps a branch git does not call merged, and refuses a dirty tree before any effect', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  git(fx.work, ['add', '-A']); git(fx.work, ['commit', '-q', '-m', 'unmerged work']);
  const kept = ship(fx, ['--sync']);
  assert.equal(kept.code, 0);
  assert.equal(kept.out.local_branch, 'kept feat/x');
  assert.match(git(fx.work, ['branch', '--list', 'feat/x']), /feat\/x/);
  git(fx.work, ['switch', '-q', 'feat/x']);
  commitFile(fx, 'dirty.txt');
  const refused = ship(fx, ['--sync']);
  assert.equal(refused.code, 2);
  assert.equal(refused.out.error, 'dirty_tree');
  assert.equal(git(fx.work, ['branch', '--show-current']), 'feat/x');
});

function linkedWorktree(fx: Fixture) {
  git(fx.work, ['switch', '-q', 'main']);
  const wt = join(fx.dir, 'wt');
  git(fx.work, ['worktree', 'add', '-q', wt, '-b', 'feat/wt']);
  writeFileSync(join(wt, 'b.txt'), 'b\n');
  git(wt, ['add', '-A']); git(wt, ['commit', '-q', '-m', 'feat in worktree']);
  git(wt, ['push', '-q', 'origin', 'feat/wt:main']);
  return wt;
}

test('--sync from a linked worktree fast-forwards the main checkout and leaves the worktree alone', t => {
  const fx = fixture(); t.after(fx.close);
  const wt = linkedWorktree(fx);
  const r = ship(fx, ['--sync'], {}, wt);
  assert.equal(r.code, 0, r.raw + r.err);
  assert.equal(r.out.status, 'synced');
  assert.equal(r.out.main_checkout, 'fast-forwarded');
  assert.equal(git(fx.work, ['rev-parse', 'HEAD']), git(fx.work, ['rev-parse', 'origin/main']));
  assert.equal(git(wt, ['branch', '--show-current']), 'feat/wt');
  assert.match(r.out.next, /worktree/);
});

test('--sync from a linked worktree reports a dirty main checkout instead of failing', t => {
  const fx = fixture(); t.after(fx.close);
  const wt = linkedWorktree(fx);
  writeFileSync(join(fx.work, 'dirty.txt'), 'x\n');
  const r = ship(fx, ['--sync'], {}, wt);
  assert.equal(r.code, 0, r.raw + r.err);
  assert.equal(r.out.main_checkout, '"skipped: dirty"');
  assert.notEqual(git(fx.work, ['rev-parse', 'HEAD']), git(fx.work, ['rev-parse', 'origin/main']));
});

test('--sync does not combine with commit or PR options', t => {
  const fx = fixture(); t.after(fx.close);
  for (const extra of [['--all', '-m', 'x'], ['--pr', '3'], ['--direct-main'], ['--branch', 'feat/y']]) {
    const r = ship(fx, ['--sync', ...extra]);
    assert.equal(r.code, 2, extra.join(' '));
    assert.equal(r.out.error, 'conflicting_args');
  }
});

for (const { args, error, reason, next } of [
  { args: ['--wait', '121'], error: 'invalid_value', reason: /--wait.*120 segundos/, next: ['--dry-run', '--wait', '120', '-m', 'assunto', '-b', 'descrição'] },
  { args: ['--sync', '-m', 'fixture'], error: 'conflicting_args', reason: /--sync.*-m.*depois do merge/, next: ['--sync'] },
  { args: ['--sync', '--allow-rules'], error: 'conflicting_args', reason: /--sync.*--allow-rules.*depois do merge/, next: ['--sync'] },
  { args: ['--sync', '--base', 'release', '--dry-run', '-m', 'fixture'], error: 'conflicting_args', reason: /--sync.*-m.*depois do merge/, next: ['--sync', '--base', 'release', '--dry-run'] },
]) {
  test(`Ship refuses ${args.join(' ')} before any effect and gives a valid next command`, t => {
    const fx = fixture(); t.after(fx.close);
    commitFile(fx, 'a.txt');
    git(fx.work, ['add', 'a.txt']); git(fx.work, ['commit', '-q', '-m', 'fixture']);
    if (args[0] === '--sync') git(fx.work, ['push', '-q', 'origin', 'feat/x:main']);
    const before = localSha(fx);
    const r = ship(fx, args);
    assert.equal(r.code, 2, r.raw + r.err);
    assert.equal(r.out.status, 'refused');
    assert.equal(r.out.error, error);
    assert.deepEqual(fx.ghCalls(), []);
    assert.equal(localSha(fx), before);
    assert.equal(git(fx.work, ['branch', '--show-current']), 'feat/x');
    assert.equal(git(fx.work, ['status', '--porcelain']), '');
    assert.equal(remoteSha(fx, 'feat/x'), '');
    assert.match(r.out.hint, reason);
    assert.doesNotMatch(r.out.hint, /--skip-review/);
    assert.deepEqual(r.out.hint.match(/node scripts\/ship\.mjs [^"\n]+/g), [`node scripts/ship.mjs ${next.join(' ')}`]);
    const followUp = ship(fx, next);
    assert.equal(followUp.code, 0, followUp.raw + followUp.err);
    if (next.includes('--base')) {
      assert.equal(followUp.out.status, 'dry_run');
      assert.match(followUp.out.plan, /switch release/);
      assert.equal(git(fx.work, ['branch', '--show-current']), 'feat/x');
    }
  });
}

test('Ship help states the maximum --wait value', t => {
  const fx = fixture(); t.after(fx.close);
  const r = ship(fx, ['--help']);
  assert.equal(r.code, 0);
  assert.match(r.raw, /^  --wait S\s+.*máximo 120/m);
});

test('refuses flags that would force a push, skip hooks or merge as admin', t => {
  const fx = fixture(); t.after(fx.close);
  for (const flag of ['--force', '-f', '--force-with-lease', '--no-verify', '--admin', '--delete-branch']) {
    const r = ship(fx, ['-m', 'x', 'a.txt', flag]);
    assert.equal(r.code, 2, flag);
    assert.equal(r.out.error, 'unknown_flag', flag);
    assert.doesNotMatch(JSON.stringify(r.out), /quis dizer/, flag);
  }
  assert.match(JSON.stringify(ship(fx, ['-m', 'x', 'a.txt', '--delete-branch']).out), /ship não apaga branches/);
  assert.deepEqual(fx.ghCalls(), []);
});

test('an unknown flag names the closest valid one', t => {
  const fx = fixture(); t.after(fx.close);
  for (const [flag, want] of [['--pr-title', '--title'], ['--bodyfile', '--body-file'], ['--dryrun', '--dry-run']] as const) {
    const r = ship(fx, ['-m', 'x', 'a.txt', flag]);
    assert.equal(r.out.error, 'unknown_flag', flag);
    assert.match(r.out.hint, new RegExp(`quis dizer ${want}\\?`), flag);
  }
  const far = ship(fx, ['-m', 'x', 'a.txt', '--zzzzzz']);
  assert.doesNotMatch(far.out.hint, /quis dizer/);
});

test('a mistyped bypass flag is never suggested', t => {
  const fx = fixture(); t.after(fx.close);
  for (const flag of ['--no-verfy', '--forcee', '--skip-reviw', '--allow-rule', '--direct-mian', '--admn']) {
    const r = ship(fx, ['-m', 'x', 'a.txt', flag]);
    assert.equal(r.out.error, 'unknown_flag', flag);
    assert.doesNotMatch(r.out.hint, /quis dizer/, flag);
  }
});

test('an ambiguous prefix picks the flag with the smaller edit distance', t => {
  const fx = fixture(); t.after(fx.close);
  const r = ship(fx, ['-m', 'x', 'a.txt', '--bod']);
  assert.match(r.out.hint, /quis dizer --body\?/);
});

test('every flag the parser accepts is suggestable or a declared bypass', () => {
  const src = readFileSync(new URL('../scripts/ship.mjs', import.meta.url), 'utf8');
  const parsed = [...src.slice(src.indexOf('function parseArgs')).matchAll(/arg === '(--[a-z-]+)'/g)].map(m => m[1]);
  const suggested = (src.match(/const SUGGESTED_FLAGS = \[([^\]]+)\]/) as RegExpMatchArray)[1].match(/--[a-z-]+/g) as string[];
  const bypass = ['--allow-rules', '--skip-review', '--direct-main'];
  assert.ok(parsed.length > 20);
  assert.deepEqual(parsed.filter(f => !suggested.includes(f) && !bypass.includes(f) && f !== '--help' ), []);
  assert.deepEqual(suggested.filter(f => bypass.includes(f)), []);
  assert.deepEqual(suggested.filter(f => f !== '--message' && !parsed.includes(f)), []);
});

test('refuses paths without -m before staging anything', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  const r = ship(fx, ['a.txt']);
  assert.equal(r.code, 2);
  assert.equal(r.out.error, 'message_required');
  assert.equal(git(fx.work, ['diff', '--cached', '--name-only']), '');
});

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
