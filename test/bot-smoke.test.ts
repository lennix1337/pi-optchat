import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { smokeBot } from '../scripts/bot-smoke.mjs';

function runCli(t: TestContext, config: string | undefined, ...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'bot-smoke-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const profile = join(home, 'profiles', 'main');
  mkdirSync(profile, { recursive: true });
  if (config !== undefined) writeFileSync(join(profile, 'config.json'), config);
  return spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings', 'scripts/bot-smoke.mjs', 'forja', '--profile', 'main', ...args], {
    encoding: 'utf8', env: { ...process.env, OPTCHAT_HOME: home }, timeout: 5000,
  });
}

for (const [state, config, reason] of [
  ['missing', undefined, /could not read .*config\.json/],
  ['malformed', '{invalid', /invalid JSON in .*config\.json/],
] as const) {
  test(`the CLI reports a ${state} config.json as a JSON failure`, t => {
    const result = runCli(t, config);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /^[^\r\n]+\r?\n$/);
    const failure = JSON.parse(result.stdout);
    assert.deepEqual([failure.bot, failure.ok], ['forja', false]);
    assert.match(failure.reason, reason);
  });
}

for (const wait of ['abc', '0', '-1', '1.5', '']) {
  test(`the CLI rejects --wait ${JSON.stringify(wait)}`, t => {
    const result = runCli(t, '{}', '--wait', wait);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trimEnd(), 'bot-smoke.mjs: --wait must be a positive number of ms');
  });
}

function fakeChild(script: (child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => void }) => void) {
  return () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => {} });
    setImmediate(() => script(child));
    return child;
  };
}
const launch = { args: [], cwd: '.', env: {} };
const line = (value: unknown) => JSON.stringify(value) + '\n';

test('a bot that prints its title and banner passes the smoke check', async () => {
  const spawnChild = fakeChild(child => {
    child.stdout.write(line({ method: 'setTitle', title: 'π forja' }));
    child.stdout.write(line({ method: 'notify', message: 'OptChat v0.8.4 · forja · 0 messages\nCompactor: x' }));
  });
  const result = await smokeBot(launch, { waitMs: 2000, spawnChild: spawnChild as never });
  assert.equal(result.ok, true);
  assert.equal(result.title, 'π forja');
  assert.match(String(result.banner), /^OptChat v/);
});

test('a bot that dies at start fails with its exit code and stderr', async () => {
  const spawnChild = fakeChild(child => { child.stderr.write('boom: bad profile'); setTimeout(() => child.emit('close', 3), 10); });
  const result = await smokeBot(launch, { waitMs: 2000, spawnChild: spawnChild as never });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'exited 3');
  assert.match(String(result.stderr), /bad profile/);
});

test('a bot that stays silent fails on timeout', async () => {
  const result = await smokeBot(launch, { waitMs: 50, spawnChild: fakeChild(() => {}) as never });
  assert.deepEqual([result.ok, result.reason], [false, 'timeout']);
});
