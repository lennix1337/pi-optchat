import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { readConfig } from '../src/config.ts';
import { freePort, noService, program, startService } from './service-host.ts';

const secret = 'ENTRY-SECRET-987';
const profileId = 'entry-profile';
const folder = async (run: (dir: string) => Promise<void>) => { const dir = mkdtempSync(join(tmpdir(), 'entry-')); try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };

test('a configuration with any wrong or unknown field is refused before a database exists, without its token', { skip: noService, timeout: 60_000 }, () => folder(async dir => {
  const help = spawnSync(program(), ['--help'], { cwd: dir, encoding: 'utf8', timeout: 5000 });
  assert.equal(help.status, 0); assert.match(help.stdout, /assistant\/README\.md/); assert.deepEqual(readdirSync(dir), []);
  const db = join(dir, 'never.db'), config = join(dir, 'config.json');
  const base = { version: 1, profileId, databasePath: db, endpoint: `http://127.0.0.1:${await freePort()}`, token: secret };
  const slack = { appToken: 'xapp-1-disposable', team: 'T0TEST', appId: 'A0TEST', operators: ['U0OWNER'] }, chat = { ...slack, botToken: 'xoxb-1' };
  const invalid = ['{', JSON.stringify(base) + ' '.repeat(8193),
    ...[{ extra: true }, { version: 2 }, { endpoint: 'http://localhost:80' }, { endpoint: 'http://127.0.0.1:65536' }, { databasePath: ':memory:' }, { databasePath: 'relative.db' }, { profileId: ' ' }, { token: 'bad token' },
      ...[{ ...slack, appToken: 'xoxb-bot' }, { ...slack, team: 't0test' }, { ...slack, appId: '' }, { ...slack, operators: [] }, { ...slack, operators: ['U0OWNER', 'bob'] }, { ...slack, extra: 1 }, { ...slack, botToken: 'xapp-not-bot' }, { ...slack, botToken: '' }, null,
        { ...slack, persona: { name: 'Atlas' } }, { ...chat, persona: { icon: 'http://x.test/a.png' } }, { ...chat, persona: { name: '' } }, { ...chat, persona: { name: ' Atlas ' } }, { ...chat, persona: { extra: 1 } }, { ...chat, persona: {} },
        { ...chat, channels: { shared: { id: 'bad' } } }, { ...chat, channels: { shared: { id: 'C0SHARED', requireMention: 'yes' } } }, { ...chat, channels: { shared: { id: 'C0SHARED', extra: 1 } } }, { ...chat, channels: { a: 'C0DUP', b: { id: 'C0DUP', requireMention: true } } }].map(slack => ({ slack })),
      ...[{ local: 'yes' }, { local: true, web: true }, {}, [], null].map(notifications => ({ notifications }))].map(change => JSON.stringify({ ...base, ...change }))];
  for (const data of invalid) {
    writeFileSync(config, data, { mode: 0o600 });
    const result = spawnSync(program(), ['--config', config], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1, data.slice(0, 200)); assert.match(result.stderr, /^Configuration unavailable or invalid/, data.slice(0, 200)); assert.doesNotMatch(result.stderr + result.stdout, new RegExp(secret));
    assert.equal(existsSync(db), false);
  }
  writeFileSync(config, JSON.stringify({ ...base, google: { connections: ['pessoal'], timeZone: 'America/Sao_Paulo', dailyAt: '07:00' } }), { mode: 0o600 });
  const google = spawnSync(program(), ['--config', config], { encoding: 'utf8', timeout: 5000 });
  assert.deepEqual([google.status, google.stderr], [1, 'Google briefing could not be initialized.\n'], 'a block this service does not run is refused by name, never ignored');
}));

test('the scripts beside the service read the fields they use and refuse the rest', () => folder(async dir => {
  const config = join(dir, 'config.json'), base = { version: 1, profileId, databasePath: join(dir, 'db.sqlite'), endpoint: 'http://127.0.0.1:47761', token: secret };
  const read = (change: Record<string, unknown>) => { writeFileSync(config, JSON.stringify({ ...base, ...change })); return readConfig(config); };
  assert.deepEqual(read({ slack: { any: 1 }, learning: true }), { profileId, databasePath: base.databasePath, endpoint: base.endpoint, token: secret });
  for (const change of [{ profileId: ' ' }, { databasePath: 'relative.db' }, { endpoint: 'http://localhost:80' }, { token: '' }, { executor: { agentDir: 'x' } }]) assert.throws(() => read(change), /Invalid configuration/);
}));

test('a stop with a request half sent still ends cleanly within its bound', { skip: noService, timeout: 15_000 }, () => folder(async dir => {
  const service = await startService({ database: join(dir, 'store.db'), profileId, token: secret });
  try {
    const socket = createConnection(Number(new URL(service.endpoint).port), '127.0.0.1');
    await once(socket, 'connect'); socket.on('error', () => {});
    socket.write(`POST /v1/tasks HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${secret}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
    const started = Date.now();
    assert.deepEqual(await service.stop(), [0, null]);
    assert.ok(Date.now() - started < 5000); assert.doesNotMatch(service.output(), new RegExp(secret));
    socket.destroy();
  } finally { await service.kill(); }
}));

test('a second start on the same port refuses and leaves the running one alone', { skip: noService, timeout: 30_000 }, () => folder(async dir => {
  const service = await startService({ database: join(dir, 'store.db'), profileId, token: secret });
  try {
    const again = spawnSync(program(), ['--config', join(dir, 'service.json')], { encoding: 'utf8', timeout: 5000 });
    assert.equal(again.status, 1); assert.match(again.stderr, /address in use/i); assert.doesNotMatch(again.stderr, new RegExp(secret));
    assert.equal((await fetch(`${service.endpoint}/v1/tasks`, { headers: { authorization: `Bearer ${secret}` } })).status, 200);
  } finally { await service.kill(); }
}));
