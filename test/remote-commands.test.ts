import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REMOTE_COMMANDS, homeStatus, remoteCommand, resolveModel, type CommandState, type ModelRef } from '../src/remote-commands.ts';
import { SlackBridge } from '../src/slack-bridge.ts';

const NOW = Date.UTC(2026, 10, 1, 18, 0);
const FAILOVER = {
  usageByProvider: {
    'anthropic-account-2': { primary: { usedPercent: 42, resetAt: NOW + 3_600_000 } },
    'openai-codex': { primary: { usedPercent: 100, resetAt: NOW + 7_200_000 } },
    anthropic: { plan: 'api-key' },
  },
  lastSwitches: [{ from: 'anthropic/claude-opus-5-5', to: 'anthropic-account-2/claude-sonnet-5-5', at: NOW - 60_000 }],
};
const MODELS: ModelRef[] = [
  { provider: 'anthropic-account-2', id: 'claude-sonnet-5-5' }, { provider: 'anthropic-account-2', id: 'claude-opus-5-5' },
  { provider: 'anthropic-account-2', id: 'claude-haiku-5-5' }, { provider: 'anthropic', id: 'claude-opus-5-5' },
  { provider: 'openai-codex', id: 'gpt-6.1-sol' },
];
const state = (over: Partial<CommandState> = {}): CommandState => ({
  model: () => 'anthropic-account-2/claude-sonnet-5-5', activity: () => '\u2705 *Livre*', failover: () => FAILOVER, now: () => NOW,
  models: () => MODELS, select: async () => true, ...over,
});
const run = async (text: string, s = state()) => { const c = remoteCommand(text, s)!; return c.command.run(s, c.arg); };

test('vendas: a pergunta curta dele responde na hora; o que pede trabalho segue para o agente', async () => {
  const s = state({ sales: async () => '*2 vendas*: R$ 39,80' });
  for (const text of ['vendas', '/vendas', 'anúncios', 'Jarvis vendas', 'como estamos de vendas?', 'Como estão os anúncios', 'Como tá os anúncios', 'como estão os anuncios hoje?', 'Teve alguma compra?', 'e as vendas?', 'alguma venda?', 'saiu venda hoje?', 'jarvis, como tão as vendas']) {
    assert.equal(remoteCommand(text, s)?.command.name, 'vendas', text);
  }
  for (const text of ['me mostra como estão todos os anúncios hoje e veja se tem algo para ajustar', 'como estão os anúncios do concorrente', 'pausa os anúncios', 'por que não teve venda?', 'me avisa quando os anúncios estiverem prontos', 'teve alguma compra? se não, muda o preço']) {
    assert.equal(remoteCommand(text, s), undefined, text);
  }
  assert.equal((await run('vendas', s)).text, '*2 vendas*: R$ 39,80');
});

test('vendas: sem comando de vendas configurado, a mensagem segue para o agente', () => {
  assert.equal(remoteCommand('como estamos de vendas?', state()), undefined);
  assert.equal(remoteCommand('vendas', state()), undefined);
});

test('Home mostra quando a proatividade está pausada', () => {
  assert.match(homeStatus(state({ proactivityPaused: () => true })), /proatividade pausada/i);
  assert.doesNotMatch(homeStatus(state({ proactivityPaused: () => false })), /proatividade pausada/i);
});

test('only a whole-word message is a command; a question or a sentence stays with the agent', () => {
  for (const text of ['status', 'Status', ' /cota ', '!modelo', 'Jarvis status', 'jarvis, comandos', 'ajuda', 'modelo opus', 'modelos']) assert.ok(remoteCommand(text), text);
  for (const text of ['status?', 'qual o status do deploy', 'cota da openai', 'status agora', '', 'statuss']) assert.equal(remoteCommand(text), undefined, text);
});

test('cota lists each account from the cached pi-multi-account state, including exhausted and unmeasured ones', async () => {
  const { text } = await run('cota');
  assert.match(text, /anthropic-account-2: 5h 42% usado, renova 16:00/);
  assert.match(text, /openai-codex: 5h 100% usado, renova 17:00 · \*esgotada até 01\/11 17:00\*/);
  assert.match(text, /anthropic: API key, sem limite de cota/);
  assert.match((await run('cota', state({ failover: () => ({}) }))).text, /sem leitura de cota/);
});

