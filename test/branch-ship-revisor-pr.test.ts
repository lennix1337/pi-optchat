import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { IncompletePrHistory, remoteHistory } from '../scripts/ship-pr-history.mjs';
import { reviewRounds } from '../scripts/ship-review.mjs';
import { REVISOR_DAY, BODY, git, fixture, envFor, ship, commitFile, remoteSha, localSha, historicalValue, syntheticPassword, openFixturePr, OFFER_DIFF } from './ship-fixture.ts';

for (const retargeted of [false, true]) test(`Revisor entrega: refuses ${retargeted ? 'a PR retargeted during review' : 'a reused PR on a different base'} before push`, t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh(retargeted ? { prs: [openFixturePr(fx, { headRefName: 'feat/x', baseRefName: 'main' })], settleAfterViews: { count: 1, patch: { baseRefName: 'maintenance' } } }
    : { prs: [openFixturePr(fx, { headRefName: 'feat/x', baseRefName: 'maintenance' })] });
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'fixture', 'a.txt']);
  assert.equal(r.code, 2, r.raw + r.err);
  assert.equal(r.out.error, retargeted ? 'review_head_changed' : 'review_base_mismatch');
  assert.equal(remoteSha(fx, 'feat/x'), '');
  assert.ok(!fx.ghCalls().some(args => ['edit', 'merge'].includes(args[1])));
});

test('Revisor entrega: a rejected push does not edit the existing PR', t => {
  const fx = fixture(); t.after(fx.close);
  const pr = openFixturePr(fx, { headRefName: 'feat/x', baseRefName: 'main' });
  fx.setGh({ prs: [pr] });
  git(fx.origin, ['config', 'receive.denyNonFastForwards', 'true']);
  git(fx.work, ['push', '-q', 'origin', 'main:refs/heads/feat/x']);
  git(fx.work, ['switch', '-qc', 'other']);
  git(fx.work, ['commit', '-q', '--allow-empty', '-m', 'concurrent']);
  git(fx.work, ['push', '-q', 'origin', 'other:refs/heads/feat/x']);
  git(fx.work, ['switch', '-q', 'feat/x']);
  const before = remoteSha(fx, 'feat/x');
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'fixture', 'a.txt', '--title', 'Título novo']);
  assert.equal(r.code, 1, r.raw + r.err);
  assert.equal(r.out.stage, 'push');
  assert.equal(remoteSha(fx, 'feat/x'), before);
  assert.ok(!fx.ghCalls().some(args => args[1] === 'edit'));
  assert.deepEqual(JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0], pr);
});

test('Revisor dogfood: cancels and confirms active auto-merge when the worker is unavailable', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ prs: [openFixturePr(fx, { autoMergeRequest: { enabledAt: '2026-01-31T12:00:00Z' } })] });
  const r = ship(fx, ['--pr', '7'], { SHIP_REVIEW_WORKER: join(fx.dir, 'missing.mjs') });
  assert.equal(r.code, 2, r.raw + r.err);
  assert.equal(r.out.error, 'review_unavailable');
  assert.equal(r.out.previous_auto_merge, 'disabled');
  assert.deepEqual(fx.ghCalls().slice(-2).map(args => args.slice(0, 4)), [['pr', 'merge', '7', '--disable-auto'], ['pr', 'view', '7', '--json']]);
  assert.equal(JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0].autoMergeRequest, null);
});

for (const source of ['history', 'patch', 'names'] as const) test(`Revisor dogfood 3: cancels and confirms auto-merge on unavailable ${source}`, t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ prs: [openFixturePr(fx, {
    autoMergeRequest: { enabledAt: '2026-01-31T12:00:00Z' },
    ...(source === 'history' ? { commits: [{ sha: localSha(fx), patchError: true }] } : { diffError: source }),
  })] });
  const log = join(fx.dir, 'reviewer.log');
  const r = ship(fx, ['--pr', '7'], { FAKE_REVISOR_LOG: log });
  assert.equal(r.code, source === 'history' ? 2 : 1, r.raw + r.err);
  assert.equal(source === 'history' ? r.out.error : r.out.stage, source === 'history' ? 'review_history_unavailable' : 'review_diff');
  assert.equal(r.out.previous_auto_merge, 'disabled');
  assert.deepEqual(fx.ghCalls().slice(-2).map(args => args.slice(0, 4)), [['pr', 'merge', '7', '--disable-auto'], ['pr', 'view', '7', '--json']]);
  assert.equal(JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0].autoMergeRequest, null);
  assert.ok(!existsSync(log));
});

