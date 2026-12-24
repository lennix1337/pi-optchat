import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accounts, providerLogProbe, quotaProbe, quotaReadBytes, quotaRisks, readQuotaState, routeBlock, staleReadings, QUOTA_HEALTH_FILE } from '../src/quota-health.ts';
import { defaultMonitors, ProdHealth, readHealth, registerProdHealth } from '../src/prod-health.ts';
import { QUOTA_HISTORY_FILE } from '../src/quota-history.ts';
import { DailySummary, localDate } from '../src/slack-reports.ts';

const NOW = Date.parse('2026-10-30T23:00:00Z');
const HOUR = 3_600_000;
const window = (usedPercent: number, hours = 1) => ({ usedPercent, resetAt: NOW + hours * HOUR });
const fixture = { usageByProvider: { healthy: { primary: window(10) }, near: { primary: window(20), secondary: window(94, 2) }, spent: { primary: window(100, 3) }, unknown: {} } };

test('cached quota uses the fullest unexpired window, cooldowns, and Brasília reset times', () => {
  assert.deepEqual(accounts({ ...fixture, exhaustedUntilByProvider: { spent: NOW + HOUR, cooldown: NOW + 4 * HOUR, expired: NOW - 1 } }, NOW), [
    { id: 'cooldown', used: undefined, resetAt: undefined, blockedUntil: NOW + 4 * HOUR },
    { id: 'healthy', used: 10, resetAt: NOW + HOUR, blockedUntil: undefined },
    { id: 'near', used: 94, resetAt: NOW + 2 * HOUR, blockedUntil: undefined },
    { id: 'spent', used: 100, resetAt: NOW + 3 * HOUR, blockedUntil: NOW + 3 * HOUR },
  ]);
  assert.deepEqual(quotaRisks(fixture, NOW), ['🪫 cota near em 94% usado (leitura em cache), renova 30/10 22:00']);
  assert.deepEqual(quotaRisks({ usageByProvider: { boundary: { primary: window(90) }, below: { primary: window(89) } } }, NOW), ['🪫 cota boundary em 90% usado (leitura em cache), renova 30/10 21:00']);
  assert.deepEqual(accounts(fixture, NOW + 3 * HOUR), []);
  assert.deepEqual(accounts({ usageByProvider: { '<!channel>': { primary: window(100) }, 'api_key-leak': { primary: window(100) }, invalidDate: { primary: { usedPercent: 100, resetAt: 1e30 } } }, exhaustedUntilByProvider: { invalidDate: 1e30 } }, NOW), [], 'unsafe labels and invalid dates must not reach Slack');
});

test('malformed or missing readings remain unknown, never proof of headroom or exhaustion', () => {
  for (const state of [null, [], 1, {}, { usageByProvider: null }, { usageByProvider: { a: null, b: { primary: { usedPercent: '100', resetAt: NOW + HOUR } }, c: { primary: { usedPercent: NaN, resetAt: NOW + HOUR } }, d: { primary: { usedPercent: 100 } }, e: { secondary: window(-1) } }, exhaustedUntilByProvider: { x: 'tomorrow' } }]) {
    assert.deepEqual(accounts(state, NOW), []);
    assert.deepEqual(quotaRisks(state, NOW), []);
  }
});

test('quota probe tolerates missing/corrupt cache and reports exhaustion only for monitored accounts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-probe-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  const probe = quotaProbe(file, () => NOW);
  assert.match((await probe.check()).detail!, /disponibilidade desconhecida/);
  writeFileSync(file, '{broken');
  assert.match((await probe.check()).detail!, /disponibilidade desconhecida/);
  writeFileSync(file, JSON.stringify(fixture));
  assert.equal((await probe.check()).ok, true, 'one exhausted account must not alert while failover has another');
  writeFileSync(file, JSON.stringify({ usageByProvider: { spent: fixture.usageByProvider.spent }, exhaustedUntilByProvider: { cooldown: NOW + HOUR } }));
  assert.match((await probe.check()).problem!, /contas monitoradas esgotadas; a primeira volta 30\/10 21:00/);
});