test('cota opens with where the points of today and yesterday went, when the profile has the history to know it', async () => {
  const none = { main: 0, auto: 0, compactor: 0, subagent: 0, other: 0 };
  const economy = { now: NOW, accounts: [], weeks: [], points: { provider: 'anthropic-account-2', today: { ...none, main: 1.1 }, yesterday: { ...none, main: 6, auto: 4, compactor: 10, subagent: 5 } } };
  assert.match((await run('cota', state({ economy: () => economy }))).text, /^\*Cota\* \(leitura em cache\):\nHoje: conversa 1 ponto \(1% da semana de anthropic-account-2\)\nOntem: conversa 6 pontos, automáticos 4, memória 10, workers 5 \(25% da semana de anthropic-account-2\)\n• /);
  assert.doesNotMatch((await run('cota', state({ economy: () => undefined }))).text, /Hoje|Ontem/);
});

test('status and modelo name the selected model, i.e. the account, and the last switch', async () => {
  const { text } = await run('status');
  assert.match(text, /Livre/);
  assert.match(text, /anthropic-account-2\/claude-sonnet-5-5/);
  assert.match(text, /última troca: anthropic-account-2\/claude-sonnet-5-5/);
  assert.match((await run('modelo', state({ model: () => undefined }))).text, /nenhum selecionado/);
  assert.equal(REMOTE_COMMANDS.filter(c => remoteCommand(c.name, state({ sales: async () => '' }))?.command === c).length, REMOTE_COMMANDS.length);
  assert.match(homeStatus(state()), /5h 42% \(renova 16:00\)/);
  assert.match((await run('modelos')).text, /\*openai-codex\*: gpt-6\.1-sol/);
});

test('thinking shows the level and the ones the model accepts, sets it through Pi, and refuses one the model lacks', async () => {
  let level = 'medium';
  const s = state({ thinking: () => ({ level, levels: ['off', 'low', 'medium', 'high'] }), setThinking: l => (level = l) });
  assert.match((await run('thinking', s)).text, /\*Thinking:\* medium \(este modelo aceita: off, low, medium, high\)/);
  assert.match((await run('thinking HIGH', s)).text, /Thinking agora em \*high\*/);
  assert.equal(level, 'high');
  assert.match((await run('/thinking xhigh', s)).text, /não serve para este modelo/);
  assert.equal(level, 'high');
  assert.match((await run('status', s)).text, /thinking high/);
  assert.match(homeStatus(s), /thinking high/);
  assert.match((await run('thinking')).text, /Não consigo ler/);
});

test('a model name resolves on the current account first, then anywhere; ambiguity is said, never guessed', () => {
  const cur = 'anthropic-account-2/claude-sonnet-5-5';
  assert.deepEqual(resolveModel('opus', MODELS, cur), { provider: 'anthropic-account-2', id: 'claude-opus-5-5' });
  assert.deepEqual(resolveModel('anthropic/claude-opus-5-5', MODELS, cur), { provider: 'anthropic', id: 'claude-opus-5-5' });
  assert.deepEqual(resolveModel('gpt', MODELS, cur), { provider: 'openai-codex', id: 'gpt-6.1-sol' });
  assert.match(resolveModel('claude', MODELS, cur) as string, /vários modelos desta conta/);
  assert.match(resolveModel('gemini', MODELS, cur) as string, /Nenhum modelo/);
});

test('a model on the same account switches at once; another account only after approval', async () => {
  const selected: ModelRef[] = [];
  const s = state({ select: async m => { selected.push(m); return true; } });
  const same = await run('modelo opus', s);
  assert.match(same.text, /trocado para \*anthropic-account-2\/claude-opus-5-5\*/);
  assert.equal(same.confirm, undefined);
  const other = await run('modelo gpt', s);
  assert.ok(other.confirm, 'an account switch waits for the operator');
  assert.equal(selected.length, 1, 'nothing switched before approval');
  assert.match(await other.confirm!.apply(), /gpt-6\.1-sol/);
  assert.equal(selected.length, 2);
  assert.match((await run('modelo sonnet', s)).text, /Já estou/);
});