const binaryHistory = [
  { sha: 'ab'.repeat(20), patch: 'diff --git a/cache.bin b/cache.bin\nnew file mode 100644\nindex 0000000..a1b2c3d\nBinary files /dev/null and b/cache.bin differ\n' },
  { patch: 'diff --git a/cache.bin b/cache.bin\ndeleted file mode 100644\nindex a1b2c3d..0000000\nBinary files a/cache.bin and /dev/null differ\n' },
];
test('Revisor dogfood 3: daily refuses history with a binary added and removed', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ prs: [openFixturePr(fx, { state: 'MERGED', mergedAt: '2026-01-31T12:00:00Z', commits: [binaryHistory[0], { ...binaryHistory[1], sha: localSha(fx) }] })] });
  const r = spawnSync(process.execPath, [REVISOR_DAY, '2026-01-31'], { cwd: fx.work, encoding: 'utf8', env: envFor(fx) });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /PR #7:.*histórico incompleto/);
  assert.match(r.stdout, /0 PR\(s\) revisada\(s\)/);
  assert.ok(!fx.ghCalls().some(args => ['edit', 'merge'].includes(args[1])));
});

const privateFolder = 'private-fixture-user@example.invalid';

test('Revisor dogfood 3: refuses a skip reason with PII before publishing', t => {
  const fx = fixture(); t.after(fx.close);
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'fixture', 'a.txt', '--skip-review', `Autorizado por ${privateFolder}`]);
  assert.equal(r.code, 2, r.raw + r.err);
  assert.match(r.raw, /skip_reason_pii:blocker/);
  assert.doesNotMatch(r.raw + r.err, /private-fixture-user|example\.invalid/);
  assert.equal(remoteSha(fx, 'feat/x'), '');
  assert.ok(!fx.ghCalls().some(args => ['create', 'edit', 'merge'].includes(args[1])));
});

test('Revisor dogfood: deterministic blockers omit personal folders from the terminal', t => {
  const fx = fixture(); t.after(fx.close);
  mkdirSync(join(fx.work, privateFolder));
  const path = `${privateFolder}/.env`;
  commitFile(fx, path, `${syntheticPassword}\n`);
  const r = ship(fx, [...BODY, '-m', 'fixture', path, '--dry-run']);
  assert.equal(r.code, 2, r.raw + r.err);
  assert.match(r.raw, /secret_path:blocker/);
  assert.match(r.raw, /plaintext_password:blocker/);
  assert.doesNotMatch(r.raw + r.err, /private-fixture-user|example\.invalid/);
});

test('Revisor dogfood: deterministic advisories omit personal folders from the PR body', t => {
  const fx = fixture(); t.after(fx.close);
  mkdirSync(join(fx.work, privateFolder));
  const path = `${privateFolder}/offer.html`;
  commitFile(fx, path, '<button>Comprar</button>\n');
  const r = ship(fx, [...BODY, '-m', 'fixture', path, '--no-auto']);
  assert.equal(r.code, 0, r.raw + r.err);
  const { body } = JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0];
  assert.match(body, /click_evidence_missing:minor/);
  assert.doesNotMatch(body, /private-fixture-user|example\.invalid/);
});

