import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bashHint, registerBashHints, HINT_INTERVAL } from '../src/bash-hints.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const raw = String.raw;

test('bash commands that patch or read source files get the native-tool kind of hint', () => {
  const cases: [string, 'edit' | 'read' | 'ripwire'][] = [
    [raw`python - <<'EOF'
from pathlib import Path
p = Path('src/a.ts'); p.write_text(p.read_text().replace('a', 'b'))
EOF`, 'edit'],
    [raw`python3 -c "open('src/app.py','w').write(open('src/app.py').read().replace('a','b'))"`, 'edit'],
    [raw`python -c "import pathlib; pathlib.Path('lib/x.js').write_text('x')"`, 'edit'],
    [raw`node -e "require('fs').writeFileSync('src/index.ts', 'x')"`, 'edit'],
    [raw`node - <<'EOF'
const fs = require('fs'); fs.writeFileSync('src/a.tsx', fs.readFileSync('src/a.tsx','utf8').replace('a','b'));
EOF`, 'edit'],
    ['sed -i s/a/b/ src/a.ts', 'edit'],
    ['sed -i.bak "s/a/b/" src/a.ts', 'edit'],
    ['sed -ni 1p src/a.ts', 'edit'],
    ['sed --in-place s/a/b/ src/main.go', 'edit'],
    ['perl -pi -e "s/a/b/" src/a.rs', 'edit'],
    ['perl -i.bak -pe "s/a/b/" src/a.py', 'edit'],
    ['sed -n 10,40p src/a.ts', 'read'],
    ["sed -n '5,9p' \"src/a b.ts\"", 'read'],
    ['sed -n 7p README.md', 'read'],
    ['cat src/a.ts', 'read'],
    ['cat C:/projetos/app/src/a.ts', 'read'],
    ['head -n 50 src/a.ts', 'read'],
    ['head -20 src/a.ts', 'read'],
    ['cd repo && sed -n 1,20p src/a.ts', 'read'],
    ['ripwire . --for "fix parser"', 'ripwire'],
    ['ripwire --grep foo', 'ripwire'],
    ['ripwire . --callers parse', 'ripwire'],
    ['ripwire . --callees parse', 'ripwire'],
    ['ripwire . --impact parse', 'ripwire'],
    ['ripwire . --edit-check src/a.ts', 'ripwire'],
    ['ripwire . --quality-delta', 'ripwire'],
    ['ripwire . --test-gate', 'ripwire'],
    ['cd repo && ripwire . --impact parse', 'ripwire'],
  ];
  for (const [command, kind] of cases) assert.equal(bashHint(command, true), kind, command);
});

test('near misses are not hinted', () => {
  const none = [

    raw`python -c "open('dist/bundle.js','w').write('x')"`,
    raw`python - <<'EOF'
open('build/out.js', 'w').write('x')
EOF`,
    'sed -i s/a/b/ dist/app.js',
    'sed -i s/a/b/ notes.txt',
    raw`python -c "open('result.json','w').write('{}')"`,

    raw`python -c "print(open('src/a.py').read().replace('a','b'))"`,
    raw`python - <<'EOF'
import sys
sys.stdout.write(open('src/a.py').read())
EOF`,
    raw`python analyze.py src/a.py`,
    'node scripts/report.js src/a.ts',

    'echo x > src/a.ts',
    'tee src/a.ts',

    'cat src/a.ts src/b.ts',
    'cat src/*.ts',
    'cat src/a.ts | head',
    'cat > src/a.ts',
    'cat -n src/a.ts',
    'head src/a.ts',
    'head -n 20 src/*.ts',
    'sed -n 1,20p src/a.ts src/b.ts',
    'sed -n /foo/p src/a.ts',
    'sed s/a/b/ src/a.ts',
    'grep -n foo src/a.ts src/b.ts',

    'ripwire .',
    'ripwire . --json',
    'echo ripwire --for x',
    'git status',
    'npm test',
  ];
  for (const command of none) assert.equal(bashHint(command, true), undefined, command);
});

test('the ripwire hint needs the native ripwire tool to exist', () => {
  assert.equal(bashHint('ripwire . --for x', false), undefined);
  assert.equal(bashHint('ripwire . --for x', true), 'ripwire');
});

test('a recursive grep, rg or git grep over code points at the ripwire tool; output filters do not', () => {
  const searches = ['grep -rn "MAX_RETRIES" src', 'cd repo && grep -Rn foo .', 'rg -n parseArgs src/', 'git grep -n wakeRetry', 'timeout 30 grep -n --include=*.ts -r foo src', 'grep -n foo -r src', 'ls; rg foo'];
  for (const command of searches) assert.equal(bashHint(command, true), 'codesearch', command);
  const filters = ['npm test 2>&1 | grep -E "not ok"', 'git log --oneline | rg fix', 'grep -n foo src/a.ts', 'grep -c ok log.txt', 'ps aux | grep -r x', 'echo rg foo'];
  for (const command of filters) assert.equal(bashHint(command, true), undefined, command);
  assert.equal(bashHint('grep -rn foo src', false), undefined, 'needs the native ripwire tool');
});

