import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { advance, configuredProbes, defaultFetch, PROBE_BODY_LIMIT, healthSignals, oomHealthLine, prodHealthReadBytes, registerProdHealth, tellTransitions, FAILURES_BEFORE_ALERT, healthLines, PC_FILE, ProdHealth, readHealth, runProbe, type Fetcher, type HealthState, type ProductionHealthConfig } from '../src/prod-health.ts';
import { QUOTA_HEALTH_FILE } from '../src/quota-health.ts';
import { composeSummary } from '../src/slack-reports.ts';
import { defaults, loadConfig, saveConfig } from '../src/profiles.ts';
import * as healthModule from '../src/prod-health.ts';

test('production probes and route are configured, not built-in', () => {
  const configured = (healthModule as unknown as { configuredProbes: (p: unknown[]) => { name: string; url: string }[] }).configuredProbes;
  assert.deepEqual(configured([]), []);
  assert.deepEqual(configured([{ name: 'Fixture', url: 'https://example.invalid/', slowMs: 3000, judge: { kind: 'jsonHealth', okStatus: 'ok' } }]).map(({ name, url }) => ({ name, url })), [{ name: 'Fixture', url: 'https://example.invalid/' }]);
});

const fixture: ProductionHealthConfig = { channel: 'fixture', wakeNote: "Investigate read-only; do not write to production without the operator's OK.", probes: [
  { name: 'API DentAI', url: 'https://api.example.invalid/health', slowMs: 3000, judge: { kind: 'jsonHealth', okStatus: 'ok' } },
  { name: 'Site dentai.com.br', url: 'https://example.invalid/', slowMs: 4000, judge: { kind: 'regex', pattern: '<html[^>]*lang="pt-BR"', buildPattern: 'data-dpl-id="([0-9a-f]{7,40})"', problem: 'página sem o conteúdo esperado (html pt-BR com build)' } },
  { name: 'Site usdentai.com', url: 'https://other.example.invalid/', slowMs: 4000, judge: { kind: 'regex', pattern: '<title>[^<]*Dentai', flags: 'i', problem: 'página sem o título esperado' } },
] };
const [api, web, us] = configuredProbes(fixture.probes) as [ReturnType<typeof configuredProbes>[0], ReturnType<typeof configuredProbes>[0], ReturnType<typeof configuredProbes>[0]];

const API_OK = '{"status":"ok","timestamp":"2026-10-30T22:11:04.388Z","latency":288,"details":{"db":{"status":"ok"},"ai":{"status":"ok"},"redis":{"status":"ok"}}}';
const WEB_OK = '<!DOCTYPE html><html data-dpl-id="9781524fc90c09a4acfe8f92dc28a6862d548360" class="x" lang="pt-BR"><head>';
const US_OK = '<!doctype html> <html lang="en-US"> <head> <title>Dentai | AI Smile Simulations for Dentists</title>';
const T0 = Date.parse('2026-10-30T22:00:00Z');

