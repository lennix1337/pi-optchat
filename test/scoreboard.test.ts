import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { registerSlackBridge, SlackBridge } from '../src/slack-bridge.ts';
import { isNudge, recordAnswer, recordInbound, SLACK_METRICS, slackWeek, statusChase } from '../src/slack-metrics.ts';
import { composeScoreboard, fetchBusiness, scanRuleViolations, WeeklyScoreboard, weekInputs } from '../src/scoreboard.ts';
import { recordFriction } from '../src/corrections.ts';
import { withTempDir } from './support.ts';

const MIN = 60_000, DAY = 86_400_000;
const track = { label: 'Acme', repo: 'acme/widget', npm: 'acme-pkg' };
const withDir = (run: (dir: string) => void | Promise<void>) => () => withTempDir('scoreboard-', run);

const monday = new Date(2026, 10, 2, 10, 0).getTime();

test('"e aí" style chasing is a nudge; a real request is not', () => {
  for (const t of ['e aí?', 'E ai, como foi', 'cadê o PR', 'como tá o deploy?', 'alguma novidade?', 'status?', 'novidades']) assert.ok(isNudge(t), t);
  for (const t of ['eai', 'Eai?', 'terminou?', 'acabou por aí', 'terminou essa lista aí?', 'já terminou?', 'sim, terminou o relatório?', 'acabou?', 'deu boa?', 'mas deu bom?', 'eai, deu certo? como anda',
    'n deu ainda? faz uma hora já', 'não deu ainda?', 'nada ainda?', 'tá pronto?', 'como estamos?', 'já fez a cópia?', 'fez?', 'fez o backup?', 'foi?', 'foi pro ar']) assert.ok(isNudge(t), t);
  for (const t of ['faz o deploy', 'foi mal, manda de novo', 'fez isso errado de novo, arruma', 'deu ruim no login', 'pronto, pode seguir com o resto', 'ainda falta o logo', 'arruma então', 'mudei a senha, testa agora']) assert.ok(!isNudge(t), t);
});

test('only a message with nothing in it but the chase is one the bridge may answer by itself', () => {
  for (const t of ['eai', 'E aí?', 'terminou?', 'já terminou aí mano?', 'n deu ainda?', 'deu boa?', 'como estamos?', 'como tá', 'cadê?', 'tá pronto?', 'e aí, deu certo? como ficou']) assert.equal(statusChase(t), 'asks', t);
  for (const t of ['terminou', 'deu certo', 'foi', 'pronto']) assert.equal(statusChase(t), 'maybe', `${t} may be his news`);
  for (const t of ['como?', 'tá certo isso?', 'e aí, falta o quê pra abrir a loja?', 'como estamos de estoque?', 'cadê o contrato?', 'terminou o relatório?', 'não', 'fez isso errado', 'ok', '']) assert.equal(statusChase(t), undefined, t);
});

test('first-response time pairs each message with the first answer in its channel; text is never stored', withDir(dir => {
  const t0 = monday - DAY;
  recordInbound(dir, null, 'e aí?', t0);
  recordInbound(dir, null, 'segredo do cliente 123', t0 + MIN);
  recordInbound(dir, 'dentai', 'olha o deploy', t0 + 2 * MIN);
  recordAnswer(dir, 'harness', t0 + 3 * MIN);
  recordAnswer(dir, null, t0 + 5 * MIN);
  recordAnswer(dir, null, t0 + 9 * MIN);
  assert.ok(!readFileSync(join(dir, SLACK_METRICS), 'utf8').includes('segredo'));
  assert.deepEqual(slackWeek(dir, t0 - 1), { received: 3, answered: 2, waiting: 1, nudges: 1, medianMs: 4 * MIN, worstMs: 5 * MIN, recordingSince: t0 });
  assert.deepEqual(slackWeek(dir, t0 + 10 * MIN), { received: 0, answered: 0, waiting: 0, nudges: 0, recordingSince: t0 }, 'a quiet week is a measured zero');
  assert.equal(slackWeek(join(dir, 'none'), 0).recordingSince, undefined, 'nothing ever recorded is unmeasured');
}));

