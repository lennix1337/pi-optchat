import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ACL_INSPECTION_TIMEOUT_MS } from '../src/store/privacy.ts';
import { readConfig, slackChannelIds, slackMentionChannels } from '../src/main.ts';
import { createPrivateDirectory } from '../src/store/private-directory.ts';

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const secret = 'ENTRY-SECRET-987';
const answer = 'PRIVATE-ANSWER-987';
const profileId = 'entry-profile';
const context = (sourceEventId: string) => ({ sessionId: 'session', channelId: 'channel', runId: 'run', sourceEventId, evidenceReference: 'reference' });
const task = { version: 1, profileId, taskId: 'task-id', title: 'task', status: 'queued', verification: 'not_verified', revision: 1, inputRevision: 1, sourceEventId: 'source-1' };


async function port(): Promise<number> {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const number = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve())); return number;
}
function child(config: string) {
  const process = spawn(processExec(), [main, '--config', config], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; process.stdout!.on('data', data => { output += data; }); process.stderr!.on('data', data => { output += data; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => process.once('exit', (code, signal) => resolve({ code, signal })));
  return { process, exited, output: () => output };
}
function processExec() { return process.execPath; }
// external: Windows can briefly retain handles after a child exits, making rmdir fail with EPERM/EBUSY.
function removeFixture(path: string) {
  for (let attempt = 1; ; attempt++) {
    try { return rmSync(path, { recursive: true, force: true }); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt === 10 || !(code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * attempt);
    }
  }
}
function privateTemp(prefix: string): string {
  const dir = join(tmpdir(), prefix + randomUUID());
  createPrivateDirectory(dir);
  return dir;
}
async function ready(c: ReturnType<typeof child>) {
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      const check = (data: Buffer) => { if (data.toString().includes('Assistant listening:')) { c.process.stdout!.off('data', check); resolve(); } };
      c.process.stdout!.on('data', check);
      c.exited.then(() => reject(new Error('Exited before readiness')));
    }),
    new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('Readiness timeout')), 8000); timer.unref(); }),
  ]);
}
async function stop(c: ReturnType<typeof child>) {
  c.process.kill('SIGTERM');
  const timer = setTimeout(() => c.process.kill('SIGKILL'), 5000); timer.unref();
  try { return await c.exited; } finally { clearTimeout(timer); }
}

function configExamples(base: { version: number; profileId: string; databasePath: string; endpoint: string; token: string }) {
  const invalid = ['{', JSON.stringify({ ...base, extra: true }), JSON.stringify({ ...base, version: 2 }), JSON.stringify({ ...base, endpoint: 'http://localhost:80' }), JSON.stringify({ ...base, endpoint: 'http://127.0.0.1:65536' }), JSON.stringify({ ...base, databasePath: ':memory:' }), JSON.stringify({ ...base, databasePath: 'relative.db' }), JSON.stringify({ ...base, profileId: ' ' }), JSON.stringify({ ...base, token: 'bad token' }), JSON.stringify(base) + ' '.repeat(8193)];
  const slack = { appToken: 'xapp-1-disposable', team: 'T0TEST', appId: 'A0TEST', operators: ['U0OWNER'] };
  invalid.push(...[{ ...slack, appToken: 'xoxb-bot' }, { ...slack, team: 't0test' }, { ...slack, appId: '' }, { ...slack, operators: [] }, { ...slack, operators: ['U0OWNER', 'bob'] }, { ...slack, extra: 1 }, { ...slack, botToken: 'xapp-not-bot' }, { ...slack, botToken: '' }, null,
    { ...slack, persona: { name: 'Atlas' } }, { ...slack, botToken: 'xoxb-1', persona: { icon: 'http://x.test/a.png' } }, { ...slack, botToken: 'xoxb-1', persona: { name: '' } }, { ...slack, botToken: 'xoxb-1', persona: { name: ' Atlas ' } }, { ...slack, botToken: 'xoxb-1', persona: { extra: 1 } }, { ...slack, botToken: 'xoxb-1', persona: {} },
    { ...slack, botToken: 'xoxb-1', channels: { shared: { id: 'bad' } } },
    { ...slack, botToken: 'xoxb-1', channels: { shared: { id: 'C0SHARED', requireMention: 'yes' } } },
    { ...slack, botToken: 'xoxb-1', channels: { shared: { id: 'C0SHARED', extra: 1 } } },
    { ...slack, botToken: 'xoxb-1', channels: { a: 'C0DUP', b: { id: 'C0DUP', requireMention: true } } }]
    .map(value => JSON.stringify({ ...base, slack: value })));
  invalid.push(...[{ local: 'yes' }, { local: true, web: true }, {}, [], null].map(value => JSON.stringify({ ...base, notifications: value })));
  const google = { connections: ['pessoal'], timeZone: 'America/Sao_Paulo', dailyAt: '07:00' };
  invalid.push(...[{ ...google, connections: [] }, { ...google, connections: ['Pessoal'] }, { ...google, connections: ['a', 'a'] }, { ...google, timeZone: 'Mars/Base' },
    { ...google, dailyAt: '7:00' }, { ...google, dailyAt: '24:00' }, { ...google, extra: 1 }, null,
    { ...google, weekly: false }, { ...google, weekly: 'sun' }, { ...google, weekly: { day: 'funday' } }, { ...google, weekly: { at: '6pm' } }, { ...google, weekly: { at: '24:00' } }, { ...google, weekly: { extra: 1 } }, { ...google, weekly: null },
  ].map(value => JSON.stringify({ ...base, google: value })));
  return { invalid, google };
}

