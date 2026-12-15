import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error plain .mjs script without types
import { intentOf, parseArgs, summarize } from '../scripts/exec-waste.mjs';

const row = (min: number, name: string, target: string, cls = 'ok', ms = 100, extra = {}) =>
  ({ at: new Date(Date.UTC(2026, 10, 7, 3, min)).toISOString(), source: 'tool', name, target, class: cls, ms, ...extra });

test('intent ignores the cd prefix and everything after the second word', () => {
  assert.equal(intentOf(row(0, 'bash', 'cd C:/x && node scripts/ship.mjs -m a --all')), 'bash node scripts/ship.mjs');
  assert.equal(intentOf(row(0, 'read', 'C:/x/a.ts')), 'read C:/x/a.ts');
});

test('bash intent is the command that does the work, not the heredoc, cd or in-place edit before it', () => {
  const cmd = ["cd C:/x && cat > $TEMP/body.md <<'EOF'", '## Problema', 'node not a command; gh pr merge', 'EOF', 'node scripts/ship.mjs -m a -b $TEMP/body.md'].join('\n');
  assert.equal(intentOf(row(0, 'bash', cmd)), 'bash node scripts/ship.mjs');
  assert.equal(intentOf(row(0, 'bash', "cd C:/x && sed -i 's/a/b/' f.ts && npx tsc --noEmit")), 'bash npx tsc');
  assert.equal(intentOf(row(0, 'bash', 'cat > f.ts')), 'bash cat >');
});

test('bash intent skips the account and status preflights that come before the real work', () => {
  assert.equal(intentOf(row(0, 'bash', 'cd C:/x && gh auth status --hostname github.com 2>&1 | grep Active; gh pr merge 9 --squash')), 'bash gh pr');
  assert.equal(intentOf(row(0, 'bash', 'gh auth status --hostname github.com && gh run download 1')), 'bash gh run');
  assert.equal(intentOf(row(0, 'bash', 'git status -sb | head -3; git switch main')), 'bash git switch');
  assert.equal(intentOf(row(0, 'bash', 'gh auth status')), 'bash gh auth');
});

test('a failure and the retry of the same intent are waste; an unrelated call is not', () => {
  const s = summarize([
    row(0, 'bash', 'node scripts/ship.mjs -m a', 'error', 800, { detail: 'default_branch' }),
    row(2, 'bash', 'node scripts/ship.mjs -m b --branch x', 'ok', 5000),
    row(3, 'read', 'a.ts'),
  ]);
  assert.equal(s.calls, 3); assert.equal(s.bad, 1); assert.equal(s.retryCalls, 1);
  assert.equal(s.wasteSeconds, 5.8);
  assert.deepEqual(s.topFailures[0], { key: 'error: bash node scripts/ship.mjs', calls: 1, seconds: 0.8, sample: 'default_branch' });
});

test('a retry after the window, background rows and rows before since are ignored', () => {
  const s = summarize([
    row(0, 'bash', 'gh pr list', 'timeout', 9000),
    row(30, 'bash', 'gh pr list', 'ok', 700),
    { ...row(31, 'bash', 'gh pr list', 'error'), source: 'background' },
    row(-60, 'bash', 'gh pr list', 'error'),
  ], Date.UTC(2026, 10, 7, 3, 0));
  assert.equal(s.calls, 2); assert.equal(s.retryCalls, 0); assert.equal(s.wasteSeconds, 9);
});

test('tools rank by failures with their failure rate', () => {
  const s = summarize([row(0, 'zoom', '1', 'error'), row(1, 'zoom', '2', 'ok'), row(2, 'bash', 'ls', 'ok')]);
  assert.deepEqual(s.tools, [{ name: 'zoom', calls: 2, bad: 1, badPct: 50, seconds: 0.2 }]);
});

test('exec-waste takes --since and --dir and refuses what it would otherwise read as a path', () => {
  const home = '/h', now = Date.parse('2026-11-08T00:00:00Z');
  assert.equal(parseArgs(['--since=2026-11-07T12:00Z'], home, now).since, Date.parse('2026-11-07T12:00Z'));
  assert.equal(parseArgs(['--since', '2026-11-07T12:00Z', '--dir=/x'], home, now).dir, '/x');
  assert.deepEqual(parseArgs(['', '2026-11-07T12:00Z'], home, now), { dir: parseArgs([], home, now).dir, since: Date.parse('2026-11-07T12:00Z') });
  assert.throws(() => parseArgs(['--sinse=2026-11-07'], home, now), /unknown option --sinse/);
  assert.throws(() => parseArgs(['--since=ontem'], home, now), /not a date: ontem/);
});

test('exec-waste defaults to the last selected profile, not a personal account', () => {
  const home = mkdtempSync(join(tmpdir(), 'exec-profile-'));
  try {
    mkdirSync(join(home, '.optchat'));
    writeFileSync(join(home, '.optchat', 'last-profile'), 'example\n');
    assert.equal(parseArgs([], home).dir, join(home, '.optchat', 'profiles', 'example'));
    assert.equal(parseArgs([], '/unused', Date.now(), join(home, '.optchat')).dir, join(home, '.optchat', 'profiles', 'example'));
    writeFileSync(join(home, '.optchat', 'last-profile'), '../escape');
    assert.throws(() => parseArgs([], home), /Invalid last-profile/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('exec-waste exits 2 with the usage instead of printing zeros for a directory with no log', () => {
  const run = spawnSync(process.execPath, ['scripts/exec-waste.mjs', '--dir=' + process.cwd() + '/does-not-exist'], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /no exec-log rows in .*usage: exec-waste.mjs/);
  assert.equal(run.stdout, '');
});

test('exec-waste --help prints the usage on stdout and exits 0', () => {
  const run = spawnSync(process.execPath, ['scripts/exec-waste.mjs', '--help'], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /usage: exec-waste.mjs/);
  assert.equal(run.stderr, '');
});

test('refusals rank by their reason, not by the command they stopped', () => {
  const why = 'Não executado: rode o ripwire antes da primeira escrita';
  const s = summarize([
    row(0, 'bash', 'git commit -m a', 'refused', 0, { detail: why }),
    row(1, 'edit', 'a.ts', 'refused', 0, { detail: why }),
    row(2, 'bash', 'sleep 30', 'refused', 0, { detail: 'Não executado: sleep 30 não espera' }),
    row(3, 'bash', 'ls', 'error', 0, { detail: 'boom' }),
    row(4, 'bash', 'pwd', 'refused', 0),
  ]);
  assert.equal(s.refusalReasons.reduce((n: number, r: { calls: number }) => n + r.calls, 0), s.byClass.refused);
  assert.deepEqual(s.refusalReasons.slice(0, 2).map((r: { key: string; calls: number }) => [r.key, r.calls]), [
    ['Não executado: rode o ripwire antes da primeira escrita', 2],
    ['Não executado: sleep N não espera', 1],
  ]);
  const long = 'x'.repeat(200);
  const t = summarize([row(0, 'bash', 'a', 'refused', 0, { detail: long + 'A' }), row(1, 'bash', 'b', 'refused', 0, { detail: long + 'B' })]);
  assert.equal(t.refusalReasons.length, 2);
});