test('Revisor dogfood 4: refuses a binary added and removed in local history', t => {
  const fx = fixture(); t.after(fx.close);
  writeFileSync(join(fx.work, 'cache.bin'), Buffer.from([0, 0xff, 0x81, ...Buffer.from('fixture payload')]));
  git(fx.work, ['add', 'cache.bin']);
  git(fx.work, ['commit', '-qm', 'add binary']);
  assert.match(git(fx.work, ['show', '--format=', 'HEAD']), /^Binary files .* differ$/m);
  git(fx.work, ['rm', 'cache.bin']);
  git(fx.work, ['commit', '-qm', 'remove binary']);
  const log = join(fx.dir, 'reviewer.log');
  const r = ship(fx, [...BODY, '--no-auto'], { FAKE_REVISOR_LOG: log });
  assert.equal(r.code, 2, r.raw + r.err);
  assert.equal(r.out.error, 'review_history_unavailable');
  assert.ok(!existsSync(log));
  assert.equal(remoteSha(fx, 'feat/x'), '');
});

for (const format of ['plain', 'markdown'] as const) test(`Revisor dogfood 4: daily report scans ${format} credentials inside the generated section`, t => {
  const fx = fixture(); t.after(fx.close);
  const credential = format === 'markdown' ? `- \`${syntheticPassword}\`` : syntheticPassword;
  fx.setGh({ prs: [openFixturePr(fx, { state: 'MERGED', mergedAt: '2026-01-31T12:00:00Z', body: [
    'Descrição.', '<!-- ship:revisor:start -->', '## Revisor', credential, '<!-- ship:revisor:end -->',
  ].join('\n') })] });
  const r = spawnSync(process.execPath, [REVISOR_DAY, '2026-01-31'], { cwd: fx.work, encoding: 'utf8', env: envFor(fx) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PR #7: \[plaintext_password:blocker\]/);
  assert.ok(!r.stdout.includes(syntheticPassword));
});

test('Revisor dogfood 4: never includes a reserved path in findings', t => {
  const fx = fixture(); t.after(fx.close);
  const path = 'internal-account-fixture.txt';
  commitFile(fx, path, `${syntheticPassword}\n`);
  const r = ship(fx, [...BODY, '-m', 'fixture', path, '--dry-run'], { SHIP_REVIEW_POLICY: JSON.stringify({ secretPaths: ['^internal-account-fixture[.]txt$'] }) });
  assert.equal(r.code, 2, r.raw + r.err);
  assert.match(r.raw, /\[secret_path:blocker\]:/);
  assert.match(r.raw, /\[plaintext_password:blocker\]:/);
  assert.doesNotMatch(r.raw + r.err, /internal-account-fixture/);
});

const headSha = 'ab'.repeat(20), headPr = { number: 7, url: 'https://github.com/acme/app/pull/7', headRefOid: headSha };
const readCommits = (commits: { sha: string; patch: string; details?: object }[]) => async (args: string[]) => {
  if (args.includes('--paginate')) return JSON.stringify([commits.map(({ sha }) => ({ sha, commit: { message: 'fixture' } }))]);
  const commit = commits.find(({ sha }) => args[1].endsWith(sha))!;
  return args.length === 3 ? commit.patch : JSON.stringify(commit.details);
};
for (const [name, patch, details, complete] of [
  ['changed files', '\n', { sha: headSha, files: [{ filename: 'settings.txt', status: 'modified' }] }, false],
  ['unknown files', '', { sha: headSha, files: null }, false],
  ['files of another commit', '', { sha: 'cd'.repeat(20), files: [] }, false],
  ['no files', '', { sha: headSha, files: [] }, true],
] as const) test(`Revisor dogfood 5: an empty remote patch with ${name} ${complete ? 'is' : 'is not'} a complete history`, async () => {
  const history = remoteHistory(headPr, readCommits([{ sha: headSha, patch, details }]));
  if (complete) assert.deepEqual(await history, { history: patch, commitMessages: [{ sha: headSha, message: 'fixture' }] });
  else await assert.rejects(history, IncompletePrHistory);
});

test('Revisor dogfood 5: a binary added and removed is not a complete history', async () => {
  await assert.rejects(remoteHistory(headPr, readCommits([{ sha: 'cd'.repeat(20), patch: binaryHistory[0].patch }, { sha: headSha, patch: binaryHistory[1].patch }])), IncompletePrHistory);
});

test('Revisor dogfood 5: an aggregate binary diff cancels queued auto-merge', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ prs: [openFixturePr(fx, {
    commits: [{ sha: localSha(fx), patch: '' }], diff: binaryHistory[0].patch,
    autoMergeRequest: { enabledAt: '2026-01-31T12:00:00Z' },
  })] });
  const log = join(fx.dir, 'reviewer.log');
  const r = ship(fx, ['--pr', '7'], { FAKE_REVISOR_LOG: log });
  assert.equal(r.code, 2, r.raw + r.err);
  assert.equal(r.out.error, 'review_diff_binary');
  assert.equal(r.out.previous_auto_merge, 'disabled');
  assert.deepEqual(fx.ghCalls().slice(-2).map(args => args.slice(0, 4)), [['pr', 'merge', '7', '--disable-auto'], ['pr', 'view', '7', '--json']]);
  assert.equal(JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0].autoMergeRequest, null);
  assert.ok(!existsSync(log));
});

