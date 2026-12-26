import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { SlackChannel } from '../src/channels/slack.ts';
import { SlackPoster, SlackRelay } from '../src/channels/slack-relay.ts';
import { createAssistantServer } from '../src/http/server.ts';
import { channelFixture, PROFILE } from './channel-support.ts';

const BOT_TOKEN = ['xoxb', 'disposable', 'fixture'].join('-');
const TEAM = 'T0TEST'; const APP = 'A0TEST'; const TOKEN = 'buttons-test-token';
const CHANNELS = { dentai: 'C0DENTAI' };
const QUESTION_TS = '1793000000.000200';
const QUESTION = 'Qual caminho para a migração?\nA é mais rápida.';

function fixture() {
  const f = channelFixture();
  f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
  const relay = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, now: () => 1_793_000_000_000 });
  const channel = new SlackChannel({ store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay, relayChannels: new Set(Object.values(CHANNELS)) });
  const calls: { url: string; body: Record<string, any> }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ ok: true, ts: `1793000000.00${calls.length}`, channel: 'D0OWNER' }), { status: 200 });
  }) as typeof globalThis.fetch;
  const poster = new SlackPoster({ botToken: BOT_TOKEN, operator: 'U0OWNER', channels: CHANNELS, fetch });
  relay.attach(poster);
  return { f, relay, channel, poster, calls, close() { relay.close(); f.close(); } };
}

function choiceTap(index: number, label: string, actionTs: string, over: Record<string, unknown> = {}) {
  return {
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' }, channel: { id: 'D0OWNER' },
    container: { type: 'message', message_ts: QUESTION_TS, channel_id: 'D0OWNER' }, message: { ts: QUESTION_TS, text: QUESTION },
    actions: [{ action_id: `optchat_choice_${index}`, value: label, action_ts: actionTs }], ...over,
  };
}

type Block = { type: string; text?: { text: string }; elements?: { action_id: string; value: string; style?: string; text: { text: string }; confirm?: { text: { text: string } } }[] };

test('choices render as at most five buttons under the question: the first is primary, a denial is danger', async () => {
  const r = fixture();
  try {
    await r.poster.send(QUESTION, undefined, undefined, { choices: ['Caminho A (recomendado)', 'Caminho B', 'Parar'] });
    const body = r.calls[0]!.body as { text: string; blocks: Block[] };
    assert.equal(body.text, QUESTION, 'the notification keeps the question text');
    assert.deepEqual(body.blocks.map(b => b.type), ['section', 'actions']);
    assert.deepEqual(body.blocks[1]!.elements!.map(e => [e.action_id, e.text.text, e.value, e.style]), [
      ['optchat_choice_0', 'Caminho A (recomendado)', 'Caminho A (recomendado)', 'primary'],
      ['optchat_choice_1', 'Caminho B', 'Caminho B', undefined],
      ['optchat_choice_2', 'Parar', 'Parar', 'danger'],
    ]);
    await r.poster.send('Aviso', undefined, 'dentai', { choices: ['Sim', 'Não'] });
    const channelPost = r.calls[1]!.body as { channel: string; blocks: Block[] };
    assert.equal(channelPost.channel, 'C0DENTAI');
    assert.deepEqual(channelPost.blocks[1]!.elements!.map(e => e.style), ['primary', 'danger'], '"Não" reads as a denial');
  } finally { r.close(); }
});

test('choices outside 2..5 labels, duplicated, empty, too long or mixed with an approval never reach Slack', async () => {
  const r = fixture();
  try {
    for (const choices of [['Só uma'], ['a', 'b', 'c', 'd', 'e', 'f'], ['a', 'a'], ['a', ' '], ['a', 'x'.repeat(76)]])
      await assert.rejects(r.poster.send('Pergunta', undefined, undefined, { choices }), /invalid_choices/, JSON.stringify(choices));
    await assert.rejects(r.poster.send('Pergunta', undefined, undefined, { approval: true, choices: ['a', 'b'] }), /invalid_choices/);
    assert.equal(r.calls.length, 0);
    await r.poster.send('Pergunta', undefined, undefined, { choices: ['a', 'b', 'c', 'd', 'e'] });
    assert.equal(r.calls.length, 1, 'five is the limit and still goes out');
  } finally { r.close(); }
});

