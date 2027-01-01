import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { connect } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { FakeSlack, noService, pause, startService, until, type Service } from './service-host.ts';

const context = (sourceEventId: string) => ({ sessionId: 'session', channelId: 'channel', runId: 'run', sourceEventId, evidenceReference: 'evidence' });
const task = { version: 1, profileId: 'profile', taskId: "id/' OR 1=1", title: 'task', status: 'queued', verification: 'not_verified', revision: 1, inputRevision: 1, sourceEventId: 'source-1' };

async function running(run: (parts: { service: Service; database: string; restart: () => Promise<Service> }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-http-')), database = join(dir, 'store.db');
  let service = await startService({ database, profileId: 'profile' });
  try { await run({ service, database, restart: async () => { await service.stop(); return service = await startService({ database, profileId: 'profile' }); } }); }
  finally { await service.kill(); rmSync(dir, { recursive: true, force: true }); }
}

test('HTTP boundary, metadata journey and persisted events', { skip: noService, timeout: 60_000 }, () => running(async ({ service, restart }) => {
  let base = service.endpoint;
  const request = async (route: string, options: RequestInit = {}) => {
    const response = await fetch(base + route, { ...options, headers: { authorization: `Bearer ${service.token}`, ...options.headers } });
    return { status: response.status, body: await response.text() };
  };
  const post = (route: string, body: unknown) => request(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const id = encodeURIComponent(task.taskId);
  assert.equal((await request('/v1/tasks', { headers: { authorization: '' } })).status, 401);
  assert.equal((await request('/v1/tasks', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await request('/v1/tasks', { headers: { origin: 'https://example.test' } })).status, 403);
  assert.equal((await request('/v1/tasks', { method: 'POST', body: '{}' })).status, 400);
  assert.equal((await request('/v1/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status, 400);
  const oversized = await request('/v1/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(65537) }).catch(() => null);
  if (oversized) assert.equal(oversized.status, 400);
  assert.equal((await post('/v1/tasks', { task, context: { ...context('source-1'), sourceKind: 'trusted-local-human' } })).status, 400);
  assert.equal((await post('/v1/tasks', { task, context: { ...context('source-1'), profileId: 'other' } })).status, 400);
  assert.equal((await post('/v1/tasks', { task: { ...task, profileId: 'other' }, context: context('source-1') })).status, 400);
  assert.equal((await post('/v1/tasks', { task, context: context('wrong') })).status, 400);
  assert.equal((await post('/v1/tasks', { task, context: context('source-1') })).status, 200);
  assert.equal((await post(`/v1/tasks/${id}/transition`, { expectedRevision: 1, nextStatus: 'working', context: context('source-1') })).status, 409);
  assert.equal((await post(`/v1/tasks/${id}/transition`, { expectedRevision: 1, nextStatus: 'working', context: context('source-2') })).status, 200);
  assert.equal((await post(`/v1/tasks/${id}/transition`, { expectedRevision: 2, nextStatus: 'needs_input', context: context('source-3') })).status, 200);
  const response = { version: 1, profileId: 'profile', taskId: task.taskId, revision: 3, inputRevision: 2, text: 'PRIVATE-RESPONSE' };
  assert.equal((await post('/v1/tasks/wrong/respond', { response, context: context('source-4') })).status, 400);
  assert.equal((await post(`/v1/tasks/${id}/respond`, { response: { ...response, profileId: 'other' }, context: context('source-4') })).status, 400);
  assert.equal((await post(`/v1/tasks/${id}/respond`, { response: { ...response, revision: 2 }, context: context('source-4') })).status, 409);
  assert.equal((await post(`/v1/tasks/${id}/respond`, { response, context: context('source-4') })).status, 200);
  const duplicate = await post(`/v1/tasks/${id}/respond`, { response, context: context('source-4') });
  assert.equal(duplicate.status, 409); assert.doesNotMatch(duplicate.body, /PRIVATE-RESPONSE/);
  assert.equal((await post(`/v1/tasks/${id}/transition`, { expectedRevision: 4, nextStatus: 'succeeded', context: context('source-5') })).status, 200);
  const events = await request('/v1/events?after=0&limit=10');
  assert.doesNotMatch(events.body, /PRIVATE-RESPONSE/);
  const parsed = JSON.parse(events.body); assert.equal(parsed.length, 5);
  assert.ok(parsed.every((item: any) => item.event.source.sourceKind === 'model' && item.event.source.actorId === 'assistant-client' && item.event.evidence.reference === 'evidence'));
  assert.equal((await request('/v1/tasks?profileId=other')).status, 400);
  assert.equal((await request('/v1/tasks/missing')).status, 404);
  assert.equal((await request('/v1/tasks/%ZZ')).status, 400);
  assert.equal((await request('/v1/events?limit=101')).status, 400);
  assert.equal((await request('/v1/events?limit=1&limit=2')).status, 400);
  assert.equal((await request('/v1/events?after=-1')).status, 400);
  assert.equal((await request('/v1/tasks?cursor=')).status, 400);
  assert.equal((await request('/v1/tasks', { method: 'DELETE' })).status, 404);
  base = (await restart()).endpoint;
  assert.equal(JSON.parse((await request(`/v1/tasks/${id}`)).body).status, 'succeeded');
  assert.equal(JSON.parse((await request('/v1/tasks?limit=1')).body).tasks.length, 1);
}));

test('only the loopback address answers', { skip: noService, timeout: 30_000 }, () => running(async ({ service }) => {
  const outside = Object.values(networkInterfaces()).flat().find(address => address && !address.internal && address.family === 'IPv4')?.address;
  if (!outside) return;
  await assert.rejects(fetch(`${service.endpoint.replace('127.0.0.1', outside)}/v1/tasks`, { headers: { authorization: `Bearer ${service.token}` } }));
}));

test('incomplete oversized and stalled bodies close promptly without mutation', { skip: noService, timeout: 30_000 }, () => running(async ({ service }) => {
  const port = Number(new URL(service.endpoint).port);
  const head = (length: number) => `POST /v1/tasks HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${service.token}\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;
  const probe = async (body: string, timeout: number, trickle = false) => {
    const socket = connect({ host: '127.0.0.1', port });
    let received = '';
    socket.on('data', data => { received += data.toString(); });
    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('body refusal timed out')); }, timeout);
      socket.once('error', () => {});
      socket.once('close', () => { clearTimeout(timer); resolve(); });
    });
    await once(socket, 'connect');
    socket.write(head(1_000_000) + body);
    const interval = trickle ? setInterval(() => socket.write('x'), 500) : undefined;
    try { await closed; } finally { if (interval) clearInterval(interval); }
    assert.ok(!received || received.startsWith('HTTP/1.1 400 '));
  };
  await Promise.all([probe('x'.repeat(65537), 1500), probe('{', 4000), probe('{', 7000, true)]);
  const disconnected = connect({ host: '127.0.0.1', port }); await once(disconnected, 'connect');
  disconnected.write(`${head(10)}{`);
  disconnected.destroy(); await pause(50);
  assert.deepEqual(await (await fetch(`${service.endpoint}/v1/tasks`, { headers: { authorization: `Bearer ${service.token}` } })).json(), { tasks: [], nextCursor: null });
}));

test('a database failure yields one safe diagnostic and 500, and the service goes on', { skip: noService, timeout: 30_000 }, () => running(async ({ service, database }) => {
  const db = new DatabaseSync(database); db.exec('ALTER TABLE tasks RENAME TO away');
  const read = () => fetch(`${service.endpoint}/v1/tasks?cursor=PRIVATE-RESPONSE`, { headers: { authorization: `Bearer ${service.token}` } });
  try {
    const response = await read();
    assert.equal(response.status, 500); assert.equal(await response.text(), '{"error":"Internal error"}');
    await until(() => service.output().includes('internal request failure'), 'the diagnostic');
    assert.equal(service.output().match(/internal request failure/g)?.length, 1); assert.doesNotMatch(service.output(), /PRIVATE-RESPONSE|test-secret/);
    db.exec('ALTER TABLE away RENAME TO tasks');
    assert.equal((await read()).status, 200);
  } finally { db.close(); }
}));

test('Slack download and ephemeral routes reject URLs with CRLF, whitespace, control bytes, or fragments with 400 and zero outbound requests', { skip: noService, timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-url-')), slack = new FakeSlack(dir);
  await slack.open();
  let service: Service | undefined;
  try {
    service = await startService({
      database: join(dir, 'store.db'),
      profileId: 'profile',
      config: { slack: { appToken: 'xapp-1-disposable', team: 'T0TEAM', appId: 'A0APP', operators: ['U0DONO'], botToken: 'xoxb-disposable' } },
      env: { ...slack.env, OPTCHAT_HOME: join(dir, 'home'), HOME: dir },
    });
    const post = async (route: string, body: unknown) => {
      const response = await fetch(service!.endpoint + route, {
        method: 'POST',
        headers: { authorization: `Bearer ${service!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.text() };
    };
    const badSuffixes = ['\r\nX-Inject: 1', '\nX-Inject: 1', '\rX-Inject: 1', ' HTTP/1.1', '\tbad', '\x00bad', '\x7fbad', '#frag'];
    for (const suffix of badSuffixes) {
      assert.equal((await post('/v1/slack/download', { url: `https://files.slack.com/files-pri/T1-F1/a.png${suffix}`, name: 'a.png' })).status, 400);
      assert.equal((await post('/v1/slack/ephemeral', { text: 'hi', responseUrl: `https://hooks.slack.com/commands/1/2${suffix}` })).status, 400);
    }
    assert.equal(slack.calls.length, 0);

    slack.answer = call => {
      if (call.call === 'files.info') {
        const id = (call.sent as { file?: string } | undefined)?.file;
        const url = id === 'F0BADURL1'
          ? 'https://files.slack.com/files-pri/T1-F1/a.png\r\nX-Inject: 1'
          : 'https://files.slack.com/files-pri/T1-F1/a%20b.png?x=1&y=2:3_4-5';
        return { ok: true, file: { id, name: 'a.png', mimetype: 'image/png', size: 9, ims: ['D01234567'], url_private_download: url } };
      }
      if (call.call === 'conversations.info') return { ok: true, channel: { id: 'D01234567', is_im: true, user: 'U0DONO' } };
      if (call.call.startsWith('files.slack.com/')) return { headers: { 'content-type': 'image/png' }, raw: 'png-bytes' };
      if (call.call.startsWith('hooks.slack.com/')) return { raw: 'ok' };
      return { ok: true };
    };
    const rejectedByFileUrl = await post('/v1/slack/download', { fileId: 'F0BADURL1' });
    assert.equal(rejectedByFileUrl.status, 502);
    assert.equal(slack.calls.filter(c => c.call.startsWith('files.slack.com/')).length, 0);
    const validDownload = await post('/v1/slack/download', { fileId: 'F01234567' });
    assert.equal(validDownload.status, 200);
    const validEphemeral = await post('/v1/slack/ephemeral', { text: 'hi', responseUrl: 'https://hooks.slack.com/commands/1/2?a=b%20c&k=v:1_2-3' });
    assert.equal(validEphemeral.status, 200);
    assert.equal(slack.calls.filter(c => c.call.startsWith('files.slack.com/') || c.call.startsWith('hooks.slack.com/')).length, 2);
  } finally { await service?.kill(); await slack.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('idle daemon avoids busy-polling, handles bursts without fd leaks, and accepts promptly after keep-alive timeout', { skip: noService, timeout: 60_000 }, () => running(async ({ service }) => {
  const port = Number(new URL(service.endpoint).port);
  const closeRequest = () => new Promise<{ status: number; ms: number }>((resolve, reject) => {
    const start = performance.now();
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/v1/tasks?limit=1',
      method: 'GET',
      headers: { authorization: `Bearer ${service.token}`, connection: 'close' },
      agent: false,
    }, response => {
      response.resume();
      response.on('end', () => resolve({ status: response.statusCode ?? 0, ms: performance.now() - start }));
    });
    req.on('error', reject);
    req.end();
  });
  const voluntarySwitches = (pid: number): number => {
    let total = 0;
    for (const tid of readdirSync(`/proc/${pid}/task`)) {
      try {
        const match = readFileSync(`/proc/${pid}/task/${tid}/status`, 'utf8').match(/voluntary_ctxt_switches:\s*(\d+)/);
        if (match) total += Number(match[1]);
      } catch {}
    }
    return total;
  };
  const openFds = (pid: number): number => readdirSync(`/proc/${pid}/fd`).length;

  assert.equal((await closeRequest()).status, 200);
  await pause(150);
  const baselineFds = openFds(service.pid);

  const beforeSwitches = voluntarySwitches(service.pid);
  const idleStart = performance.now();
  await pause(2000);
  const idleSeconds = (performance.now() - idleStart) / 1000;
  const switchesPerSecond = (voluntarySwitches(service.pid) - beforeSwitches) / idleSeconds;
  assert.ok(switchesPerSecond < 150, `expected idle daemon to avoid 640/s busy-polling, got ${switchesPerSecond.toFixed(1)} voluntary context switches/s`);

  const burst = await Promise.all(Array.from({ length: 64 }, () => closeRequest()));
  assert.ok(burst.every(item => item.status === 200), 'all 64 concurrent requests should succeed');
  await until(() => openFds(service.pid) <= baselineFds, 'file descriptors to return to baseline after burst', 3000);

  const keepAliveSocket = connect({ host: '127.0.0.1', port });
  let keepAliveReply = '';
  keepAliveSocket.on('data', chunk => { keepAliveReply += chunk.toString(); });
  const keepAliveClosed = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { keepAliveSocket.destroy(); reject(new Error('keep-alive socket did not expire')); }, 15_000);
    keepAliveSocket.once('error', () => {});
    keepAliveSocket.once('close', () => { clearTimeout(timer); resolve(); });
  });
  await once(keepAliveSocket, 'connect');
  keepAliveSocket.write(`GET /v1/tasks?limit=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${service.token}\r\nConnection: keep-alive\r\n\r\n`);
  await until(() => keepAliveReply.includes('keep-alive: timeout=10'), 'keep-alive response');
  await keepAliveClosed;

  const reconnectLatencies: number[] = [];
  for (let i = 0; i < 10; i++) {
    const reply = await closeRequest();
    assert.equal(reply.status, 200);
    reconnectLatencies.push(reply.ms);
  }
  reconnectLatencies.sort((a, b) => a - b);
  const medianMs = reconnectLatencies[Math.floor(reconnectLatencies.length / 2)]!;
  assert.ok(medianMs < 20, `expected prompt loopback reconnect after keep-alive timeout, got median ${medianMs.toFixed(2)} ms`);
}));