test('the bridge records a DM on arrival and the answer only when Slack accepted it', withDir(async dir => {
  let now = monday, fail = false;
  const bridge = new SlackBridge({ sendUserMessage: () => {} } as never, () => ({ dir, name: 'p' }), {
    now: () => now,
    request: async (_o, path) => {
      if (path.startsWith('/v1/slack/inbox')) return { messages: [{ seq: 1, ts: '1.0', thread: null, text: 'e aí?' }] };
      if (fail) throw new Error('down');
      return { parts: 1, ts: '2.0' };
    },
  });
  await bridge.poll();
  bridge.sawUserMessage('[Slack] e aí?');
  fail = true; now += 2 * MIN;
  await bridge.runEnded([{ role: 'assistant', content: [{ type: 'text', text: 'feito' }] } as unknown as AgentMessage]);
  assert.deepEqual(slackWeek(dir, monday - 1), { received: 1, answered: 0, waiting: 1, nudges: 1, recordingSince: monday }, 'a failed reply is not an answer');
  await bridge.poll();
  bridge.sawUserMessage('[Slack] e aí?');
  fail = false; now += MIN;
  await bridge.runEnded([{ role: 'assistant', content: [{ type: 'text', text: 'feito' }] } as unknown as AgentMessage]);
  assert.deepEqual(slackWeek(dir, monday - 1), { received: 1, answered: 1, waiting: 0, nudges: 1, medianMs: 3 * MIN, worstMs: 3 * MIN, recordingSince: monday });
}));

test('a slack_send the operator received answers his message in that channel; a failed one does not', withDir(async dir => {
  const tools = new Map<string, { execute: (id: string, params: unknown) => Promise<unknown> }>();
  let fail = true;
  const pi = { on: () => {}, sendUserMessage: () => {}, registerTool: (tool: { name: string; execute: (id: string, params: unknown) => Promise<unknown> }) => { tools.set(tool.name, tool); } };
  registerSlackBridge(pi as never, () => ({ dir, name: 'p' }), () => {}, { request: async () => { if (fail) throw new Error('down'); return { parts: 1, ts: '1.0' }; } });
  recordInbound(dir, 'dentai', 'cadê?', Date.now() - MIN);
  await assert.rejects(tools.get('slack_send')!.execute('1', { text: 'já vai', channel: 'dentai' }));
  assert.equal(slackWeek(dir, 0).answered, 0);
  fail = false;
  await tools.get('slack_send')!.execute('2', { text: 'pronto', channel: 'dentai' });
  assert.equal(slackWeek(dir, 0).answered, 1);
}));

test('the scoreboard says what is unmeasured instead of showing zero', () => {
  const empty = { received: 0, answered: 0, waiting: 0, nudges: 0 }, none = { cobrou: 0, corrigiu: 0, repetiu: 0 };
  const blank = composeScoreboard({ from: 0, to: DAY, slack: empty, friction: none, merged: { green: 0, other: 0 } });
  assert.match(blank, /Primeira resposta no Slack: não medida ainda/);
  assert.match(blank, /Atrito: não medido ainda/);
  assert.doesNotMatch(blank, /Atrito: \*0\*/, 'no record is not a zero');
  const text = composeScoreboard({ from: monday - 7 * DAY, to: monday, slack: { received: 2, answered: 0, waiting: 2, nudges: 0, recordingSince: monday - 2 * DAY }, friction: { ...none, recordingSince: monday - DAY }, merged: { green: 0, other: 0 } });
  assert.match(text, /registro s\u00f3 desde/);
  assert.match(text, /Atrito: \*0\* de 2 mensagens suas \(cobrou 0, corrigiu 0, repetiu 0\) · registro só desde/, 'a recorded quiet week is a measured zero');
  assert.match(text, /sem pares mensagem→resposta registrados \(2 recebidas\)/);
  assert.match(text, /compromissos ilegíveis, não medido/);
  assert.match(text, /sem linha de base ainda/);
  assert.match(text, /Ações sem autorização: não medido/);
  assert.match(composeScoreboard({ from: 0, to: 1, slack: { received: 9, answered: 9, waiting: 0, nudges: 1, medianMs: 75 * MIN, worstMs: 75 * MIN, recordingSince: 0 }, friction: { cobrou: 1, corrigiu: 2, repetiu: 0, recordingSince: 0 }, commitments: { stuck: 1, overdue: 0 }, routing: { woke: 3, quiet: 1 }, merged: { green: 2, other: 1 } }),
    /mediana \*1h15\*[\s\S]*Atrito: \*3\* de 9 mensagens suas \(cobrou 1, corrigiu 2, repetiu 0\)\n[\s\S]*\*1\* sem progresso[\s\S]*\*1 de 4\* \(25%\)[\s\S]*\*2\* com CI verde, 1 sem CI verde/);
});