test('a long question keeps its buttons on the last part, never on a part over the section limit', async () => {
  const r = fixture();
  try {
    await r.poster.send('palavra '.repeat(900), undefined, undefined, { choices: ['Sim', 'Não'] });
    const withBlocks = r.calls.filter(c => c.body.blocks);
    assert.equal(withBlocks.length, 1);
    assert.equal(r.calls.at(-1)!.body.blocks, withBlocks[0]!.body.blocks, 'the last part carries the buttons');
    for (const block of withBlocks[0]!.body.blocks as Block[]) if (block.text) assert.ok(block.text.text.length <= 3000);
  } finally { r.close(); }
});

test('HTTP: send accepts choices and rejects a bad list before Slack', async () => {
  const r = fixture();
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster: r.poster, channels: CHANNELS } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/send`;
  const post = (body: unknown) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ text: 'Qual?', threadTs: null, choices: ['Sim', 'Não'] })).status, 200);
    assert.equal((r.calls[0]!.body.blocks as Block[])[1]!.elements!.length, 2);
    const before = r.calls.length;
    for (const choices of [['Só uma'], ['a', 'b', 'c', 'd', 'e', 'f'], 'sim', [1, 2], ['a', 'a']]) assert.equal((await post({ text: 'Qual?', threadTs: null, choices })).status, 400, JSON.stringify(choices));
    assert.equal((await post({ text: 'Qual?', threadTs: null, approval: true, choices: ['a', 'b'] })).status, 502, 'approval and choices cannot mix');
    assert.equal(r.calls.length, before);
    assert.equal((await post({ text: 'x', threadTs: null, sessionAllow: 'git -C c:/a push origin main', approval: true })).status, 200);
    assert.equal(((r.calls.at(-1)!.body.blocks as Block[])[1]!.elements!).length, 3);
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('tapping a choice becomes the operator\'s reply naming the question, and the buttons are retired with the chosen label', async () => {
  const r = fixture();
  try {
    r.relay.after(0, 0);
    assert.equal(r.channel.accept(choiceTap(1, 'Caminho B', '1793000001.000300')).outcome, 'relayed');
    assert.equal(r.channel.accept(choiceTap(1, 'Caminho B', '1793000001.000300')).outcome, 'duplicate', 'a redelivered tap stays one');
    assert.equal(r.channel.accept(choiceTap(0, 'Caminho A', '1793000002.000400')).outcome, 'duplicate', 'a second button on the same question is no second answer');
    assert.equal(r.channel.accept(choiceTap(0, 'Caminho A', '1793000003.000500', { user: { id: 'U0STRANGER' } })).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(choiceTap(0, 'Caminho A', '1793000004.000600', { team: { id: 'T0OTHER' } })).outcome, 'foreign_workspace');
    assert.equal(r.channel.accept(choiceTap(0, 'Caminho A', '1793000005.000700', { channel: { id: 'C0OTHER' }, container: { type: 'message', message_ts: '1793000000.000900', channel_id: 'C0OTHER' } })).outcome, 'ignored', 'only the DM and configured channels');
    assert.equal(r.channel.accept(choiceTap(0, 'x'.repeat(200), '1793000006.000800', { container: { type: 'message', message_ts: '1793000000.000901', channel_id: 'D0OWNER' } })).outcome, 'ignored', 'a label beyond the button limit is not a choice');
    const messages = r.relay.after(0, 10);
    assert.deepEqual(messages.map(m => [m.sender, m.channel, m.thread, m.text]), [['U0OWNER', 'D0OWNER', null, 'Sobre "Qual caminho para a migração?": Caminho B']]);
    assert.ok(!/^(aprovar|negar)/.test(messages[0]!.text), 'a choice is never an approval');
    await r.relay.idle();
    const updates = r.calls.filter(c => c.url === 'https://slack.com/api/chat.update');
    assert.equal(updates.length, 1);
    assert.deepEqual([updates[0]!.body.channel, updates[0]!.body.ts, updates[0]!.body.blocks], ['D0OWNER', QUESTION_TS, []]);
    assert.match(String(updates[0]!.body.text), /Qual caminho para a migração[\s\S]*→ Escolhido: \*Caminho B\*/);
  } finally { r.close(); }
});

test('a tap under a post that asks at the end names the question, not the opening line', () => {
  const r = fixture();
  try {
    r.relay.after(0, 0);
    const tap = (text: string, n: number) => r.channel.accept(choiceTap(0, 'Religa', `1793000001.00030${n}`, { container: { type: 'message', message_ts: `1793000000.00090${n}`, channel_id: 'D0OWNER' }, message: { text } }));
    const long = `A foto da capa foi trocada ${'e conferida no celular '.repeat(6)}e só falta o anúncio: religo?`;
    tap('☀️ Bom dia. *2 vendas: entrou R$ 58 e os anúncios gastaram R$ 41.*\n• A foto da capa foi trocada.\nPosso religar o anúncio do caderno?', 1);
    tap('Religo o anúncio?\nPrévia: <https://exemplo.test/p?id=1|página>', 2);
    tap(`☀️ Bom dia.\n${long}`, 3);
    tap('Escolha uma opção:', 4);
    assert.deepEqual(r.relay.after(0, 10).map(m => m.text), ['Sobre "Posso religar o anúncio do caderno?": Religa', 'Sobre "Religo o anúncio?": Religa', `Sobre "${long}": Religa`, 'Sobre "Escolha uma opção:": Religa']);
  } finally { r.close(); }
});

test('a choice tapped in a project channel is a channel message there and is retired in that channel', async () => {
  const r = fixture();
  try {
    const tap = choiceTap(0, 'Sim', '1793000001.000300', { channel: { id: 'C0DENTAI' }, container: { type: 'message', message_ts: QUESTION_TS, channel_id: 'C0DENTAI', thread_ts: '1793000000.000100' } });
    assert.equal(r.channel.accept(tap).outcome, 'relayed');
    assert.deepEqual(r.relay.after(0, 10).map(m => [m.channel, m.thread]), [['C0DENTAI', '1793000000.000100']]);
    await r.relay.idle();
    assert.equal(r.calls.length, 1);
    assert.deepEqual([r.calls[0]!.url, r.calls[0]!.body.channel, r.calls[0]!.body.ts], ['https://slack.com/api/chat.update', 'C0DENTAI', QUESTION_TS]);
  } finally { r.close(); }
});

test('the approval card has Aprovar (primary) and Negar (danger), and a session button only when a scope is named, behind a confirmation', async () => {
  const r = fixture();
  try {
    await r.poster.send('⏸ *Aprovação pendente* · push', undefined, undefined, { approval: true });
    assert.deepEqual(((r.calls[0]!.body.blocks as Block[])[1]!.elements!).map(e => [e.action_id, e.style]), [['optchat_approve', 'primary'], ['optchat_deny', 'danger']]);
    await r.poster.send('⏸ *Aprovação pendente* · push', undefined, undefined, { approval: true, sessionAllow: 'git -C c:/projetos/x push origin main' });
    const elements = (r.calls[1]!.body.blocks as Block[])[1]!.elements!;
    assert.deepEqual(elements.map(e => [e.action_id, e.text.text, e.style]), [['optchat_approve', 'Aprovar', 'primary'], ['optchat_approve_session', 'Aprovar nesta sessão', undefined], ['optchat_deny', 'Negar', 'danger']]);
    assert.match(elements[1]!.confirm!.text.text, /Libera só: git -C c:\/projetos\/x push origin main\..*qualquer outra chamada continua pedindo aprovação/);
    await r.poster.send('sem aprovação', undefined, undefined, { sessionAllow: 'git -C c:/x push origin main' });
    assert.equal(r.calls[2]!.body.blocks, undefined, 'a session scope without an approval card adds no button');
  } finally { r.close(); }
});

test('tapping the session button becomes the operator\'s "aprovar sessão" in the card\'s thread and retires the card', async () => {
  const r = fixture();
  try {
    const tap = { type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' }, channel: { id: 'D0OWNER' },
      container: { type: 'message', message_ts: QUESTION_TS, channel_id: 'D0OWNER' }, message: { ts: QUESTION_TS, text: '⏸ *Aprovação pendente* · push' },
      actions: [{ action_id: 'optchat_approve_session', value: 'optchat_approve_session', action_ts: '1793000001.000300' }] };
    assert.equal(r.channel.accept(tap).outcome, 'relayed');
    assert.deepEqual(r.relay.after(0, 10).map(m => [m.sender, m.thread, m.text]), [['U0OWNER', QUESTION_TS, 'aprovar sessão']]);
    await r.relay.idle();
    assert.deepEqual(r.calls[0]!.body.blocks, []);
    assert.match(String(r.calls[0]!.body.text), /Você tocou em \*Aprovar nesta sessão\*/);
  } finally { r.close(); }
});

test('App Home deny and session-approve buttons answer the named approval thread and reject invalid timestamps', () => {
  const r = fixture();
  const homeTap = (actionId: string, actionTs: string, value: string, over: Record<string, unknown> = {}) => ({
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' },
    container: { type: 'view', view_id: 'V0HOME' }, view: { type: 'home' },
    actions: [{ action_id: actionId, value, action_ts: actionTs }], ...over,
  });
  try {
    r.relay.after(0, 0);
    assert.equal(r.channel.accept(homeTap('optchat_home_approve_0', '1793000001.000100', QUESTION_TS)).outcome, 'relayed');
    assert.equal(r.channel.accept(homeTap('optchat_home_deny', '1793000001.000200', QUESTION_TS)).outcome, 'relayed');
    assert.equal(r.channel.accept(homeTap('optchat_home_deny_1', '1793000001.000300', QUESTION_TS)).outcome, 'relayed');
    assert.equal(r.channel.accept(homeTap('optchat_home_approve_session', '1793000001.000400', QUESTION_TS)).outcome, 'relayed');
    assert.equal(r.channel.accept(homeTap('optchat_home_approve_session_2', '1793000001.000500', QUESTION_TS)).outcome, 'relayed');
    assert.equal(r.channel.accept(homeTap('optchat_home_deny_0', '1793000001.000600', 'not-a-ts')).outcome, 'ignored');
    assert.equal(r.channel.accept(homeTap('optchat_home_approve_session_0', '1793000001.000700', '')).outcome, 'ignored');
    assert.equal(r.channel.accept(homeTap('optchat_home_deny_0', '1793000001.000800', QUESTION_TS, { user: { id: 'U0STRANGER' } })).outcome, 'unauthorized_sender');
    assert.deepEqual(r.relay.after(0, 10).map(m => [m.channel, m.thread, m.text]), [
      ['home', QUESTION_TS, 'aprovar'],
      ['home', QUESTION_TS, 'negar'],
      ['home', QUESTION_TS, 'negar'],
      ['home', QUESTION_TS, 'aprovar sessão'],
      ['home', QUESTION_TS, 'aprovar sessão'],
    ]);
  } finally { r.close(); }
});

test('app_home_opened refreshes App Home for authorized users with a 10s cooldown and never posts an offline DM receipt', async () => {
  const f = channelFixture();
  f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
  let now = 1_793_000_000_000;
  const relay = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, now: () => now });
  const channel = new SlackChannel({ store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay, now: () => now });
  const calls: { url: string; body: Record<string, any> }[] = [];
  const poster = new SlackPoster({
    botToken: BOT_TOKEN, operator: 'U0OWNER',
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ ok: true, ts: `1793000000.00${calls.length}`, channel: 'D0OWNER' }), { status: 200 });
    }) as typeof globalThis.fetch,
  });
  relay.attach(poster);
  const openEvent = (id: string, over: Record<string, unknown> = {}) => ({
    type: 'event_callback', team_id: TEAM, api_app_id: APP, event_id: id,
    event: { type: 'app_home_opened', user: 'U0OWNER', channel: 'D0OWNER', tab: 'home', event_ts: `${Math.floor(now / 1000)}.000100`, ...over },
  });
  const refreshTap = (actionTs: string) => ({
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' },
    container: { type: 'view', view_id: 'V0HOME' }, view: { type: 'home' },
    actions: [{ action_id: 'optchat_home_refresh', value: 'optchat_home_refresh', action_ts: actionTs }],
  });
  try {
    now += 3 * 60_000;
    assert.equal(channel.accept(openEvent('EvMsgTab', { tab: 'messages' })).outcome, 'ignored');
    assert.equal(channel.accept(openEvent('EvStranger', { user: 'U0STRANGER' })).outcome, 'unauthorized_sender');
    assert.equal(channel.accept(openEvent('EvOpen1')).outcome, 'relayed');
    await relay.idle();
    assert.equal(calls.length, 0, 'passive app_home_opened never posts an offline DM receipt');

    now += 5_000;
    assert.equal(channel.accept(openEvent('EvOpen2')).outcome, 'ignored', 'throttled within 10s cooldown');
    assert.equal(channel.accept(refreshTap('1793000185.000100')).outcome, 'relayed', 'explicit Atualizar stays unthrottled');
    await relay.idle();
    assert.equal(calls.length, 1, 'explicit Atualizar while offline still sends the offline receipt');

    now += 5_000;
    assert.equal(channel.accept(openEvent('EvOpen3')).outcome, 'relayed', 'allowed again once 10s elapsed');
    await relay.idle();
    assert.equal(calls.length, 1, 'second passive open also suppresses offline receipt');

    assert.deepEqual(relay.after(0, 10).map(m => [m.channel, m.thread, m.text]), [
      ['home', null, 'atualizar'],
      ['home', null, 'atualizar'],
      ['home', null, 'atualizar'],
    ]);
  } finally { relay.close(); f.close(); }
});

test('DM and App Home approval taps carry approvalAction metadata and App Home taps retire that approval\'s buttons immediately', async () => {
  const r = fixture();
  const homeTap = (actionId: string, actionTs: string, value: string) => ({
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' },
    container: { type: 'view', view_id: 'V0HOME' }, view: { type: 'home' },
    actions: [{ action_id: actionId, value, action_ts: actionTs }],
  });
  const dmTap = (actionId: string, actionTs: string) => ({
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' }, channel: { id: 'D0OWNER' },
    container: { type: 'message', message_ts: QUESTION_TS, channel_id: 'D0OWNER' }, message: { ts: QUESTION_TS, text: '⏸ *Aprovação pendente*' },
    actions: [{ action_id: actionId, value: actionId, action_ts: actionTs }],
  });
  try {
    r.relay.after(0, 0);
    await r.poster.publishHome({
      down: [],
      items: [
        { title: 'Aprovar: git push', text: 'push origin main', approval: QUESTION_TS, sessionAllow: 'git push origin main', url: 'https://example.com/pr/1' },
        { title: 'Aprovar: deploy', approval: '1793000000.000300' },
      ],
      jarvis: '🟢 *Livre*.',
      status: 'Agora',
      details: [],
      working: false,
    });
    const beforePublish = r.calls.filter(c => c.url.endsWith('views.publish')).length;

    assert.equal(r.channel.accept(homeTap('optchat_home_approve_0', '1793000001.000100', QUESTION_TS)).outcome, 'relayed');
    await r.relay.idle();
    const publishes = r.calls.filter(c => c.url.endsWith('views.publish'));
    assert.equal(publishes.length, beforePublish + 1, 'tapping App Home approval republishes Home without that approval\'s buttons');
    const updatedBlocks = publishes.at(-1)!.body.view.blocks as Block[];
    const actionIds = updatedBlocks.filter(b => b.type === 'actions').flatMap(b => (b.elements ?? []).map(e => e.action_id));
    assert.ok(!actionIds.some(id => /^optchat_home_(?:approve|deny|approve_session)_0$/.test(id)), 'tapped approval buttons are retired');
    assert.ok(actionIds.includes('optchat_home_open_0'), 'external Abrir link stays visible on the retired item');
    assert.ok(actionIds.includes('optchat_home_approve_1') && actionIds.includes('optchat_home_deny_1'), 'other pending approvals stay interactive');

    assert.equal(r.channel.accept(homeTap('optchat_home_approve_0', '1793000001.000200', QUESTION_TS)).outcome, 'relayed');
    await r.relay.idle();
    assert.equal(r.calls.filter(c => c.url.endsWith('views.publish')).length, beforePublish + 1, 'second rapid tap does not trigger redundant Home republish');

    assert.equal(r.channel.accept(dmTap('optchat_approve', '1793000001.000300')).outcome, 'relayed');
    assert.equal(r.channel.accept(dmTap('optchat_deny', '1793000001.000400')).outcome, 'relayed');
    assert.equal(r.channel.accept(dmTap('optchat_approve_session', '1793000001.000500')).outcome, 'relayed');
    assert.equal(r.channel.accept(homeTap('optchat_home_refresh', '1793000001.000600', 'optchat_home_refresh')).outcome, 'relayed');

    assert.deepEqual(r.relay.after(0, 10).map(m => [m.channel, m.thread, m.text, m.approvalAction]), [
      ['home', QUESTION_TS, 'aprovar', 'aprovar'],
      ['home', QUESTION_TS, 'aprovar', 'aprovar'],
      ['D0OWNER', QUESTION_TS, 'aprovar', 'aprovar'],
      ['D0OWNER', QUESTION_TS, 'negar', 'negar'],
      ['D0OWNER', QUESTION_TS, 'aprovar sessão', 'aprovar sessão'],
      ['home', null, 'atualizar', undefined],
    ]);
  } finally { r.close(); }
});

function commandTap(index: number, command: string, actionTs: string, over: Record<string, unknown> = {}) {
  return {
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' }, channel: { id: 'D0OWNER' },
    container: { type: 'message', message_ts: QUESTION_TS, channel_id: 'D0OWNER' },
    message: { ts: QUESTION_TS, text: '🔐 *Claude conta 2* (`anthropic-account-2`) perdeu o login e saiu da rotação.' },
    actions: [{ action_id: `optchat_cmd_${index}`, value: command, action_ts: actionTs }], ...over,
  };
}

test('commands render as 1..5 optchat_cmd buttons in DM with the first primary', async () => {
  const r = fixture();
  try {
    await r.poster.send('🔐 Sessão expirada.', undefined, undefined, { commands: ['login anthropic-account-2', 'status'] });
    const body = r.calls[0]!.body as { text: string; blocks: Block[] };
    assert.equal(body.text, '🔐 Sessão expirada.');
    assert.deepEqual(body.blocks.map(b => b.type), ['section', 'actions']);
    assert.deepEqual(body.blocks[1]!.elements!.map(e => [e.action_id, e.text.text, e.value, e.style]), [
      ['optchat_cmd_0', 'login anthropic-account-2', 'login anthropic-account-2', 'primary'],
      ['optchat_cmd_1', 'status', 'status', undefined],
    ]);
    await r.poster.send('Só status', undefined, undefined, { commands: ['status'] });
    assert.equal((r.calls[1]!.body.blocks as Block[])[1]!.elements!.length, 1, 'single command button is allowed');
  } finally { r.close(); }
});

test('commands that fail allowlist, count, uniqueness, length, DM-only, or mix with approval/choices never reach Slack', async () => {
  const r = fixture();
  try {
    const badLists = [
      [],
      ['login a', 'login b', 'login c', 'login d', 'login e', 'status'],
      ['status', 'status'],
      ['aprovar'],
      ['negar'],
      ['parar'],
      ['modelo opus'],
      ['login'],
      ['login claude 2'],
      ['login ../etc'],
      [`login ${'a'.repeat(70)}`],
      [' status'],
    ];
    for (const commands of badLists)
      await assert.rejects(r.poster.send('Alerta', undefined, undefined, { commands }), /invalid_commands/, JSON.stringify(commands));
    await assert.rejects(r.poster.send('Alerta', undefined, 'dentai', { commands: ['status'] }), /invalid_commands/, 'non-DM channel rejected');
    await assert.rejects(r.poster.send('Alerta', undefined, undefined, { approval: true, commands: ['status'] }), /invalid_commands/, 'cannot mix with approval');
    await assert.rejects(r.poster.send('Alerta', undefined, undefined, { choices: ['Sim', 'Não'], commands: ['status'] }), /invalid_commands/, 'cannot mix with choices');
    assert.equal(r.calls.length, 0);
  } finally { r.close(); }
});

test('a long DM alert with commands keeps command buttons on the last part within the section limit', async () => {
  const r = fixture();
  try {
    await r.poster.send('alerta '.repeat(900), undefined, undefined, { commands: ['login anthropic-account-2', 'status'] });
    const withBlocks = r.calls.filter(c => c.body.blocks);
    assert.equal(withBlocks.length, 1);
    assert.equal(r.calls.at(-1)!.body.blocks, withBlocks[0]!.body.blocks);
    for (const block of withBlocks[0]!.body.blocks as Block[]) if (block.text) assert.ok(block.text.text.length <= 3000);
  } finally { r.close(); }
});

test('HTTP: send accepts DM commands and rejects invalid, non-DM, or mixed command payloads with 400 before Slack', async () => {
  const r = fixture();
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster: r.poster, channels: CHANNELS } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/send`;
  const post = (body: unknown) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ text: '🔐 Expirado', threadTs: null, commands: ['login anthropic-account-2', 'status'] })).status, 200);
    assert.deepEqual(((r.calls[0]!.body.blocks as Block[])[1]!.elements!).map(e => e.action_id), ['optchat_cmd_0', 'optchat_cmd_1']);
    const before = r.calls.length;
    for (const body of [
      { text: 'x', threadTs: null, commands: [] },
      { text: 'x', threadTs: null, commands: ['login a', 'login b', 'login c', 'login d', 'login e', 'status'] },
      { text: 'x', threadTs: null, commands: ['status', 'status'] },
      { text: 'x', threadTs: null, commands: ['aprovar'] },
      { text: 'x', threadTs: null, commands: ['parar'] },
      { text: 'x', threadTs: null, commands: ['login anthropic-account-2'], channel: 'dentai' },
      { text: 'x', threadTs: null, commands: ['status'], approval: true },
      { text: 'x', threadTs: null, commands: ['status'], choices: ['Sim', 'Não'] },
    ]) {
      assert.equal((await post(body)).status, 400, JSON.stringify(body));
    }
    assert.equal(r.calls.length, before);
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('tapping optchat_cmd_<n> in DM enqueues the raw command, retires buttons, deduplicates repeat taps, and blocks unsafe taps before SlackRelay', async () => {
  const r = fixture();
  try {
    r.relay.after(0, 0);
    assert.equal(r.channel.accept(commandTap(0, 'login anthropic-account-2', '1793000001.000300')).outcome, 'relayed');
    assert.equal(r.channel.accept(commandTap(0, 'login anthropic-account-2', '1793000001.000300')).outcome, 'duplicate', 'redelivered tap stays one');
    assert.equal(r.channel.accept(commandTap(1, 'status', '1793000002.000400')).outcome, 'duplicate', 'second button on the same command post is deduplicated');
    assert.equal(r.channel.accept(commandTap(0, 'login anthropic-account-2', '1793000003.000500', { user: { id: 'U0STRANGER' }, container: { type: 'message', message_ts: '1793000000.000901', channel_id: 'D0OWNER' } })).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(commandTap(0, 'login anthropic-account-2', '1793000004.000600', { team: { id: 'T0OTHER' }, container: { type: 'message', message_ts: '1793000000.000902', channel_id: 'D0OWNER' } })).outcome, 'foreign_workspace');
    assert.equal(r.channel.accept(commandTap(0, 'login anthropic-account-2', '1793000005.000700', { channel: { id: 'C0DENTAI' }, container: { type: 'message', message_ts: '1793000000.000903', channel_id: 'C0DENTAI' } })).outcome, 'ignored', 'project channel taps are rejected');
    assert.equal(r.channel.accept(commandTap(0, 'aprovar', '1793000006.000800', { container: { type: 'message', message_ts: '1793000000.000904', channel_id: 'D0OWNER' } })).outcome, 'ignored', 'disallowed approval command rejected');
    assert.equal(r.channel.accept(commandTap(0, 'parar', '1793000007.000900', { container: { type: 'message', message_ts: '1793000000.000905', channel_id: 'D0OWNER' } })).outcome, 'ignored', 'disallowed stop command rejected');
    assert.equal(r.channel.accept(commandTap(1, 'status', '1793000008.001000', { container: { type: 'message', message_ts: '1793000000.000906', channel_id: 'D0OWNER' } })).outcome, 'relayed');

    const messages = r.relay.after(0, 10);
    assert.deepEqual(messages.map(m => [m.sender, m.channel, m.thread, m.text]), [
      ['U0OWNER', 'D0OWNER', null, 'login anthropic-account-2'],
      ['U0OWNER', 'D0OWNER', null, 'status'],
    ]);
    await r.relay.idle();
    const updates = r.calls.filter(c => c.url === 'https://slack.com/api/chat.update');
    assert.equal(updates.length, 2);
    assert.deepEqual([updates[0]!.body.channel, updates[0]!.body.ts, updates[0]!.body.blocks], ['D0OWNER', QUESTION_TS, []]);
    assert.match(String(updates[0]!.body.text), /→ Executado: \*login anthropic-account-2\*/);
  } finally { r.close(); }
});