test('registered quota monitor persists, alerts once without model wake, and reaches the summary forecast', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-flow-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'cache.json');
  writeFileSync(join(dir, 'assistant.json'), '{}');
  writeFileSync(file, JSON.stringify({ exhaustedUntilByProvider: { a: NOW + HOUR } }));
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const pi = { on: () => {}, registerCommand: (name: string, c: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, c) };
  const monitor = { health: new ProdHealth({ probes: [quotaProbe(file, () => NOW)], file: QUOTA_HEALTH_FILE, now: () => NOW }), channel: null, wakes: false };
  const posts: string[] = [], wakes: string[] = [];
  registerProdHealth(pi as never, () => ({ dir }), async text => { posts.push(text); }, text => { wakes.push(text); }, [monitor]);
  const ctx = { ui: { notify: () => {} } };
  for (let i = 0; i < 4; i++) await commands.get('optchat-health')!.handler('', ctx);
  assert.equal(posts.length, 1);
  assert.deepEqual(wakes, []);
  assert.equal(readHealth(dir, QUOTA_HEALTH_FILE)['Cota dos modelos']?.down, true);
  writeFileSync(file, JSON.stringify(fixture));
  await commands.get('optchat-health')!.handler('', ctx);
  assert.equal(posts.length, 2, 'recovery is reported once');
  const daily = new DailySummary(() => ({ dir, name: 'fixture' }), async text => { posts.push(text); }, { open: () => [] } as never, () => 0, {
    at: '00:00', until: 24, now: () => NOW, quotaFile: file, interventionScoreboard: async () => 'Intervenções: fixture',
    request: async (_owner, path) => path.startsWith('/v1/briefing') ? { localDate: localDate(NOW), items: [], sources: [] } : { tasks: [] },
  });
  assert.equal(await daily.maybePost(), true);
  const summary = readFileSync(join(dir, 'morning-full.md'), 'utf8');
  assert.match(summary, /\*Cotas dos modelos\*/);
  assert.match(summary, /cota near em 94%/);
  assert.match(summary, /leitura em cache: healthy 10% usado/);
  const registered = defaultMonitors().find(m => m.health.file === QUOTA_HEALTH_FILE);
  assert.ok(registered, 'default registered monitor must include quota');
  assert.equal(registered.channel, null);
  assert.equal(registered.wakes, false);
});

test('a route is blocked by what pi-multi-account cached, with its own freshness rules, and free or unknown otherwise', () => {
  const MIN = 60_000, spent = { primary: window(100, 3) };
  assert.equal(routeBlock({}, 'p', 'm', NOW), undefined, 'nothing cached: unknown, not blocked');
  assert.equal(routeBlock(null, 'p', 'm', NOW), undefined);
  assert.equal(routeBlock({ usageByProvider: { p: { primary: window(60) } } }, 'p', 'm', NOW), undefined);
  assert.equal(routeBlock({ usageByProvider: { p: { fetchedAt: NOW - 3 * MIN, serviceable: false } } }, 'p', 'm', NOW), NOW + 7 * MIN, 'a fresh "spent" verdict lasts ten minutes from its snapshot');
  assert.equal(routeBlock({ usageByProvider: { p: { fetchedAt: NOW - 11 * MIN, serviceable: false } } }, 'p', 'm', NOW), undefined, 'a stale verdict blocks nothing');
  assert.equal(routeBlock({ usageByProvider: { p: { fetchedAt: NOW - 3 * MIN, serviceable: false, ...spent } } }, 'p', 'm', NOW), NOW + 3 * HOUR, 'a full window that resets later wins');
  assert.equal(routeBlock({ usageByProvider: { p: { fetchedAt: NOW - HOUR, ...spent } } }, 'p', 'm', NOW), NOW + 3 * HOUR, 'a full window blocks even from a stale snapshot');
  assert.equal(routeBlock({ usageByProvider: { p: { fetchedAt: NOW - 3 * MIN, serviceable: true, ...spent }, }, exhaustedUntilByProvider: { p: NOW + HOUR } }, 'p', 'm', NOW), undefined, 'a fresh "serviceable" frees the provider');
  assert.equal(routeBlock({ usageByProvider: { p: { fetchedAt: NOW - 11 * MIN, serviceable: true, ...spent } } }, 'p', 'm', NOW), NOW + 3 * HOUR, 'a stale "serviceable" frees nothing');
  assert.equal(routeBlock({ exhaustedUntilByProvider: { p: NOW + HOUR, q: NOW - 1 } }, 'p', 'm', NOW), NOW + HOUR);
  assert.equal(routeBlock({ exhaustedUntilByProvider: { q: NOW - 1 } }, 'q', 'm', NOW), undefined, 'a cooldown that ended blocks nothing');
  assert.equal(routeBlock({ exhaustedUntilByModel: { 'p/m': NOW + 2 * HOUR } }, 'p', 'm', NOW), NOW + 2 * HOUR);
  assert.equal(routeBlock({ exhaustedUntilByModel: { 'p/m': NOW + 2 * HOUR } }, 'p', 'other', NOW), undefined, 'a model cooldown stays on its model');
  assert.equal(routeBlock({ usageByProvider: { p: { primary: window(100, 1) } }, exhaustedUntilByProvider: { p: NOW + 4 * HOUR } }, 'p', 'm', NOW), NOW + 4 * HOUR, 'the latest end wins');
  assert.equal(routeBlock({ usageByProvider: { p: { primary: { usedPercent: 100, resetAt: NOW - 1 } } } }, 'p', 'm', NOW), undefined, 'a window that already reset blocks nothing');
});