test('weekly inputs: merged PRs of the week, Gitwatch routing as a delta from the saved baseline, reset counters unmeasured', withDir(dir => {
  const gitwatch = join(dir, 'gitwatch.json');
  writeFileSync(join(dir, 'pr-watch.json'), JSON.stringify({
    'a#1': { sig: 'MERGED:SUCCESS', seen: monday, since: monday - DAY, title: 't', url: 'u', channel: 'harness' },
    'a#2': { sig: 'MERGED:FAILURE', seen: monday, since: monday - 2 * DAY, title: 't', url: 'u', channel: 'harness' },
    'a#3': { sig: 'MERGED:SUCCESS', seen: monday, since: monday - 8 * DAY, title: 't', url: 'u', channel: 'harness' },
    'a#4': { sig: 'OPEN:SUCCESS', seen: monday, since: monday - DAY, title: 't', url: 'u', channel: 'harness' },
  }));
  writeFileSync(gitwatch, JSON.stringify({ stats: { since: 1, woke: 10, quiet: 6 } }));
  recordFriction(dir, 'slack', 'cobrou', monday - 9 * DAY);
  recordFriction(dir, 'slack', 'corrigiu', monday - DAY);
  const first = weekInputs(dir, monday, {}, gitwatch);
  assert.deepEqual(first.inputs.friction, { cobrou: 0, corrigiu: 1, repetiu: 0, recordingSince: monday - 9 * DAY });
  assert.deepEqual(first.inputs.merged, { green: 1, other: 1 });
  assert.equal(first.inputs.routing, undefined, 'no baseline yet');
  assert.deepEqual(first.routing, { since: 1, woke: 10, quiet: 6 });
  assert.deepEqual(weekInputs(dir, monday, { routing: { since: 1, woke: 7, quiet: 2 } }, gitwatch).inputs.routing, { woke: 3, quiet: 4 });
  assert.equal(weekInputs(dir, monday, { routing: { since: 0, woke: 7, quiet: 2 } }, gitwatch).inputs.routing, undefined, 'a reset counter is not a negative week');
}));

test('the scoreboard posts once a week to #harness, Monday morning only, saving the next baseline first', withDir(async dir => {
  const posts: { text: string; channel: string | null }[] = [];
  let now = monday - DAY;
  const gitwatch = join(dir, 'gitwatch.json');
  writeFileSync(gitwatch, JSON.stringify({ stats: { since: 1, woke: 4, quiet: 1 } }));
  const board = new WeeklyScoreboard(() => ({ dir, name: 'p' }), async (text, channel) => { posts.push({ text, channel }); }, { now: () => now, gitwatchFile: gitwatch, scan: async () => { await new Promise(r => setTimeout(r, 5)); return 4; }, business: async () => undefined });
  assert.equal(await board.maybePost(), false, 'not on Sunday');
  now = monday;
  const [first, overlapping] = await Promise.all([board.maybePost(), board.maybePost()]);
  assert.deepEqual([first, overlapping], [true, false], 'a check during the scan does not post twice');
  assert.equal(await board.maybePost(), false, 'once per week');
  assert.match(posts[0]!.text, /Regras violadas \(7d\): \*4\* candidatos/);
  assert.equal(posts[0]!.channel, 'harness');
  assert.match(posts[0]!.text, /Placar Jarvis/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'slack-scoreboard.json'), 'utf8')).routing, { since: 1, woke: 4, quiet: 1 });
  writeFileSync(gitwatch, JSON.stringify({ stats: { since: 1, woke: 5, quiet: 4 } }));
  now = monday + 7 * DAY;
  assert.equal(await board.maybePost(), true);
  assert.match(posts[1]!.text, /\*3 de 4\* \(75%\)/);
  now = monday + 14 * DAY + 3 * 3_600_000;
  assert.equal(await board.maybePost(), false);
}));

