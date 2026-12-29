import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assistantProbe, ASSISTANT_HEALTH_FILE } from '../src/assistant-health.ts';
import { whatsappProbe, WHATSAPP_HEALTH_FILE, WHATSAPP_PROBE } from '../src/whatsapp-health.ts';
import { defaultMonitors, FAILURES_BEFORE_ALERT, ProdHealth, tellTransitions, type Monitor, type Transition } from '../src/prod-health.ts';

const T0 = Date.parse('2026-12-29T12:00:00Z');
const listen = (server: Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
const close = (server: Server) => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });

test('assistantProbe inspects GET /v1/health/channels without probe=1 and covers healthy, degraded, unconfigured, stopped, and timeout states', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-channel-monitor-'));
  let mode: 'healthy' | 'degraded' | 'unconfigured' | 'stopped' | 'timeout' = 'healthy';
  const seenUrls: string[] = [];
  const server = createServer((req, res) => {
    seenUrls.push(req.url ?? '');
    if (req.headers.authorization !== 'Bearer chan-token') { res.writeHead(401).end('{}'); return; }
    if (req.url === '/v1/tasks?limit=1') { res.writeHead(200, { 'content-type': 'application/json' }).end('{"tasks":[],"nextCursor":null}'); return; }
    if (req.url === '/v1/health/channels') {
      if (mode === 'timeout') return;
      const body = mode === 'unconfigured'
        ? { ok: true, state: 'healthy', slack: { configured: false, state: 'unconfigured' } }
        : mode === 'healthy'
          ? { ok: true, state: 'healthy', slack: { configured: true, state: 'healthy', capability: 'write-capable', socket: { state: 'connected', lastHelloAt: '2026-12-29T12:00:00.000Z', reconnectAttempts: 0 } } }
          : mode === 'degraded'
            ? { ok: true, state: 'degraded', slack: { configured: true, state: 'degraded', capability: 'degraded', socket: { state: 'reconnecting', reason: 'network', reconnectAttempts: 2 } } }
            : { ok: false, state: 'unhealthy', slack: { configured: true, state: 'unhealthy', capability: 'degraded', socket: { state: 'stopped', reason: 'token_revoked', lastError: 'token_revoked', reconnectAttempts: 0 } } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      return;
    }
    res.writeHead(404).end('{}');
  });
  const port = await listen(server);
  writeFileSync(join(dir, 'assistant.json'), JSON.stringify({ version: 1, profileId: 'work', endpoint: `http://127.0.0.1:${port}`, token: 'chan-token' }));

  try {
    const probe = assistantProbe();
    assert.equal((await probe.check({ dir })).ok, true);
    assert.ok(seenUrls.includes('/v1/health/channels'), 'reads /v1/health/channels without probe=1');
    assert.ok(!seenUrls.some(u => u.includes('probe=1')), 'monitor tick never sends probe=1');

    mode = 'unconfigured';
    assert.equal((await probe.check({ dir })).ok, true);

    mode = 'degraded';
    const degraded = await probe.check({ dir });
    assert.equal(degraded.ok, true);
    assert.match(degraded.detail ?? '', /Slack degradado/);

    mode = 'stopped';
    const stopped = await probe.check({ dir });
    assert.equal(stopped.ok, false);
    assert.match(stopped.problem ?? '', /Slack Socket Mode parado \(token_revoked\)/);

    const monitor = defaultMonitors().find(m => m.health.file === ASSISTANT_HEALTH_FILE) as Monitor;
    const health = new ProdHealth({ probes: [probe], file: ASSISTANT_HEALTH_FILE, now: () => T0 });
    const posts: unknown[] = [], wakes: string[] = [];
    for (let i = 0; i < FAILURES_BEFORE_ALERT; i++) {
      await tellTransitions(await health.round(dir), async (...args) => { posts.push(args); }, text => { wakes.push(text); }, false, monitor);
    }
    assert.equal(wakes.length, 1);
    assert.deepEqual(posts, []);
    assert.match(wakes[0]!, /token_revoked/);

    const timeoutProbe = assistantProbe(
      async () => ({ tasks: [] }),
      () => T0,
      async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); },
    );
    const timedOut = await timeoutProbe.check({ dir });
    assert.equal(timedOut.ok, false);
    assert.match(timedOut.problem ?? '', /sem resposta em 5s/);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('whatsappProbe is registered in defaultMonitors and covers healthy, degraded, unconfigured, and timeout states', async () => {
  const monitor = defaultMonitors().find(m => m.health.file === WHATSAPP_HEALTH_FILE);
  assert.ok(monitor, 'defaultMonitors includes WhatsApp monitor');
  assert.deepEqual([monitor.channel, monitor.wakes, monitor.slack], [null, true, false]);

  const unconfigured = await whatsappProbe({
    probe: async () => ({ configured: false, ok: true, state: 'unconfigured', detail: 'WhatsApp config not found' }),
  }).check();
  assert.deepEqual(unconfigured, { ok: true, ms: 0, detail: 'WhatsApp não configurado' });

  const healthy = await whatsappProbe({
    now: () => T0,
    probe: async () => ({ configured: true, ok: true, state: 'healthy', authenticated: true, detail: 'wacli authenticated and readable' }),
  }).check();
  assert.equal(healthy.ok, true);

  const degraded = await whatsappProbe({
    now: () => T0,
    probe: async () => ({ configured: true, ok: false, state: 'degraded', authenticated: true, error: 'wacli_sync_stale', detail: 'wacli sync is stale (45m since last sync)' }),
  }).check();
  assert.equal(degraded.ok, false);
  assert.match(degraded.problem ?? '', /wacli_sync_stale/);

  const timedOut = await whatsappProbe({
    now: () => T0,
    probe: async () => ({ configured: true, ok: false, state: 'unhealthy', error: 'wacli_timeout', detail: 'wacli did not answer within 5000ms' }),
  }).check();
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.problem ?? '', /wacli_timeout/);

  const dir = mkdtempSync(join(tmpdir(), 'wa-monitor-'));
  try {
    const failingProbe = whatsappProbe({
      now: () => T0,
      probe: async () => ({ configured: true, ok: false, state: 'unhealthy', error: 'wacli_unauthenticated', detail: 'wacli device session is not authenticated' }),
    });
    const health = new ProdHealth({ probes: [failingProbe], file: WHATSAPP_HEALTH_FILE, now: () => T0 });
    const posts: unknown[] = [], wakes: string[] = [];
    const tell = (t: Transition[]) => tellTransitions(t, async (...args) => { posts.push(args); }, text => { wakes.push(text); }, false, monitor);

    assert.deepEqual(await health.round(dir), []);
    const second = await health.round(dir);
    assert.equal(second.length, 1);
    assert.match(second[0]!.text, new RegExp(`^🔴 ${WHATSAPP_PROBE.replace(/[()]/g, '\\$&')}.*wacli_unauthenticated`));
    await tell(second);
    assert.equal(wakes.length, 1);
    assert.deepEqual(posts, []);
    assert.match(wakes[0]!, /health\.mjs --probe/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