test('readQuotaState caches unchanged quota file and invalidates when size or mtime changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-cache-'));
  const file = join(dir, 'provider-failover-state.json');
  try {
    writeFileSync(file, JSON.stringify({ usageByProvider: { p: { plan: 'max' } } }));
    assert.deepEqual(readQuotaState(file), { usageByProvider: { p: { plan: 'max' } } });
    const before = quotaReadBytes;
    for (let i = 0; i < 6; i++) assert.deepEqual(readQuotaState(file), { usageByProvider: { p: { plan: 'max' } } });
    assert.equal(quotaReadBytes - before, 0, 'unchanged quota file must not be re-read');
    writeFileSync(file, JSON.stringify({ usageByProvider: { p: { plan: 'team' } } }));
    assert.deepEqual(readQuotaState(file), { usageByProvider: { p: { plan: 'team' } } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a meter that stopped refreshing is a problem, with its age, even when the cached numbers look healthy', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-stale-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  const fresh = { primary: window(10), fetchedAt: NOW - 10 * 60_000 };
  writeFileSync(file, JSON.stringify({ usageByProvider: { live: fresh, agy: { primary: window(38, 100), fetchedAt: NOW - 4 * 24 * HOUR } } }));
  const result = await quotaProbe(file, () => NOW).check();
  assert.equal(result.ok, false);
  assert.match(result.problem!, /leitura de cota parada: agy desde 26\/10 20:00/);
  assert.doesNotMatch(result.problem!, /live/);
  writeFileSync(file, JSON.stringify({ usageByProvider: { live: fresh } }));
  assert.equal((await quotaProbe(file, () => NOW).check()).ok, true);
});

test('agy paused on purpose below 10% left is not a stalled meter until its window resets', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-hold-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  const old = NOW - 4 * 24 * HOUR;
  writeFileSync(file, JSON.stringify({ usageByProvider: { agy: { primary: window(33, 2), secondary: window(92, 24), fetchedAt: old } } }));
  assert.equal((await quotaProbe(file, () => NOW).check()).ok, true, 'the probe is paused until the reset, so the old reading is the truth');
  assert.deepEqual(staleReadings(JSON.parse(readFileSync(file, 'utf8')), NOW), []);
  writeFileSync(file, JSON.stringify({ usageByProvider: { agy: { primary: window(33, 2), secondary: window(92, 24), fetchedAt: old }, other: { primary: window(95, 24), fetchedAt: old } } }));
  assert.match((await quotaProbe(file, () => NOW).check()).problem!, /parada: other desde/, 'only agy is paused by the hold');
  assert.equal(staleReadings(JSON.parse(readFileSync(file, 'utf8')), NOW + 25 * HOUR).some(s => s.id === 'agy'), true, 'after the reset the probe must run again');
});

test('a provider failure that repeats in the Pi log is a problem the radar names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plog-'));
  try {
    const file = join(dir, 'provider-failover-debug.log');
    const line = (kind: string, ago: number, extra = {}) => JSON.stringify({ t: new Date(NOW - ago).toISOString(), kind, ...extra });
    writeFileSync(file, [
      line('relogin_failed', 50 * 60_000, { reason: 'refused' }), line('relogin_failed', 35 * 60_000), line('relogin_failed', 20 * 60_000),
      ...[40, 30, 20, 10].map(minutes => line('agy_quota_failed', minutes * 60_000)),
      line('relogin_failed', 5 * HOUR), line('other_failed', 10 * 60_000), 'not json',
    ].join('\n'));
    const result = providerLogProbe(file, () => NOW).check() as { ok: boolean; problem?: string };
    assert.equal(result.ok, false);
    assert.match(result.problem!, /relogin_failed ×3 na última hora/);
    assert.doesNotMatch(result.problem!, /other_failed|agy_quota_failed/);
    assert.equal((providerLogProbe(join(dir, 'missing.log'), () => NOW).check() as { ok: boolean }).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the quota probe adds the weekly pace forecast to its detail when it knows the profile dir', t => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-pace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reset = NOW + 4 * 24 * HOUR;
  const rows = Array.from({ length: 25 }, (_, i) => ({ at: NOW - (24 - i) * HOUR, provider: 'healthy', fetchedAt: NOW - (24 - i) * HOUR, w7d: { used: 20 + i * 0.25, resetAt: reset } }));
  writeFileSync(join(dir, QUOTA_HISTORY_FILE), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const file = join(dir, 'cache.json');
  writeFileSync(file, JSON.stringify({ usageByProvider: { healthy: { fetchedAt: NOW, primary: window(10), secondary: { usedPercent: 26, resetAt: reset } } } }));
  const result = quotaProbe(file, () => NOW).check({ dir }) as { ok: boolean; detail: string };
  assert.equal(result.ok, true);
  assert.match(result.detail, /healthy 26% usado.* · ritmo semanal: healthy projeção: 50% no reset \(sobra cota: aumente thinking \/ spawn mais\)/);
  assert.doesNotMatch((quotaProbe(file, () => NOW).check() as { detail: string }).detail, /ritmo semanal/);
});
