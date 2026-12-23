import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadedCodeProbe, localPackages, mergedCode, mergedTime } from '../src/loaded-code-health.ts';

const LOADED = Date.parse('2026-11-20T22:00:00Z');
const offline = async () => {};
const sec = (iso: string) => Date.parse(iso) / 1000;

test('a package committed after the session loaded its code is a problem naming it and both times', async () => {
  const times: Record<string, number> = { '/p/pi-optchat': sec('2026-11-20T23:51:00Z'), '/p/pi-gitwatch': sec('2026-11-20T21:00:00Z') };
  const result = await loadedCodeProbe(() => ['/p/pi-optchat', '/p/pi-gitwatch', '/p/not-git'], LOADED, repo => times[repo], offline).check() as { ok: boolean; problem?: string };
  assert.equal(result.ok, false);
  assert.match(result.problem!, /pi-optchat \(commit 20\/11 20:51\)/);
  assert.match(result.problem!, /carregou às 20\/11 19:00/);
  assert.doesNotMatch(result.problem!, /pi-gitwatch|not-git/);
  assert.equal(mergedCode(), 'pi-optchat', 'what the idle restart reads');
});

test('code loaded after the newest commit, or no repositories, is fine', async () => {
  assert.equal((await loadedCodeProbe(() => ['/p/a'], LOADED, () => sec('2026-11-20T22:00:00Z'), offline).check() as { ok: boolean }).ok, true);
  assert.equal(mergedCode(), undefined);
  assert.equal((await loadedCodeProbe(() => [], LOADED, () => undefined, offline).check() as { ok: boolean }).ok, true);
});

test('localPackages keeps path packages only', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lcode-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify({ packages: ['/home/x/pi-optchat', 'npm:pi-web-access@1', 'C:/projetos/pi-lsp', 5] }));
  assert.deepEqual(localPackages(file), ['/home/x/pi-optchat', 'C:/projetos/pi-lsp']);
  assert.deepEqual(localPackages(join(dir, 'missing.json')), []);
});

test('only merged code counts: not documentation, not the branch checked out, and what is still only on origin too', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lcode-git-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (date: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, stdio: 'ignore' });
  assert.equal(await mergedTime(dir), undefined, 'not a repository');
  git('2026-11-20T10:00:00Z', 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'index.ts'), 'export {};\n'); git('2026-11-20T10:00:00Z', 'add', '.'); git('2026-11-20T10:00:00Z', 'commit', '-qm', 'code');
  writeFileSync(join(dir, 'README.md'), 'doc\n'); git('2026-11-22T10:00:00Z', 'add', '.'); git('2026-11-22T10:00:00Z', 'commit', '-qm', 'docs');
  git('2026-11-23T10:00:00Z', 'switch', '-qc', 'feat');
  writeFileSync(join(dir, 'b.ts'), 'export {};\n'); git('2026-11-23T10:00:00Z', 'add', '.'); git('2026-11-23T10:00:00Z', 'commit', '-qm', 'feature');
  assert.equal(await mergedTime(dir), sec('2026-11-20T10:00:00Z'));
  git('2026-11-23T10:00:00Z', 'update-ref', 'refs/remotes/origin/main', 'feat');
  assert.equal(await mergedTime(dir), sec('2026-11-23T10:00:00Z'));
});

test('a green probe names when the session loaded its code, which is what proves a reload', async () => {
  const result = await loadedCodeProbe(() => ['/p/a'], Date.parse('2026-11-22T22:00:00-03:00'), () => sec('2026-11-20T22:00:00Z'), offline).check() as { ok: boolean; detail?: string };
  assert.match(result.detail ?? '', /Pi carregou às 22\/11 22:00; o HEAD de todos os pacotes locais é anterior/);
});

test('the default git lookups never block the event loop: the probe answers with a promise', async () => {
  const pending = loadedCodeProbe(() => [process.cwd()], LOADED, undefined, offline).check();
  assert.ok(pending instanceof Promise, 'a synchronous spawn from the big Pi process stalled the loop ~300 ms per round');
  assert.equal(typeof (await pending).ok, 'boolean');
});
