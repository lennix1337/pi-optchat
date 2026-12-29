import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerEffectApprovals } from '../src/authorization-hooks.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { killRefusal, spareOwnShell } from '../src/kill-guard.ts';

test('refuses foreign and uncertain targets without executing them', async () => {
  for (const command of ['kill 1', `kill ${process.pid}`, 'kill -- -1', 'kill 0', 'kill $PID', 'pkill -f node', 'pkill -a node', 'killall node', '/bin/kill 1', 'sudo kill 1']) {
    assert.match(await killRefusal(command) ?? '', /Não executado/, command);
  }
  assert.equal(await killRefusal('kill -l'), undefined);
  assert.equal(await killRefusal('kill -0 1'), undefined);
  assert.equal(await killRefusal('echo kill 1'), undefined);
});

test('permits the jobs of the same shell call, which are its own children', async () => {
  for (const command of ['sleep 9 & kill $!', 'kill %1', 'kill -9 "$!"', '(for i in 1 2; do (while :; do :; done) & done; sleep 0.1; kill $(jobs -p))', 'kill -TERM $(jobs -pr) 2>/dev/null']) {
    assert.equal(await killRefusal(command), undefined, command);
  }
  assert.match(await killRefusal('kill %1 1') ?? '', /Não executado/);
  assert.match(await killRefusal('kill $(pgrep node)') ?? '', /Não executado/);
});

test('a variable is its own job only while every assignment of it is $!', async () => {
  for (const command of ['sleep 9 & P=$!; sleep 1; kill $P', 'sleep 9 & P=$!; kill -INT "${P}" 2>/dev/null', '(sleep 9 & S=$!; kill $S)'])
    assert.equal(await killRefusal(command), undefined, command);
  for (const command of ['P=1; kill $P', 'sleep 9 & P=$!; P=1; kill $P', 'sleep 9 & P=$!; for P in 1 2; do kill $P; done', 'sleep 9 & P=$!; read P; kill $P', 'sleep 9 & P=$!; kill $Q', "cat <<'E'\nP=$!\nE\nkill $P"])
    assert.match(await killRefusal(command) ?? '', /Não executado/, command);
  for (const command of ['sleep 9 & P=$!; mapfile -t P < <(pgrep node); kill $P', 'sleep 9 & P=$!; ((P--)); kill $P', 'echo PPID=$!; kill $PPID', 'echo P=$!; kill $P', '# P=$!\nkill $P', 'sleep 9 & P=$!; unset P; kill $P'])
    assert.match(await killRefusal(command) ?? '', /Não executado/, command);
});

test('a pkill pattern bash would read differently from the check is refused', async () => {
  for (const command of ['pkill -f [n]ode>/dev/null', 'pkill -f no\\|node', 'pkill no"de"', "pkill 'no'de", 'pkill -f vite\\.js', 'pkill -f "$X"', 'pkill -f ~/x', 'pkill -f a b', 'pkill -if foo', 'sudo pkill gone', '(pkill -f gone)', 'pkill -f gone > out.txt'])
    assert.match(await killRefusal(command) ?? '', /Não executado/, command);
});

test('pkill -f spares the shell that runs it and keeps the same targets', () => {
  assert.equal(spareOwnShell("pkill -f 'http.server 8792'; ls"), "pkill -f '[h]ttp.server 8792'; ls");
  assert.equal(spareOwnShell('sleep 1; pkill -9 -f wm2.py 2>/dev/null || true'), "sleep 1; pkill -9 -f '[w]m2.py' 2>/dev/null || true");
  assert.equal(spareOwnShell('pkill -f server.py>/dev/null'), "pkill -f '[s]erver.py'>/dev/null");
  assert.equal(spareOwnShell('pkill -f dev 2>/dev/null; ls'), "pkill -f '[d]ev' 2>/dev/null; ls");
  for (const command of ["pkill -f '^python3 -u trends.py'", 'pkill node', '(pkill -f wm2.py)', 'echo pkill -f x', "pkill -f '[p]al.py'", 'pkill -f "$NAME"']) assert.equal(spareOwnShell(command), command);
});