test('help is side-effect free; invalid configs cannot open a database', async () => {
  const dir = privateTemp('entry-invalid-');
  try {
    const help = spawnSync(process.execPath, [main, '--help'], { cwd: dir, encoding: 'utf8', timeout: 5000 });
    assert.equal(help.status, 0); assert.match(help.stdout, /manual/i); assert.match(help.stdout, /databasePath/); assert.deepEqual(readdirSync(dir), []);
    const db = join(dir, 'never.db'), config = join(dir, 'config.json');
    const base = { version: 1, profileId, databasePath: db, endpoint: `http://127.0.0.1:${await port()}`, token: secret };
    const { invalid, google } = configExamples(base);

    for (const data of invalid) {
      writeFileSync(config, data);
      assert.throws(() => readConfig(config));
      assert.equal(existsSync(db), false);
    }
    for (const weekly of [true, {}, { day: 'fri' }, { at: '20:30' }, { day: 'sun', at: '18:00' }]) {
      writeFileSync(config, JSON.stringify({ ...base, google: { ...google, weekly } }));
      assert.doesNotThrow(() => readConfig(config), JSON.stringify(weekly));
    }
    for (const persona of [{ name: 'Atlas' }, { icon: ':compass:' }, { icon: ':Skin.Tone_2:' }, { name: 'Atlas', icon: 'https://x.test/a.png' }]) {
      writeFileSync(config, JSON.stringify({ ...base, slack: { appToken: 'xapp-1-disposable', team: 'T0TEST', appId: 'A0TEST', operators: ['U0OWNER'], botToken: 'xoxb-1', persona } }));
      assert.deepEqual(readConfig(config).slack?.persona, persona);
    }
    writeFileSync(config, JSON.stringify({ ...base, slack: { appToken: 'xapp-1-disposable', team: 'T0TEST', appId: 'A0TEST', operators: ['U0OWNER'], botToken: 'xoxb-1', channels: { dentai: 'C0DENTAI', shared: { id: 'C0SHARED', requireMention: true }, open: { id: 'C0OPEN', requireMention: false } } } }));
    const parsedSlack = readConfig(config).slack;
    assert.deepEqual(slackChannelIds(parsedSlack?.channels), { dentai: 'C0DENTAI', shared: 'C0SHARED', open: 'C0OPEN' });
    assert.deepEqual([...slackMentionChannels(parsedSlack?.channels)], ['C0SHARED']);

    writeFileSync(config, JSON.stringify({ ...base, webOrigins: ['https://desk.tail0000.ts.net'], voice: { piVoicePath: '/local/voice', settingsPath: '/local/settings' }, learning: true }));
    assert.equal(readConfig(config).profileId, profileId, 'a server.json from before the panel left still starts the service');

    writeFileSync(config, invalid[1]);
    const result = spawnSync(process.execPath, [main, '--config', config], { cwd: dir, encoding: 'utf8', timeout: 2 * ACL_INSPECTION_TIMEOUT_MS + 5000 });
    assert.equal(result.status, 1, JSON.stringify({ error: result.error?.message, signal: result.signal, stderr: result.stderr }));
    assert.match(result.stderr, /configuration/i); assert.doesNotMatch(result.stderr + result.stdout, new RegExp(secret)); assert.equal(existsSync(db), false);
  } finally { removeFixture(dir); }
});

