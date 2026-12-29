import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../src/store/db.ts';
import { createAssistantServer } from '../src/http/server.ts';
import { createSlackChannelHealth, requiredSlackBotScopes } from '../src/channels/health.ts';
import type { SlackSocketStatus } from '../src/channels/slack-socket.ts';
import { probeWhatsApp } from '../src/channels/whatsapp-probe.ts';
import { processInfo, serviceDoctor, serviceHealth } from '../src/ops/service.ts';
import { assistantPath } from './assistant-paths.ts';

const TOKEN = 'health-bearer-secret-token';
const APP_TOKEN = 'xapp-1-A0TEST-1234567890-appsecret';
const BOT_TOKEN = 'xoxb-1234567890-1234567890-botsecret';

async function withAssistantServer(
  options: { channelsHealth?: ReturnType<typeof createSlackChannelHealth> },
  run: (base: string, server: ReturnType<typeof createAssistantServer>) => Promise<void>,
): Promise<void> {
  const store = new TaskStore(':memory:', 'profile');
  const server = createAssistantServer({ store, token: TOKEN, profileId: 'profile', ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try { await run(base, server); }
  finally {
    await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
    store.close();
  }
}

test('GET /v1/health/channels requires bearer auth, rejects non-loopback, and avoids external calls without probe=1', async () => {
  let slackCalls = 0;
  let socketStatus: SlackSocketStatus = { state: 'connected', lastHelloAt: '2026-12-29T12:00:00.000Z', reconnectAttempts: 0 };
  const channelsHealth = createSlackChannelHealth({
    socketStatus: () => socketStatus,
    botToken: BOT_TOKEN,
    fetch: (async () => {
      slackCalls++;
      return new Response(JSON.stringify({ ok: true, team_id: 'T0TEST', bot_id: 'B0TEST', user_id: 'U0BOT' }), {
        status: 200,
        headers: { 'x-oauth-scopes': requiredSlackBotScopes().join(',') },
      });
    }) as typeof globalThis.fetch,
  });

  await withAssistantServer({ channelsHealth }, async (base, server) => {
    const unauth = await fetch(`${base}/v1/health/channels`);
    assert.equal(unauth.status, 401);

    const badQuery = await fetch(`${base}/v1/health/channels?probe=yes`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(badQuery.status, 400);

    const local = await fetch(`${base}/v1/health/channels`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(local.status, 200);
    const localBody = await local.json() as any;
    assert.equal(slackCalls, 0, 'omitting probe=1 makes zero Slack API calls');
    assert.equal(localBody.ok, true);
    assert.equal(localBody.state, 'healthy');
    assert.equal(localBody.slack.configured, true);
    assert.equal(localBody.slack.capability, 'write-capable');
    assert.equal(localBody.slack.socket.state, 'connected');
    assert.equal(localBody.slack.auth, undefined);
    assert.ok(!JSON.stringify(localBody).includes(BOT_TOKEN));

    socketStatus = { state: 'stopped', reason: 'token_revoked', lastError: 'token_revoked', reconnectAttempts: 0 };
    const stopped = await (await fetch(`${base}/v1/health/channels`, { headers: { authorization: `Bearer ${TOKEN}` } })).json() as any;
    assert.equal(stopped.ok, false);
    assert.equal(stopped.state, 'unhealthy');
    assert.equal(stopped.slack.socket.state, 'stopped');
    assert.equal(stopped.slack.socket.reason, 'token_revoked');
    assert.match(stopped.slack.remediation, /Rotate the Slack app-level token/);

    server.prependListener('request', req => { Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.99' }); });
    const foreign = await fetch(`${base}/v1/health/channels`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(foreign.status, 403);
  });

  await withAssistantServer({}, async base => {
    const res = await fetch(`${base}/v1/health/channels`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, state: 'healthy', slack: { configured: false, state: 'unconfigured' } });
  });
});

test('GET /v1/health/channels?probe=1 checks auth.test and manifest scopes, degrading on missing pin/emoji scopes and failing on auth error or timeout', async () => {
  const allScopes = requiredSlackBotScopes();
  let responseMode: 'ok' | 'missing_scopes' | 'revoked' | 'timeout' = 'ok';
  const channelsHealth = createSlackChannelHealth({
    socketStatus: () => ({ state: 'connected', lastHelloAt: '2026-12-29T12:00:00.000Z', reconnectAttempts: 0 }),
    botToken: BOT_TOKEN,
    timeoutMs: 100,
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      if (responseMode === 'timeout') {
        await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
        });
      }
      if (responseMode === 'revoked') {
        return new Response(JSON.stringify({ ok: false, error: 'token_revoked' }), { status: 200 });
      }
      const scopes = responseMode === 'missing_scopes'
        ? allScopes.filter(s => s !== 'pins:read' && s !== 'pins:write' && s !== 'emoji:read')
        : allScopes;
      return new Response(JSON.stringify({ ok: true, team_id: 'T0TEST', bot_id: 'B0TEST', user_id: 'U0BOT' }), {
        status: 200,
        headers: { 'x-oauth-scopes': scopes.join(',') },
      });
    }) as typeof globalThis.fetch,
  });

  await withAssistantServer({ channelsHealth }, async base => {
    const okBody = await (await fetch(`${base}/v1/health/channels?probe=1`, { headers: { authorization: `Bearer ${TOKEN}` } })).json() as any;
    assert.equal(okBody.ok, true);
    assert.equal(okBody.state, 'healthy');
    assert.equal(okBody.slack.capability, 'write-capable');
    assert.deepEqual(okBody.slack.auth.missingScopes, []);

    responseMode = 'missing_scopes';
    const degraded = await (await fetch(`${base}/v1/health/channels?probe=1`, { headers: { authorization: `Bearer ${TOKEN}` } })).json() as any;
    assert.equal(degraded.ok, true);
    assert.equal(degraded.state, 'degraded');
    assert.equal(degraded.slack.capability, 'degraded');
    assert.deepEqual(degraded.slack.auth.missingPinScopes, ['pins:read', 'pins:write']);
    assert.deepEqual(degraded.slack.auth.missingEmojiScopes, ['emoji:read']);
    assert.match(degraded.slack.remediation, /slack-manifest\.json/);

    responseMode = 'revoked';
    const revoked = await (await fetch(`${base}/v1/health/channels?probe=1`, { headers: { authorization: `Bearer ${TOKEN}` } })).json() as any;
    assert.equal(revoked.ok, false);
    assert.equal(revoked.state, 'unhealthy');
    assert.equal(revoked.slack.auth.error, 'token_revoked');

    responseMode = 'timeout';
    const timedOut = await (await fetch(`${base}/v1/health/channels?probe=1`, { headers: { authorization: `Bearer ${TOKEN}` } })).json() as any;
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.state, 'unhealthy');
    assert.equal(timedOut.slack.auth.error, 'timeout');
    assert.ok(!JSON.stringify(timedOut).includes(BOT_TOKEN));
  });

  const readOnly = createSlackChannelHealth({
    socketStatus: () => ({ state: 'connected', lastHelloAt: '2026-12-29T12:00:00.000Z', reconnectAttempts: 0 }),
  });
  const roReport = await readOnly({ probe: true });
  assert.equal(roReport.ok, true);
  assert.equal(roReport.slack.configured, true);
  if (roReport.slack.configured) assert.equal(roReport.slack.capability, 'read-only');
});

test('probeWhatsApp handles unconfigured, healthy, auth error, store lock, stale sync, missing binary, and timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-probe-'));
  try {
    const missing = await probeWhatsApp({ configPath: join(dir, 'absent.json') });
    assert.equal(missing.configured, false);
    assert.equal(missing.ok, true);
    assert.equal(missing.state, 'unconfigured');

    const cfgPath = join(dir, 'optchat-whatsapp.json');
    writeFileSync(cfgPath, JSON.stringify({ wacli: 'wacli', chat: '5511999990000@s.whatsapp.net', operator: 'self', account: 'work' }));

    const now = Date.parse('2026-12-29T12:00:00.000Z');
    const seenArgs: string[][] = [];
    const healthy = await probeWhatsApp({
      configPath: cfgPath,
      now: () => now,
      run: async (_file, args) => {
        seenArgs.push([...args]);
        return JSON.stringify({ success: true, data: { authenticated: true, last_sync_at: '2026-12-29T11:55:00.000Z' } });
      },
    });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.state, 'healthy');
    assert.deepEqual(seenArgs[0], ['--account', 'work', '--json', '--read-only', 'auth', 'status']);

    const unauth = await probeWhatsApp({
      configPath: cfgPath,
      run: async () => JSON.stringify({ success: true, data: { authenticated: false } }),
    });
    assert.equal(unauth.ok, false);
    assert.equal(unauth.state, 'unhealthy');
    assert.equal(unauth.error, 'wacli_unauthenticated');

    const locked = await probeWhatsApp({
      configPath: cfgPath,
      run: async () => JSON.stringify({ success: false, error: 'store database is locked' }),
    });
    assert.equal(locked.ok, false);
    assert.equal(locked.error, 'wacli_store_locked');

    const stale = await probeWhatsApp({
      configPath: cfgPath,
      now: () => now,
      maxSyncAgeMs: 10 * 60_000,
      run: async () => JSON.stringify({ success: true, data: { authenticated: true, last_sync_at: '2026-12-29T10:00:00.000Z' } }),
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.state, 'degraded');
    assert.equal(stale.error, 'wacli_sync_stale');

    const notFound = await probeWhatsApp({
      configPath: cfgPath,
      run: async () => { throw Object.assign(new Error('spawn wacli ENOENT'), { code: 'ENOENT' }); },
    });
    assert.equal(notFound.ok, false);
    assert.equal(notFound.error, 'wacli_not_found');

    const timedOut = await probeWhatsApp({
      configPath: cfgPath,
      run: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', killed: true }); },
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error, 'wacli_timeout');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('health.mjs --probe exits 1 when SlackSocket stops on token_revoked/link_disabled or wacli fails, while default health.mjs stays local-only', async () => {
  const root = mkdtempSync(join(tmpdir(), 'health-probe-cli-'));
  const dir = join(root, 'svc');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const agentDir = join(root, 'agent');
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  let channelsRequests = 0;
  let socketReason: 'connected' | 'token_revoked' | 'link_disabled' = 'token_revoked';

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401).end('{}'); return; }
    if (req.url === '/v1/tasks?limit=1') { res.writeHead(200, { 'content-type': 'application/json' }).end('{"tasks":[],"nextCursor":null}'); return; }
    if (req.url?.startsWith('/v1/health/channels')) {
      channelsRequests++;
      const payload = socketReason === 'connected'
        ? { ok: true, state: 'healthy', slack: { configured: true, state: 'healthy', capability: 'write-capable', socket: { state: 'connected', lastHelloAt: '2026-12-29T12:00:00.000Z', reconnectAttempts: 0 } } }
        : { ok: false, state: 'unhealthy', slack: { configured: true, state: 'unhealthy', capability: 'degraded', socket: { state: 'stopped', reason: socketReason, lastError: socketReason, reconnectAttempts: 0 }, remediation: 'Rotate token' } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const endpoint = `http://127.0.0.1:${port}`;
  const configPath = join(dir, 'server.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    profileId: 'probe-test',
    databasePath: join(dir, 'tasks.sqlite'),
    endpoint,
    token: TOKEN,
    slack: { appToken: APP_TOKEN, botToken: BOT_TOKEN, team: 'T0TEST', appId: 'A0TEST', operators: ['U0OWNER'] },
  }), { mode: 0o600 });
  const self = processInfo(process.pid)!;
  writeFileSync(join(dir, 'assistant-service.json'), JSON.stringify({
    version: 1, pid: process.pid, processStartTime: self.startTime, endpoint, configPath, startedAt: new Date().toISOString(),
  }), { mode: 0o600 });

  const runCli = (args: string[]) => new Promise<{ status: number; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, [assistantPath('scripts/health.mjs'), ...args], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? 1 : 0;
      resolve({ status: code, stdout, stderr });
    });
  });

  try {
    const fast = await runCli(['--config', configPath]);
    assert.equal(fast.status, 0, fast.stderr || fast.stdout);
    assert.equal(channelsRequests, 0, 'default health.mjs makes zero channel probe calls');

    const revoked = await runCli(['--config', configPath, '--probe']);
    assert.equal(revoked.status, 1);
    const revokedJson = JSON.parse(revoked.stdout) as any;
    assert.equal(revokedJson.state, 'unhealthy');
    assert.equal(revokedJson.channels.slack.socket.state, 'stopped');
    assert.equal(revokedJson.channels.slack.socket.reason, 'token_revoked');
    assert.equal(revokedJson.channels.whatsapp.state, 'unconfigured');
    assert.ok(!revoked.stdout.includes(TOKEN) && !revoked.stdout.includes(APP_TOKEN) && !revoked.stdout.includes(BOT_TOKEN));

    socketReason = 'link_disabled';
    const disabled = await runCli(['--config', configPath, '--probe']);
    assert.equal(disabled.status, 1);
    assert.equal((JSON.parse(disabled.stdout) as any).channels.slack.socket.reason, 'link_disabled');

    socketReason = 'connected';
    const fakeWacli = join(root, 'fake-wacli.mjs');
    writeFileSync(fakeWacli, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ success: false, error: "store is locked" }));\n', { mode: 0o755 });
    writeFileSync(join(agentDir, 'optchat-whatsapp.json'), JSON.stringify({
      wacli: fakeWacli,
      chat: '5511999990000@s.whatsapp.net',
      operator: 'self',
    }));
    const waFail = await serviceHealth({ configPath, probe: true, whatsappConfigPath: join(agentDir, 'optchat-whatsapp.json') });
    assert.equal(waFail.state, 'unhealthy');
    assert.equal(waFail.channels?.whatsapp?.error, 'wacli_store_locked');
  } finally {
    await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
    rmSync(root, { recursive: true, force: true });
  }
});

