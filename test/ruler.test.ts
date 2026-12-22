import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { analyzeQuota, dayStart, pointsBetween } from '../src/quota-economy.ts';
import { createRuler, rulerText, type RulerEvent } from '../src/ruler.ts';
import { aggregateCalls, updateUsageAggregate } from '../src/usage-aggregate.ts';
import { UsageLedger } from '../src/usage.ts';
import { withTempDir } from './support.ts';

const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = Date.UTC(2026, 10, 11, 18), RESET = NOW + 3 * DAY;
let n = 0;
const entry = (at: number, body: object) => ({ id: `e${++n}`, parentId: null, timestamp: new Date(at).toISOString(), ...body });
const profile = (at: number, name = 'demo') => entry(at, { type: 'custom', customType: 'optchat.profile', data: { name } });
const his = (at: number, words: string) => entry(at, { type: 'message', message: { role: 'user', content: [{ type: 'text', text: `[Slack] ${words}` }], timestamp: at } });
const notice = (at: number, content: string) => entry(at, { type: 'custom_message', customType: 'optchat-report', content, display: true });
const model = (at: number, tokens: number, stopReason = 'stop', content: object[] = [], name = 'claude-opus-5-5') => entry(at, { type: 'message', message: { role: 'assistant', provider: 'anthropic', model: name, stopReason, content, timestamp: at,
  usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } } } });
const ended = (at: number, toolCallId: string, isError = false) => entry(at, { type: 'message', message: { role: 'toolResult', toolCallId, isError, content: [], timestamp: at } });
const commit = (id: string) => [{ type: 'toolCall', id, name: 'bash', arguments: { command: 'git commit -m x' } }];

const YESTERDAY = NOW - DAY;
const session = [
  profile(YESTERDAY - 1),
  his(YESTERDAY, 'arruma o site'), model(YESTERDAY + 1, 2_000, 'toolUse'), notice(YESTERDAY + 2, '[shell 7] done'), model(YESTERDAY + 3, 1_000),
  notice(YESTERDAY + 10, '[OptChat heartbeat] wake'), model(YESTERDAY + 11, 500, 'toolUse', commit('a')), ended(YESTERDAY + 12, 'a'), model(YESTERDAY + 13, 500),
  notice(YESTERDAY + 20, '[shell 8] done'), model(YESTERDAY + 21, 1_000, 'toolUse', commit('b')), ended(YESTERDAY + 22, 'b', true), model(YESTERDAY + 23, 1_000, 'stop', [], 'claude-haiku-5-5'),
  his(NOW - HOUR, 'terminou?'), model(NOW - HOUR + 1, 1_000),
  his(NOW - HOUR + 2, 'ainda tá errado\n\nEm resposta à thread que começa com "cadê o link"'), model(NOW - HOUR + 3, 1_000),
];
const history = [{ at: 1, provider: 'anthropic', fetchedAt: YESTERDAY - HOUR, w7d: { used: 0, resetAt: RESET } }, { at: 2, provider: 'anthropic', fetchedAt: NOW, w7d: { used: 10, resetAt: RESET } }];
const measure = (sessions: object[][], from = YESTERDAY) => {
  const calls = [{ at: YESTERDAY, provider: 'anthropic', role: 'main' as const, tokens: 8_000 }, { at: YESTERDAY, provider: 'anthropic', role: 'compactor' as const, tokens: 2_000 }];
  const ruler = createRuler({ profile: 'demo', account: analyzeQuota(history, calls, NOW).accounts[0]!, calls, history, from, now: NOW });
  for (const events of sessions) ruler.read(events as RulerEvent[]);
  return ruler.days;
};

test('each day says who spent the points, how many of his messages were friction and which automatic turns left something done', () => {
  const days = measure([session]);
  assert.deepEqual([...days.keys()], ['2026-11-10', '2026-11-11']);
  assert.deepEqual(days.get('2026-11-10'), { conversa: 3, automaticos: 2.2, memoria: 2, workers: 0, medidor: 0, mensagens: 1, cobrou: 0, corrigiu: 0, repetiu: 0, turnos: 2, uteis: 1 }, 'the failed commit is not useful, the shell end inside his order is his');
  assert.deepEqual(days.get('2026-11-11'), { conversa: 2, automaticos: 0, memoria: 0, workers: 0, medidor: 10, mensagens: 2, cobrou: 1, corrigiu: 1, repetiu: 0, turnos: 0, uteis: 0 });
  assert.deepEqual(measure([session, session]), days, 'what a fork copied is counted once');
  assert.equal(measure([[profile(0, 'other'), ...session.slice(1)]]).get('2026-11-11')!.mensagens, 0, 'another profile');
});

test('the ledger and the session files give the same conversation and automatic points', () => withTempDir('ruler-', async dir => {
  const ledger = new UsageLedger(dir);
  ledger.backfill(session as unknown as SessionEntry[], 's');
  const calls = aggregateCalls((await updateUsageAggregate({ dir, now: NOW, ratesFile: join(dir, 'none.json') }))!.aggregate), account = { provider: 'anthropic', tokensPerPoint: 1_000 };
  const points = pointsBetween(calls, account, dayStart(YESTERDAY), NOW), days = [...measure([session]).values()];
  assert.deepEqual([points.main, points.auto], [days[0]!.conversa + days[1]!.conversa, days[0]!.automaticos + days[1]!.automaticos]);
}));

test('the table pools the full days before and after a date; today is shown and left out of the average', () => {
  const lines = rulerText(measure([session], NOW - 2 * DAY), '2026-11-11', '2026-11-10').split('\n');
  assert.deepEqual(lines.slice(1, 6).map(l => l.trim().split(/\s{2,}/)[0]), ['2026-11-09', '2026-11-10', '2026-11-11*', 'antes (1d)', 'depois (1d)']);
  assert.match(lines[5]!, /3\.0\s+2\.2\s+2\.0\s+0\.0\s+7\.2\s+0\.0\s+1\s+0\s+0\s+0\s+0% ±0\s+3\.000\s+2\s+1\s+50% ±69/);
  assert.match(rulerText(measure([]), '2026-11-11'), /média \(1d\).*\s-\s/);
});

test('the script prints the table and writes nothing', () => withTempDir('ruler-', home => {
  const now = Date.now(), dir = join(home, 'optchat', 'profiles', 'demo'), sessions = join(home, 'agent', 'sessions', 's');
  for (const d of [dir, sessions]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, 'optchat', 'last-profile'), 'demo\n');
  writeFileSync(join(sessions, 'a.jsonl'), [profile(now - 3), his(now - 2, 'cadê?'), model(now - 1, 1_000)].map(e => JSON.stringify(e)).join('\n') + '\n{torn');
  const stamp = () => (readdirSync(home, { recursive: true }) as string[]).sort().map(f => { const s = statSync(join(home, f)); return [f, s.size, s.mtimeMs]; }), before = stamp();
  const script = join(import.meta.dirname, '..', 'scripts', 'regua.mjs');
  const text = execFileSync(process.execPath, ['--experimental-transform-types', '--no-warnings', script, '--days', '2'], { encoding: 'utf8', env: { ...process.env, OPTCHAT_HOME: join(home, 'optchat'), PI_CODING_AGENT_DIR: join(home, 'agent') } });
  assert.match(text, /\*\s+0\.0\s.*\s1\s+1\s+0\s+0\s+100%/);
  assert.match(text, /Pontos não medidos/);
  assert.deepEqual(stamp(), before);
}));
