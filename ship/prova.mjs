import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const windows = process.platform === 'win32', me = fileURLToPath(import.meta.url), state = process.env.PROVA_GH;
const read = file => existsSync(file) ? readFileSync(file, 'utf8') : '';

if (state && (windows ? basename(process.execPath) === 'gh.exe' : process.argv[2] === 'gh')) {
  const args = windows ? [basename(process.argv[1]), ...process.argv.slice(2)] : process.argv.slice(3), pr = JSON.parse(read(state));
  const flag = name => args[args.indexOf(name) + 1], save = () => writeFileSync(state, JSON.stringify(pr)), body = () => readFileSync(flag('--body-file') === '-' ? 0 : flag('--body-file'), 'utf8');
  appendFileSync(`${state}.log`, `${JSON.stringify(args)}\n`);
  if (args[0] === 'api') process.stdout.write(args.includes('--slurp') ? JSON.stringify([[{ sha: pr.headRefOid, commit: { message: 'feat: a' } }]]) : pr.diff);
  else if (args[1] === 'create') { Object.assign(pr, { number: 7, state: 'OPEN', url: 'https://github.com/acme/app/pull/7', title: flag('--title'), body: body(), headRefOid: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim() }); save(); console.log(pr.url); }
  else if (args[1] === 'edit') { pr.body = body(); save(); }
  else if (args[1] === 'merge') { if (args.includes('--auto')) pr.autoMergeRequest = {}; else if (args.includes('--disable-auto')) pr.autoMergeRequest = null; else pr.state = 'MERGED'; save(); }
  else if (args[1] === 'diff') process.stdout.write(args.includes('--name-only') ? 'a.txt\n' : pr.diff);
  else if (!pr.number) { console.error('no pull requests found'); process.exit(1); }
  else { process.stdout.write(JSON.stringify(pr)); if (pr.moves && --pr.moves === 0) pr.headRefOid = 'b'.repeat(40); save(); }
  process.exit(0);
}
if (process.argv[2] === '--model') { readFileSync(0); if (process.env.PROVA_SWITCH) spawnSync('git', ['-C', process.env.PROVA_SWITCH, 'switch', '-qc', 'outra']); console.log(process.env.PROVA_VERDICT ?? '{"verdict":"approve","findings":[]}'); process.exit(0); }
if (!process.env.PROGRAMA || state) process.exit(state ? undefined : (console.error('PROGRAMA=<program> node --experimental-transform-types ship/prova.mjs: proves in throwaway repositories, with a false gh, what must never go wrong'), 2));

const root = mkdtempSync(join(tmpdir(), 'prova-ship-')), exe = windows ? '.exe' : '', tools = join(root, 'bin'), PENDING = [{ name: 'ci', status: 'IN_PROGRESS', conclusion: null }], DONE = [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }], RED = [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }];
const place = (from, to) => { try { linkSync(from, to); } catch { copyFileSync(from, to); } };
mkdirSync(tools);
for (const name of ['ship', 'local-verify']) { copyFileSync(process.env.PROGRAMA, join(tools, name + exe)); chmodSync(join(tools, name + exe), 0o755); }
if (windows) { place(process.execPath, join(tools, 'gh.exe')); writeFileSync(join(tools, 'npm.cmd'), '@cmd /c %PROVA_NPM%\r\n'); }
else { writeFileSync(join(tools, 'gh'), `#!/bin/sh\nexec '${process.execPath}' '${me}' gh "$@"\n`, { mode: 0o755 }); writeFileSync(join(tools, 'npm'), '#!/bin/sh\neval "$PROVA_NPM"\n', { mode: 0o755 }); }
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:GIT_|GH_|SHIP_|PI_|OPTCHAT_|PROGRAMA$|HOME$|USERPROFILE$|NODE_OPTIONS$)/i.test(k)));
const path = Object.keys(clean).find(k => k.toUpperCase() === 'PATH');