test('health.mjs --doctor succeeds read-only even when config_not_private triggers, reporting privacy and all remaining checks', {
  skip: process.platform === 'win32' && 'POSIX chmod 0o755 test',
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'health-doctor-'));
  const dir = join(root, 'svc');
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755);
  const configPath = join(dir, 'server.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    profileId: 'doc-test',
    databasePath: join(dir, 'tasks.sqlite'),
    endpoint: 'http://127.0.0.1:41999',
    token: TOKEN,
  }), { mode: 0o644 });
  chmodSync(configPath, 0o644);
  const recordPath = join(dir, 'assistant-service.json');
  const lockPath = join(dir, 'assistant-service.lock');
  writeFileSync(recordPath, JSON.stringify({ version: 1, pid: 999999, processStartTime: 'stale', endpoint: 'http://127.0.0.1:41999', configPath, startedAt: '2026-01-01T00:00:00Z' }));
  writeFileSync(lockPath, JSON.stringify({ pid: 999999, processStartTime: 'stale' }));
  const agentDir = join(root, 'empty-agent');
  mkdirSync(agentDir, { recursive: true });

  try {
    const run = spawnSync(process.execPath, [assistantPath('scripts/health.mjs'), '--config', configPath, '--doctor'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout) as Awaited<ReturnType<typeof serviceDoctor>>;
    assert.equal(report.mode, 'doctor');
    assert.equal(report.readOnly, true);
    assert.equal(report.ok, false);
    assert.equal(report.state, 'unhealthy');

    const byId = new Map(report.findings.map(f => [f.id, f]));
    assert.equal(byId.get('config_privacy')?.code, 'config_not_private');
    assert.match(byId.get('config_privacy')?.fix ?? '', /chmod 700/);
    assert.equal(byId.get('config_schema')?.status, 'pass');
    assert.equal(byId.get('service_record')?.code, 'stale_record');
    assert.equal(byId.get('service_lock')?.code, 'stale_lock');
    assert.equal(byId.get('slack_channel')?.code, 'unconfigured');
    assert.equal(byId.get('whatsapp_channel')?.code, 'unconfigured');

    assert.equal(statSync(dir).mode & 0o777, 0o755, '--doctor never modifies directory permissions');
    assert.equal(statSync(configPath).mode & 0o777, 0o644, '--doctor never modifies config permissions');
    assert.equal(existsSync(recordPath), true, '--doctor never deletes assistant-service.json');
    assert.equal(existsSync(lockPath), true, '--doctor never deletes assistant-service.lock');
    assert.ok(!run.stdout.includes(TOKEN));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