function bridgeFixture(inbox: { seq: number; ts: string; thread: string | null; text: string; channelName?: string }[], selected: ModelRef[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-commands-'));
  const agent: string[] = [], posts: { path: string; body: any }[] = [];
  let ts = 0;
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { agent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    now: () => NOW, model: () => 'anthropic-account-2/claude-sonnet-5-5', failover: () => FAILOVER, models: () => MODELS,
    select: async m => { selected.push(m); return true; }, schedule: () => {},
    request: async (_o, path, body) => {
      posts.push({ path, body });
      if (path.startsWith('/v1/slack/inbox')) { const after = Number(new URLSearchParams(path.split('?')[1]).get('after')); return { messages: inbox.filter(m => m.seq > after) }; }
      return { parts: 1, ts: `9.${++ts}`, channel: 'D1' };
    },
  });
  return { dir, agent, posts, bridge, inbox, close: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a command DM is answered by the bridge without reaching the agent; other DMs still do', async () => {
  const f = bridgeFixture([
    { seq: 1, ts: '1.0', thread: null, text: 'cota' },
    { seq: 2, ts: '2.0', thread: null, text: 'cota da openai acabou?' },
    { seq: 3, ts: '3.0', thread: null, text: 'status', channelName: 'harness' },
  ]);
  try {
    await f.bridge.poll();
    assert.deepEqual(f.agent.map(t => t.split('\n')[0]), ['[Slack] cota da openai acabou?', '[Slack #harness] status'], 'a channel message is never taken as a command');
    const reply = f.posts.find(p => p.path === '/v1/slack/send')!;
    assert.match(reply.body.text, /anthropic-account-2: 5h 42% usado, renova 16:00/);
    assert.equal(reply.body.channel, undefined, 'the answer goes to the DM');
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'slack-cursor.json'), 'utf8')), { seq: 3 });
    f.bridge.sawUserMessage('[Slack] cota da openai acabou?');
    const home = f.posts.findLast(p => p.path === '/v1/slack/home')!;
    assert.match(home.body.text, /Trabalhando/);
    assert.equal(home.body.settings.model, 'anthropic-account-2/claude-sonnet-5-5', 'the model shows in the menu, not repeated as a line');
    assert.doesNotMatch(home.body.text, /Modelo:\*/);
    assert.match(home.body.text, /5h 42% \(renova 16:00\)/);
  } finally { f.close(); }
});

test('an account switch from Slack posts Aprovar/Negar and switches only on approval, without telling the agent to rerun anything', async () => {
  const selected: ModelRef[] = [];
  const f = bridgeFixture([{ seq: 1, ts: '1.0', thread: null, text: 'modelo gpt' }], selected);
  try {
    await f.bridge.poll();
    const ask = f.posts.find(p => p.path === '/v1/slack/send')!;
    assert.equal(ask.body.approval, true);
    assert.match(ask.body.text, /muda a conta/);
    assert.equal(selected.length, 0);
    f.inbox.push({ seq: 2, ts: '2.0', thread: '9.1', text: 'aprovar' });
    await f.bridge.poll();
    assert.deepEqual(selected, [{ provider: 'openai-codex', id: 'gpt-6.1-sol' }]);
    assert.ok(f.posts.some(p => p.path === '/v1/slack/send' && /trocado para \*openai-codex\/gpt-6\.1-sol\*/.test(p.body.text)));
    assert.deepEqual(f.agent, [], 'the agent gets no "rerun the call" note for a command');
    f.inbox.push({ seq: 3, ts: '3.0', thread: '9.1', text: 'aprovar' });
    await f.bridge.poll();
    assert.equal(selected.length, 1, 'one approval switches once');
  } finally { f.close(); }
});

