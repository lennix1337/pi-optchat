import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultMonitors } from '../src/prod-health.ts';
import { headTime, loadedCodeProbe, localPackages } from '../src/loaded-code-health.ts';

const LOADED = Date.parse('2026-11-20T22:00:00Z');
const sec = (iso: string) => Date.parse(iso) / 1000;

test('a package committed after the session loaded its code is a problem naming it and both times', async () => {
  const times: Record<string, number> = { '/p/pi-optchat': sec('2026-11-20T23:51:00Z'), '/p/pi-gitwatch': sec('2026-11-20T21:00:00Z') };
  const result = await loadedCodeProbe(() => ['/p/pi-optchat', '/p/pi-gitwatch', '/p/not-git'], LOADED, repo => times[repo]).check() as { ok: boolean; problem?: string };
  assert.equal(result.ok, false);
  assert.match(result.problem!, /pi-optchat \(commit 20\/11 20:51\)/);
  assert.match(result.problem!, /carregou às 20\/11 19:00/);
  assert.doesNotMatch(result.problem!, /pi-gitwatch|not-git/);
});

test('code loaded after the newest commit, or no repositories, is fine', async () => {
  assert.equal((await loadedCodeProbe(() => ['/p/a'], LOADED, () => sec('2026-11-20T22:00:00Z')).check() as { ok: boolean }).ok, true);
  assert.equal((await loadedCodeProbe(() => [], LOADED, () => undefined).check() as { ok: boolean }).ok, true);
});

test('localPackages keeps path packages only and headTime reads a real repository', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lcode-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify({ packages: ['/home/x/pi-optchat', 'npm:pi-web-access@1', 'C:/projetos/pi-lsp', 5] }));
  assert.deepEqual(localPackages(file), ['/home/x/pi-optchat', 'C:/projetos/pi-lsp']);
  assert.deepEqual(localPackages(join(dir, 'missing.json')), []);
  assert.equal(await headTime(dir), undefined);
  assert.ok((await headTime(process.cwd()) ?? 0) > 1_700_000_000);
});

test('the monitor wakes the agent to reload and posts nothing to Slack', () => {
  const monitor = defaultMonitors().find(m => /loaded-code/.test(String(m.health.file ?? '')));
  assert.ok(monitor, 'registered');
  assert.equal(monitor.wakes, true);
  assert.equal(monitor.slack, false);
  assert.match(monitor.wakeNote!, /self_reload/);
});

test('headTime ignores commits that only touch documentation: a reload would load nothing new', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lcode-git-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (date: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, stdio: 'ignore' });
  git('2026-11-20T10:00:00Z', 'init', '-q');
  writeFileSync(join(dir, 'index.ts'), 'export {};\n'); git('2026-11-20T10:00:00Z', 'add', '.'); git('2026-11-20T10:00:00Z', 'commit', '-qm', 'code');
  writeFileSync(join(dir, 'README.md'), 'doc\n'); git('2026-11-22T10:00:00Z', 'add', '.'); git('2026-11-22T10:00:00Z', 'commit', '-qm', 'docs');
  assert.equal(await headTime(dir), sec('2026-11-20T10:00:00Z'));
});

test('a green probe names when the session loaded its code, which is what proves a reload', async () => {
  const result = await loadedCodeProbe(() => ['/p/a'], Date.parse('2026-11-22T22:00:00-03:00'), () => sec('2026-11-20T22:00:00Z')).check() as { ok: boolean; detail?: string };
  assert.match(result.detail ?? '', /Pi carregou às 22\/11 22:00; o HEAD de todos os pacotes locais é anterior/);
});

test('a checkout parked on a feature branch says so, so the alert is not read as an unreloaded merge', async () => {
  const run = (branch: string | undefined) => loadedCodeProbe(() => ['/p/pi-optchat'], LOADED, () => sec('2026-11-20T23:51:00Z'), () => branch).check() as Promise<{ problem?: string }>;
  assert.match((await run('fix/x')).problem!, /checkout no branch fix\/x: volte a main/);
  assert.doesNotMatch((await run('main')).problem!, /checkout no branch/);
  assert.doesNotMatch((await run(undefined)).problem!, /checkout no branch/);
});

test('an unmerged commit on a parked feature branch is not stale loaded code: main decides', async () => {
  const times = (_repo: string, ref?: string) => ref === 'main' ? sec('2026-11-20T21:00:00Z') : ref === undefined ? sec('2026-11-20T23:51:00Z') : undefined;
  const run = (branch: string) => loadedCodeProbe(() => ['/p/pi-optchat'], LOADED, times, () => branch).check() as Promise<{ ok: boolean }>;
  assert.equal((await run('test/effect-helpers')).ok, true, 'a just-opened PR branch woke a wake asking for a reload');
  assert.equal((await run('main')).ok, false);
});

test('a parked feature branch falls back to master, then origin/main, when main is absent', async () => {
  const only = (name: string) => (_repo: string, ref?: string) => ref === name ? sec('2026-11-20T21:00:00Z') : ref === undefined ? sec('2026-11-20T23:51:00Z') : undefined;
  for (const name of ['master', 'origin/main']) assert.equal(((await loadedCodeProbe(() => ['/p/x'], LOADED, only(name), () => 'feat').check()) as { ok: boolean }).ok, true, name);
});

test('a parked feature branch measures the newest default ref, so a stale local main hides no merged code', async () => {
  const refs = (_repo: string, ref?: string) => ref === 'main' ? sec('2026-11-20T21:00:00Z') : ref === 'origin/main' ? sec('2026-11-20T23:51:00Z') : undefined;
  assert.equal(((await loadedCodeProbe(() => ['/p/x'], LOADED, refs, () => 'feat').check()) as { ok: boolean }).ok, false);
});

test('headTime reads the named ref, not the checkout', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lcode-ref-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (date: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, stdio: 'ignore' });
  git('2026-11-20T10:00:00Z', 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.ts'), 'export {};\n'); git('2026-11-20T10:00:00Z', 'add', '.'); git('2026-11-20T10:00:00Z', 'commit', '-qm', 'base');
  git('2026-11-20T10:00:00Z', 'switch', '-qc', 'feat');
  writeFileSync(join(dir, 'b.ts'), 'export {};\n'); git('2026-11-22T10:00:00Z', 'add', '.'); git('2026-11-22T10:00:00Z', 'commit', '-qm', 'feature');
  assert.equal(await headTime(dir), sec('2026-11-22T10:00:00Z'));
  assert.equal(await headTime(dir, 'main'), sec('2026-11-20T10:00:00Z'));
});

test('the branch label stays when main itself moved past the load', async () => {
  const run = (branch: string | undefined) => loadedCodeProbe(() => ['/p/pi-optchat'], LOADED, () => sec('2026-11-20T23:51:00Z'), () => branch).check() as Promise<{ problem?: string }>;
  assert.match((await run('fix/x')).problem!, /checkout no branch fix\/x/);
  assert.doesNotMatch((await run('main')).problem!, /checkout no branch/);
  assert.doesNotMatch((await run(undefined)).problem!, /checkout no branch/);
});

test('the default git lookups never block the event loop: the probe answers with a promise', async () => {
  const pending = loadedCodeProbe(() => [process.cwd()], LOADED).check();
  assert.ok(pending instanceof Promise, 'a synchronous spawn from the big Pi process stalled the loop ~300 ms per round');
  assert.equal(typeof (await pending).ok, 'boolean');
});