test('configuration guards reject disposable mutations', { timeout: 180000 }, async () => {
  const root = privateTemp('entry-mutations-');
  const assistant = fileURLToPath(new URL('../', import.meta.url));
  const sourcePath = join(root, 'assistant', 'src', 'main.ts');
  const config = join(root, 'config.json'), databasePath = join(root, 'never.db');
  const { invalid } = configExamples({ version: 1, profileId, databasePath, endpoint: 'http://127.0.0.1:54321', token: secret });
  const variants: [string, string][] = [
    ['count > 8192', 'false'],
    ['keys !== BASE_KEYS', 'false'],
    ['slack: validSlack', 'slack: () => true'],
    ['notifications: validNotifications', 'notifications: () => true'],
    ['google: validGoogle', 'google: () => true'],
    ["!/^([01]\\d|2[0-3]):[0-5]\\d$/.test(g.dailyAt)", 'false'],
    ["typeof value.local === 'boolean'", 'true'],
    ["/^xapp-[\\x21-\\x7e]+$/.test(s.appToken) &&", ''],
    ['v.version !== 1', 'false'],
    ['!v.profileId.trim()', 'false'],
    ['!isAbsolute(v.databasePath)', 'false'],
    ["!/^[\\x21-\\x7e]+$/.test(v.token)", 'false'],
    ["!/^http:\\/\\/127\\.0\\.0\\.1:[0-9]+$/.test(v.endpoint)", 'false'],
    ['port > 65535', 'false'],
  ];
  try {
    cpSync(join(assistant, '..', 'src', 'record.ts'), join(root, 'src', 'record.ts'));
    cpSync(join(assistant, 'src'), join(root, 'assistant', 'src'), { recursive: true });
    cpSync(join(assistant, 'package.json'), join(root, 'assistant', 'package.json'));
    const source = readFileSync(sourcePath, 'utf8');
    for (const [index, [before, after]] of variants.entries()) {
      assert.equal(source.split(before).length, 2, before);
      writeFileSync(sourcePath, source.replace(before, after));
      const freshModule = pathToFileURL(sourcePath);
      freshModule.searchParams.set('guard', String(index));
      const { readConfig: mutatedReadConfig } = await import(freshModule.href) as typeof import('../src/main.ts');
      const admitted = invalid.some(data => {
        writeFileSync(config, data);
        try { mutatedReadConfig(config); return true; } catch { return false; }
      });
      assert.ok(admitted, `disabling ${before} must admit a config rejected by the real validator`);
      assert.equal(existsSync(databasePath), false);
    }
  } finally { removeFixture(root); }
});

test('shutdown bounds active connections', { skip: process.platform === 'win32', timeout: 15000 }, async () => {
  const dir = privateTemp('entry-shutdown-');
  const config = join(dir, 'config.json'), number = await port();
  writeFileSync(config, JSON.stringify({ version: 1, profileId, databasePath: join(dir, 'store.db'), endpoint: `http://127.0.0.1:${number}`, token: secret }));
  const running = child(config);
  try {
    await ready(running);
    const socket = createConnection(number, '127.0.0.1');
    await once(socket, 'connect');
    socket.write('POST /v1/tasks HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ' + secret + '\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
    const result = await stop(running);
    assert.deepEqual(result, { code: 0, signal: null });
    socket.destroy();
  } finally {
    if (running.process.exitCode === null && running.process.signalCode === null) await stop(running);
    removeFixture(dir);
  }
});

test('manual process persists authenticated state and handles bind collision', { timeout: 30000 }, async () => {
  const dir = privateTemp('entry-journey-');
  const config = join(dir, 'config.json'), db = join(dir, 'store.db');
  const endpoint = `http://127.0.0.1:${await port()}`;
  writeFileSync(config, JSON.stringify({ version: 1, profileId, databasePath: db, endpoint, token: secret }));
  let running: ReturnType<typeof child> | undefined;
  try {
    running = child(config); await ready(running);
    const request = (path: string, body?: unknown, token = secret) => fetch(endpoint + path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(3000) });
    assert.equal((await request('/v1/tasks', undefined, 'wrong')).status, 401);
    assert.equal((await request('/v1/tasks', { task, context: context('source-1') })).status, 200);
    assert.equal((await request('/v1/tasks/task-id/transition', { expectedRevision: 1, nextStatus: 'working', context: context('source-2') })).status, 200);
    assert.equal((await request('/v1/tasks/task-id/transition', { expectedRevision: 2, nextStatus: 'needs_input', context: context('source-3') })).status, 200);
    assert.equal((await request('/v1/tasks/task-id/respond', { response: { version: 1, profileId, taskId: 'task-id', revision: 3, inputRevision: 2, text: answer }, context: context('source-4') })).status, 200);
    const collision = child(config); const result = await Promise.race([collision.exited, new Promise<never>((_, reject) => { const t = setTimeout(() => { collision.process.kill(); reject(new Error('Collision timeout')); }, 5000); t.unref(); })]);
    assert.equal(result.code, 1); assert.match(collision.output(), /address in use/i); assert.doesNotMatch(collision.output(), new RegExp(secret));
    const stopped = await stop(running);
    if (process.platform !== 'win32') assert.deepEqual(stopped, { code: 0, signal: null });
    assert.doesNotMatch(running.output(), new RegExp(`${secret}|${answer}`));
    running = child(config); await ready(running);
    const restored = await (await request('/v1/tasks/task-id')).json() as typeof task;
    assert.equal(restored.profileId, profileId); assert.equal(restored.status, 'working'); assert.equal(restored.revision, 4);
  } finally {
    if (running && running.process.exitCode === null && running.process.signalCode === null) await stop(running);
    if (running) assert.doesNotMatch(running.output(), new RegExp(`${secret}|${answer}`));
    removeFixture(dir);
  }
});