test('when the Aprovar post cannot go out, the operator is told nothing changed instead of silence', async () => {
  const selected: ModelRef[] = [];
  const f = bridgeFixture([{ seq: 1, ts: '1.0', thread: null, text: 'modelo gpt' }], selected);
  const request = (f.bridge as any).options.request;
  (f.bridge as any).options.request = async (o: unknown, path: string, body: any) => {
    if (path === '/v1/slack/send' && body?.approval) throw new Error('HTTP 500');
    return request(o, path, body);
  };
  try {
    await f.bridge.poll();
    const replies = f.posts.filter(p => p.path === '/v1/slack/send');
    assert.equal(replies.length, 1);
    assert.match(replies[0]!.body.text, /Não consegui postar o Aprovar/);
    assert.equal(selected.length, 0);
  } finally { f.close(); }
});

test('homeStatus: the model as he names it, spent families on one line, unmeasured accounts left out', () => {
  const failover = { usageByProvider: {
    'anthropic-account-2': { primary: { usedPercent: 56, resetAt: NOW + 3_600_000 } },
    'openai-codex': { primary: { usedPercent: 100, resetAt: NOW + 7_200_000 } },
    'openai-codex-account-2': { primary: { usedPercent: 100, resetAt: NOW + 9_000_000 } },
    anthropic: { plan: 'api-key' },
  } };
  const text = homeStatus(state({ model: () => 'anthropic-account-2/claude-opus-5-5', failover: () => failover }));
  assert.match(text, /\*Modelo:\* Opus 5\.5 · conta 2\n/);
  assert.match(text, /• Claude conta 2 `▰▰▰▰▰▰▱▱▱▱` 5h 56% \(renova /);
  assert.doesNotMatch(homeStatus(state({ failover: () => failover }), true), /\*Modelo:\*/, 'the Home menus already show the model');
  assert.match(text, /• Codex \*esgotado\* até 01\/11 17:00/);
  assert.doesNotMatch(text, /sem medição|openai-codex|anthropic/);
  assert.match(homeStatus(state({ model: () => 'openai-codex-account-2/gpt-6.1-sol' })), /gpt-6\.1-sol · Codex conta 2/);
});

test('homeStatus: every account shows both windows by name, a renewed window as 0% and an old reading with its time', () => {
  const HOUR = 3_600_000, failover = { usageByProvider: {
    'anthropic-account-2': { fetchedAt: NOW - 60_000,
      primary: { usedPercent: 40, resetAt: NOW + HOUR, windowSeconds: 18_000 },
      secondary: { usedPercent: 6, resetAt: NOW + 150 * HOUR, windowSeconds: 604_800 } },
    agy: { fetchedAt: NOW - 24 * HOUR,
      primary: { usedPercent: 70, resetAt: NOW - 20 * HOUR, windowSeconds: 18_000 },
      secondary: { usedPercent: 38, resetAt: NOW + 80 * HOUR, windowSeconds: 604_800 } },
  } };
  const text = homeStatus(state({ failover: () => failover }), true);
  assert.match(text, /• Claude conta 2 `▰▰▰▰▱▱▱▱▱▱` 5h 40% \(renova \d\d:\d\d\) · 7d 6% \(renova \d\d\/\d\d \d\d:\d\d\)\n/);
  assert.match(text, /• agy conta 1 `▰▰▰▰▱▱▱▱▱▱` 5h 0% \(renovou\) · 7d 38% \(renova \d\d\/\d\d \d\d:\d\d\) · _leitura de \d\d\/\d\d \d\d:\d\d_/);
});

test('homeStatus: the 7-day window carries the pace projection when the economy has one, and only that window', () => {
  const HOUR = 3_600_000, failover = { usageByProvider: {
    'anthropic-account-2': { fetchedAt: NOW - 60_000,
      primary: { usedPercent: 40, resetAt: NOW + HOUR, windowSeconds: 18_000 },
      secondary: { usedPercent: 26, resetAt: NOW + 96 * HOUR, windowSeconds: 604_800 } },
  } };
  const pace = { provider: 'anthropic-account-2', used: 26, resetAt: NOW + 96 * HOUR, projectedAtReset: 50, verdict: 'under' as const, headroomPct: 50, suggestion: 'x', basis: 'recent' as const, ratePerHour: 0.25, hoursLeft: 96 };
  const economy = { now: NOW, accounts: [{ provider: 'anthropic-account-2', pace }], weeks: [] };
  assert.match(homeStatus(state({ failover: () => failover, economy: () => economy }), true), /5h 40% \(renova \d\d:\d\d\) · 7d 26% \(renova \d\d\/\d\d \d\d:\d\d · projeção: 50% no reset\)/);
  assert.doesNotMatch(homeStatus(state({ failover: () => failover }), true), /projeção/);
});

test('compactar and its aliases invoke compact without a model turn, or report unavailable when absent', async () => {
  for (const text of ['compactar', 'compact', 'resumir', '/compactar', 'Jarvis compact']) {
    assert.equal(remoteCommand(text)?.command.name, 'compactar', text);
  }
  assert.equal(remoteCommand('compactar agora'), undefined);
  assert.match((await run('compactar')).text, /indisponível/i);
  let calls = 0;
  const s = state({ compact: async () => { calls++; return '✅ Memória compactada e resumos atualizados.'; } });
  const res = await run('resumir', s);
  assert.equal(calls, 1);
  assert.equal(res.text, '✅ Memória compactada e resumos atualizados.');
});

test('SlackBridge attaches Compactar/Status choices on overflow hold and dispatches taps via remoteCommand without a model turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-overflow-choices-'));
  try {
    const sent: { path: string; body: Record<string, any> }[] = [];
    const inbox: Record<string, unknown>[] = [];
    const agentMessages: string[] = [];
    let compactCalls = 0;
    const bridge = new SlackBridge(
      { sendUserMessage(text: string) { agentMessages.push(text); } },
      () => ({ dir, name: 'fixture' }),
      {
        now: () => NOW,
        model: () => 'anthropic-account-2/claude-sonnet-5-5',
        models: () => MODELS,
        failover: () => FAILOVER,
        compact: async () => { compactCalls++; return '✅ Memória compactada.'; },
        request: async (_owner, path, body) => {
          if (path.startsWith('/v1/slack/inbox')) return { messages: inbox.splice(0) };
          sent.push({ path, body: body as Record<string, any> });
          return { parts: 1, ts: '10.1', channel: 'C0HARNESS' };
        },
      },
    );
    bridge.sawUserMessage('[Slack #harness] Estourar contexto');
    await bridge.answerDuringHold('context-over-budget-missing-summaries');
    const overflowPost = sent.find(item => item.path === '/v1/slack/send');
    assert.ok(overflowPost);
    assert.equal(overflowPost!.body.text, '⚠️ O contexto passou do limite e faltam resumos. Os originais foram mantidos.');
    assert.deepEqual(overflowPost!.body.choices, ['Compactar', 'Status']);

    inbox.push(
      { seq: 1, channel: 'C0HARNESS', channelName: 'harness', ts: '11.2', thread: '11.1', text: 'Sobre "⚠️ O contexto passou do limite e faltam resumos. Os originais foram mantidos.": Compactar' },
      { seq: 2, channel: 'C0HARNESS', channelName: 'harness', ts: '12.2', thread: '11.1', text: 'Sobre "⚠️ O contexto passou do limite e faltam resumos. Os originais foram mantidos.": Status' },
    );
    await bridge.poll();
    assert.equal(compactCalls, 1);
    assert.deepEqual(agentMessages, [], 'overflow choice button taps must not invoke a model turn');
    const replies = sent.filter(item => item.path === '/v1/slack/send').slice(1);
    assert.equal(replies.length, 2);
    assert.equal(replies[0]!.body.text, '✅ Memória compactada.');
    assert.equal(replies[0]!.body.channel, 'harness');
    assert.equal(replies[0]!.body.threadTs, '11.1');
    assert.match(replies[1]!.body.text, /\*Modelo:\* anthropic-account-2\/claude-sonnet-5-5/);
    const homes = sent.filter(item => item.path === '/v1/slack/home');
    assert.ok(homes.some(item => item.body.compaction?.state === 'ok'), 'compaction completion is published to /v1/slack/home');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