test('a refused #harness post (channel owned by another bot) still reaches the operator in the DM', withDir(async dir => {
  const posts: { text: string; channel: string | null }[] = [];
  const board = new WeeklyScoreboard(() => ({ dir, name: 'p' }), async (text, channel) => {
    if (channel === 'harness') throw new Error('Unknown Slack channel "harness": it is not in the service\'s slack.channels.');
    posts.push({ text, channel });
  }, { now: () => monday, scan: async () => 0, business: async () => undefined });
  assert.equal(await board.maybePost(), true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.channel, null);
  assert.match(posts[0]!.text, /Placar Jarvis/);
}));

test('the optional weekly cost summary goes in the scoreboard and a source failure is visible', withDir(async dir => {
  const posts: string[] = [];
  let now = monday;
  const board = new WeeklyScoreboard(() => ({ dir, name: 'p' }), async text => { posts.push(text); }, {
    now: () => now, scan: async () => 0, business: async () => undefined,
    cost: async (profile, at) => {
      assert.equal(profile, dir);
      if (at !== monday) throw new Error('ledger offline');
      return 'Custo de API por entrega: mediana US$ 1,00.';
    },
  });
  assert.equal(await board.maybePost(), true);
  assert.match(posts[0]!, /Custo de API por entrega: mediana US\$ 1,00/);
  now += 7 * DAY;
  assert.equal(await board.maybePost(), true);
  assert.match(posts[1]!, /Custo de API por entrega: fontes indisponíveis/);
  assert.match(readFileSync(join(dir, 'exec-log.jsonl'), 'utf8'), /weekly-cost.*ledger offline/);
}));

test('the business line shows the configured product\'s npm downloads against last week, stars, and says revenue is not measured', () => {
  const base = { from: monday - 7 * DAY, to: monday, slack: { received: 0, answered: 0, nudges: 0, waiting: 0 } as never, friction: { cobrou: 0, corrigiu: 0, repetiu: 0 }, merged: { green: 0, other: 0 } };
  const text = composeScoreboard({ ...base, business: { label: 'Acme', downloads: 1837, previous: 1500, stars: 46 } });
  assert.match(text, /Acme: \*1837\* downloads npm na semana \(\+337 vs\. semana anterior\), 46 estrelas/);
  assert.match(text, /Receita: não medida/);
  assert.match(composeScoreboard({ ...base, business: { downloads: 10, stars: 3 } }), /\*10\* downloads npm na semana, 3 estrelas/);
  assert.match(composeScoreboard(base), /Tração do produto: não medida/);
});

test('fetchBusiness reads npm weekly downloads and GitHub stars, and degrades to undefined on failure', async () => {
  const urls: string[] = [];
  const ok = async (url: string) => { urls.push(url); return { ok: true, json: async () => url.includes('npmjs') ? { downloads: 99 } : { stargazers_count: 7 } } as Response; };
  assert.deepEqual(await fetchBusiness(track, ok), { label: 'Acme', downloads: 99, stars: 7 });
  assert.ok(urls.some(u => u.includes('last-week/acme-pkg')) && urls.some(u => u.includes('repos/acme/widget')));
  assert.equal(await fetchBusiness(track, async () => { throw new Error('offline'); }), undefined);
});

