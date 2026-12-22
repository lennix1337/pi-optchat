import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withPipeStatus } from '../src/pipe-status-guard.ts';
import { registerEffectApprovals } from '../src/authorization-hooks.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

for (const [command, fixed] of [
  ['npm test 2>&1 | tail -5; echo rc=$?', 'npm test 2>&1 | tail -5; echo rc=${PIPESTATUS[0]}'],
  ['make | grep -E "error"; echo "rc=$?"', 'make | grep -E "error"; echo "rc=${PIPESTATUS[0]}"'],
  ['cd x && node a.mjs | head -3 && echo rc=$?', 'cd x && node a.mjs | head -3 && echo rc=${PIPESTATUS[0]}'],
  ['a | tail -1; echo rc=$?; b | head; echo rc=$?', 'a | tail -1; echo rc=${PIPESTATUS[0]}; b | head; echo rc=${PIPESTATUS[0]}'],
  ['make | grep "a -b"; echo rc=$?', 'make | grep "a -b"; echo rc=${PIPESTATUS[0]}'],
  ['make | grep err 2>/dev/null; echo rc=$?', 'make | grep err 2>/dev/null; echo rc=${PIPESTATUS[0]}'],
  ["# don't stop\necho 'a' \"it's\"; make | tail -5; echo rc=$?", "# don't stop\necho 'a' \"it's\"; make | tail -5; echo rc=${PIPESTATUS[0]}"],
  ["cat > a.txt <<'EOF'\nit's | tail -1; echo rc=$?\nEOF\nmake | tail -5; echo rc=$?", "cat > a.txt <<'EOF'\nit's | tail -1; echo rc=$?\nEOF\nmake | tail -5; echo rc=${PIPESTATUS[0]}"],
  ["node - <<'EOF' | tail -1; echo rc=$?\nit's\nEOF", "node - <<'EOF' | tail -1; echo rc=${PIPESTATUS[0]}\nit's\nEOF"],
  ["docker exec web bash -lc 'npm test | tail -5; echo rc=$?'", "docker exec web bash -lc 'npm test | tail -5; echo rc=${PIPESTATUS[0]}'"],
  ["ssh host bash -s <<'EOF'\nmake | tail -5; echo rc=$?\nEOF", "ssh host bash -s <<'EOF'\nmake | tail -5; echo rc=${PIPESTATUS[0]}\nEOF"],
  ["ssh web 'cd /srv/app && docker compose up -d --build 2>&1 | tail -5; echo rc=$?'", "ssh web 'cd /srv/app && docker compose up -d --build 2>&1 | tail -5; echo rc=${PIPESTATUS[0]}'"],
  ["ssh -T web <<'EOF'\nmake | tail -5; echo rc=$?\nEOF", "ssh -T web <<'EOF'\nmake | tail -5; echo rc=${PIPESTATUS[0]}\nEOF"],
] as const) test(`reports the command's own status in ${command}`, () => assert.equal(withPipeStatus(command), fixed));

for (const command of [`curl -s https://site/health | grep -q '"ok":true'; echo rc=$?`, 'curl -s x | grep --quiet ok && echo rc=$?', 'curl -s x | grep -iEq "ok" && echo "rc=$?"', 'curl -s x | grep ok >/dev/null; echo rc=$?', 'curl -s x | grep ok &>/dev/null; echo rc=$?'])
  test(`the quiet grep is the check itself in ${command}`, () => assert.equal(withPipeStatus(command), command));

for (const command of ["docker exec web sh -c 'npm run migrate | tail -5; echo rc=$?; next-step'", "cat > run.sh <<'EOF'\n#!/bin/sh\nnpm test | tail -5; echo rc=$?\nEOF\nsh run.sh", 'cat > run.sh <<-EOF\n\tnpm test | tail -5; echo rc=$?\n\tEOF', 'git commit -m "use a | tail -5; echo rc=$?"', "ssh web 'cat > run.sh' <<'EOF'\n#!/bin/sh\nnpm test | tail -5; echo rc=$?\nEOF", "ssh web sudo tee /etc/job.sh <<'EOF'\nnpm test | tail -5; echo rc=$?\nEOF"])
  test(`text for another reader stays as written in ${JSON.stringify(command)}`, () => assert.equal(withPipeStatus(command), command));

for (const command of ['npm test 2>&1 | tail -5; echo rc=${PIPESTATUS[0]}', 'npm test; echo rc=$?', 'ls | head -3', "a | tail; echo 'rc=$?'", 'git status | head -4 && node t.mjs > log 2>&1; echo rc=$?'])
  test(`leaves ${command}`, () => assert.equal(withPipeStatus(command), command));

test('the bash tool_call hook fixes the command and lets it run', async () => {
  const hooks = new Map<string, (...args: any[]) => any>();
  registerEffectApprovals({ on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); } } as unknown as ExtensionAPI, { enabled: false });
  const input = { command: 'npm test | tail -3; echo rc=$?' };
  assert.equal(await hooks.get('tool_call')!({ toolName: 'bash', input }, { cwd: '/tmp', sessionManager: { getSessionId: () => 'test' } }), undefined);
  assert.equal(input.command, 'npm test | tail -3; echo rc=${PIPESTATUS[0]}');
});
