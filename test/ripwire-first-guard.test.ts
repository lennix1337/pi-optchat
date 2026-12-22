import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { registerRipwireFirst, ripwireFirstGuard } from '../src/ripwire-first-guard.ts';

test('refuses the first source write once, then lets the retry through', () => {
  const guard = ripwireFirstGuard();
  assert.match(guard.check({ name: 'edit', arguments: { path: '/repo/src/a.ts' } }) ?? '', /^Não executado:.*ripwire/);
  assert.equal(guard.check({ name: 'edit', arguments: { path: '/repo/src/a.ts' } }), undefined);
});

test('a ripwire call first lifts the refusal', () => {
  const guard = ripwireFirstGuard();
  assert.equal(guard.check({ name: 'ripwire', arguments: { action: 'search' } }), undefined);
  assert.equal(guard.check({ name: 'write', arguments: { path: '/repo/src/a.ts' } }), undefined);
  const cli = ripwireFirstGuard();
  assert.equal(cli.check({ name: 'bash', arguments: { command: 'ripwire --impact foo' } }), undefined);
  assert.equal(cli.check({ name: 'bash', arguments: { command: 'sed -i s/a/b/ x.ts' } }), undefined);
});

test('reads, notes and scratch files never trigger it', () => {
  const guard = ripwireFirstGuard();
  for (const call of [{ name: 'read', arguments: { path: '/repo/a.ts' } }, { name: 'write', arguments: { path: '/tmp/x.ts' } }, { name: 'edit', arguments: { path: '/repo/NOTES.md' } }, { name: 'bash', arguments: { command: 'git status' } }])
    assert.equal(guard.check(call), undefined);
});

test('sed -i on notes and skills is not a source write, and a quoted "sed -i" is not a sed call', () => {
  assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "sed -i '/^disable-model-invocation/d' ~/.agents/skills/retro/SKILL.md ~/.optchat/profiles/x/AGENTS.md" } }), undefined);
  assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command: 'grep -n "sed -i" test/a.test.ts | head' } }), undefined);
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "sed -i 's/a/b/' NOTES.md src/a.ts" } }) ?? '', /^Não executado/);
});

test('sed -i on a scratch file under /tmp is not a source write; on a repo file it is', () => {
  assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "sed -i 's/| % {/| ForEach-Object {/' /tmp/dsz2.cmd && grep -c x /tmp/dsz2.cmd" } }), undefined);
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "sed -i 's/a|b/c;d/' src/a.ts" } }) ?? '', /^Não executado/);
  assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "sed -i 's/a/b/g' /tmp/apphome.ps1 && scp -q /tmp/apphome.ps1 pc:x" } }), undefined);
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "sed -i 's/a/b/' src/a.ts" } }) ?? '', /^Não executado/);
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "sed -i 's/a/b/' /tmp/x.ts src/a.ts" } }) ?? '', /^Não executado/);
  assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "cd /tmp && sed -i 's/t>200/t>150/' flowgen.py && grep -n 150 flowgen.py" } }), undefined);
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "cd /tmp && sed -i 's/a/b/' ../home/u/src/a.ts" } }) ?? '', /^Não executado/);
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "cd /tmp && sed -i 's/a/b/' $HOME/repo/a.ts" } }) ?? '', /^Não executado/);
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "echo x; cd /tmp && sed -i 's/a/b/' a.ts" } }) ?? '', /^Não executado/);
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command: "cd /tmp && cd ~/repo && sed -i 's/a/b/' src/a.ts" } }) ?? '', /^Não executado/);
});

