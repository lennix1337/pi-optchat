import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REMOTE_COMMANDS, modelName, remoteCommand, resolveModel, type CommandState, type ModelRef } from '../src/remote-commands.ts';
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
  for (const text of ['vendas', '/vendas', 'anúncios', 'Rika vendas', 'como estamos de vendas?', 'Como estão os anúncios', 'Como tá os anúncios', 'como estão os anuncios hoje?', 'Teve alguma compra?', 'e as vendas?', 'alguma venda?', 'saiu venda hoje?', 'jarvis, como tão as vendas']) {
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

test('undo and redo: accept integer counts and multi-word Unicode match queries while leaving ordinary sentences to the agent', async () => {
  const calls: Array<{ action: 'undo' | 'redo'; arg: string }> = [];
  const s = state({ memoryUndo: (action, arg) => { calls.push({ action, arg }); return `${action}:${arg}`; } });
  for (const [text, expectedName, expectedArg] of [
    ['undo', 'undo', ''],
    ['undo 2', 'undo', '2'],
    ['undo abc', 'undo', 'abc'],
    ['undo match', 'undo', 'match'],
    ['undo match ab', 'undo', 'match ab'],
    ['undo match ação pedida', 'undo', 'match ação pedida'],
    ['Undo MATCH café com leite', 'undo', 'MATCH café com leite'],
    ['Rika, undo match a.b', 'undo', 'match a.b'],
    ['/undo match foo bar', 'undo', 'match foo bar'],
    ['redo', 'redo', ''],
  ] as const) {
    const parsed = remoteCommand(text, s);
    assert.equal(parsed?.command.name, expectedName, text);
    assert.equal(parsed?.arg, expectedArg, text);
  }
  for (const text of ['undo?', 'undo that last deploy', 'undo 2 messages', 'undo match?', 'redo?', 'redo that', 'redo 2']) {
    assert.equal(remoteCommand(text, s), undefined, text);
  }
  assert.equal(remoteCommand('undo', state()), undefined);
  assert.equal(remoteCommand('undo match ação', state()), undefined);
  assert.equal(remoteCommand('redo', state()), undefined);
  assert.equal((await run('undo match ação pedida', s)).text, 'undo:match ação pedida');
  assert.equal((await run('redo', s)).text, 'redo:');
  assert.deepEqual(calls, [{ action: 'undo', arg: 'match ação pedida' }, { action: 'redo', arg: '' }]);
});

test('only a whole-word message is a command; a question or a sentence stays with the agent', () => {
  for (const text of ['status', 'Status', ' /cota ', '!modelo', 'Rika status', 'jarvis, comandos', 'ajuda', 'modelo opus', 'modelos']) assert.ok(remoteCommand(text), text);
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
  const allState = state({ sales: async () => '', memoryUndo: () => '' });
  assert.equal(REMOTE_COMMANDS.filter(c => remoteCommand(`/${c.name}`, allState)?.command === c).length, REMOTE_COMMANDS.length);
  const help = (await run('comandos', allState)).text;
  assert.match(help, /\*\/depois\*:.*\*\/depois <mensagem>\*/);
  assert.match(help, /\*\/desviar\*:.*\*\/desviar <mensagem>\*/);
  assert.match(help, /\*\/btw\*:.*\*\/btw <pergunta>\*.*\*\/side <pergunta>\*/);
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

function bridgeFixture(inbox: { seq: number; ts: string; thread: string | null; text: string; channel?: string; channelName?: string; sender?: string; slash?: boolean; responseUrl?: string }[], selected: ModelRef[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-commands-'));
  const agent: string[] = [], posts: { path: string; body: any }[] = [];
  let ts = 0;
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { agent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    now: () => NOW, model: () => 'anthropic-account-2/claude-sonnet-5-5', failover: () => FAILOVER, models: () => MODELS,
    select: async m => { selected.push(m); return true; }, schedule: () => {},
    request: async (_o, path, body) => {
      posts.push({ path, body });
      if (path.startsWith('/v1/slack/inbox')) { const after = Number(new URLSearchParams(path.split('?')[1]).get('after')); return { messages: inbox.filter(m => m.seq > after) }; }
      if (path === '/v1/slack/home') return { ok: true };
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

test('modelName: the model as he names it, with its account', () => {
  assert.equal(modelName('anthropic-account-2/claude-opus-5-5'), 'Opus 5.5 · conta 2');
  assert.equal(modelName('openai-codex-account-2/gpt-6.1-sol'), 'gpt-6.1-sol · Codex conta 2');
});

test('slash command /optchat runs in project channels and DMs with ephemeral replies and no model turn', async () => {
  const f = bridgeFixture([
    { seq: 1, ts: '1.0', thread: null, text: 'status', channel: 'C0HARNESS', channelName: 'harness', sender: 'U0OWNER', slash: true, responseUrl: 'https://hooks.slack.com/commands/T0/1/a' },
    { seq: 2, ts: '2.0', thread: null, text: 'desconhecido', channel: 'C0HARNESS', channelName: 'harness', sender: 'U0OWNER', slash: true, responseUrl: 'https://hooks.slack.com/commands/T0/1/b' },
  ]);
  try {
    await f.bridge.poll();
    assert.deepEqual(f.agent, [], 'slash commands never trigger a model turn');
    const ephemerals = f.posts.filter(p => p.path === '/v1/slack/ephemeral');
    assert.equal(ephemerals.length, 2);
    assert.match(ephemerals[0]!.body.text, /Modelo:/);
    assert.equal(ephemerals[0]!.body.channel, 'C0HARNESS');
    assert.equal(ephemerals[0]!.body.user, 'U0OWNER');
    assert.equal(ephemerals[0]!.body.responseUrl, 'https://hooks.slack.com/commands/T0/1/a');
    assert.match(ephemerals[1]!.body.text, /Comando não reconhecido/);
    assert.equal(f.posts.filter(p => p.path === '/v1/slack/send').length, 0);
  } finally { f.close(); }
});

test('confirmation-gated /optchat modelo routes approval buttons to DM and returns an ephemeral notice', async () => {
  const selected: ModelRef[] = [];
  const f = bridgeFixture([
    { seq: 1, ts: '1.0', thread: null, text: 'modelo gpt', channel: 'C0HARNESS', channelName: 'harness', sender: 'U0OWNER', slash: true, responseUrl: 'https://hooks.slack.com/commands/T0/1/c' },
  ], selected);
  try {
    await f.bridge.poll();
    const ask = f.posts.find(p => p.path === '/v1/slack/send')!;
    assert.equal(ask.body.approval, true);
    assert.equal(ask.body.channel, undefined, 'approval buttons go to the operator DM');
    const notice = f.posts.find(p => p.path === '/v1/slack/ephemeral')!;
    assert.match(notice.body.text, /Enviei o pedido de aprovação na sua DM/);
    assert.equal(notice.body.responseUrl, 'https://hooks.slack.com/commands/T0/1/c');
    assert.equal(selected.length, 0);
    f.inbox.push({ seq: 2, ts: '2.0', thread: '9.1', text: 'aprovar' });
    await f.bridge.poll();
    assert.deepEqual(selected, [{ provider: 'openai-codex', id: 'gpt-6.1-sol' }]);
  } finally { f.close(); }
});

test('heartbeat remote command parses PT/EN aliases, toggles pause, reports budget, and triggers manual wake', async () => {
  for (const text of ['heartbeat', '/heartbeat', 'heartbeat status', 'heartbeat pausar', 'heartbeat pause', 'heartbeat retomar', 'heartbeat resume', 'heartbeat acordar', 'heartbeat wake', 'proatividade pausar', 'hb wake', 'Rika heartbeat retomar']) {
    assert.equal(remoteCommand(text)?.command.name, 'heartbeat', text);
  }
  for (const text of ['heartbeat?', 'heartbeat acordar agora', 'qual o heartbeat de hoje']) {
    assert.equal(remoteCommand(text), undefined, text);
  }

  let paused = false;
  let used24h = 2;
  const cap = 6;
  const nextWakeAt = NOW + 30 * 60_000;
  const hbState = () => ({
    paused,
    minutes: 30,
    cap,
    usedToday: used24h,
    used24h,
    remaining24h: Math.max(0, cap - used24h),
    ...(paused ? {} : { nextWakeAt }),
    report: 'Heartbeat every 30 min: 2 wakes today · 4 of 6 wakes left in 24 h\n  14:00 signal → done',
  });
  let wakeRefusal: string | undefined;
  const s = state({
    proactivityPaused: () => paused,
    heartbeatStatus: hbState,
    setHeartbeatPaused: next => { paused = next; return hbState(); },
    wakeNow: async () => {
      if (wakeRefusal) return { ok: false, reason: 'busy', text: wakeRefusal };
      used24h++;
      return { ok: true, at: NOW, used24h, remaining24h: Math.max(0, cap - used24h), cap };
    },
  });

  const statusReply = await run('status', s);
  assert.match(statusReply.text, /\*Heartbeat:\* ativo · 4\/6 wakes restantes em 24h/);

  const hbReply = await run('heartbeat', s);
  assert.match(hbReply.text, /\*Heartbeat:\* ativo \(a cada 30 min\)/);
  assert.match(hbReply.text, /4 de 6 wakes restantes \(2 wakes hoje\)/);
  assert.match(hbReply.text, /14:00 signal → done/);

  const pauseReply = await run('heartbeat pausar', s);
  assert.equal(paused, true);
  assert.match(pauseReply.text, /Heartbeat pausado/);
  assert.match(pauseReply.text, /4 de 6 wakes restantes/);
  assert.match((await run('status', s)).text, /\*Heartbeat:\* pausado · 4\/6 wakes restantes em 24h/);

  const resumeReply = await run('hb resume', s);
  assert.equal(paused, false);
  assert.match(resumeReply.text, /Heartbeat retomado/);
  assert.match(resumeReply.text, /Próximo wake:/);

  const wakeOk = await run('heartbeat acordar', s);
  assert.match(wakeOk.text, /Wake manual iniciado/);
  assert.match(wakeOk.text, /3 de 6 wakes restantes/);

  wakeRefusal = 'Não consigo acordar agora: a sessão está ocupada (working).';
  const wakeBusy = await run('heartbeat wake', s);
  assert.equal(wakeBusy.text, wakeRefusal);

  const unknown = await run('heartbeat foo', s);
  assert.match(unknown.text, /não reconhecida/);
});

test('SlackBridge executes Home heartbeat button taps without model turns and refreshes Slack App Home', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-hb-bridge-'));
  const agent: string[] = [];
  const posts: { path: string; body: any }[] = [];
  let paused = false;
  let wakes = 1;
  const hbStatus = () => ({
    paused,
    minutes: 30,
    cap: 5,
    usedToday: wakes,
    used24h: wakes,
    remaining24h: Math.max(0, 5 - wakes),
    ...(paused ? {} : { nextWakeAt: NOW + 20 * 60_000 }),
  });
  const inbox = [
    { seq: 1, ts: '1.0', thread: null, channel: 'home', text: 'heartbeat pausar' },
    { seq: 2, ts: '2.0', thread: null, channel: 'home', text: 'heartbeat retomar' },
    { seq: 3, ts: '3.0', thread: null, channel: 'home', text: 'heartbeat acordar' },
  ];
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { agent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    now: () => NOW,
    model: () => 'anthropic-account-2/claude-sonnet-5-5',
    failover: () => FAILOVER,
    models: () => MODELS,
    select: async () => true,
    schedule: () => {},
    proactivityPaused: () => paused,
    heartbeatStatus: hbStatus,
    setHeartbeatPaused: next => { paused = next; return hbStatus(); },
    wakeNow: async () => { wakes++; return { ok: true, at: NOW, used24h: wakes, remaining24h: Math.max(0, 5 - wakes), cap: 5 }; },
    request: async (_o, path, body) => {
      posts.push({ path, body });
      if (path.startsWith('/v1/slack/inbox')) { const after = Number(new URLSearchParams(path.split('?')[1]).get('after')); return { messages: inbox.filter(m => m.seq > after) }; }
      if (path === '/v1/slack/home') return { ok: true };
      return { parts: 1, ts: '9.1', channel: 'D1' };
    },
  });
  try {
    await bridge.poll();
    assert.deepEqual(agent, [], 'Home heartbeat taps must never start a model turn directly');
    const sends = posts.filter(p => p.path === '/v1/slack/send').map(p => p.body.text);
    assert.equal(sends.length, 3);
    assert.match(sends[0], /Heartbeat pausado/);
    assert.match(sends[1], /Heartbeat retomado/);
    assert.match(sends[2], /Wake manual iniciado/);
    const homes = posts.filter(p => p.path === '/v1/slack/home').map(p => p.body);
    assert.ok(homes.length >= 1);
    assert.equal(homes.at(-1)?.heartbeat?.paused, false);
    assert.match(homes.at(-1)?.jarvis, /3\/5 wakes em 24h/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fila and /queue show active surface mode, switch between steer and followup, and reject invalid modes with usage hints', async () => {
  let mode: 'steer' | 'followup' = 'steer';
  const s = state({
    queueMode: () => mode,
    setQueueMode: next => { mode = next; return mode; },
    queueSurface: () => 'DM do Slack',
  });

  const shown = await run('fila', s);
  assert.match(shown.text, /DM do Slack/);
  assert.match(shown.text, /\bsteer\b/);
  assert.match(shown.text, /\bfollowup\b/);

  const shownSlash = await run('/queue', s);
  assert.match(shownSlash.text, /\bsteer\b/);

  const toFollowup = await run('fila followup', s);
  assert.equal(mode, 'followup');
  assert.match(toFollowup.text, /\*followup\*/);

  const toSteer = await run('/queue steer', s);
  assert.equal(mode, 'steer');
  assert.match(toSteer.text, /\*steer\*/);

  const hyphenAlias = await run('/queue follow-up', s);
  assert.equal(mode, 'followup');
  assert.match(hyphenAlias.text, /\*followup\*/);

  for (const invalid of ['fila collect', '/queue interrupt', '/queue invalid mode', 'queue bogus']) {
    const parsed = remoteCommand(invalid, s);
    assert.equal(parsed?.command.name, 'fila', invalid);
    const res = await parsed!.command.run(s, parsed!.arg);
    assert.match(res.text, /inválido/i, invalid);
    assert.match(res.text, /steer.*followup/i, invalid);
  }
  assert.equal(mode, 'followup', 'invalid arguments leave the active mode unchanged');
  assert.equal(remoteCommand('fila do deploy está grande', s), undefined, 'ordinary Portuguese sentence stays a normal message');
});

test('depois/followup/follow-up and desviar/steer/tell require a / or ! prefix in normal chat, allow prefixless /optchat slash invocations, and show prefixed usage hints when empty', async () => {
  const delivered: Array<{ mode: 'steer' | 'followup'; text: string }> = [];
  const s = state({
    deliverQueued: (mode, text) => {
      delivered.push({ mode, text });
      return { text: `${mode}:${text}` };
    },
  });

  const cases: Array<[string, string, string]> = [
    ['/depois revisa o PR #42, por favor!', 'depois', 'revisa o PR #42, por favor!'],
    ['!depois revisa esse contrato', 'depois', 'revisa esse contrato'],
    ['/followup check CI logs & report back?', 'depois', 'check CI logs & report back?'],
    ['/follow-up first line\nsecond line with accents: ação!', 'depois', 'first line\nsecond line with accents: ação!'],
    ['Rika, /depois roda os testes de integração (com timeout)', 'depois', 'roda os testes de integração (com timeout)'],
    ['/desviar pare o refactor e foque no bug #99!', 'desviar', 'pare o refactor e foque no bug #99!'],
    ['!steer switch to src/auth.ts, check line 120.', 'desviar', 'switch to src/auth.ts, check line 120.'],
    ['Jarvis, /tell use deliverAs: "steer" right now!', 'desviar', 'use deliverAs: "steer" right now!'],
  ];
  for (const [input, expectedName, expectedArg] of cases) {
    const parsed = remoteCommand(input, s);
    assert.equal(parsed?.command.name, expectedName, input);
    assert.equal(parsed?.arg, expectedArg, input);
    await parsed!.command.run(s, parsed!.arg);
  }
  assert.equal(delivered.length, cases.length);
  assert.deepEqual(delivered[0], { mode: 'followup', text: 'revisa o PR #42, por favor!' });
  assert.deepEqual(delivered[5], { mode: 'steer', text: 'pare o refactor e foque no bug #99!' });

  for (const unprefixed of [
    'depois',
    'Depois',
    'Depois revisa',
    'Depois revisa esse contrato',
    'Rika, depois roda os testes',
    'followup',
    'followup on the release',
    'follow-up',
    'follow-up later today',
    'desviar',
    'Desviar do assunto',
    'steer',
    'steer clear of that branch',
    'tell',
    'Tell me',
    'Tell me if the build passed',
    'depois?',
    'steer?',
  ]) {
    assert.equal(remoteCommand(unprefixed, s), undefined, unprefixed);
  }

  for (const [slashInput, expectedName, expectedArg] of [
    ['depois revisa o PR #42', 'depois', 'revisa o PR #42'],
    ['desviar foca no bug', 'desviar', 'foca no bug'],
    ['steer check logs', 'desviar', 'check logs'],
    ['/depois com barra', 'depois', 'com barra'],
  ] as const) {
    const parsed = remoteCommand(slashInput, s, { slash: true });
    assert.equal(parsed?.command.name, expectedName, slashInput);
    assert.equal(parsed?.arg, expectedArg, slashInput);
  }

  for (const [empty, expectedHint] of [
    ['/depois', /\*\/depois <mensagem>\*.*\*\/followup <mensagem>\*/],
    ['!depois', /\*\/depois <mensagem>\*.*\*\/followup <mensagem>\*/],
    ['/followup', /\*\/depois <mensagem>\*.*\*\/followup <mensagem>\*/],
    ['/follow-up', /\*\/depois <mensagem>\*.*\*\/followup <mensagem>\*/],
    ['/desviar', /\*\/desviar <mensagem>\*.*\*\/steer <mensagem>\*/],
    ['!steer', /\*\/desviar <mensagem>\*.*\*\/steer <mensagem>\*/],
    ['/tell', /\*\/desviar <mensagem>\*.*\*\/steer <mensagem>\*/],
  ] as const) {
    const parsed = remoteCommand(empty, s);
    assert.ok(parsed, empty);
    assert.equal(parsed!.arg, '', empty);
    const res = await parsed!.command.run(s, parsed!.arg);
    assert.match(res.text, /Informe a mensagem/i, empty);
    assert.match(res.text, expectedHint, empty);
  }
  assert.equal(delivered.length, cases.length, 'empty delivery commands never deliver a prompt');
});

test('btw and side: require a / or ! prefix in normal chat, allow prefixless /optchat slash invocations, and keep empty usage hints prefixed', async () => {
  const asked: string[] = [];
  const s = state({ sideQuestion: async q => { asked.push(q); return `answer:${q}`; } });

  for (const [text, expectedArg] of [
    ['/btw which branch is checked out right now?', 'which branch is checked out right now?'],
    ['!btw status of src/index.ts?', 'status of src/index.ts?'],
    ['/side\nLine one: check decision.\nLine two: why?', 'Line one: check decision.\nLine two: why?'],
    ['!side   check memory, please!  ', 'check memory, please!'],
    ['Rika, /btw what is the current PR?', 'what is the current PR?'],
    ['Jarvis, !side what changed?', 'what changed?'],
    ['/btw', ''],
    ['/side   ', ''],
    ['!btw', ''],
    ['!side', ''],
  ] as const) {
    const parsed = remoteCommand(text, s);
    assert.equal(parsed?.command.name, 'btw', text);
    assert.equal(parsed?.arg, expectedArg, text);
  }

  for (const text of ['btw', 'Btw', 'btw check', 'Btw update the README too', 'Rika, btw check main', 'side', 'Side', 'side note', 'Side note: check logs', 'btw?', 'sidebar', 'sidewalk is clear']) {
    assert.equal(remoteCommand(text, s), undefined, text);
  }

  for (const [slashText, expectedArg] of [
    ['btw is main clean?', 'is main clean?'],
    ['side check status', 'check status'],
    ['/btw with slash', 'with slash'],
    ['btw', ''],
  ] as const) {
    const parsed = remoteCommand(slashText, s, { slash: true });
    assert.equal(parsed?.command.name, 'btw', slashText);
    assert.equal(parsed?.arg, expectedArg, slashText);
  }

  const emptyHint = await run('/btw', s);
  assert.match(emptyHint.text, /Uso:.*\/btw.*\/side/);
  assert.deepEqual(asked, [], 'empty /btw must not invoke sideQuestion');

  const multi = await run('/side\nFirst line\nSecond line?', s);
  assert.equal(multi.text, 'answer:First line\nSecond line?');
  assert.deepEqual(asked, ['First line\nSecond line?']);
});

test('SlackBridge handles /btw and /side in DM, DM thread, project channel thread, and /optchat ephemerally while active without steering or blocking the inbox', { timeout: 5000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'btw-slack-bridge-'));
  const agent: string[] = [];
  const customMessages: unknown[] = [];
  const posts: { path: string; body: any }[] = [];
  const sideCalls: { question: string; working: string }[] = [];
  const first = Promise.withResolvers<void>(), replies = Promise.withResolvers<void>();
  let responses = 0;
  const inbox = [
    { seq: 1, ts: '1.0', thread: null, text: '/btw which branch is checked out?' },
    { seq: 2, ts: '2.0', thread: '1.5', text: '/side\nCheck decision\nfrom memory?' },
    { seq: 3, ts: '3.0', thread: '7.1', text: '/btw what failed in CI?', channelName: 'harness' },
    { seq: 4, ts: '4.0', thread: null, text: 'btw is main clean?', channel: 'C999', sender: 'U123', slash: true, responseUrl: 'https://hooks.slack.com/resp/btw' },
    { seq: 5, ts: '5.0', thread: null, text: '/btw' },
  ];
  const bridge = new SlackBridge(
    {
      sendUserMessage: ((text: string) => { agent.push(text); }) as never,
      sendMessage: ((msg: unknown) => { customMessages.push(msg); }) as never,
    },
    () => ({ dir, name: 'p' }),
    {
      now: () => NOW,
      model: () => 'anthropic-account-2/claude-sonnet-5-5',
      failover: () => FAILOVER,
      models: () => MODELS,
      select: async () => true,
      schedule: () => {},
      sideQuestion: async (question, working) => {
        sideCalls.push({ question, working });
        if (question.startsWith('which branch')) await first.promise;
        return `side-reply:${question}`;
      },
      request: async (_o, path, body) => {
        posts.push({ path, body });
        if ((path === '/v1/slack/send' || path === '/v1/slack/ephemeral') && ++responses === 5) replies.resolve();
        if (path.startsWith('/v1/slack/inbox')) {
          const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
          return { messages: inbox.filter(m => m.seq > after) };
        }
        if (path === '/v1/slack/home') return { ok: true };
        return { parts: 1, ts: '9.1', channel: 'D1' };
      },
    },
  );
  try {
    bridge.runStarted();
    bridge.toolStarted('read', { path: 'src/index.ts' }, 'call-1');
    await bridge.poll();
    assert.equal(posts.some(post => post.body?.text === 'side-reply:which branch is checked out?'), false);
    first.resolve();
    await replies.promise;

    assert.deepEqual(agent, [], '/btw and /side must never call sendUserMessage');
    assert.deepEqual(customMessages, [], '/btw and /side must never emit [OptChat Slack event] steer notices');
    assert.equal(sideCalls.length, 4, 'empty /btw must not invoke sideQuestion');
    assert.match(sideCalls[0]!.working, /lendo arquivos/, 'active working trail is passed to sideQuestion');

    const sends = posts.filter(p => p.path === '/v1/slack/send').map(p => p.body);
    const reply = (text: string) => sends.find(message => message.text === text);
    const dm = reply('side-reply:which branch is checked out?');
    const thread = reply('side-reply:Check decision\nfrom memory?');
    const project = reply('side-reply:what failed in CI?');
    assert.equal(sends.length, 4);
    assert.equal(dm?.threadTs, null);
    assert.equal(dm?.channel, undefined);
    assert.equal(thread?.threadTs, '1.5', 'DM thread reply stays in originating thread');
    assert.equal(thread?.channel, undefined);
    assert.equal(project?.threadTs, '7.1', 'project channel thread reply stays in originating thread');
    assert.equal(project?.channel, 'harness', 'project channel reply stays in originating channel');
    assert.ok(sends.some(message => /Uso:.*\/btw.*\/side/.test(message.text)));

    const ephemerals = posts.filter(p => p.path === '/v1/slack/ephemeral').map(p => p.body);
    assert.equal(ephemerals.length, 1);
    assert.equal(ephemerals[0].text, 'side-reply:is main clean?');
    assert.equal(ephemerals[0].responseUrl, 'https://hooks.slack.com/resp/btw');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

