import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { judge, parseProbe, probeGithub } from '../scripts/pc-github-probe.mjs';

test('parseProbe reads TCP lines of the remote output', () => {
  assert.deepEqual(parseProbe('TCP github 140.82.112.3 False\nTCP control google.com True\nnoise'), [
    { group: 'github', host: '140.82.112.3', ok: false },
    { group: 'control', host: 'google.com', ok: true },
  ]);
});

test('judge blames the PC route to GitHub when only the controls answer', () => {
  const v = judge(parseProbe('TCP github a False\nTCP github b False\nTCP control google.com True'));
  assert.equal(v.code, 'github-unreachable');
  assert.equal(v.exit, 1);
});

test('judge is ok when GitHub answers, partial when only some does', () => {
  assert.equal(judge(parseProbe('TCP github a True\nTCP control c True')).code, 'ok');
  assert.equal(judge(parseProbe('TCP github a True\nTCP github b False\nTCP control c True')).code, 'github-partial');
});

test('judge does not blame GitHub when the controls fail too or nothing was read', () => {
  assert.equal(judge(parseProbe('TCP github a False\nTCP control c False')).code, 'pc-offline');
  assert.equal(judge([]).code, 'no-data');
});

test('probeGithub runs ssh asynchronously with ConnectTimeout, 120s timeout, and windowsHide', async () => {
  let seen: { cmd: string; args: string[]; opts: Record<string, unknown> } | undefined;
  const v = await probeGithub('my-pc', async (cmd, args, opts) => {
    seen = { cmd, args, opts: opts as Record<string, unknown> };
    return {
      status: 0,
      stdout: 'TCP github 140.82.112.3 True\nTCP control google.com True\n',
      stderr: '',
    };
  });
  assert.deepEqual(v, { code: 'ok', exit: 0, line: 'GitHub 1/1 reachable' });
  assert.equal(seen?.cmd, 'ssh');
  assert.equal(seen?.args[0], '-o');
  assert.equal(seen?.args[1], 'ConnectTimeout=10');
  assert.equal(seen?.args[2], 'my-pc');
  assert.match(seen?.args[3] ?? '', /^pwsh -NoProfile -EncodedCommand /);
  assert.deepEqual(seen?.opts, { encoding: 'utf8', timeout: 120_000, windowsHide: true });
});

test('probeGithub prefers trimmed stderr up to 200 chars on non-zero ssh exit even when execFile populates error', async () => {
  const longStderr = `  ${'x'.repeat(250)}  \n`;
  const v = await probeGithub('pc', async () => ({
    status: 255,
    stdout: '',
    stderr: longStderr,
    error: Object.assign(new Error('Command failed: ssh -o ConnectTimeout=10 pc ...'), { code: 255, killed: false }),
  }));
  assert.equal(v.code, 'ssh-failed');
  assert.equal(v.exit, 2);
  assert.equal(v.line, `ssh to the PC failed: ${'x'.repeat(200)}`);
});

test('probeGithub falls back to error.message on spawn errors and timeouts', async () => {
  const spawnErr = await probeGithub('pc', async () => ({
    status: null,
    stdout: '',
    stderr: '',
    error: Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' }),
  }));
  assert.deepEqual(spawnErr, { code: 'ssh-failed', exit: 2, line: 'ssh to the PC failed: spawn ssh ENOENT' });

  const timeoutErr = await probeGithub('pc', async () => ({
    status: null,
    stdout: '',
    stderr: 'partial warning before timeout',
    error: Object.assign(new Error('Command failed: ssh timed out'), { killed: true, signal: 'SIGTERM', code: null }),
  }));
  assert.deepEqual(timeoutErr, { code: 'ssh-failed', exit: 2, line: 'ssh to the PC failed: Command failed: ssh timed out' });
});

test('probeGithub with real execFile child process handles non-zero exit and timeout without blocking', async () => {
  const runNode = (script: string, timeout: number) => probeGithub('pc', (_cmd, _args, opts) => new Promise((resolve) => {
    execFile(process.execPath, ['-e', script], { ...(opts as object), timeout }, (error, stdout, stderr) => {
      resolve({
        status: error ? (!error.killed && typeof error.code === 'number' ? error.code : null) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        ...(error ? { error } : {}),
      });
    });
  }));

  const failed = await runNode('process.stderr.write("  Connection refused\\n"); process.exit(255);', 5000);
  assert.deepEqual(failed, { code: 'ssh-failed', exit: 2, line: 'ssh to the PC failed: Connection refused' });

  const timedOut = await runNode('setTimeout(() => {}, 5000);', 80);
  assert.equal(timedOut.code, 'ssh-failed');
  assert.equal(timedOut.exit, 2);
  assert.match(timedOut.line, /^ssh to the PC failed: Command failed:/);
});