test('profile rejects invalid production configuration and saves a valid fixture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-config-'));
  try {
    saveConfig(dir, { ...defaults, prodHealth: fixture, productionHosts: ['example.invalid'] });
    assert.deepEqual(loadConfig(dir).prodHealth, fixture);
    assert.deepEqual(loadConfig(dir).productionHosts, ['example.invalid']);
    saveConfig(dir, { ...defaults, prodHealth: { ...fixture, probes: [{ ...fixture.probes[0]!, url: 'http://example.invalid' }] } });
    assert.throws(() => loadConfig(dir));
    saveConfig(dir, { ...defaults, prodHealth: { ...fixture, probes: [{ name: 'x', url: 'https://example.invalid', slowMs: 1, judge: { kind: 'regex', pattern: '[', problem: 'bad' } }] } });
    assert.throws(() => loadConfig(dir));
    saveConfig(dir, { ...defaults, productionHosts: ['*.example.invalid'] });
    assert.throws(() => loadConfig(dir));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('probes judge content, not only the status code: a degraded subsystem, a blank page and slowness fail', async () => {
  const at = (body: string, status = 200, delay = 0): Fetcher => async () => { clock += delay; return { status, body }; };
  let clock = T0;
  const now = () => clock;
  assert.deepEqual(await runProbe(api, at(API_OK), now), { ok: true, ms: 0 });
  assert.match((await runProbe(api, at(API_OK.replace('"redis":{"status":"ok"}', '"redis":{"status":"down"}')), now)).problem!, /health ok \(redis=down\)/);
  assert.match((await runProbe(api, at('<html>bad gateway</html>', 502), now)).problem!, /HTTP 502/);
  assert.equal((await runProbe(web, at(WEB_OK), now)).build, '9781524fc90c09a4acfe8f92dc28a6862d548360');
  assert.match((await runProbe(web, at('<html><body></body></html>'), now)).problem!, /sem o conteúdo esperado/);
  assert.equal((await runProbe(us, at(US_OK), now)).ok, true);
  assert.match((await runProbe(api, at(API_OK, 200, 4000), now)).problem!, /lento: 4\.0s/);
  const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
  assert.match((await runProbe(api, async () => { throw timeout; }, now)).problem!, /sem resposta em 15s/);
});

test('one blip is not an outage; the second failure alerts once, staying down is silent, recovery is told once', () => {
  const state: HealthState = {};
  const bad = new Map([['API DentAI', { ok: false, ms: 10, problem: 'HTTP 502' }]]), good = new Map([['API DentAI', { ok: true, ms: 120 }]]);
  assert.deepEqual(advance(state, bad, T0), [], 'first failure');
  assert.deepEqual(advance(state, good, T0 + 1), [], 'blip recovered: nothing to tell');
  for (let i = 1; i < FAILURES_BEFORE_ALERT; i++) assert.deepEqual(advance(state, bad, T0 + 2), []);
  const down = advance(state, bad, T0 + 300_000);
  assert.deepEqual(down.map(t => [t.kind, t.text]), [['down', '🔴 API DentAI com problema às 19:05: HTTP 502 (2 checagens seguidas)']]);
  assert.deepEqual(advance(state, bad, T0 + 600_000), [], 'still down: no repeat');
  assert.deepEqual(healthLines(state, T0), ['🔴 API DentAI: HTTP 502 desde 19:05']);
  const up = advance(state, good, T0 + 900_000);
  assert.deepEqual(up.map(t => [t.kind, t.text]), [['recovered', '✅ API DentAI voltou às 19:15 (fora desde 19:05; 120 ms)']]);
  assert.deepEqual(healthLines(state, T0), ['✅ API DentAI (120 ms)']);
});

test('a reading nobody repeated for 36 hours is shown as old, neither healthy nor broken', () => {
  const state: HealthState = {}, HOUR = 3_600_000;
  const round = (at: number) => advance(state, new Map([['PC: disco X:', { ok: true, ms: 0, detail: '80 GB livres' }], ['PC: backup', { ok: false, ms: 0, problem: 'não roda' }]]), at);
  round(T0); round(T0 + HOUR);
  assert.deepEqual(healthLines(state, T0 + 30 * HOUR), ['✅ PC: disco X: · 80 GB livres', '🔴 PC: backup: não roda desde 20:00']);
  assert.deepEqual(healthLines(state, T0 + 40 * HOUR), ['⚪ PC: disco X:: sem leitura desde 30/10 20:00', '⚪ PC: backup: sem leitura desde 30/10 20:00']);
  for (let at = T0 + HOUR; at <= T0 + 40 * HOUR; at += HOUR) round(at);
  assert.deepEqual(healthLines(state, T0 + 40 * HOUR), ['✅ PC: disco X: · 80 GB livres', '🔴 PC: backup: não roda desde 20:00'], 'a long outage still measured stays red');
  assert.deepEqual(healthLines({ 'PC: disco C:': { failures: 0, down: false, since: T0, ms: 0, lastOk: T0 } }, T0 + 40 * HOUR), ['⚪ PC: disco C:: sem leitura desde 30/10 19:00'], 'a state saved before the reading time existed');
});

test('a round probes in parallel, keeps state per profile and feeds the 07:00 summary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  try {
    const bodies: Record<string, string> = { [api.url]: API_OK, [web.url]: WEB_OK, [us.url]: US_OK };
    const health = new ProdHealth({ probes: [api, web, us], fetcher: async url => ({ status: 200, body: bodies[url]! }), now: () => T0 });
    assert.deepEqual(await health.round(dir), []);
    const lines = healthLines(readHealth(dir), T0);
    assert.deepEqual(lines, ['✅ API DentAI (0 ms)', '✅ Site dentai.com.br (0 ms) · build 9781524f', '✅ Site usdentai.com (0 ms)']);
    assert.match(composeSummary({ day: [], waiting: [], prs: [], approvals: 0, health: lines }), /\*Produção agora\*\n• ✅ API DentAI \(0 ms\)\n• ✅ Site dentai\.com\.br/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('every round leaves a history line per probe, so a slow episode can be dated afterwards; the file stays bounded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  try {
    let clock = T0, delay = 0;
    const bodies: Record<string, string> = { [api.url]: API_OK, [web.url]: WEB_OK, [us.url]: US_OK };
    const health = new ProdHealth({ probes: [api, web, us], fetcher: async url => { clock += url === web.url ? delay : 0; return { status: 200, body: bodies[url]! }; }, now: () => clock });
    await health.round(dir);
    delay = 8000; clock += 300_000;
    await health.round(dir);
    const lines = () => readFileSync(join(dir, 'prod-health.history.jsonl'), 'utf8').trim().split(/\r?\n/);
    const rows = lines().map(l => JSON.parse(l) as { at: number; probe: string; ms: number; ok: boolean; problem?: string });
    assert.equal(rows.length, 6);
    const slow = rows.filter(r => !r.ok && r.probe === web.name);
    assert.deepEqual(slow.map(r => [r.probe, r.ms, r.at, r.problem]), [['Site dentai.com.br', 8000, T0 + 300_000 + 8000, 'lento: 8.0s']]);
    appendFileSync(join(dir, 'prod-health.history.jsonl'), Array.from({ length: 3000 }, () => '{"at":1,"probe":"x","ms":1,"ok":true}').join('\n') + '\n');
    await health.round(dir);
    const kept = lines();
    assert.equal(kept.length, 2000);
    assert.equal((JSON.parse(kept.at(-1)!) as { probe: string }).probe, us.name, 'the newest rows survive the trim');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('registered: /optchat-health test drives the real alert path: #dentai post and one woken turn, marked as a test', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const posts: [string, string | null][] = [], wakes: string[] = [], notices: string[] = [];
  const pi = { on: () => {}, registerCommand: (name: string, c: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, c) };
  registerProdHealth(pi as never, () => ({ dir, prodHealth: fixture }), async (text, channel) => { posts.push([text, channel]); }, text => { wakes.push(text); });
  try {
    await commands.get('optchat-health')!.handler('test', { ui: { notify: (m: string) => notices.push(m) } });
    assert.deepEqual(posts.map(([t, c]) => [c, /^\[teste de injeção\] 🔴 Sonda de teste com problema às \d\d:\d\d: falha injetada/.test(t)]), [['fixture', true]]);
    assert.equal(wakes.length, 1);
    assert.match(wakes[0]!, /controlled injection test/);
    assert.match(wakes[0]!, /do not write to production without the operator's OK/);
    assert.deepEqual(readHealth(dir), {}, 'the test probe keeps its own state, not production\'s');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a recovery is posted without waking anyone; an outage post that fails still wakes', async () => {
  const posts: string[] = [], wakes: string[] = [];
  await tellTransitions([{ probe: 'API DentAI', kind: 'recovered', text: '✅ API DentAI voltou' }], async (text: string) => { posts.push(text); }, (text: string) => { wakes.push(text); }, false, { channel: fixture.channel, wakes: true });
  assert.deepEqual([posts, wakes], [['✅ API DentAI voltou'], []]);
  await tellTransitions([{ probe: 'API DentAI', kind: 'down', text: '🔴 API DentAI com problema' }], async () => { throw new Error("slack down"); }, (text: string) => { wakes.push(text); }, false, { channel: fixture.channel, wakes: true });
  assert.equal(wakes.length, 1);
});

test('an outage whose wake fails is said in #dentai, so it is never silent', async () => {
  const posts: string[] = [];
  await tellTransitions([{ probe: 'API DentAI', kind: 'down', text: '🔴 API DentAI com problema' }], async (text: string) => { posts.push(text); }, async () => { throw new Error('session closed'); }, false, { channel: fixture.channel, wakes: true });
  assert.deepEqual(posts, ['🔴 API DentAI com problema', '🔴 API DentAI com problema (não consegui acordar o agente: veja no terminal)']);
});

test('each monitor transition maps to its own signal kind, severity and occurrence key', () => {
  const at = Date.parse('2026-10-30T22:00:00Z');
  assert.deepEqual(healthSignals('prod-health.json', [{ probe: 'API DentAI', kind: 'down', text: 'API fora', at }]), [{
    source: 'health', kind: 'health.down', severity: 'critical', subject: 'health:prod-health.json:API DentAI',
    summary: 'API fora', dedupeKey: `health:prod-health.json:API DentAI:down:${at}`,
    evidence: 'health:prod-health.json', observedAt: at,
  }]);
  const recovered = healthSignals('prod-health.json', [{ probe: 'API DentAI', kind: 'recovered', text: 'voltou', at }])[0];
  assert.deepEqual([recovered.kind, recovered.severity], ['health.recovered', 'info']);
  const kinds = (file: string, probes: string[]) => probes.map(probe => healthSignals(file, [{ probe, kind: 'down', text: 'x', at }])[0].kind);
  assert.deepEqual(kinds(PC_FILE, ['PC: disco C:', 'PC: memória', 'PC: manutenção diária']), ['pc.disk_low', 'pc.memory_low', 'pc.maintenance_stale']);
  assert.deepEqual(kinds(QUOTA_HEALTH_FILE, ['Cota dos modelos']), ['quota.exhausted']);
  assert.deepEqual([healthSignals(PC_FILE, [{ probe: 'PC: disco C:', kind: 'recovered', text: 'x', at }])[0].kind,
    healthSignals(QUOTA_HEALTH_FILE, [{ probe: 'Cota dos modelos', kind: 'recovered', text: 'x', at }])[0].kind], ['pc.recovered', 'quota.recovered']);
  assert.notEqual(healthSignals('prod-health.json', [{ probe: 'API', kind: 'down', text: 'x', at }])[0].dedupeKey,
    healthSignals('prod-health.json', [{ probe: 'API', kind: 'down', text: 'x', at: at + 1 }])[0].dedupeKey, 'a later outage is a new event');
});

test('a network failure names the underlying cause, not just undici\'s "fetch failed"', async () => {
  const cause = Object.assign(new Error('connect ECONNRESET 172.67.1.1:443'), { code: 'ECONNRESET' });
  const failed = Object.assign(new TypeError('fetch failed'), { cause });
  const result = await runProbe(web, async () => { throw failed; }, () => T0);
  assert.equal(result.ok, false);
  assert.match(result.problem!, /falha de rede: fetch failed \(ECONNRESET\)/);
  assert.match((await runProbe(web, async () => { throw new TypeError('fetch failed'); }, () => T0)).problem!, /^falha de rede: fetch failed$/);
});

test('a slow probe says where the time went: waiting for the server to answer, or reading the body', async () => {
  let clock = T0;
  const now = () => clock;
  const slowServer: Fetcher = async () => { clock += 4500; return { status: 200, body: WEB_OK, headersMs: 4300 }; };
  const slowBody: Fetcher = async () => { clock += 4500; return { status: 200, body: WEB_OK, headersMs: 300 }; };
  const server = await runProbe(web, slowServer, now), body = await runProbe(web, slowBody, now);
  assert.equal(server.waitMs, 4300);
  assert.equal(server.problem, 'lento: 4.5s (4.3s até o servidor responder, 0.2s lendo a página)');
  assert.equal(body.ok, true, 'a slow body read is the probing machine (busy event loop, its network), not production');
  assert.equal(body.problem, undefined);
  assert.equal(body.ms, 4500, 'the total time stays in the result and the history');
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  try {
    await new ProdHealth({ fetcher: async () => ({ status: 200, body: API_OK, headersMs: 90 }), now: () => clock, probes: [api] }).round(dir);
    const row = JSON.parse(readFileSync(join(dir, 'prod-health.history.jsonl'), 'utf8').trim()) as { waitMs?: number };
    assert.equal(row.waitMs, 90, 'the history keeps the wait so a past slow stretch can be explained');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a probe keeps the CDN edge (colo and cache status) so a slow stretch can be tied to a path', async () => {
  const fetcher: Fetcher = async () => ({ status: 200, body: WEB_OK, headersMs: 700, edge: 'GRU DYNAMIC' });
  assert.equal((await runProbe(web, fetcher, () => T0)).edge, 'GRU DYNAMIC');
  assert.equal((await runProbe(web, async () => ({ status: 200, body: WEB_OK }), () => T0)).edge, undefined);
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  try {
    await new ProdHealth({ fetcher, now: () => T0, probes: [web] }).round(dir);
    const row = JSON.parse(readFileSync(join(dir, 'prod-health.history.jsonl'), 'utf8').trim()) as { edge?: string };
    assert.equal(row.edge, 'GRU DYNAMIC');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('every remote probe failing on DNS is this machine\'s network, not production: no failure is counted, so it never alerts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  try {
    const dns: Fetcher = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); };
    const health = new ProdHealth({ probes: [api, web, us], fetcher: dns, now: () => T0 });
    for (let i = 0; i < FAILURES_BEFORE_ALERT + 1; i++) assert.deepEqual(await health.round(dir), []);
    assert.ok(Object.values(readHealth(dir)).every(s => s.failures === 0 && !s.down), 'rounds from a broken local network count nothing');
    const oneDns: Fetcher = async url => { if (url === api.url) return dns(url, 1); return { status: 200, body: url === web.url ? WEB_OK : US_OK }; };
    const single = new ProdHealth({ probes: [api, web, us], fetcher: oneDns, now: () => T0 });
    let told: unknown[] = [];
    for (let i = 0; i < FAILURES_BEFORE_ALERT; i++) told = await single.round(dir);
    assert.equal(told.length, 1, 'one probe failing on DNS while the others answer is a real outage');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('repeated rounds append history without re-reading the history file until trim threshold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-io-'));
  try {
    const fetcher: Fetcher = async url => ({ status: 200, body: url === api.url ? API_OK : url === web.url ? WEB_OK : US_OK });
    const health = new ProdHealth({ probes: [api, web, us], fetcher, now: () => T0 });
    await health.round(dir);
    const before = prodHealthReadBytes;
    for (let i = 0; i < 5; i++) await health.round(dir);
    assert.equal(prodHealthReadBytes - before, 0, 'appendHistory must not re-read history.jsonl on every round');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('session start runs the first round within seconds, so a reload never leaves a stale health file to read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const dir = mkdtempSync(join(tmpdir(), 'prod-health-first-'));
  const hooks = new Map<string, () => void>();
  let checks = 0;
  try {
    appendFileSync(join(dir, 'assistant.json'), '{}');
    const health = new ProdHealth({ probes: [{ name: 'Local', check: () => { checks++; return { ok: true, ms: 0 }; } }], file: 'first-round.json' });
    registerProdHealth({ on: (name: string, fn: () => void) => hooks.set(name, fn), registerCommand: () => {} } as never, () => ({ dir }), async () => undefined, () => undefined,
      [{ health, channel: null, wakes: false }], 300_000, () => undefined);
    hooks.get('session_start')!();
    t.mock.timers.tick(10_000);
    for (let i = 0; i < 20 && !checks; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(checks, 1);
  } finally { hooks.get('session_shutdown')?.(); rmSync(dir, { recursive: true, force: true }); }
});

test('the default fetcher reads only the head of the page: a probe never downloads the whole site', async () => {
  let sent = 0;
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); const chunk = 'y'.repeat(16_384); const write = () => { while (sent < 2_000_000) { sent += chunk.length; if (!res.write(chunk)) return void res.once('drain', write); } res.end(); }; res.write(WEB_OK); write(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    const result = await defaultFetch(`http://127.0.0.1:${port}/`, 5000);
    assert.equal(result.status, 200);
    assert.ok(result.body.startsWith(WEB_OK));
    assert.ok(result.body.length <= PROBE_BODY_LIMIT, `body ${result.body.length} > ${PROBE_BODY_LIMIT}`);
    assert.equal((await runProbe(web, async () => result, () => T0)).build, '9781524fc90c09a4acfe8f92dc28a6862d548360');
  } finally { server.closeAllConnections(); server.close(); }
});

test('/optchat-health includes Linux OOM watcher health and flags non-running states as warning', async () => {
  assert.equal(oomHealthLine(undefined), undefined);
  assert.equal(oomHealthLine({ state: 'running' }), '✅ OOM watcher: running');
  assert.equal(oomHealthLine({ state: 'unavailable', detail: 'journalctl not found' }), '⚪ OOM watcher: unavailable (journalctl not found)');
  assert.equal(oomHealthLine({ state: 'failed', detail: 'journalctl exited (1) (4 times in a row)' }), '🔴 OOM watcher: failed (journalctl exited (1) (4 times in a row))');

  const dir = mkdtempSync(join(tmpdir(), 'health-oom-'));
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const notices: [string, string][] = [];
  let oom: { state: 'running' | 'unavailable' | 'failed'; detail?: string } = { state: 'running' };
  const pi = { on: () => {}, registerCommand: (name: string, c: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, c) };
  registerProdHealth(pi as never, () => ({ dir }), async () => undefined, () => undefined, [], 300_000, () => undefined, () => oom);
  try {
    await commands.get('optchat-health')!.handler('', { ui: { notify: (m: string, level: string) => notices.push([m, level]) } });
    assert.deepEqual(notices.at(-1), ['✅ OOM watcher: running', 'info']);
    oom = { state: 'unavailable', detail: 'Permission denied' };
    await commands.get('optchat-health')!.handler('', { ui: { notify: (m: string, level: string) => notices.push([m, level]) } });
    assert.deepEqual(notices.at(-1), ['⚪ OOM watcher: unavailable (Permission denied)', 'warning']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
