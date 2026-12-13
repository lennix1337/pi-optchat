import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { smokeBot } from '../scripts/bot-smoke.mjs';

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