test('scratch scripts in /tmp and system config are not source writes; repo files still are', () => {
  const pass = [
    "cd /tmp && python3 - <<'EOF'\ns=open('/tmp/tab.mjs').read()\nopen('/tmp/tab.mjs','w').write(s)\nEOF",
    "cd /tmp && cat > ga.py <<'EOF'\nprint(1)\nEOF\npython3 ga.py; rm -f ga.py",
    "cat > /tmp/probe.ts <<'EOF'\np='src/a.json'\nopen(p,'w').write('x')\necho hi > src/a.ts\nEOF",
    "sudo sed -i 's#a#b#' /etc/apparmor.d/playwright-chrome && sudo apparmor_parser -r /etc/apparmor.d/playwright-chrome",
  ];
  for (const command of pass) assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }), undefined, command);
  const block = [
    "python3 - <<'EOF'\np='src/a.json'\nopen(p,'w').write('x')\nEOF",
    "cd /tmp && cat > /home/u/repo/src/a.ts <<'EOF'\nx\nEOF",
    "cat > src/a.py <<'EOF'\nx\nEOF",
    "cat > /tmp/p.sh <<'EOF'\nx\nEOF\npython3 - <<'EOF'\nopen('src/a.json','w').write('x')\nEOF",
  ];
  for (const command of block) assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
});

const writingBody = "open(p,'w')\necho hi > src/a.ts";

for (const [name, opener] of [
  ['cat with an extra operand', "cat src/a.ts > /tmp/x <<'EOF'"],
  ['tee with a source destination and scratch redirect', "tee /tmp/x src/a.ts > /tmp/out <<'EOF'"],
  ['cat with a parent path component', "cat > /tmp/../home/u/repo/src/a.ts <<'EOF'"],
  ['cat with a quoted prefix containing a semicolon', "echo '; cat > /tmp/x <<EOF'"],
]) {
  test(`${name} does not hide write-like lines`, () => {
    const command = `${opener}\n${writingBody}\nEOF`;
    assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
  });
}

for (const [name, opener] of [
  ['tee with both scratch and source destinations', "tee /tmp/x src/a.ts <<'EOF'"],
  ['cat redirected outside /tmp through dot-dot', "cat > /tmp/../home/u/repo/src/a.ts <<'EOF'"],
]) {
  test(`${name} is refused even with a plain body`, () => {
    const command = `${opener}\ndata\nEOF`;
    assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
  });
}

for (const opener of ['cat > /tmp/probe.ts <<EOF', 'pwd && cat >> /tmp/probe.ts <<-\'EOF\'', 'pwd; tee -a /tmp/probe.ts <<"EOF"', "tee /tmp/probe.ts <<'EOF'"]) {
  test(`scratch body is ignored for ${opener}`, () => {
    const closing = opener.includes('<<-') ? '\tEOF' : 'EOF';
    const command = `${opener}\nEOF_suffix\n${writingBody}\n${closing}`;
    assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }), undefined, command);
  });
}

test('an empty scratch heredoc ends before a Python heredoc with the same delimiter', () => {
  const command = "cat > /tmp/p.sh <<'EOF'\nEOF\npython3 - <<'EOF'\nopen('src/a.json','w').write('x')\nEOF";
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
});

test('a scratch heredoc without a closing line keeps its body visible to the guard', () => {
  const command = `cat > /tmp/p.sh <<EOF\nEOF_suffix\n${writingBody}`;
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
});

for (const [opener, delimiter] of [["'END-OF-FILE'", 'END-OF-FILE'], ['END.DATA', 'END.DATA'], ['"END DATA"', 'END DATA']]) {
  test(`scratch heredoc accepts the delimiter ${opener}`, () => {
    const command = `cat > /tmp/p.sh <<${opener}\n${writingBody}\n${delimiter}`;
    assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }), undefined, command);
  });
}

for (const suffix of ['bash /tmp/p.sh', '. "/tmp/p.sh"', 'cd /tmp && bash ./p.sh', 'bash "$probe"', 'bash </tmp/p.sh']) {
  test(`does not hide scratch writes before ${suffix}`, () => {
    const command = `probe=/tmp/p.sh; cat > /tmp/p.sh <<'EOF'\necho hi > src/a.ts\nEOF\n${suffix}`;
    assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
  });
}