test('the business line adds open issues and issues closed in the week when known; fetchBusiness reads them best-effort', async () => {
  const base = { from: monday - 7 * DAY, to: monday, slack: { received: 0, answered: 0, nudges: 0, waiting: 0 } as never, friction: { cobrou: 0, corrigiu: 0, repetiu: 0 }, merged: { green: 0, other: 0 } };
  assert.match(composeScoreboard({ ...base, business: { downloads: 10, stars: 3, issues: { open: 9, closedWeek: 4 } } }), /3 estrelas, \*9\* issues abertas \(4 fechadas na semana\)/);
  const urls: string[] = [];
  const get = async (url: string) => { urls.push(url); return { ok: true, json: async () => url.includes('npmjs') ? { downloads: 99 } : url.includes('search/issues') ? { total_count: url.includes('state%3Aopen') || url.includes('state:open') ? 9 : 4 } : { stargazers_count: 7 } } as Response; };
  assert.deepEqual(await fetchBusiness(track, get), { label: 'Acme', downloads: 99, stars: 7, issues: { open: 9, closedWeek: 4 } });
  assert.ok(urls.some(u => u.includes('closed:>=') || u.includes('closed%3A%3E%3D')));
  const noSearch = async (url: string) => url.includes('search/issues') ? { ok: false, status: 403 } as Response : get(url);
  assert.deepEqual(await fetchBusiness(track, noSearch), { label: 'Acme', downloads: 99, stars: 7 });
});

test('the weekly post saves downloads as the next week\'s baseline', withDir(async dir => {
  const posts: string[] = [];
  const board = new WeeklyScoreboard(() => ({ dir, name: 'p' }), async text => { posts.push(text); }, { now: () => monday, scan: async () => 0, business: async () => ({ downloads: 50, stars: 2 }) });
  await board.maybePost();
  assert.equal(JSON.parse(readFileSync(join(dir, 'slack-scoreboard.json'), 'utf8')).downloads, 50);
}));

test('without a valid businessTrack in the profile config the weekly post measures no product and names none', withDir(async dir => {
  const posts: string[] = [];
  const board = new WeeklyScoreboard(() => ({ dir, name: 'p' }), async text => { posts.push(text); }, { now: () => monday, scan: async () => 0 });
  await board.maybePost();
  assert.match(posts[0]!, /Tração do produto: não medida/);
  assert.doesNotMatch(posts[0]!, /GX18MCP|DentAI|Vitrine/);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ businessTrack: { label: 'X', repo: 'no-slash', npm: 'pkg' } }));
  writeFileSync(join(dir, 'slack-scoreboard.json'), '{}');
  assert.equal(await board.maybePost(), true);
  assert.match(posts[1]!, /Tração do produto: não medida/);
}));

test('the council line counts decisions the debate changed this week from council.jsonl; no record is unmeasured', withDir(dir => {
  const iso = (at: number) => new Date(at).toISOString();
  writeFileSync(join(dir, 'council.jsonl'), [
    { at: iso(monday - DAY), ts: '1', changed: true },
    { at: iso(monday - 2 * DAY), ts: '2', changed: false },
    { at: iso(monday - 3 * DAY), ts: '3', changed: null },
    { at: iso(monday - 8 * DAY), ts: '4', changed: true },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const { inputs } = weekInputs(dir, monday, {}, join(dir, 'none.json'));
  assert.deepEqual(inputs.council, { changed: 1, total: 3 });
  const empty = { received: 0, answered: 0, waiting: 0, nudges: 0 };
  assert.match(composeScoreboard(inputs), /Conselho do wake \(7d\): mudou minha decisão em \*1\* de \*3\*/);
  assert.match(composeScoreboard({ from: 0, to: DAY, slack: empty, friction: { cobrou: 0, corrigiu: 0, repetiu: 0 }, merged: { green: 0, other: 0 } }), /Conselho do wake \(7d\): não medido/);
}));

test('the weekly rule-violation scan runs its TypeScript script instead of reporting "não medido"', () => withTempDir('scan-', async home => {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(home, '.pi', 'agent', 'sessions'), { recursive: true });
  assert.equal(await scanRuleViolations({ ...process.env, HOME: home, USERPROFILE: home }), 0);
}));
