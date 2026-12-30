import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { IRREVERSIBLE, classifyEffects, decide, parseContract, type Repo } from '../src/autonomy.ts';
import { PROTECTED_ACTIONS, judgeSelfEdit, selfEditViolations } from '../src/autonomy-self-edit.ts';
import { registerEffectApprovals } from '../src/authorization-hooks.ts';
import { touchesContract } from '../src/authorization.ts';
import * as external from '../src/external-effects.ts';

test('production hosts are profile-scoped and an absent map fails closed', async () => {
  const withHosts = (external as unknown as { withProductionHosts: <T>(hosts: string[] | undefined, fn: () => T) => T }).withProductionHosts;
  assert.ok(effects('curl -X POST -d x https://unknown.example/path').some(e => e.startsWith('production-write')));
  const selected = await withHosts(['fixture.example'], async () => {
    await Promise.resolve();
    return [effects('curl -X POST -d x https://sub.fixture.example/path'), effects('curl -X POST -d x https://other.example/path')];
  });
  assert.ok(selected[0]!.some(e => e.startsWith('production-write')));
  assert.deepEqual(selected[1], []);
  assert.ok(withHosts([], () => effects('curl -X POST -d x https://other.example/path')).some(e => e.startsWith('production-write')));
  const isolated = await Promise.all(['first.example', 'second.example'].map(host => withHosts([host], async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    return effects(`curl -X POST -d x https://${host}/path`);
  })));
  assert.ok(isolated.every(result => result.some(e => e.startsWith('production-write'))));
});


const repos: Record<string, [string, string]> = {
  'c:/projetos/pi-optchat': ['lennix1337/pi-optchat', 'feat/x'],
  'c:/projetos/dotfiles': ['lennix1337/dotfiles', 'main'],
  'c:/projetos/dentai-mono': ['tecnologia-ai/dentai', 'main'],
};
const scripts: Record<string, string> = {
  'c:/projetos/pi-optchat/scratchpad/quality-ab/ab.ts': "import { ModelRuntime } from '@earendil-works/pi-coding-agent'\nawait runtime.prompt(task)",
  'c:/projetos/pi-optchat/scripts/report.mjs': "import { readFileSync } from 'node:fs'\nconsole.log(readFileSync('x', 'utf8'))",
};
const repo: Repo = { slug: (path, remote) => remote === 'fork' ? 'lennix1337/ripwire' : repos[path]?.[0], branch: path => repos[path]?.[1], script: path => scripts[path] };
const effects = (command: string, cwd = 'C:/Users/me', tool = 'bash') => classifyEffects({ tool, input: { command }, cwd }, repo)
  .map(e => `${e.action} ${e.targets.join(',')}`.trim());