const firstHistorySha = '42'.repeat(20);
for (const source of ['patch', 'message', 'incomplete'] as const) test(`Revisor dogfood: daily report detects ${source} in intermediate history`, t => {
  const fx = fixture(); t.after(fx.close);
  const first = { sha: firstHistorySha, message: source === 'message' ? syntheticPassword : 'fixture', patch: source === 'patch'
    ? `diff --git a/settings.txt b/settings.txt\n--- /dev/null\n+++ b/settings.txt\n@@ -0,0 +1 @@\n+${syntheticPassword}\n` : '' };
  const commit = { sha: localSha(fx), patch: source === 'patch'
    ? `diff --git a/settings.txt b/settings.txt\n--- a/settings.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-${syntheticPassword}\n` : '' };
  fx.setGh({ prs: [openFixturePr(fx, { state: 'MERGED', mergedAt: '2026-01-31T12:00:00Z', commits: source === 'incomplete' ? [first] : [first, commit] })] });
  const r = spawnSync(process.execPath, [REVISOR_DAY, '2026-01-31', '--repo', 'acme/app'], { cwd: fx.work, encoding: 'utf8', env: envFor(fx) });
  assert.equal(r.status, source === 'incomplete' ? 1 : 0, r.stderr);
  if (source === 'incomplete') {
    assert.match(r.stderr, /PR #7:.*histórico incompleto/i);
    assert.match(r.stdout, /0 PR\(s\) revisada\(s\)/);
  } else {
    assert.match(r.stdout, source === 'patch' ? /PR #7: \[plaintext_password:blocker\] settings\.txt:/ : /PR #7: \[plaintext_password:blocker\] Commit /);
  }
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(historicalValue));
  assert.ok(fx.ghCalls().every(args => args[0] === 'api' ? !args.includes('--repo') : ['list', 'diff'].includes(args[1])));
});

test('Revisor prevents --pr from bypassing findings, updates the body and follows the PR', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ prs: [{ number: 1, headRefOid: localSha(fx), state: 'OPEN', url: 'https://github.com/acme/app/pull/1', mergeStateStatus: 'BLOCKED', body: 'Deploy: 2026-01-31T12:00:00Z\nClique /oferta: 2026-01-31T12:05:00Z rc=0', diff: OFFER_DIFF, names: 'offer.html' }] });
  const r = ship(fx, ['--pr', '1']);
  assert.equal(r.code, 3, r.raw + r.err);
  assert.equal(r.out.gitwatch, 'requested');
  assert.match(JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0].body, /## Revisor[\s\S]*deploy_before_click/);
  assert.ok(!fx.ghCalls().some(args => args[1] === 'merge'));
});