test('the edit hint wins over the read hint and ripwire hint', () => {
  assert.equal(bashHint('sed -i s/a/b/ src/a.ts', true), 'edit');
});

test('an inline node -e / python -c script that fails to parse suggests a script file', () => {
  const syntax = raw`[eval]:1
SyntaxError: missing ) after argument list`;
  assert.equal(bashHint(raw`node -e "console.log(1"`, false, syntax), 'script');
  assert.equal(bashHint(raw`python3 -c "print("`, false, 'SyntaxError: unexpected EOF while parsing'), 'script');
  assert.equal(bashHint(raw`cd x && node -e 'a b'`, false, 'ERR_INVALID_TYPESCRIPT_SYNTAX'), 'script');

  assert.equal(bashHint(raw`node -e "console.log(1)"`, false, '1'), undefined);
  assert.equal(bashHint(raw`node -e "null.x"`, false, 'TypeError: Cannot read properties of null'), undefined);
  assert.equal(bashHint('node build.mjs', false, syntax), undefined);
  assert.equal(bashHint(raw`node -e "console.log(1"`, false), undefined);
});

test('a Windows program that missed a Git Bash /tmp file suggests cygpath', () => {

  const node = raw`node:fs:573
Error: ENOENT: no such file or directory, open 'C:\tmp\v.json'`;
  assert.equal(bashHint('pnpm exec vitest run --outputFile=/tmp/v.json; node -e "require(\'/tmp/v.json\')"', false, node), 'tmp');
  assert.equal(bashHint('gh pr diff 894 > /tmp/pr894.diff; python3 - <<EOF', false,
    "FileNotFoundError: [Errno 2] No such file or directory: '/tmp/pr894.diff'"), 'tmp');

  assert.equal(bashHint('wc -l /tmp/x.log', false, 'wc: /tmp/x.log: No such file or directory'), undefined);
  assert.equal(bashHint('node a.mjs /tmp/x', false, 'ok'), undefined);
  assert.equal(bashHint('node a.mjs', false, raw`ENOENT: no such file or directory, open 'C:\tmp\v.json'`), undefined);
});

test('the tmp hint reaches the result through the tool_result hook', () => {
  const { result } = harness();
  const patched = result('t', "node -e \"require('fs').readFileSync('/tmp/a')\"", raw`Error: ENOENT: no such file or directory, open 'C:\tmp\a'` + '\n\nCommand exited with code 1', true)!;
  assert.match(patched.content[0].text, /\nHint: .*cygpath -w.*\n\nCommand exited with code 1$/s);
  assert.ok(patched.content[0].text.split('\n').at(-3)!.length <= 170);
});

test('a long sleep before a gh/git/curl status check points at gitwatch instead of polling', () => {

  assert.equal(bashHint('sleep 40; gh run view 42356367236 --json status', false), 'poll');
  assert.equal(bashHint('sleep 25 && gh pr view 3 --json state', false), 'poll');
  assert.equal(bashHint('cd /c/p/x && sleep 120 && curl -s https://x.test/health', false), 'poll');

  assert.equal(bashHint('sleep 5; gh pr view 3', false), undefined);
  assert.equal(bashHint('sleep 30; ls build', false), undefined);
  assert.equal(bashHint('gh run view 1 --json status', false), undefined);
});

test('gh auth status used to read the active account points at the local config read', () => {

  assert.equal(bashHint('cd /c/p/x && gh auth status --hostname github.com 2>&1 | grep -B1 "Active account: true"', false), 'ghauth');
  assert.equal(bashHint('gh auth status', false), 'ghauth');

  assert.equal(bashHint('gh auth switch --hostname github.com --user x; gh auth status', false), undefined);
  assert.equal(bashHint('gh config get -h github.com user', false), undefined);
  assert.equal(bashHint('gh pr view 3', false), undefined);
});

test('a du that timed out on a Windows tree points at counting with find or git instead', () => {

  const timedOut = 'Command timed out after 90 seconds';
  assert.equal(bashHint('cd C:/projetos/x/worktrees/w && ls -A | wc -l; du -sh . 2>/dev/null | tail -1', false, timedOut), 'du');
  assert.equal(bashHint('du -sh node_modules', false, timedOut), 'du');
  assert.equal(bashHint('du -s .', false, 'timed out after 120 seconds'), 'du');

  assert.equal(bashHint('du -sh .', false, '4.0K	.'), undefined);
  assert.equal(bashHint('find . -name x', false, timedOut), undefined);
});