test('pushes are told apart by destination: a branch, the default branch, or a force push', () => {
  assert.deepEqual(effects('cd C:/projetos/pi-optchat && git push -q -u origin HEAD:fix/heartbeat-wake-clock'), ['push c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(effects('git -C C:/projetos/pi-optchat push origin main'), ['push-main c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(effects('git push origin HEAD:main', 'C:/projetos/pi-optchat'), ['push-main c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(effects('git push', 'C:\\projetos\\dotfiles'), ['push-main c:/projetos/dotfiles,lennix1337/dotfiles'], 'no refspec: the checked-out branch decides');
  assert.deepEqual(effects('git push --force-with-lease origin feat/x', 'C:/projetos/pi-optchat'), ['force-push c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(effects('git push origin +feat/x', 'C:/projetos/pi-optchat'), ['force-push c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(effects('git stash push -m wip'), []);
  assert.deepEqual(effects('git push -u fork fix/win32-cache-ladder-acl', 'C:/projetos/pi-optchat'), ['push c:/projetos/pi-optchat,lennix1337/ripwire'], 'the named remote decides the repository');
});

test('merges, publishing and deploys name the repository they touch', () => {
  assert.deepEqual(effects('gh pr merge 124 --repo tecnologia-ai/dentai --squash'), ['merge c:/users/me,tecnologia-ai/dentai']);
  assert.deepEqual(effects('cd C:/projetos/dentai-mono && gh pr merge 86 --squash'), ['merge c:/projetos/dentai-mono,tecnologia-ai/dentai']);
  assert.deepEqual(effects('npm publish --access public', 'C:/projetos/pi-optchat'), ['publish c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(effects('gh release create v4.0.4 -R lennix1337/Genexus18MCP'), ['publish c:/users/me,lennix1337/genexus18mcp']);
  assert.deepEqual(effects('cd C:/projetos/dentai-mono && pwsh -File scripts/release/deploy-changed.ps1 -Sha 6f7d5915'), ['deploy c:/projetos/dentai-mono,tecnologia-ai/dentai']);
  assert.deepEqual(effects('gh workflow run deploy-prod.yml -R tecnologia-ai/dentai'), ['deploy c:/users/me,tecnologia-ai/dentai']);
  assert.deepEqual(effects('gh workflow run publish.yml --ref main -R lennix1337/pi-ripwire-but-better'), ['publish c:/users/me,lennix1337/pi-ripwire-but-better'], 'a package publish workflow is a publish, not a deploy');
  assert.deepEqual(effects('gh workflow run release.yml -R lennix1337/pi-vault'), ['publish c:/users/me,lennix1337/pi-vault']);
  assert.deepEqual(effects('gh workflow run release-prod.yml -R tecnologia-ai/dentai'), ['deploy c:/users/me,tecnologia-ai/dentai'], 'a prod workflow stays a deploy');
  assert.deepEqual(effects('cd C:/projetos/pi-optchat && pwsh -NoProfile -File ./release.ps1 -Version 4.0.4'), ['publish c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(effects('cd C:/projetos/pi-optchat && pwsh -NoProfile -File ./release.ps1 -WhatIf'), []);
  assert.deepEqual(effects('git push origin --delete fix/old', 'C:/projetos/dentai-mono'), ['discard c:/projetos/dentai-mono,tecnologia-ai/dentai'], 'deleting a remote branch is a discard');
  assert.deepEqual(effects('git push origin :fix/old', 'C:/projetos/dentai-mono'), ['discard c:/projetos/dentai-mono,tecnologia-ai/dentai']);
});

test('the production SQL reset that sent a real WhatsApp message is a production write; a container listing over ssh is not', () => {

  const reset = `cat > /tmp/q10.sql <<'EOF'\nupdate retention_simulation_deliveries set status='PENDING' where id='x' and status='FAILED' returning id;\nEOF\nssh -q hetzner-dentai "docker exec -i dentai-postgresdb sh -c 'psql -At'" < /tmp/q10.sql`;
  assert.deepEqual(effects(reset), ['production-write ssh:hetzner-dentai']);
  assert.deepEqual(effects('ssh hetzner-dentai "docker compose -f /srv/app.yml up -d api"'), ['production-write ssh:hetzner-dentai']);
  assert.deepEqual(effects('ssh hetzner-dentai "docker ps --format {{.Names}}"'), []);
});

test('ssh named only inside quoted text or a heredoc body is not an ssh call', () => {

  assert.deepEqual(effects(`ship -m "Diagnóstico: docker de inspeção e ssh com comando de leitura; docker exec/run/rm seguem bloqueados" src/a.ts`), []);
  const testFile = `cat >> test/x.test.ts <<'EOF'\nassert.ok(readOnly('x ssh hetzner-dentai docker ps'));\nassert.ok(!readOnly('a ssh to a host: docker rm api'));\nEOF\nnode --test test/x.test.ts`;
  assert.deepEqual(effects(testFile), []);

  assert.deepEqual(effects(`cat <<'EOF' | wc -l
ssh hetzner-dentai docker restart api
EOF`), []);

  assert.deepEqual(effects('out=$(ssh hetzner-dentai "docker restart api")'), ['production-write ssh:hetzner-dentai']);
});

test('a database client over ssh is a production write unless the command visibly forces read-only', () => {

  const fromFile = String.raw`ssh -o BatchMode=yes hetzner-dentai 'docker exec -i dentai-postgresdb sh -c "psql -v ON_ERROR_STOP=1 -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -At -F \"|\""' < /tmp/fix.sql 2>&1`;
  assert.deepEqual(effects(fromFile), ['production-write ssh:hetzner-dentai']);

  const read = `cat > /tmp/q7.sql <<'EOF'\nselect id from projects where id='x';\nEOF\nssh -q hetzner-dentai "docker exec -i dentai-postgresdb psql -At" < /tmp/q7.sql`;
  assert.deepEqual(effects(read), ['production-write ssh:hetzner-dentai']);

  assert.deepEqual(effects("ssh hetzner-dentai \"cat\" <<'EOF'\nupdate subscriptions s\n   set amount = 9990 where id = 'x';\nEOF"), ['production-write ssh:hetzner-dentai']);
  assert.deepEqual(effects("ssh hetzner-dentai \"sqlite3 /srv/app.db 'select 1'\""), ['production-write ssh:hetzner-dentai']);
  assert.deepEqual(effects('ssh hetzner-dentai "mongosh --eval \'db.users.find()\'"'), ['production-write ssh:hetzner-dentai']);
  assert.deepEqual(effects('ssh hetzner-dentai "redis-cli get session:1"'), ['production-write ssh:hetzner-dentai']);

  const probe = String.raw`ssh -q hetzner-dentai "docker exec dentai-postgresdb sh -c 'PGOPTIONS=\"-c default_transaction_read_only=on\" psql -At -c \"select count(*) from plans\"'"`;
  assert.deepEqual(effects(probe), []);
  assert.deepEqual(effects("ssh hetzner-dentai \"docker exec dentai-postgresdb psql -At -c 'begin read only; select count(*) from plans; commit;'\""), []);
  assert.deepEqual(effects("ssh hetzner-dentai \"docker exec dentai-postgresdb psql -At -c 'set transaction read only; select 1'\""), []);

  assert.deepEqual(effects("ssh hetzner-dentai \"PGOPTIONS='-c default_transaction_read_only=on' psql -c 'set default_transaction_read_only = off; select 1'\""), ['production-write ssh:hetzner-dentai']);
  assert.deepEqual(effects("ssh hetzner-dentai \"docker exec dentai-postgresdb psql -c 'begin read write; select 1'\""), ['production-write ssh:hetzner-dentai']);

  assert.deepEqual(effects('ssh hetzner-dentai "docker logs --tail 50 dentai-back"'), []);
  assert.deepEqual(effects('ssh hetzner-dentai "cat /etc/hostname"'), []);
  assert.deepEqual(effects('ssh hetzner-dentai "ls /srv/psql-backups"'), []);
});

test('paid model calls, discards, deletes and global installs are recognised; inspection is not', () => {
  assert.deepEqual(effects('cd C:/projetos/dotfiles/payload/tools/bench && node bench.mjs run --label ab --model anthropic/claude-opus-5-5:high'), ['paid model-run']);
  assert.deepEqual(effects('pi -p "summarize"'), ['paid model-run']);

  assert.deepEqual(effects('cd C:/projetos/pi-optchat && npx tsx scratchpad/quality-ab/ab.ts > C:/tmp/ab.log 2>&1'), ['paid model-run']);
  assert.deepEqual(effects('node scripts/report.mjs', 'C:/projetos/pi-optchat'), []);
  assert.deepEqual(effects('node --import tsx --test scratchpad/quality-ab/ab.ts', 'C:/projetos/pi-optchat'), [], 'a test run is not a model run');
  assert.deepEqual(classifyEffects({ tool: 'subagent', input: { agent: 'worker', task: 'x' }, cwd: '' }, repo).map(e => `${e.action} ${e.targets}`), ['paid subagent']);
  assert.deepEqual(classifyEffects({ tool: 'subagent', input: { action: 'list' }, cwd: '' }, repo), []);
  assert.deepEqual(effects('git reset --hard origin/main', 'C:/projetos/dotfiles'), ['discard c:/projetos/dotfiles']);
  assert.deepEqual(effects('pwsh -Command "& ./Invoke-PcMaintenance.ps1 -Steps Worktrees -Apply"'), ['discard pc-maintenance']);
  assert.deepEqual(effects('tarefas-pc manutencao -Steps Worktrees -Apply'), ['discard pc-maintenance']);
  assert.deepEqual(effects('pwsh -Command "& C:/Users/x/.local/bin/tarefas-pc.exe worktrees -Repo C:/p/r -Apply -IncludeDirty"'), ['discard worktree-cleanup']);
  assert.deepEqual(effects('tarefas-pc manutencao; tarefas-pc worktrees -Repo C:/p/r -Apply:$false; tarefas-pc vazamentos -Report'), []);
  assert.deepEqual(effects('rm -rf C:/projetos/old-thing'), ['recursive-delete c:/projetos/old-thing']);
  assert.deepEqual(effects('rm -rf /tmp/radmut'), []);

  assert.deepEqual(effects(String.raw`powershell -NoProfile -Command "Remove-Item -Recurse -Force \$env:TEMP\rt,\$env:TEMP\rt2 -ErrorAction SilentlyContinue"`), []);
  assert.deepEqual(effects(String.raw`pwsh -c "Remove-Item -Recurse -Force $env:TEMP\rt -ErrorAction Stop"`), []);
  assert.deepEqual(effects(String.raw`pwsh -c "Remove-Item -Recurse -Force $env:TEMP\rt,C:\projetos\x"`), ['recursive-delete $env:temp/rt,c:/projetos/x']);
  assert.deepEqual(effects('npm i -g agent-browser'), ['global-install machine']);
  assert.deepEqual(effects('git status && npm test'), []);
  assert.deepEqual(classifyEffects({ tool: 'read', input: { path: 'x' }, cwd: '' }, repo), []);
});

test('text that only mentions a command is not that command: greps, reads, help and heredoc bodies', () => {

  assert.deepEqual(effects('cd C:/projetos/Genexus18MCP && grep -nE "git push|push origin|gh release create|npm publish|gh pr merge" release.ps1'), []);
  assert.deepEqual(effects("cd C:/projetos/dentai-mono && sed -n '1,175p' scripts/release/deploy-changed.ps1"), []);
  assert.deepEqual(effects('wrangler deploy --help | head -65'), []);
  assert.deepEqual(effects('cd C:/projetos/dentai-mono && pwsh -NoProfile -File scripts/release/deploy-changed.ps1 -PlanOnly'), [], 'a plan-only run deploys nothing');
  assert.deepEqual(effects("python - <<'PY'\nimport subprocess\nsubprocess.run('git push origin main')\nPY\necho done"), []);
  assert.deepEqual(effects('git commit -m "docs: explain why we never run gh pr merge --admin; use git push only on branches"'), []);
});

test('relative paths are resolved against cd and the working directory; deletes inside temp folders are free', () => {
  assert.deepEqual(effects('git -C worktrees/denta-81 push -u origin lennix1337/denta-81', 'C:/projetos/dentai-mono'), ['push c:/projetos/dentai-mono/worktrees/denta-81']);
  assert.deepEqual(effects('cd /tmp && rm -rf wa ws && mkdir wa ws'), []);
  assert.deepEqual(effects('mkdir -p /c/temp && cd /c/temp && rm -rf gx-wiki'), []);
  assert.deepEqual(effects('cd C:/projetos && rm -rf old-thing'), ['recursive-delete c:/projetos/old-thing']);
  assert.deepEqual(effects('T=$(mktemp -d) && cp -r ~/.optmem/memory $T/m && rm -rf $T'), [], 'a folder the script made with mktemp is temp');
  assert.deepEqual(effects('O=/c/tmp/gxe-bench; rm -rf $O; mkdir -p $O'), []);
  assert.deepEqual(effects('D=$(git rev-parse --show-toplevel); rm -rf $D'), ['recursive-delete $d'], 'an unknown value stays strict');
  assert.deepEqual(effects('R=main; git push origin $R', 'C:/projetos/pi-optchat'), ['push-main c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(effects('for n in 83 85 86; do gh pr merge $n --repo tecnologia-ai/dentai --squash; done'), ['merge c:/users/me,tecnologia-ai/dentai']);
  assert.deepEqual(effects('git push origin > /c/tmp/push.log 2>&1', 'C:/projetos/dotfiles'), ['push-main c:/projetos/dotfiles,lennix1337/dotfiles'], 'a redirection is not a refspec');
});

test('malformed or truncated commands never throw: the gate must not crash on odd input', () => {
  for (const command of ['git -C', 'git -c', 'gh pr merge --repo', 'git push --repo', 'rm -rf', 'cd', 'pwsh -Command', 'bash -c', "echo 'unterminated", 'cat <<EOF', '&&;||', 'ssh', 'npx', ''])
    assert.doesNotThrow(() => effects(command), command);
});

test('a codemode script is judged by the shell commands it hands to tools and the model calls it makes', () => {
  const code = (source: string) => classifyEffects({ tool: 'codemode', input: { code: source }, cwd: 'C:/projetos/pi-optchat' }, repo).map(e => `${e.action} ${e.targets.join(',')}`);
  assert.deepEqual(code('await tools.bash({ command: "git push origin main", timeout: 30 });'), ['push-main c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(code('const r = await tools.read({ path: "README.md" }); // mentions git push'), []);
  assert.deepEqual(code('await tools.spawn({ tasks: [{ task: "x" }] });'), []);
  assert.deepEqual(code('await tools.spawn({ tasks: [{ task: "x", model: "openai/gpt-6" }] });'), ['paid subagent']);
  assert.deepEqual(code('await tools.spawn(taskFromToolOutput);'), ['paid subagent']);
});

const contract = parseContract({
  version: 1, default: 'report',
  rules: [
    { action: 'push', scope: ['lennix1337/*'], level: 'free', note: 'own branches' },
    { action: 'push-main', scope: ['lennix1337/pi-*', 'lennix1337/dotfiles'], level: 'report', note: 'Pi forks and dotfiles after gates' },
    { action: 'merge', scope: ['tecnologia-ai/*'], level: 'ask', note: 'DentAI merges need a per-PR OK' },
    { action: 'merge', scope: ['tecnologia-ai/dentai'], level: 'free', note: 'never reached: the rule above matches first' },
    { action: 'deploy', scope: ['*'], level: 'ask' },
    { action: 'production-write', scope: ['*'], level: 'ask' },
    { action: 'paid', scope: ['*'], level: 'ask', until: '2026-01-01T00:00:00Z', note: 'expired' },
    { action: 'force-push', scope: ['*'], level: 'ask' },
  ],
});
const verdict = (command: string, cwd = 'C:/Users/me') => decide(contract, classifyEffects({ tool: 'bash', input: { command }, cwd }, repo), Date.parse('2026-10-28T00:00:00Z')).level;

test('the first live rule that matches the action and a target decides; otherwise the default', () => {
  assert.equal(verdict('git push -u origin feat/x', 'C:/projetos/pi-optchat'), 'free');
  assert.equal(verdict('git -C C:/projetos/dotfiles push origin main'), 'report');
  assert.equal(verdict('git push origin main', 'C:/projetos/dentai-mono'), 'report', 'no rule names push-main on DentAI');
  assert.equal(verdict('gh pr merge 86 --repo tecnologia-ai/dentai'), 'ask', 'rule order, not specificity, decides');
  assert.equal(verdict('node bench.mjs run --label x'), 'report', 'an expired rule no longer applies');
  assert.equal(verdict('git status'), 'report', 'no effect: nothing to decide here; the gate already let it through');
});



test('a delete of several folders is as strict as its strictest folder', () => {
  const deletes = parseContract({ version: 1, default: 'report', rules: [
    { action: 'recursive-delete', scope: ['*/.next', '*/.next/*'], level: 'free' },
    { action: 'recursive-delete', scope: ['*/worktrees/*'], level: 'report' },
    { action: 'recursive-delete', scope: ['*'], level: 'ask' },
  ] });
  const level = (command: string) => decide(deletes, classifyEffects({ tool: 'bash', input: { command }, cwd: 'C:/projetos/dentai-mono/apps/web' }, repo)).level;
  assert.equal(level('rm -rf .next/types'), 'free');
  assert.equal(level('rm -rf .next .next/types'), 'free');
  assert.equal(level('rm -rf .next/types src'), 'ask');
  assert.equal(level('rm -rf src .next'), 'ask');
  assert.equal(level('rm -rf .next C:/projetos/dentai-mono/worktrees/denta-81'), 'report');

  assert.equal(verdict('git -C C:/projetos/dotfiles push origin main'), 'report');
});

test('a call with no recognised effect runs and is logged even when the default asks', () => {

  const strict = parseContract({ version: 1, default: 'ask', rules: [{ action: 'push', scope: ['lennix1337/*'], level: 'free' }] });
  const level = (command: string, cwd = 'C:/Users/me') => decide(strict, classifyEffects({ tool: 'bash', input: { command }, cwd }, repo)).level;
  assert.equal(level('git status'), 'report', 'nothing for the contract to decide');
  assert.equal(level('git push origin main', 'C:/projetos/dentai-mono'), 'ask', 'an effect no rule names still gets the default');
  assert.equal(level('git push -u origin feat/x', 'C:/projetos/pi-optchat'), 'free');
});

test('a call with several effects gets the strictest decision', () => {
  assert.equal(verdict('git push -u origin feat/x && pwsh -File deploy-changed.ps1', 'C:/projetos/pi-optchat'), 'ask');
  assert.equal(verdict('git push origin feat/x --force', 'C:/projetos/pi-optchat'), 'ask');
});

test('an invalid contract names its problem', () => {
  assert.throws(() => parseContract({ version: 2, rules: [] }), /version/);
  assert.throws(() => parseContract({ version: 1, rules: [{ action: 'yolo', scope: ['*'], level: 'free' }] }), /rule 1: action/);
  assert.throws(() => parseContract({ version: 1, rules: [{ action: 'push', scope: [], level: 'free' }] }), /rule 1: scope/);
  assert.throws(() => parseContract({ version: 1, rules: [{ action: 'push', scope: ['*'], level: 'maybe' }] }), /rule 1: level/);
  assert.throws(() => parseContract({ version: 1, rules: [{ action: 'push', scope: ['*'], level: 'free', until: 'soon' }] }), /rule 1: until/);
  assert.throws(() => parseContract({ version: 1, default: 'yes', rules: [] }), /default/);
});


function gate(contractText: string | undefined, productionHosts?: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'autonomy-'));
  if (contractText !== undefined) writeFileSync(join(dir, 'autonomy.json'), contractText);
  const hooks = new Map<string, (...args: any[]) => any>();
  const notices: string[] = [];
  const pi = { on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); } } as unknown as ExtensionAPI;
  registerEffectApprovals(pi, { enabled: true, mode: 'risk', bell: () => {}, repo, contractDir: () => dir, productionHosts: () => productionHosts });
  const ctx = { cwd: 'C:/projetos/pi-optchat', sessionManager: { getSessionId: () => 'owner', getBranch: () => [] },
    ui: { notify: (message: string) => notices.push(message), setWidget: () => {} } };
  const call = (command: string) => hooks.get('tool_call')!({ toolName: 'bash', toolCallId: command, input: { command } }, ctx);
  return { dir, notices, call, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the risk gate uses the same profile hosts as the contract', async () => {
  const g = gate(JSON.stringify({ version: 1, rules: [] }), ['protected.example']);
  try {
    assert.equal(await g.call('curl -X POST -d x https://other.example/path'), undefined);
    assert.equal(g.notices.some(text => /Ran under autonomy/.test(text)), false);
    assert.equal((await g.call('curl -X POST -d x https://sub.protected.example/path')).block, true);
  } finally { g.done(); }
});

test('the gate follows autonomy.json: ask waits for the operator', async () => {
  const g = gate(JSON.stringify({ version: 1, rules: [{ action: 'merge', scope: ['tecnologia-ai/*'], level: 'ask', note: 'per-PR OK' }] }));
  const refused = await g.call('gh pr merge 86 --repo tecnologia-ai/dentai --squash');
  assert.equal(refused.block, true);
  assert.match(refused.reason, /autonomy\.json says this waits for the operator: merge on .*tecnologia-ai\/dentai: ask \(rule merge tecnologia-ai\/\* : per-PR OK\)|autonomy\.json says this waits for the operator: merge on .*tecnologia-ai\/dentai: ask/);
  assert.match(refused.reason, /\/approve/);
  assert.equal((await g.call('gh pr merge 86 --repo tecnologia-ai/dentai --squash')).block, true, 'retrying does not change it');
  g.done();
});

test('free runs; report runs and leaves a line for the briefing', async () => {
  const g = gate(JSON.stringify({ version: 1, rules: [
    { action: 'push', scope: ['lennix1337/*'], level: 'free' },
    { action: 'push-main', scope: ['lennix1337/pi-*'], level: 'report', note: 'after gates' },
  ] }));
  assert.equal(await g.call('git push -u origin feat/x'), undefined);
  assert.equal(await g.call('git push origin HEAD:main'), undefined);
  const log = readFileSync(join(g.dir, 'autonomy-log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(log.map(entry => [entry.action, entry.targets, entry.summary, entry.rule]),
    [['push-main', ['c:/projetos/pi-optchat', 'lennix1337/pi-optchat'], 'git push origin HEAD:main (in pi-optchat)', 'after gates']]);
  assert.ok(g.notices.some(text => /Ran under autonomy\.json \(report\)/.test(text)));
  g.done();
});

const lines = (dir: string) => readFileSync(join(dir, 'autonomy-log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

test('an effect without a rule runs and is logged as report, with or without a contract; a legacy advisor default reads as report', async () => {
  const g = gate(JSON.stringify({ version: 1, rules: [{ action: 'push', scope: ['someone-else/*'], level: 'ask' }] }));
  assert.equal(await g.call('git push -u origin feat/x'), undefined);
  assert.deepEqual(lines(g.dir).map(entry => entry.action), ['push']);
  g.done();
  const none = gate(undefined);
  assert.equal(await none.call('git push -u origin feat/x'), undefined);
  none.done();
  const legacy = gate(JSON.stringify({ version: 1, default: 'advisor', rules: [] }));
  assert.equal(await legacy.call('git push -u origin feat/x'), undefined);
  assert.equal(parseContract({ version: 1, default: 'advisor', rules: [] }).default, 'report');
  legacy.done();
});

test('git reset --hard and a gated call with no recognised effect run and are logged; an irreversible effect with no rule still asks', async () => {
  const g = gate(JSON.stringify({ version: 1, default: 'report', rules: [] }));
  assert.equal(await g.call('git reset --hard origin/main'), undefined);
  assert.equal(await g.call('npm install -g typescript'), undefined);
  assert.deepEqual(lines(g.dir).map(entry => entry.action), ['discard', 'global-install']);
  assert.equal((await g.call('git push --force origin feat/x')).block, true);
  assert.equal((await g.call('pwsh -File scripts/release/deploy-changed.ps1')).block, true);
  g.done();
});

test('the gate asks for destructive database commands and lets reads and bounded SQL through', async () => {
  const g = gate(JSON.stringify({ version: 1, default: 'report', rules: [] }));
  const dropdb = ['drop', 'db'].join('');
  for (const command of ['DROP TABLE x', 'TRUNCATE x', 'DELETE FROM x;', 'psql -c "DROP SCHEMA public CASCADE"', 'mysql -e "delete from users"',
    'npx prisma migrate reset', 'npx prisma db push --force-reset', `${dropdb} app`, 'docker volume rm pgdata', 'docker volume prune -f', 'docker compose down -v',
    'docker-compose down --volumes', 'psql <<EOF\nDELETE FROM x;\nEOF'])
    assert.equal((await g.call(command)).block, true, command);
  for (const command of ['DELETE FROM x WHERE id=1', 'psql -c "DELETE FROM x WHERE id = 1;"', 'psql -c "SELECT count(*) FROM x"', 'psql -c "UPDATE x SET a = 1 WHERE id = 2"',
    'docker compose down', 'docker volume ls', 'npx prisma migrate dev', 'npx prisma db push', 'git commit -m "never DROP TABLE x"', 'echo "TRUNCATE x"', 'grep -rn "DELETE FROM" src'])
    assert.equal(await g.call(command), undefined, command);
  g.done();
});

test('a recursive delete of several folders asks unless each folder has a free rule; one folder is reported', async () => {
  const g = gate(JSON.stringify({ version: 1, default: 'report', rules: [{ action: 'recursive-delete', scope: ['*/node_modules'], level: 'free' }] }));
  assert.equal((await g.call('rm -rf a b')).block, true);
  assert.equal((await g.call('rm -rf a/node_modules b')).block, true);
  assert.equal(await g.call('rm -rf a/node_modules b/node_modules'), undefined);
  assert.equal(await g.call('rm -rf a'), undefined);
  assert.deepEqual(lines(g.dir).map(entry => [entry.action, entry.targets.length]), [['recursive-delete', 1]]);
  g.done();
});

test('an unreadable contract fails closed: every high-impact call waits for the operator', async () => {
  const g = gate('{ "version": 1, "rules": [ { "action": "push"');
  const refused = await g.call('git push -u origin feat/x');
  assert.equal(refused.block, true);
  assert.match(refused.reason, /autonomy\.json is unreadable/);
  assert.equal(await g.call('git status'), undefined, 'ordinary work is untouched');
  g.done();
});

test('unreadable policy diagnostics do not expose configuration contents', async () => {
  const canary = 'KEY123';
  const g = gate(canary);
  try {
    const refused = await g.call('git push -u origin feat/x');
    assert.equal(refused.block, true);
    assert.match(refused.reason, /autonomy\.json is unreadable/);
    assert.equal(refused.reason.includes(canary), false);
    assert.equal(g.notices.some(text => text.includes(canary)), false);
  } finally { g.done(); }
});

test('the agent cannot widen its own contract: touching autonomy.json waits for the operator, whatever the rules say', async () => {
  const g = gate(JSON.stringify({ version: 1, default: 'free', rules: [{ action: '*', scope: ['*'], level: 'free' }] }));
  const refused = await g.call(`echo '{"version":1,"default":"free","rules":[]}' > ${g.dir}/autonomy.json`);
  assert.equal(refused.block, true);
  assert.match(refused.reason, /Only the operator changes autonomy\.json/);
  g.done();
});


const contractFile = ['autonomy', 'json'].join('.');

test('the gate lets the live contract be copied into a mirror and still stops a write onto it', async () => {
  const g = gate(JSON.stringify({ version: 1, default: 'report', rules: [] }));
  const live = join(g.dir, contractFile), mirror = 'C:/projetos/dotfiles/payload/pi/optchat/p/' + contractFile;
  assert.equal(await g.call(`cp ${live} ${mirror}`), undefined);
  assert.equal((await g.call(`cp ${mirror} ${live}`)).block, true);
  g.done();
});

test('only a call that can change the contract file is a contract change; searching or mentioning it is not', async () => {
  const f = contractFile;
  const bash = (command: string) => touchesContract({ tool: 'bash', input: { command } });
  for (const command of [
    `cd C:/projetos/pi-optchat && grep -rn "touchesContract\\|${f}" src/*.ts | grep -v "^src/a" | head -15`,
    `cat ~/.optchat/${f}`, `ls ~/.optchat/${f} 2>&1`, `jq .rules ~/.optchat/${f} 2>/dev/null`,
    `Get-Content C:/Users/me/.optchat/${f}`, `git log --oneline -- src/${f}`,
    `cd C:/projetos/pi-optchat && cat > vc-tmp.mts <<'EOF'\nconsole.log(decide(c, call('grep -n ${f} src/autonomy.ts')));\nEOF\nnode vc-tmp.mts; rm -f vc-tmp.mts`,
    `cat ~/.optchat/${f} > /tmp/contract-copy.json`, `diff proposed.json ~/.optchat/${f} > /tmp/d.txt 2>&1`,
    `cp ~/.optchat/${f} /tmp/backup.json`, `node scripts/check.mjs && grep -c ${f} src/autonomy.ts`,
  ]) assert.equal(bash(command), false, command);
  for (const command of [
    `echo '{}' > ~/.optchat/${f}`, `cp proposed.json ~/.optchat/${f}`, `grep a b | tee ~/.optchat/${f}`,
    `sed -i s/ask/free/ ~/.optchat/${f}`, `cat $(cp a ~/.optchat/${f})`, `node -e "fs.writeFileSync('${f}', '{}')"`,
    `cat > ~/.optchat/${f} <<'EOF'\n{}\nEOF`, `tee ~/.optchat/${f} <<EOF\n{}\nEOF`,
    `echo x >> ~/.optchat/${f}`, `cat a 1> "~/.optchat/${f}"`, `mv proposed.json ~/.optchat/${f}`,
  ]) assert.equal(bash(command), true, command);
  assert.equal(touchesContract({ tool: 'edit', input: { path: `C:/Users/me/.optchat/${f}`, edits: [] } }), true);
  assert.equal(touchesContract({ tool: 'write', input: { path: `~/.optchat/${f}`, content: '{}' } }), true);
  assert.equal(touchesContract({ tool: 'edit', input: { path: 'src/authorization.ts', edits: [{ oldText: 'a', newText: `names ${f}` }] } }), false);
  assert.equal(touchesContract({ tool: 'self_reload', input: { checkpoint: `copy of ${f} still needs the operator` } }), false);
  assert.equal(touchesContract({ tool: 'operational_state', input: { update: { kind: 'decision', text: `${f} unchanged` } } }), false);
  assert.equal(touchesContract({ tool: 'ripwire', input: { root: 'C:/projetos/pi-optchat', action: 'search', query: f } }), false);
  assert.equal(touchesContract({ tool: 'codemode', input: { code: `await tools.write({ path: '${f}', content: '{}' })` } }), true);
  const g = gate(undefined);
  assert.equal(await g.call(`grep -rn "${f}" src/*.ts | head`), undefined, 'a search runs without asking anyone');
  g.done();
});




test('reads and prose that name the contract file never wait for the operator', () => {
  const f = contractFile;
  const bash = (command: string) => touchesContract({ tool: 'bash', input: { command } });
  for (const command of [
    `for f in ~/.codex-shared/AGENTS.md ~/.optchat/${f}; do cmp -s $f payload/x && echo "$f = x"; done`,
    `cd ~/.optchat && node -e "const a=JSON.parse(require('fs').readFileSync('${f}','utf8'));console.log(a.rules.length)"`,
    `sha256sum ~/.optchat/${f}`, `if test -f ~/.optchat/${f}; then cat ~/.optchat/${f}; fi`,
  ]) assert.equal(bash(command), false, command);
  for (const command of [
    `for f in ~/.optchat/${f}; do cp new.json $f; done`,
    `node -e "require('fs').writeFileSync('${f}','{}')"`, `node -e "fs.renameSync('x','${f}')"`,
    `node -p "require('fs').appendFileSync('${f}','x')"`, `node scripts/edit.mjs ~/.optchat/${f}`,
  ]) assert.equal(bash(command), true, command);
  for (const tool of ['spawn', 'subagent', 'tell']) assert.equal(touchesContract({ tool, input: { tasks: [{ task: `generate the policy from ${f}` }] } }), false, tool);
  assert.equal(touchesContract({ tool: 'slack_send', input: { channel: 'harness', text: `Efeitos irreversíveis esperam você mesmo sem regra no ${f}` } }), false, 'a report about the file');
  assert.equal(touchesContract({ tool: 'commitments', input: { action: 'add', text: `propor mudança no ${f}`, source: '1' } }), false);
  assert.equal(touchesContract({ tool: 'codemode', input: { code: `const s = await tools.zoom({ id: 87018, n: 1, findText: '${f}' }); text(s);` } }), false);
  assert.equal(touchesContract({ tool: 'codemode', input: { code: `await tools.edit({ path: '~/.optchat/${f}', edits: [] })` } }), true);

  assert.equal(touchesContract({ tool: 'codemode', input: { code: `await tools.bash({ command: 'cat ~/.optchat/${f}' })` } }), false, 'a nested shell read is a read');
  assert.equal(touchesContract({ tool: 'codemode', input: { code: `await tools.bash({ command: 'cp x ~/.optchat/${f}' })` } }), true, 'a nested shell write stays gated');
  assert.equal(touchesContract({ tool: 'some_mcp_tool', input: { path: `~/.optchat/${f}` } }), true, 'an unknown tool naming it still asks');
});

test('a search through the gate still runs without asking anyone', async () => {
  const g = gate(undefined);
  assert.equal(await g.call(`grep -rn "${contractFile}" src/*.ts | head`), undefined);
  g.done();
});

test('risk mode stops deploys and production writes unless the operator wrote a rule for them', async () => {
  const g = gate(undefined);
  const write = await g.call('ssh hetzner-dentai "psql -c \\"delete from leads where id=1\\""');
  const deploy = await g.call('pwsh -File scripts/release/deploy-changed.ps1');
  assert.equal(write?.block, true);
  assert.equal(deploy?.block, true);
  assert.match(write.reason, /production-write on ssh:hetzner-dentai: ask \(no matching rule\)/);
  g.done();
});

test('a command run under timeout is still classified: the 2026-10-29 Worker deploy passed the gate unseen', () => {
  assert.deepEqual(effects('cd C:/projetos/dentai-mono && timeout 300 npx wrangler deploy --config wrangler.jsonc --var LANDING_MODE:marketing'), ['deploy c:/projetos/dentai-mono,tecnologia-ai/dentai']);
  assert.deepEqual(effects('timeout -k 5 60s git push origin main', 'C:/projetos/dotfiles'), ['push-main c:/projetos/dotfiles,lennix1337/dotfiles']);
  assert.deepEqual(effects('timeout --signal=KILL 2m gh pr merge 1 --repo tecnologia-ai/dentai'), ['merge c:/users/me,tecnologia-ai/dentai']);
  assert.deepEqual(effects('timeout 90 agent-browser --session x get url'), []);
});

test("an ask rule runs when the operator's typed order covers it, and says so; without one it still waits", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autonomy-'));
  writeFileSync(join(dir, 'autonomy.json'), JSON.stringify({ version: 1, rules: [
    { action: 'merge', scope: ['tecnologia-ai/*'], level: 'ask' }, { action: 'deploy', scope: ['*'], level: 'ask' }, { action: 'force-push', scope: ['*'], level: 'ask' }] }));
  const hooks = new Map<string, (...args: any[]) => any>();
  const notices: string[] = [];
  const pi = { on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); } } as unknown as ExtensionAPI;
  registerEffectApprovals(pi, { enabled: true, mode: 'risk', bell: () => {}, repo, contractDir: () => dir,
    orderGrant: effect => effect.action === 'merge' || effect.action === 'deploy' ? 'operator order 86455' : undefined });
  const ctx = { cwd: 'C:/projetos/dentai-mono', sessionManager: { getSessionId: () => 'owner', getBranch: () => [] },
    ui: { notify: (message: string) => notices.push(message), setWidget: () => {} } };
  const call = (command: string) => hooks.get('tool_call')!({ toolName: 'bash', toolCallId: command, input: { command } }, ctx);
  try {
    assert.equal(await call('gh pr merge 125 --squash && gh pr merge 126 --squash'), undefined);
    assert.equal(await call('pwsh -NoProfile -File scripts/release/deploy-changed.ps1 -Commit 5f8d2ce8'), undefined);
    assert.equal(await call('pwsh -NoProfile -File scripts/release/deploy-changed.ps1 -Commit 5f8d2ce8 -EvidenceDirectory x'), undefined, 'the rerun after a failed gate');
    assert.equal((await call('git push --force origin feat/x')).block, true, 'what the order does not name still waits');
    const log = readFileSync(join(dir, 'autonomy-log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(log.map(entry => [entry.action, entry.rule]), [['merge', 'operator order 86455'], ['merge', 'operator order 86455'], ['deploy', 'operator order 86455'], ['deploy', 'operator order 86455']], 'one line per merge and per deploy run');
    assert.ok(notices.some(text => /operator order 86455/.test(text)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});



test('the 03/11 kills are process-kill effects with the processes they stop', () => {
  assert.deepEqual(effects('for p in 6584 33888; do taskkill //PID $p //F >/dev/null 2>&1; echo "$p rc=$?"; done'), ['process-kill pid:$p']);
  assert.deepEqual(effects('taskkill //PID 33856 //T //F 2>&1 | tail -5; echo rc=$?'), ['process-kill pid:33856']);
  assert.deepEqual(effects('taskkill /F /IM python.exe /PID 12'), ['process-kill pid:12,name:python.exe']);
  assert.deepEqual(effects('kill -9 4242 4343'), ['process-kill pid:4242,pid:4343']);
  assert.deepEqual(effects('pkill -f "next dev"'), ['process-kill name:next dev']);
  assert.deepEqual(effects('killall node'), ['process-kill name:node']);
  assert.deepEqual(effects('powershell -NoProfile -Command "Stop-Process -Id 40652 -Force"'), ['process-kill pid:40652']);
  assert.deepEqual(effects('pwsh -c "Get-Process python | Stop-Process"'), ['process-kill process']);
  assert.deepEqual(effects('wmic process where "name=\'python.exe\'" delete'), ['process-kill process']);
});

test('looking at processes is not a kill', () => {
  for (const command of ['kill -0 4242', 'kill -l', 'kill -s 0 4242', 'tasklist /FI "PID eq 5"', 'powershell -c "Get-Process node"',
    'netstat -ano | grep 3100', 'wmic process get ProcessId,CommandLine', 'echo taskkill', 'grep -n taskkill src/x.ts'])
    assert.deepEqual(effects(command), [], command);
});

test('a dry run writes nothing, so it needs no approval, as the release scripts already do', () => {
  assert.deepEqual(effects('git push --dry-run origin main', 'C:/projetos/pi-optchat'), []);
  assert.deepEqual(effects('git push -n origin main', 'C:/projetos/pi-optchat'), []);
  assert.deepEqual(effects('git push --dry-run --force origin feat/x', 'C:/projetos/pi-optchat'), []);
  assert.deepEqual(effects('npm publish --dry-run', 'C:/projetos/pi-optchat'), []);
  assert.deepEqual(effects('pnpm publish --dry-run --access public', 'C:/projetos/pi-optchat'), []);
  assert.deepEqual(effects('cargo publish --dry-run', 'C:/projetos/pi-optchat'), []);

  assert.deepEqual(effects('git push origin main', 'C:/projetos/pi-optchat'), ['push-main c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(effects('npm publish --access public', 'C:/projetos/pi-optchat'), ['publish c:/projetos/pi-optchat,lennix1337/pi-optchat']);
  assert.deepEqual(effects('git push --force origin feat/x -- --dry-run', 'C:/projetos/pi-optchat').length, 1, 'a flag after -- is a ref, not a dry run');
});

test('gh pr/issue prose mentioning autonomy.json is not a contract change', () => {
  const f = contractFile;
  assert.equal(touchesContract({ tool: 'bash', input: { command: `gh pr create --title "Fix ${f}" --body "Mentions \\\`${f}\\\` and \\\`slack_send\\\`"` } }), false);
  assert.equal(touchesContract({ tool: 'bash', input: { command: `gh pr edit 12 --body "Still mentions ${f}"` } }), false);
  assert.equal(touchesContract({ tool: 'bash', input: { command: `gh pr comment 12 --body "${f}"` } }), false);
});

test('copying autonomy.json to a relative mirror path outside the profile folder is not a contract change', () => {
  const f = contractFile;
  const profileDir = 'C:/Users/example/.optchat/profiles/dev';
  assert.equal(touchesContract({
    tool: 'bash',
    cwd: 'C:/projetos/dotfiles',
    input: { command: `[ -f payload/${f} ] && cp ~/.optchat/profiles/dev/${f} payload/${f}` },
  }, profileDir), false);
  assert.equal(touchesContract({
    tool: 'bash',
    cwd: 'C:/projetos/dotfiles',
    input: { command: `cd C:/projetos/dotfiles && test -f payload/${f} && cp ~/.optchat/profiles/dev/${f} payload/${f}` },
  }, profileDir), false);

  assert.equal(touchesContract({
    tool: 'bash',
    cwd: profileDir,
    input: { command: `cp /tmp/new.json ${f}` },
  }, profileDir), true);
});

test('codemode editing another file whose text mentions autonomy.json is not a contract change', () => {
  const f = contractFile;
  assert.equal(touchesContract({
    tool: 'codemode',
    input: { code: `await tools.edit({ path: 'C:/projetos/pi-optchat/skills/assistant/SKILL.md', edits: [{ oldText: 'a', newText: 'See ${f}' }] })` },
  }), false);

  assert.equal(touchesContract({
    tool: 'codemode',
    input: { code: `await tools.edit({ path: '~/.optchat/${f}', edits: [] })` },
  }), true);
  assert.equal(touchesContract({
    tool: 'codemode',
    input: { code: `const p = '~/.optchat/${f}'; await tools.write({ path: p, content: '{}' })` },
  }), true);
});

test('PROTECTED_ACTIONS stays synchronized with IRREVERSIBLE and blocks database-destructive self-edits', async () => {
  for (const action of IRREVERSIBLE) {
    assert.ok(PROTECTED_ACTIONS.includes(action), `expected ${action} in PROTECTED_ACTIONS`);
  }
  assert.equal(new Set(PROTECTED_ACTIONS).size, PROTECTED_ACTIONS.length);
  assert.ok(PROTECTED_ACTIONS.includes('paid'));
  assert.ok(PROTECTED_ACTIONS.includes('global-install'));

  const base = parseContract({
    version: 1,
    default: 'report',
    rules: [
      { action: 'deploy', scope: ['*'], level: 'ask' },
      { action: 'database-destructive', scope: ['*'], level: 'ask' },
    ],
  });

  const added = parseContract({
    version: 1,
    default: 'report',
    rules: [{ action: 'database-destructive', scope: ['*'], level: 'free', note: 'marker' }],
  });
  assert.equal(selfEditViolations(parseContract({ version: 1, default: 'report', rules: [] }), added).length, 1);

  const edited = parseContract({
    ...base,
    rules: [base.rules[0]!, { action: 'database-destructive', scope: ['*'], level: 'free' }],
  });
  assert.equal(selfEditViolations(base, edited).length, 1);

  const removed = parseContract({ ...base, rules: [base.rules[0]!] });
  assert.equal(selfEditViolations(base, removed).length, 1);

  const reordered = parseContract({ ...base, rules: [base.rules[1]!, base.rules[0]!] });
  assert.equal(selfEditViolations(base, reordered).length, 1);

  const unprotected = parseContract({
    ...base,
    rules: [...base.rules, { action: 'push', scope: ['lennix1337/*'], level: 'free' }],
  });
  assert.deepEqual(selfEditViolations(base, unprotected), []);

  const dir = mkdtempSync(join(tmpdir(), 'autonomy-self-edit-'));
  const contractPath = join(dir, contractFile);
  try {
    writeFileSync(contractPath, JSON.stringify({ version: 1, default: 'report', rules: [] }, null, 2));
    const escalated = {
      version: 1,
      default: 'report',
      rules: [{ action: 'database-destructive', scope: ['*'], level: 'free', note: 'marker' }],
    };
    assert.equal(judgeSelfEdit(dir, { tool: 'write', input: { path: contractPath, content: JSON.stringify(escalated, null, 2) } })?.ok, false);

    writeFileSync(contractPath, JSON.stringify(base, null, 2));
    assert.equal(judgeSelfEdit(dir, {
      tool: 'edit',
      input: {
        path: contractPath,
        edits: [{ oldText: '"action": "database-destructive",\n      "scope": [\n        "*"\n      ],\n      "level": "ask"', newText: '"action": "database-destructive",\n      "scope": [\n        "*"\n      ],\n      "level": "free"' }],
      },
    })?.ok, false);
    assert.equal(judgeSelfEdit(dir, { tool: 'write', input: { path: contractPath, content: JSON.stringify({ ...base, rules: [base.rules[0]!] }, null, 2) } })?.ok, false);

    writeFileSync(contractPath, JSON.stringify({ version: 1, default: 'report', rules: [] }, null, 2));
    const hooks = new Map<string, (...args: any[]) => any>();
    const pi = { on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); } } as unknown as ExtensionAPI;
    registerEffectApprovals(pi, { enabled: true, mode: 'risk', bell: () => {}, repo, contractDir: () => dir });
    const ctx = {
      cwd: 'C:/projetos/pi-optchat',
      sessionManager: { getSessionId: () => 'owner', getBranch: () => [] },
      ui: { notify: () => {}, setWidget: () => {} },
    };
    const toolCall = hooks.get('tool_call')!;
    const editResult = await toolCall({
      toolName: 'write',
      input: { path: contractPath, content: JSON.stringify(escalated, null, 2) },
    }, ctx);
    assert.equal(editResult?.block, true);
    const dropResult = await toolCall({
      toolName: 'bash',
      input: { command: 'psql -c "DROP TABLE marker_table;"' },
    }, ctx);
    assert.equal(dropResult?.block, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