test('Revisor blocks git-hook changes after review instead of pushing an unreviewed commit', { skip: process.platform === 'win32' }, t => {
  const fx = fixture(); t.after(fx.close);
  const hook = join(fx.work, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\nprintf changed > a.txt\ngit add a.txt\n');
  chmodSync(hook, 0o755);
  commitFile(fx, 'a.txt');
  const r = ship(fx, [...BODY, '-m', 'fixture', '--all']);
  assert.equal(r.code, 2, r.raw + r.err);
  assert.equal(r.out.error, 'review_snapshot_changed');
  assert.equal(remoteSha(fx, 'feat/x'), '');
});

test('Revisor daily report reads only the selected UTC day and prints fix suggestions', t => {
  const fx = fixture(); t.after(fx.close);
  fx.setGh({ prs: [
    { number: 1, mergedAt: '2026-01-31T12:00:00Z', body: 'Unitários OK', diff: OFFER_DIFF, names: 'offer.html' },
    { number: 2, mergedAt: '2026-02-01T00:00:00Z', body: 'Unitários OK', diff: OFFER_DIFF, names: 'offer.html' },
  ] });
  const r = spawnSync(process.execPath, [REVISOR_DAY, '2026-01-31'], { cwd: fx.work, encoding: 'utf8', env: envFor(fx) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PR #1: \[click_evidence_missing:minor\].* → Clique/);
  assert.match(r.stdout, /PR #1: \[merge_without_evidence:major\]/);
  assert.doesNotMatch(r.stdout, /PR #2/);
  assert.ok(fx.ghCalls().every(args => args[0] === 'api' || ['list', 'diff'].includes(args[1])));
});

test('Revisor: a description rewritten outside ship.mjs keeps the round count and reaches the cap', t => {
  const fx = fixture(); t.after(fx.close);
  const block = '<!-- ship:revisor:start -->\n## Revisor\n\nRodada do Revisor: 2 de 3\n\n- [model_review:major] a.ts:1: velho\n<!-- ship:revisor:end -->';
  fx.setGh({ prs: [openFixturePr(fx, { headRefName: 'feat/x', headRefOid: undefined, body: `Corpo\n\n${block}` })] });
  commitFile(fx, 'a.txt');
  const first = ship(fx, ['-b', 'Corpo', '-m', 'fixture', 'a.txt', '--no-auto']);
  assert.equal(first.code, 0, first.raw + first.err);
  const state = JSON.parse(readFileSync(fx.statePath, 'utf8'));
  assert.equal(reviewRounds(state.prs[0].body), 3);
  state.prs[0].body = 'Reescrito com gh pr edit, sem o bloco do Revisor';
  writeFileSync(fx.statePath, JSON.stringify(state));
  commitFile(fx, 'b.txt');
  const second = ship(fx, ['-b', 'Corpo novo', '-m', 'fixture 2', 'b.txt', '--no-auto']);
  assert.equal(second.code, 0, second.raw + second.err);
  const pr = JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0];
  assert.equal(reviewRounds(pr.body), 4, pr.body);
});

test('Revisor: a new description on an open PR keeps the round count', t => {
  const fx = fixture(); t.after(fx.close);
  const block = '<!-- ship:revisor:start -->\n## Revisor\n\nRodada do Revisor: 2 de 3\n\n- [model_review:major] a.ts:1: velho\n<!-- ship:revisor:end -->';
  fx.setGh({ prs: [openFixturePr(fx, { headRefName: 'feat/x', headRefOid: undefined, body: `Corpo antigo\n\n${block}` })] });
  commitFile(fx, 'a.txt');
  const log = join(fx.dir, 'reviewer.log');
  const r = ship(fx, ['-b', 'Descrição nova com respostas', '-m', 'fixture', 'a.txt', '--no-auto'], { FAKE_REVISOR_LOG: log });
  assert.equal(r.code, 0, r.raw + r.err);
  const pr = JSON.parse(readFileSync(fx.statePath, 'utf8')).prs[0];
  assert.match(pr.body, /^Descrição nova com respostas/);
  assert.equal(reviewRounds(pr.body), 3);
});