test('does not hide a scratch program passed to node later in the call', () => {
  const command = `cat > /tmp/probe.ts <<'EOF'\n${writingBody}\nEOF\nnode /tmp/probe.ts`;
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
});

for (const command of ["python3 -c 'x>y.py'", 'printf "%s\\n" "looks > src/a.ts"', 'printf "%s" \\>src/a.ts']) {
  test(`is not a redirect: ${command}`, () => {
    assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }), undefined, command);
  });
}

for (const command of ['echo "> a.ts" > "src/file name.ts"', "printf hi >>'src/a.ts'", 'echo hi >|src/a.ts']) {
  test(`detects a real redirect: ${command}`, () => {
    assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
  });
}

for (const suffix of ['wc -l /tmp/p.sh', 'head -n 4 /tmp/p.sh; printf "%s\\n" ready']) {
  test(`keeps scratch data inert before ${suffix}`, () => {
    const command = `cat > /tmp/p.sh <<'EOF'\n${writingBody}\nEOF\n${suffix}`;
    assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }), undefined, command);
  });
}

for (const suffix of [
  'echo $(bash /tmp/p.sh)',
  'printf "%s\\n" ready > src/a.ts',
  "printf '%n' scratch_count",
]) {
  test(`keeps the heredoc visible before an effectful tail: ${suffix}`, () => {
    const command = `cat > /tmp/p.sh <<'EOF'\n${writingBody}\nEOF\n${suffix}`;
    assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
  });
}

test('a quoted lookalike with no delimiter does not stop the scan before a real scratch heredoc', () => {
  const command = `printf '%s\\n' 'text\ncat > /tmp/unused <<MISSING\ntext'\ncat > /tmp/p.sh <<'EOF'\n${writingBody}\nEOF\nwc -l /tmp/p.sh`;
  assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }), undefined, command);
});

for (const closing of ['EOF ', '\tEOF']) {
  test(`does not strip a heredoc with a non-matching closing line: ${JSON.stringify(closing)}`, () => {
    const command = `cat > /tmp/p.sh <<'EOF'\n${writingBody}\n${closing}`;
    assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
  });
}

test('an unterminated heredoc keeps a lookalike and its write-like text visible', () => {
  const command = `cat > /tmp/unused <<MISSING\ncat > /tmp/p.sh <<'EOF'\n${writingBody}\nEOF\nwc -l /tmp/p.sh`;
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
});

for (const command of [
  'echo $((a>b))',
  'echo $((a>src/a.ts))',
  'echo $((a>(b>src/a.ts)))',
  'echo ${x>y}',
  'echo ${x%>y.ts}',
  'echo "${x%>y.ts}"',
  'cat <<< \'text >src/a.ts\'',
  'cat <(printf "%s" "text >src/a.ts")',
]) {
  test(`does not mistake shell expansion or input data for a redirect: ${command}`, () => {
    assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }), undefined, command);
  });
}

for (const command of [
  'echo "${x:-$(echo hi >src/a.ts)}"',
  'echo ${x:- #$(echo hi >src/a.ts)}',
  'echo "$((a>$(echo hi >src/a.ts)))"',
  'cat <<< "$(echo hi >src/a.ts)"',
  'cat <(echo hi >src/a.ts)',
]) {
  test(`detects an actual redirect inside a nested command: ${command}`, () => {
    assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
  });
}

test('keeps command substitutions in an unquoted scratch body visible before inspection', () => {
  const command = 'cat > /tmp/p.sh <<EOF\n$(echo hi > src/a.ts)\nEOF\nwc -l /tmp/p.sh';
  assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
});

for (const command of [
  'printf "%s" "$(printf "x>y.py")"',
  'printf "%s" "$(printf "a>$(printf b).ts")"',
  'echo hi >`tools/choose.py`',
]) {
  test(`does not mistake substitution text for a redirect target: ${command}`, () => {
    assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }), undefined, command);
  });
}