const orphan = (mark: string, env: Record<string, string>) => {
  const { PI_SESSION_ID: _session, OPTCHAT_PROFILE: _profile, ...clean } = process.env;
  const run = spawnSync('bash', ['-c', `setsid bash -c 'exec -a ${mark} sleep 60' >/dev/null 2>&1 & echo $!`], { encoding: 'utf8', env: { ...clean, ...env } });
  return Number(run.stdout.trim());
};

test('a process that outlived its command is own by the mark of this Pi, never by its name', { skip: process.platform !== 'linux' }, async t => {
  const saved = { profile: process.env.OPTCHAT_PROFILE, session: process.env.PI_SESSION_ID };
  process.env.OPTCHAT_PROFILE = 'fixture'; delete process.env.PI_SESSION_ID;
  const tag = `optchat-kill-${process.pid}`, pids: number[] = [];
  t.after(() => {
    for (const pid of pids) try { process.kill(pid); } catch {}
    if (saved.profile === undefined) delete process.env.OPTCHAT_PROFILE; else process.env.OPTCHAT_PROFILE = saved.profile;
    if (saved.session !== undefined) process.env.PI_SESSION_ID = saved.session;
  });
  const start = async (name: string, env: Record<string, string>) => { const pid = orphan(`${tag}-${name}`, env); pids.push(pid); while (!spawnSync('pgrep', ['-f', '--', `^${tag}-${name}`], { encoding: 'utf8' }).stdout.trim()) await new Promise(done => setTimeout(done, 10)); return pid; };
  const own = await start('own', { OPTCHAT_PROFILE: 'fixture', PI_SESSION_ID: 's1' });
  const other = await start('other', { OPTCHAT_PROFILE: 'another', PI_SESSION_ID: 's1' }), person = await start('person', { OPTCHAT_PROFILE: 'fixture' });
  assert.equal(await killRefusal(`kill ${own}`), undefined);
  for (const pid of [other, person]) assert.match(await killRefusal(`kill ${pid}`) ?? '', /Não executado/);
  assert.match(await killRefusal(`kill ${own} ${person}`) ?? '', /Não executado/);
  assert.match(await killRefusal(`pkill -f '^${tag}'`) ?? '', /Não executado/, 'one foreign match refuses the whole call');
  assert.match(await killRefusal('pkill -x sleep') ?? '', /Não executado/);
  assert.match(await killRefusal(`echo ${tag}-own; pkill -f '[o]ptchat-kill-${process.pid}-own'`) ?? '', new RegExp(`kill ${own}`), 'it would end its own shell');
  process.env.PI_SESSION_ID = 'inherited';
  assert.match(await killRefusal(`kill ${own}`) ?? '', /Não executado/, 'a marked Pi passes the mark to its own servers');
  delete process.env.PI_SESSION_ID;
  const command = spareOwnShell(`pkill -f '${tag}-own'; echo survived`);
  assert.equal(await killRefusal(command), undefined);
  assert.equal(spawnSync('bash', ['-c', command], { encoding: 'utf8' }).stdout, 'survived\n');
  assert.equal(spawnSync('pgrep', ['-f', '--', `^${tag}`], { encoding: 'utf8' }).stdout.trim().split('\n').length, 2, 'only the own one ended');
  assert.equal(await killRefusal(`pkill -f '[o]ptchat-kill-${process.pid}-gone'`), undefined, 'nothing matches');
});

test('permits a literal child PID when ancestry is observable', { skip: process.platform !== 'linux' }, async () => {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready'); process.stdin.resume();"]);
  try {
    await once(child.stdout!, 'data');
    assert.equal(await killRefusal(`kill -TERM ${child.pid}`), undefined);
  } finally {
    child.stdin!.end();
    await once(child, 'exit');
  }
});

test('the bash tool_call hook blocks the kill of an unrelated process', async () => {
  const hooks = new Map<string, (...args: any[]) => any>();
  registerEffectApprovals({ on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); } } as unknown as ExtensionAPI, { enabled: false });
  const result = await hooks.get('tool_call')!({ toolName: 'bash', input: { command: 'kill 1' } }, { cwd: '/tmp', sessionManager: { getSessionId: () => 'test' } });
  assert.equal(result?.block, true);
});
