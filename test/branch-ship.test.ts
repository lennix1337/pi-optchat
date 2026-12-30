import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REVISOR_DAY, BODY, PENDING_CI, type Fixture, git, fixture, envFor, ship, commitFile, remoteSha, localSha, historicalValue, syntheticPassword, openFixturePr, readReviewPrompt, OFFER_DIFF } from './ship-fixture.ts';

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
  assert.equal(r.raw.trimEnd().split('\n').at(-1), 'rc: 2', 'a piped run (| tail) still shows the exit code');

  assert.equal(r.out.also, 'body_required');
  assert.match(String(r.out.hint), /--branch NOME.*--body-file ARQ/);
  assert.equal(ship(fx, ['-m', 'mexe no main', '-b', 'corpo', 'a.txt']).out.also, undefined, 'with a description only the branch is missing');
  assert.equal(git(fx.work, ['diff', '--cached', '--name-only']), '');
  assert.equal(git(fx.work, ['rev-parse', 'origin/main']), before);
  assert.deepEqual(fx.ghCalls(), []);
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