for (const command of [
  'echo "$(echo hi >src/a.ts)"',
  'echo `echo hi >src/a.ts`',
  'printf "%s" a＃$(printf b)#tail > src/a.ts',
]) {
  test(`keeps real redirects visible: ${command}`, () => {
    assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
  });
}

test('the tool_call hook refuses the first edit of a run and a new input starts a new run', async () => {
  const hooks = new Map<string, (...args: any[]) => any>();
  registerRipwireFirst({ on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); } }, { perInput: true });
  const edit = () => hooks.get('tool_call')!({ toolName: 'edit', input: { path: '/repo/src/a.ts' } }, { cwd: '/tmp' });
  assert.equal((await edit()).block, true);
  assert.equal(await edit(), undefined);
  hooks.get('input')!({ text: 'next', source: 'interactive' }, {});
  assert.equal((await edit()).block, true);
});

const READ_TARGET = './test/ripwire-first-guard.test.ts';

function readScope(path = READ_TARGET) {
  const hooks = new Map<string, (event: any, ctx: { cwd: string }) => any>();
  registerRipwireFirst({ on: (name, handler) => { hooks.set(name, handler); } }, { perInput: true });
  const cwd = process.cwd();
  const tool = (hook: string, toolName: string, input: object, extra = {}, at = cwd) =>
    hooks.get(hook)?.({ toolName, input, toolCallId: 'r1', ...extra }, { cwd: at });
  return {
    cwd,
    start: () => tool('tool_call', 'read', { path }),
    result: (isError = false) => tool('tool_result', 'read', { path }, { isError }),
    write: (name: string, input: object, at = cwd) => tool('tool_call', name, input, {}, at),
    next: () => hooks.get('input')!({ text: 'next', source: 'interactive' }, { cwd }),
  };
}

for (const name of ['edit', 'write']) {
  test(`a successful read allows only the same path to ${name} in this input`, () => {
    const scope = readScope();
    scope.start();
    scope.result();
    assert.equal(scope.write(name, { path: join(scope.cwd, READ_TARGET) }), undefined);
    assert.equal(scope.write(name, { path: READ_TARGET }, join(scope.cwd, 'other'))?.block, true);
    scope.next();
    assert.equal(scope.write(name, { path: READ_TARGET })?.block, true);
  });
}