test('the script hint reaches a failing inline run through the tool_result hook', () => {
  const { result } = harness();
  const patched = result('s', raw`node -e "console.log(1"`, 'SyntaxError: missing ) after argument list\n\nCommand exited with code 1', true)!;
  assert.match(patched.content[0].text, /^SyntaxError: .*\nHint: inline node -e .*temp file.*\n\nCommand exited with code 1$/s);
});

function harness(tools: string[] = []) {
  const hooks = new Map<string, (...args: unknown[]) => unknown>();
  const pi = {
    on(name: string, handler: (...args: unknown[]) => unknown) { hooks.set(name, handler); },
    getAllTools: () => tools.map(name => ({ name })),
  } as unknown as ExtensionAPI;
  registerBashHints(pi);
  const ctx = (session: string) => ({ sessionManager: { getSessionId: () => session } });
  const result = (session: string, command: string, text = 'output', isError = false, toolName = 'bash') => hooks.get('tool_result')!(
    { toolName, toolCallId: 'c', input: { command }, content: [{ type: 'text', text }], isError }, ctx(session)) as { content: { type: string; text: string }[]; isError?: boolean } | undefined;
  return { hooks, ctx, result };
}

test('a hinted result keeps its text, appends one short line and does not set isError or exit code', () => {
  const { result } = harness();
  const patched = result('s', 'cat src/a.ts', 'line1\nline2')!;
  assert.equal(patched.content.length, 1);
  assert.match(patched.content[0].text, /^line1\nline2\nHint: use the native read tool with offset\/limit/);
  assert.equal(patched.content[0].text.split('\n').length, 3);
  assert.equal('isError' in patched, false);
  const failed = result('s2', 'cat src/missing.ts', 'cat: nope\n\nCommand exited with code 1', true)!;
  assert.match(failed.content[0].text, /^cat: nope\nHint: .*\n\nCommand exited with code 1$/);
  assert.equal('isError' in failed, false);
});

test('hint lines stay under about 30 tokens', () => {
  const { result } = harness(['ripwire']);
  for (const command of ['cat src/a.ts', 'sed -i s/a/b/ src/a.ts', 'ripwire . --for x', 'grep -rn foo src']) {
    const line = result(`len-${command}`, command)!.content[0].text.split('\n')[1];
    assert.ok(line.split(/[\s/;(),]+/).length <= 30, line);
    assert.ok(line.length <= 170, line);
  }
});

test('the same hint is shown at most once per interval of bash calls, per session', () => {
  const { result } = harness();
  assert.ok(result('s', 'cat a.ts'));
  for (let call = 2; call <= HINT_INTERVAL; call++) assert.equal(result('s', 'cat a.ts'), undefined, `call ${call}`);
  assert.ok(result('s', 'cat a.ts'), 'again after the interval');
  assert.equal(result('s', 'cat a.ts'), undefined);

  assert.ok(result('other', 'cat a.ts'));
  assert.ok(result('s', 'sed -i s/a/b/ src/a.ts'));
  assert.equal(result('s', 'echo hi'), undefined);
  assert.equal(result('s', 'sed -i s/a/b/ src/b.ts'), undefined);
});

test('unrelated bash calls count toward the interval and other tools are ignored', () => {
  const { result } = harness();
  assert.ok(result('s', 'cat a.ts'));
  for (let call = 2; call <= HINT_INTERVAL; call++) assert.equal(result('s', 'echo hi'), undefined);
  assert.ok(result('s', 'cat a.ts'));
  assert.equal(result('t', 'cat a.ts', 'x', false, 'read'), undefined);
  assert.equal(result('t', 'cat a.ts', 'x', false, 'read'), undefined);
  assert.ok(result('t', 'cat a.ts'), 'non-bash results are not counted and do not use up the hint');
});

test('a result without text still receives the hint and a missing command is ignored', () => {
  const { hooks, ctx } = harness();
  const patched = hooks.get('tool_result')!({ toolName: 'bash', toolCallId: 'c', input: { command: 'cat a.ts' }, content: [], isError: false }, ctx('s')) as { content: { text: string }[] };
  assert.match(patched.content[0].text, /^Hint:/);
  assert.equal(hooks.get('tool_result')!({ toolName: 'bash', toolCallId: 'c', input: {}, content: [], isError: false }, ctx('s')), undefined);
});

test('shutdown clears the session counter', () => {
  const { hooks, ctx, result } = harness();
  assert.ok(result('s', 'cat a.ts'));
  assert.equal(result('s', 'cat a.ts'), undefined);
  hooks.get('session_shutdown')!({}, ctx('s'));
  assert.ok(result('s', 'cat a.ts'));
});