let number = 0;
function place_of(pr = {}) {
  const dir = join(root, String(++number)), work = join(dir, 'work'), home = join(dir, 'home'), file = join(dir, 'pr.json');
  mkdirSync(home, { recursive: true }); writeFileSync(join(home, '.gitconfig'), '[user]\nname = Prova\nemail = prova@test.invalid\n[init]\ndefaultBranch = main\n[core]\nautocrlf = false\n');
  const base = { ...clean, [path]: tools + (windows ? ';' : ':') + clean[path], HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => { const r = spawnSync('git', args, { cwd: existsSync(work) ? work : dir, env: base, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
  git('init', '-q', '--bare', 'origin.git'); git('init', '-q', 'work'); writeFileSync(join(work, 'README.md'), 'x\n'); git('add', '.'); git('commit', '-qm', 'seed'); git('remote', 'add', 'origin', join(dir, 'origin.git')); git('push', '-q', '-u', 'origin', 'main'); git('remote', 'set-head', 'origin', 'main'); git('switch', '-qc', 'feat/x');
  writeFileSync(join(work, 'a.txt'), 'a\n'); writeFileSync(join(work, 'outro.txt'), 'meu\n');
  writeFileSync(file, JSON.stringify({ mergeStateStatus: 'BLOCKED', statusCheckRollup: PENDING, autoMergeRequest: null, baseRefName: 'main', headRefName: 'feat/x', diff: 'diff --git a/a.txt b/a.txt\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+a\n', ...pr }));
  const run = (program, args, more = {}) => { const r = spawnSync(join(tools, program + exe), args, { cwd: work, env: { ...base, PROVA_GH: file, SHIP_REVIEW_WORKER: me, PI_LOCAL_VERIFY_DIR: join(dir, 'recibos'), ...(windows ? { NODE_OPTIONS: `--import=${pathToFileURL(me)}` } : {}), ...more }, encoding: 'utf8', timeout: 60_000 }); return { rc: r.status, out: r.stdout + r.stderr }; };
  const remote = ref => spawnSync('git', ['ls-remote', join(dir, 'origin.git'), `refs/heads/${ref}`], { encoding: 'utf8' }).stdout.split('\t')[0];
  return { dir, work, git, run, remote, main: git('rev-parse', 'main'), hook: (name, text) => writeFileSync(join(work, '.git/hooks', name), `#!/bin/sh\n${text}\n`, { mode: 0o755 }), pr: () => JSON.parse(read(file)), calls: () => read(`${file}.log`), receipts: () => existsSync(join(dir, 'recibos')) ? readdirSync(join(dir, 'recibos')) : [] };
}
const SHIP = ['-b', 'Cria a.txt.', '-m', 'feat: a', 'a.txt'];
const nothingLeft = (f, r) => { assert.notEqual(r.rc, 0, r.out); assert.equal(f.remote('feat/x'), '', r.out); assert.equal(f.remote('main'), f.main); assert.doesNotMatch(f.calls(), /"(?:create|merge)"/); assert.doesNotMatch(r.out, /^status: (?:queued|merged|pushed)/m); };
const verdict = (severity, word) => ({ PROVA_VERDICT: JSON.stringify({ verdict: word, findings: [{ severity, file: 'a.txt', line: 1, text: '[behavior] quebra' }] }) });

const checks = {
  'only the named file goes, to its own branch, with the hooks, and the texts arrive whole': () => {
    const f = place_of(), body = 'Diz "oi" e \'tchau\' $HOME `id` $(id) \\ 🙂\r\n\r\n' + 'linha comprida — '.repeat(1000), message = 'feat: "a" $HOME `id` 🙂\n\ncorpo \\n \'x\''; f.hook('pre-commit', 'echo c >> .git/passou'); f.hook('pre-push', 'echo p >> .git/passou');
    const r = f.run('ship', ['-b', body, '-m', message, 'a.txt', '--closes-verified']); assert.equal(r.rc, 0, r.out); assert.match(r.out, /^status: queued$/m);
    assert.equal(f.remote('feat/x'), f.git('rev-parse', 'HEAD')); assert.equal(f.remote('main'), f.main); assert.equal(f.git('show', '--format=', '--name-only', 'HEAD'), 'a.txt'); assert.equal(f.git('status', '--porcelain'), '?? outro.txt'); assert.ok(f.git('log', '-1', '--format=%B').startsWith(message));
    assert.equal(read(join(f.work, '.git/passou')), 'c\np\n'); assert.ok(f.pr().body.includes(body.trim()) || f.pr().body.replaceAll('\r\n', '\n').includes(body.trim().replaceAll('\r\n', '\n')), 'body'); assert.match(f.calls(), new RegExp(`"--match-head-commit","${f.git('rev-parse', 'HEAD')}"`));
  },
  'the default branch is refused': () => { const f = place_of(); f.git('switch', '-q', 'main'); const r = f.run('ship', SHIP); nothingLeft(f, r); assert.equal(f.git('rev-parse', 'HEAD'), f.main); },
  'a branch that moved on the remote is never overwritten': () => {
    const f = place_of(); f.git('commit', '-q', '--allow-empty', '-m', 'alheio'); f.git('push', '-q', 'origin', 'feat/x'); const theirs = f.remote('feat/x'); f.git('reset', '-q', '--hard', 'main'); const r = f.run('ship', SHIP);
    assert.equal(r.rc, 1, r.out); assert.equal(f.remote('feat/x'), theirs); assert.doesNotMatch(f.calls(), /"(?:create|merge)"/);
  },
  'a hook that refuses stops everything': () => { const f = place_of(); f.hook('pre-commit', 'exit 1'); nothingLeft(f, f.run('ship', SHIP)); assert.equal(f.git('rev-parse', 'HEAD'), f.main); },
  'a secret stops everything: file, content, message, and one that --all would take': () => {
    for (const [file, text, args] of [['.env', 'X=1\n', ['.env', '--allow-rules', '-m', 'x']], ['b.ts', 'const password = "segredo-de-prova-9";\n', ['b.ts', '-m', 'x']], ['b.txt', 'b\n', ['b.txt', '-m', 'x\n\npassword: segredo-de-prova-9']], ['.env', 'X=1\n', ['--all', '-m', 'x']]]) { const f = place_of(); writeFileSync(join(f.work, file), text); const r = f.run('ship', ['-b', 'x', ...args]); nothingLeft(f, r); assert.doesNotMatch(r.out, /segredo-de-prova/); }
  },
  'a review that blocks stops the push, and one that asks for changes stops the merge': () => {
    const f = place_of(); nothingLeft(f, f.run('ship', SHIP, verdict('blocker', 'block')));
    const g = place_of(), r = g.run('ship', SHIP, verdict('major', 'changes')); assert.equal(r.rc, 3, r.out); assert.doesNotMatch(g.calls(), /"merge"/); assert.match(g.pr().body, /^- \[model_review:major\] a\.txt:1: /m);
    const h = place_of({ number: 7, state: 'OPEN', url: 'https://github.com/acme/app/pull/7', title: 't', body: 'b', headRefOid: 'a'.repeat(40), autoMergeRequest: {} }); assert.notEqual(h.run('ship', ['--pr', '7'], verdict('major', 'changes')).rc, 0); assert.equal(h.pr().autoMergeRequest, null, 'a merge already armed is taken back');
    const k = place_of({ number: 7, state: 'OPEN', url: 'https://github.com/acme/app/pull/7', title: 't', body: `${'a'.repeat(60)}b`, headRefOid: 'a'.repeat(40), autoMergeRequest: {} }), cost = k.run('ship', ['--pr', '7'], { SHIP_REVIEW_POLICY: '{"secretContent":["^(a+)+$"]}' }); assert.match(cost.out, /^error: text_not_checked$/m); assert.equal(k.pr().autoMergeRequest, null, 'nor does it stay for a text nobody could check');
  },
  'no answer from the reviewer is not an approval': () => { const f = place_of(), r = f.run('ship', SHIP, { PROVA_VERDICT: 'nada' }); assert.notEqual(r.rc, 0, r.out); assert.doesNotMatch(f.calls(), /"merge"/); },
  'red or unknown checks arm nothing': () => { for (const pr of [{ statusCheckRollup: RED }, { mergeStateStatus: 'UNKNOWN', statusCheckRollup: [] }, { mergeStateStatus: 'UNSTABLE', statusCheckRollup: RED }, { mergeStateStatus: 'CLEAN', statusCheckRollup: RED }]) { const f = place_of(pr), r = f.run('ship', [...SHIP, '--wait', '0']); assert.notEqual(r.rc, 0, r.out); assert.doesNotMatch(f.calls(), /"merge"/, JSON.stringify(pr)); } },
  'what a hook changes after the review does not go': () => { const f = place_of(); f.hook('commit-msg', 'printf "\\npassword: segredo-de-prova-9\\n" >> "$1"'); nothingLeft(f, f.run('ship', SHIP)); const g = place_of(); g.hook('pre-commit', 'echo trocado > a.txt; git add a.txt'); nothingLeft(g, g.run('ship', SHIP)); },
  'a merge brings no history that the review did not see': () => {
    const f = place_of(); f.git('switch', '-qc', 'outra', 'main'); writeFileSync(join(f.work, 'c.txt'), 'password: segredo-de-prova-9\n'); f.git('add', 'c.txt'); f.git('commit', '-qm', 'c'); writeFileSync(join(f.work, 'c.txt'), 'limpo\n'); f.git('commit', '-qam', 'limpa'); f.git('switch', '-q', 'feat/x'); f.git('merge', '-q', '--no-ff', '--no-commit', 'outra');
    for (const args of [['-b', 'x', '-m', 'junta'], ['-b', 'x', '-m', 'junta', '--all']]) { const r = f.run('ship', args); nothingLeft(f, r); assert.match(r.out, /^error: merge_in_progress$/m); assert.equal(f.git('rev-parse', 'HEAD'), f.main); }
    f.git('commit', '-qm', 'junta'); const r = f.run('ship', ['-b', 'x']); nothingLeft(f, r); assert.match(r.out, /^error: review_blocked$/m);
  },
  'a branch changed during the review gets no commit': () => { const f = place_of(), r = f.run('ship', SHIP, { PROVA_SWITCH: f.work }); nothingLeft(f, r); assert.match(r.out, /^error: review_branch_changed$/m); assert.equal(f.git('rev-parse', 'HEAD'), f.main); assert.equal(f.remote('outra'), ''); },
  'a push cut by the clock is uncertain, never done': () => { const f = place_of(); f.hook('pre-push', 'sleep 3'); const r = f.run('ship', SHIP, { SHIP_PUSH_TIMEOUT_MS: '600' }); assert.equal(r.rc, 4, r.out); assert.match(r.out, /^status: uncertain$/m); assert.doesNotMatch(f.calls(), /"create"/); },
  'a PR that moves during its review is not merged': () => { const open = { number: 7, state: 'OPEN', url: 'https://github.com/acme/app/pull/7', title: 't', body: 'b', headRefOid: 'a'.repeat(40) }; const f = place_of({ ...open, moves: 1 }), r = f.run('ship', ['--pr', '7']); assert.notEqual(r.rc, 0, r.out); assert.doesNotMatch(f.calls(), /"merge"/); const g = place_of({ ...open, mergeStateStatus: 'CLEAN', statusCheckRollup: DONE }); assert.equal(g.run('ship', ['--pr', '7']).rc, 0); assert.equal(g.pr().state, 'MERGED'); },
  'a dry run writes nothing': () => { const f = place_of(), r = f.run('ship', [...SHIP, '--dry-run']); assert.equal(r.rc, 0, r.out); assert.equal(f.remote('feat/x'), ''); assert.equal(f.git('rev-parse', 'HEAD'), f.main); assert.equal(f.git('diff', '--cached', '--name-only'), ''); assert.doesNotMatch(f.calls(), /"(?:create|edit|merge)"/); },
  'a receipt exists only for checks that passed on a commit that did not change': () => {
    const start = script => { const f = place_of(); writeFileSync(join(f.work, 'package.json'), JSON.stringify({ scripts: { test: 'x' } })); f.git('add', '.'); f.git('commit', '-qm', 'pacote'); return { f, r: f.run('local-verify', [], { PROVA_NPM: script }) }; };
    const good = start('exit 0'); assert.equal(good.r.rc, 0, good.r.out); assert.deepEqual(good.f.receipts(), [`${good.f.git('rev-parse', 'HEAD')}.json`]);
    for (const script of ['exit 9', 'echo z>> README.md', 'git commit -q --allow-empty -m outro']) { const { f } = start(script); assert.deepEqual(f.receipts(), [], script); }
    const { f } = start('exit 9'); writeFileSync(join(f.work, 'README.md'), 'sujo\n'); assert.notEqual(f.run('local-verify', [], { PROVA_NPM: 'exit 0' }).rc, 0); assert.deepEqual(f.receipts(), []);
  },
  'pi-optchat reads what the program writes': async () => {
    const { revisorWords, shippedPr } = await import('../src/revisor-notice.ts'), { openMajors } = await import('../src/merge-ci-guard.ts');
    const f = place_of(), r = f.run('ship', SHIP, verdict('major', 'changes')); assert.ok(shippedPr(r.out), r.out); assert.ok(revisorWords(r.out), r.out); assert.deepEqual(openMajors(f.pr().body), ['a.txt:1']);
    const g = place_of(); g.run('ship', SHIP); assert.deepEqual(openMajors(g.pr().body), []);
  },
};
let failed = 0; const only = process.argv[2];
for (const [name, check] of Object.entries(checks)) if (!only || name.includes(only)) try { await check(); } catch (e) { failed++; console.error(`not ok: ${name}\n${e.stack}`); }
rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(failed ? `${failed} failed` : `ok: ${Object.keys(checks).length} proofs`); process.exit(failed ? 1 : 0);