test('a read of a ~/ path allows the first edit of the same path', () => {
  const dir = mkdtempSync(join(homedir(), '.test-tilde-'));
  try {
    writeFileSync(join(dir, 'a.ts'), 'x');
    const path = `~/${basename(dir)}/a.ts`;
    const scope = readScope(path);
    scope.start();
    scope.result();
    assert.equal(scope.write('edit', { path }), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('distinct files with different case do not share a read exemption on simulated Windows', { skip: process.platform !== 'linux' }, () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const dir = mkdtempSync(join(process.cwd(), '.test-path-case-'));
  try {
    const readPath = join(dir, 'Report.ts');
    const otherPath = join(dir, 'report.ts');
    writeFileSync(readPath, 'read');
    writeFileSync(otherPath, 'other');
    assert.equal(readFileSync(readPath, 'utf8'), 'read');
    assert.equal(readFileSync(otherPath, 'utf8'), 'other');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const scope = readScope(readPath);
    scope.start();
    scope.result();
    assert.equal(scope.write('edit', { path: readPath }), undefined);
    assert.equal(scope.write('edit', { path: otherPath })?.block, true);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [label, finish] of [
  ['failed', (scope: ReturnType<typeof readScope>) => scope.result(true)],
  ['unfinished', () => {}],
  ['from a prior input', (scope: ReturnType<typeof readScope>) => { scope.next(); scope.result(); }],
] as const) test(`a read that is ${label} does not exempt an edit`, () => {
  const scope = readScope();
  scope.start();
  finish(scope);
  assert.equal(scope.write('edit', { path: READ_TARGET })?.block, true);
});

test('a heartbeat wake starts a new run: the first source write is refused again; a worker notice does not', () => {
  const hooks = new Map<string, (event: any, ctx?: any) => unknown>();
  registerRipwireFirst({ on: (name, handler) => { hooks.set(name, handler); } }, { perInput: true });
  const write = () => hooks.get('tool_call')!({ toolName: 'edit', input: { path: '/repo/src/a.ts' } }) as { block?: boolean } | undefined;
  hooks.get('tool_call')!({ toolName: 'ripwire', input: { action: 'search' } });
  hooks.get('before_agent_start')!({ messageType: 'custom', message: { customType: 'optchat-report', content: '[shell abc] completed' } });
  assert.equal(write(), undefined, 'a notice mid-run keeps the run');
  hooks.get('before_agent_start')!({ messageType: 'custom', message: { customType: 'optchat-report', content: '[OptChat heartbeat] You have been idle for 30 min' } });
  assert.equal(write()?.block, true, 'a wake is a new run and needs ripwire again');
});

test('redirects with a file descriptor or &> still count as source writes', () => {
  for (const command of ['cmd 2>src/a.ts', 'cmd &>src/a.ts', 'cmd 2>>src/a.ts', 'echo a#b > src/a.ts']) {
    const guard = ripwireFirstGuard();
    assert.match(guard.check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado:/, command);
  }
});

test('a scratch script piped or evaluated after its heredoc keeps the body under analysis', () => {
  const heredoc = "cat > /tmp/p.sh <<'EOF'\necho hi > src/a.ts\nEOF";
  for (const after of ['cat /tmp/p.sh | bash', 'sh -c "$(cat /tmp/p.sh)"', 'eval "$(cat /tmp/p.sh)"']) {
    const guard = ripwireFirstGuard();
    assert.match(guard.check({ name: 'bash', arguments: { command: `${heredoc}\n${after}` } }) ?? '', /^Não executado:/, after);
  }
});

test('bash writes to OptChat state and notes follow the same rule as edit/write', () => {
  const pass = [
    `cd ~/.optchat/profiles/p && echo '{"batches":[]}' > hidden.json.tmp && mv hidden.json.tmp hidden.json`,
    `echo '{}' > ~/.optchat/profiles/p/hidden.json`,
    `printf 'x' > docs/NOTES.md`,
  ];
  for (const command of pass) assert.equal(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }), undefined, command);
  for (const command of [`echo x > src/a.json`, `cd ~/.optchat && echo x > /home/u/repo/src/a.ts`,
    `echo x > /home/u/repo/src/.optchat/a.ts`, `echo x > ~/.optchat/../repo/a.ts`,
    `cd /home/u/repo/.optchat/../src && echo x > a.ts`, `cd x/.optchat/y && echo x > a.ts`,
    `cd ~/.optchat && echo x > ../repo/src/a.ts`, `cd /tmp && echo x > ../home/u/a.ts`])
    assert.match(ripwireFirstGuard().check({ name: 'bash', arguments: { command } }) ?? '', /^Não executado/, command);
});

test('edit/write exempt only real scratch, OptChat state and notes, not look-alike paths', () => {
  for (const name of ['edit', 'write']) {
    for (const path of ['/tmp/x.ts', '/home/u/.optchat/profiles/p/hidden.json', '~/.optchat/a.json', '/repo/NOTES.md', 'NOTES.md'])
      assert.equal(ripwireFirstGuard().check({ name, arguments: { path } }), undefined, `${name} ${path}`);
    for (const path of ['/home/u/repo/src/.optchat/a.ts', '/home/u/.optchat/../repo/src/a.ts', '/tmp/../home/u/repo/a.ts', '/repo/../src/x.md'])
      assert.match(ripwireFirstGuard().check({ name, arguments: { path } }) ?? '', /^Não executado/, `${name} ${path}`);
  }
});