test('a scripted source patch retried right after another one repeats the edit hint despite the interval', () => {
  const { result } = harness();
  const patch = (file: string) => raw`node -e "require('fs').writeFileSync('${file}', 'x')"`;
  assert.ok(result('loop', patch('src/a.ts')), 'first patch');
  assert.ok(result('loop', patch('src/a.ts'), 'SyntaxError', true), 'immediate retry of the same habit');
  assert.ok(result('loop', patch('src/a.ts')), 'and again');

  assert.equal(result('loop', 'echo hi'), undefined);
  assert.equal(result('loop', patch('src/a.ts')), undefined);

  assert.ok(result('r', 'cat a.ts'));
  assert.equal(result('r', 'cat a.ts'), undefined);
});

test('a C:/projetos path that does not exist on Linux suggests the ~/projetos home', () => {

  const missing = "Error: Cannot find module '/home/ubuntu/projetos/Genexus18MCP/worktrees/x/C:/projetos/pi-optchat/scripts/ship.mjs'\ncode: 'MODULE_NOT_FOUND'";
  assert.equal(bashHint('cd w && node C:/projetos/pi-optchat/scripts/ship.mjs --help', false, missing), 'winpath');
  assert.equal(bashHint('cat C:/projetos/app/x.md', false, 'cat: C:/projetos/app/x.md: No such file or directory'), 'winpath');

  assert.equal(bashHint('node C:/projetos/x/a.mjs | head -5', false, "Error: Cannot find module '/home/ubuntu/C:/projetos/x/a.mjs'"), 'winpath');

  assert.equal(bashHint('node C:/projetos/pi-optchat/scripts/ship.mjs --help', false, 'usage: ship'), undefined);
  assert.equal(bashHint('node scripts/a.mjs', false, "Cannot find module 'x' MODULE_NOT_FOUND"), undefined);
});

test('a failed git merge --ff-only points at the checked-out branch', () => {

  const refused = 'fatal: Not possible to fast-forward, aborting.';
  assert.equal(bashHint('cd r && git fetch -q origin && git merge -q --ff-only origin/main', false, refused), 'ffonly');
  assert.equal(bashHint('git merge --ff-only origin/main', false, 'Already up to date.'), undefined);
  assert.equal(bashHint('git pull origin main', false, refused), undefined);
});

test('a git stash pop/apply refused over local changes points at the diff, not a drop', () => {

  const refused = 'error: Your local changes to the following files would be overwritten by merge:\n\tsrc/bash-hints.ts\nPlease commit your changes or stash them before you merge.';
  assert.equal(bashHint('git stash pop', false, refused), 'stashclash');
  assert.equal(bashHint('cd r && git stash apply stash@{0}', false, refused), 'stashclash');
  assert.equal(bashHint('git stash pop', false, 'On branch main\nChanges not staged for commit'), undefined);
  assert.equal(bashHint('git merge x', false, refused), undefined);
});

test('gh run view --log on a run that never started points at the jobs API, not code', () => {

  assert.equal(bashHint('gh run view 44440242498 --repo o/r --log-failed | tail -25', false, 'log not found: 135278984654'), 'ghlog');
  assert.equal(bashHint('gh run view 1 --log', false, 'log not found'), 'ghlog');
  assert.equal(bashHint('gh run view 1 --log-failed', false, 'not ok 3 - something'), undefined);
  assert.equal(bashHint('gh run list', false, 'log not found'), undefined);
});

test('an empty --log-failed of a rerun run points at the first attempt\'s job logs', () => {


  assert.equal(bashHint('gh run view 44817692365 --log-failed 2>/dev/null | grep "not ok" | head', false, ''), 'ghattempt');
  assert.equal(bashHint('gh run view 1 --log-failed', false, '\n'), 'ghattempt');
  assert.equal(bashHint('gh run view 1 --log-failed | grep x', false, '(no output)\n\n[pipe status: stage 2 exited 1; ...]\n\nCommand exited with code 1'), 'ghattempt');
  assert.equal(bashHint('gh run view 1 --log-failed', false, 'not ok 3 - x'), undefined);
  assert.equal(bashHint('gh run list', false, ''), undefined);
});

test('a rejected git push points at fetch and rebase, never a force-push', () => {
  const rejected = ' ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs\nhint: Updates were rejected because the tip of your current branch is behind';
  assert.equal(bashHint('git push origin main', false, rejected), 'pushrejected');
  assert.equal(bashHint('cd r && git push', false, ' ! [rejected]        x -> x (fetch first)'), 'pushrejected');
  assert.equal(bashHint('git push origin main', false, 'To github.com:o/r.git\n   a..b  main -> main'), undefined);
  assert.equal(bashHint('git log', false, rejected), undefined);
});
