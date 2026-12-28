import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SlackChannel } from '../src/channels/slack.ts';
import { HANDOFF_CHANNEL, SlackPoster, SlackRelay, type RelayMessage } from '../src/channels/slack-relay.ts';
import type { SlackBots } from '../src/channels/slack-bots.ts';
import { createAssistantServer } from '../src/http/server.ts';
import { channelFixture, PROFILE, slackEnvelope } from './channel-support.ts';

const bots = { atlas: { channels: ['CATLAS'], name: 'Atlas', icon: ':compass:' }, beryl: { channels: ['CBERYL'], name: 'Beryl', icon: 'https://example.test/beryl.png' } };
const token = 'fake-assistant-token';
const team = 'T0TEST', appId = 'A0TEST', operator = 'U0OWNER';
const entry = (channel: string, ts: string, text: string, delivery = ts) => ({ delivery, sender: operator, channel, ts, text });

test('Slack intake, handoff and replies follow bot ownership; unfederated requests stay in main', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  f.ledger.authorize('slack', team, operator, 'operador', f.authority);
  const databasePath = join(f.dir, 'relay.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => relay.close());
  const posts: Record<string, unknown>[] = [];
  const fetchSlack: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body)); posts.push(body);
    return Response.json({ ok: true, ts: '1793000000.1', channel: body.channel });
  };
  const launches: string[] = [];
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator, fetch: fetchSlack }, launch: id => { launches.push(id); } });
  t.after(() => fleet.close());
  const channel = new SlackChannel({ store: f.store, ledger: f.ledger, profileId: PROFILE, team, appId, relay, relayChannels: new Set(['COTHER']), bots: fleet });
  const inbox = (relay: SlackRelay) => relay.after(0, 20).map(m => m.text);
  const deliver = (id: number, channelId: string, text: string, user = operator) => channel.accept(slackEnvelope(`event-${id}`, text, { channel: channelId, user, ts: `1793000000.${id}` }));
  assert.equal(deliver(1, 'CATLAS', 'atlas message').outcome, 'relayed');
  assert.equal(deliver(1, 'CATLAS', 'atlas message').outcome, 'duplicate');
  assert.equal(deliver(2, 'CBERYL', 'beryl message').outcome, 'relayed');
  assert.equal(deliver(3, 'D0OWNER', 'dm message').outcome, 'relayed');
  assert.equal(deliver(4, 'COTHER', 'unmapped message').outcome, 'relayed');
  deliver(5, 'CATLAS', 'unknown sender', 'U0STRANGER');
  assert.deepEqual(launches, ['atlas', 'beryl']);
  assert.deepEqual(inbox(relay), ['dm message', 'unmapped message']);
  const atlas = fleet.byId.get('atlas')!, beryl = fleet.byId.get('beryl')!;
  assert.deepEqual(inbox(atlas.relay), ['atlas message']);
  assert.deepEqual(inbox(beryl.relay), ['beryl message']);

  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay, poster: new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: fetchSlack, channels: { COTHER: 'COTHER' } }), bots: fleet } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack`;
  const req = (bearer: string, path: string, bot?: string, body?: unknown) => fetch(endpoint + path, {
    method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${bearer}`, ...(bot ? { 'X-OptChat-Bot': bot } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.equal((await req(atlas.token, '/inbox', 'beryl')).status, 401);
  assert.equal((await req(atlas.token, '/inbox')).status, 401);
  const read = await (await req(atlas.token, '/inbox', 'atlas')).json();
  assert.deepEqual(read.messages.map((m: { text: string }) => m.text), ['atlas message']);
  const response = (bearer: string, bot: string | undefined, channelId: string) => req(bearer, '/send', bot, { text: 'reply', channel: channelId, threadTs: '1793000000.1' });
  assert.equal((await response(atlas.token, 'atlas', 'CBERYL')).status, 400);
  assert.equal((await req(atlas.token, '/send', 'atlas', { text: 'DM escape', threadTs: null })).status, 400);
  assert.equal((await response(atlas.token, 'atlas', 'CATLAS')).status, 200);
  assert.equal((await response(beryl.token, 'beryl', 'CBERYL')).status, 200);
  assert.equal((await response(token, undefined, 'COTHER')).status, 200);
  assert.deepEqual(posts.map(({ channel, username, icon_emoji, icon_url }) => [channel, username, icon_emoji, icon_url]), [
    ['CATLAS', 'Atlas', ':compass:', undefined], ['CBERYL', 'Beryl', undefined, 'https://example.test/beryl.png'], ['COTHER', undefined, undefined, undefined],
  ]);
  assert.equal((await req(atlas.token, '/handoff', 'atlas', { to: 'beryl', summary: 'Please check the outline.' })).status, 200);
  assert.match(inbox(beryl.relay)[1]!, /Please check the outline\./);
  assert.doesNotMatch(inbox(beryl.relay)[1]!, /atlas message/);
  assert.equal((await req(atlas.token, '/handoff', 'atlas', { to: 'beryl', summary: 'a'.repeat(9000) })).status, 400);
});

test('an unowned, unconfigured Slack channel keeps the legacy intake with bots enabled', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  f.ledger.authorize('slack', team, operator, 'operador', f.authority);
  const databasePath = join(f.dir, 'relay.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => relay.close());
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => assert.fail('unowned channel must not start a bot') });
  t.after(() => fleet.close());
  const options = { store: f.store, ledger: f.ledger, profileId: PROFILE, team, appId, relay };
  const legacy = new SlackChannel(options);
  const enabled = new SlackChannel({ ...options, bots: fleet });
  for (const unowned of ['CUNKNOWN', 'GUNKNOWN']) {
    const event = slackEnvelope(unowned, `legacy task ${unowned}`, { channel: unowned, user: operator });
    const expected = legacy.accept(event);
    assert.equal(expected.outcome, 'task_created');
    const actual = enabled.accept(slackEnvelope(`${unowned}-new`, `unowned task ${unowned}`, { channel: unowned, user: operator }));
    assert.equal(actual.outcome, expected.outcome);
    assert.equal(f.store.get(actual.taskId!)?.title, `unowned task ${unowned}`);
  }
  assert.deepEqual(relay.after(0, 20), []);
});

test('fleet startup launches only bots with inbox messages beyond their durable cursor', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const launches: string[] = [];
  const profileDirectory = (id: string) => join(f.dir, id);
  const options = {
    bots: { ...bots, idle: { channels: ['CIDLE'] }, fresh: { channels: ['CFRESH'] } },
    databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, token, profileDirectory,
    poster: { botToken: 'xoxb-fake', operator }, launch: (id: string) => { launches.push(id); },
  };
  const message = (channel: string, text: string) => entry(channel, '1793000000.10', text, text);
  const first = createSlackBots(options);
  let berylSeq = 0;
  try {
    assert.deepEqual(launches, []);
    for (const item of [message('CATLAS', 'already read'), message('CBERYL', 'beryl read'), message('CBERYL', 'beryl waiting'), message('CFRESH', 'first unread')]) {
      assert.equal(first.enqueue(item), 'relayed');
    }
    for (const id of ['atlas', 'beryl']) {
      const dir = profileDirectory(id);
      mkdirSync(dir);
      const seq = first.byId.get(id)!.relay.after(0, 1)[0]!.seq;
      if (id === 'beryl') berylSeq = seq;
      writeFileSync(join(dir, 'slack-cursor.json'), JSON.stringify({ seq }));
    }
  } finally { first.close(); }

  launches.length = 0;
  const restarted = createSlackBots(options); t.after(() => restarted.close());
  assert.deepEqual(launches, ['beryl', 'fresh']);
  assert.equal(restarted.enqueue(message('CBERYL', 'beryl waiting')), 'duplicate');
  assert.deepEqual(launches, ['beryl', 'fresh']);
  assert.deepEqual(restarted.byId.get('beryl')!.relay.after(berylSeq, 20).map(row => row.text), ['beryl waiting']);
  assert.deepEqual(restarted.byId.get('fresh')!.relay.after(0, 20).map(row => row.text), ['first unread']);
});

test('startup moves only pending channel messages to the current bot before checking who to launch', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const launches: string[] = [];
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id),
    poster: { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') }, launch: (id: string) => { launches.push(id); } };
  const first = createSlackBots({ ...options, bots: { ...bots, atlas: { channels: ['CATLAS', 'CUNOWNED'] }, retired: { channels: ['CRETIR'] } } });
  const checkpoint = (id: string, seq: number) => {
    mkdirSync(options.profileDirectory(id), { recursive: true });
    writeFileSync(join(options.profileDirectory(id), 'slack-cursor.json'), JSON.stringify({ seq }));
  };
  const pending = { ...entry('CATLAS', '1.2', 'pending with metadata'), thread: '1.1', operatorText: 'original',
    files: [{ id: 'F1', name: 'notes.txt', mimetype: 'text/plain', url: 'https://files.slack.com/fake' }] };
  let after = 0;
  try {
    first.enqueue(entry('CATLAS', '1.1', 'already read'));
    checkpoint('atlas', first.byId.get('atlas')!.relay.after(0, 1)[0]!.seq);
    first.enqueue(pending);
    first.enqueue(entry('CRETIR', '1.3', 'pending from removed profile'));
    first.enqueue(entry('CBERYL', '1.4', 'new owner has already read this'));
    first.enqueue(entry('CUNOWNED', '1.5', 'channel removed without a new owner'));
    after = first.byId.get('beryl')!.relay.after(0, 1)[0]!.seq;
    checkpoint('beryl', after);
  } finally { first.close(); }

  launches.length = 0;
  const config = { ...options, bots: { atlas: { channels: ['CNEWATLAS'] }, beryl: { channels: ['CBERYL', 'CATLAS', 'CRETIR'] } } };
  const restarted = createSlackBots(config);
  try {
    assert.deepEqual(launches, ['beryl']);
    const read = restarted.byId.get('beryl')!.relay.after(after, 20);
    assert.deepEqual(read.map(({ text }) => text), [pending.text, 'pending from removed profile']);
    assert.deepEqual(read[0]!.files, pending.files);
    assert.equal(read[0]!.thread, pending.thread);
    assert.deepEqual(read[0]!.operatorText, { text: pending.operatorText, ts: pending.ts });
    assert.equal(restarted.enqueue(pending), 'duplicate');
    const atlas = restarted.byId.get('atlas')!.relay;
    assert.deepEqual(atlas.after(0, 20).map(m => m.text), ['already read']);
    assert.deepEqual(atlas.after(0, 20, restarted.inboxScope('atlas')), []);
    const main = new SlackRelay({ databasePath, profileId: PROFILE });
    try { assert.deepEqual(main.after(0, 20, restarted.inboxScope()).map(m => m.text), ['channel removed without a new owner']); } finally { main.close(); }
    checkpoint('beryl', read.at(-1)!.seq);
  } finally { restarted.close(); }

  launches.length = 0;
  const again = createSlackBots(config); t.after(() => again.close());
  assert.deepEqual(launches, [], 'reconciliation must not replay consumed rows on another restart');
});

test('a channel that leaves its bot without a new owner keeps its pending message through a later reassignment', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const launches: string[] = [];
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id),
    poster: { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') }, launch: (id: string) => { launches.push(id); } };
  const checkpoint = (id: string, seq: number) => {
    mkdirSync(options.profileDirectory(id), { recursive: true });
    writeFileSync(join(options.profileDirectory(id), 'slack-cursor.json'), JSON.stringify({ seq }));
  };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CATLAS', 'CMOVE'] } } });
  try {
    first.enqueue(entry('CMOVE', '2.1', 'pending while the channel moves'));
    first.enqueue(entry('CATLAS', '2.2', 'atlas keeps reading'));
  } finally { first.close(); }

  const unowned = createSlackBots({ ...options, bots: { atlas: { channels: ['CATLAS'] } } });
  try {
    const read = unowned.byId.get('atlas')!.relay.after(0, 20, unowned.inboxScope('atlas'));
    assert.deepEqual(read.map(m => m.text), ['atlas keeps reading']);
    checkpoint('atlas', read.at(-1)!.seq);
  } finally { unowned.close(); }

  launches.length = 0;
  const reassigned = createSlackBots({ ...options, bots: { atlas: { channels: ['COTHER'] }, beryl: { channels: ['CMOVE', 'CATLAS'] } } });
  t.after(() => reassigned.close());
  assert.deepEqual(launches, ['beryl']);
  const beryl = reassigned.byId.get('beryl')!.relay;
  assert.deepEqual(beryl.after(0, 20, reassigned.inboxScope('beryl')).map(m => m.text), ['pending while the channel moves']);
  assert.equal(reassigned.enqueue(entry('CATLAS', '2.2', 'atlas keeps reading')), 'duplicate', 'an event the old bot consumed must not reach the new owner again');
  assert.deepEqual(beryl.after(0, 20).map(m => m.text), ['pending while the channel moves']);
});

test('the Slack inbox API filters stale channels before pagination and still delivers bot handoffs', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => relay.close());
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id),
    poster: { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') }, launch: () => {} });
  t.after(() => fleet.close());
  const atlas = fleet.byId.get('atlas')!;
  atlas.relay.enqueue(entry('CBERYL', '1.1', 'other bot channel'));
  atlas.relay.enqueue(entry('CUNOWNED', '1.2', 'removed channel'));
  relay.enqueue(entry('CATLAS', '1.3', 'bot channel, old coordinator row'));
  relay.enqueue(entry('D0OWNER', '1.4', 'operator DM'));
  atlas.relay.enqueue(entry('CATLAS', '1.5', 'still owned'));
  assert.equal(fleet.handoff('beryl', 'atlas', 'handoff to Atlas'), true);
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay, bots: fleet } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const read = async (after: number, bot?: string): Promise<RelayMessage[]> => {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/inbox?after=${after}&limit=1&wait=5`;
    const response = await fetch(url, { headers: bot ? { Authorization: `Bearer ${atlas.token}`, 'X-OptChat-Bot': bot } : { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    return (await response.json()).messages;
  };
  const [owned] = await read(0, 'atlas');
  assert.equal(owned?.text, 'still owned');
  const [handoff] = await read(owned!.seq, 'atlas');
  assert.equal(handoff?.channel, HANDOFF_CHANNEL);
  assert.match(handoff!.text, /handoff to Atlas/);
  assert.deepEqual(await read(handoff!.seq, 'atlas'), []);
  assert.deepEqual((await read(0)).map(m => m.text), ['operator DM']);
});

test('a crashed bot retries unread messages with backoff, but not consumed messages or during shutdown', async t => {
  const { createSlackBots, startBotProcesses } = await import('../src/channels/slack-bots.ts');
  const { ChildProcess } = await import('node:child_process');
  const { PassThrough } = await import('node:stream');
  const f = channelFixture(); t.after(() => f.close());
  const children: InstanceType<typeof ChildProcess>[] = [];
  const processes = startBotProcesses(f.dir, { endpoint: 'http://127.0.0.1:1', token }, () => {}, () => {
    const child = new ChildProcess();
    child.stdin = new PassThrough();
    children.push(child);
    return child as never;
  });
  const fleet = createSlackBots({ bots, databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, token,
    profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: processes.launch });
  t.after(() => { processes.stop(); fleet.close(); });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const deliver = (id: string) => fleet.enqueue({ delivery: id, sender: operator, channel: 'CATLAS', ts: id, text: id });

  assert.equal(deliver('1.1'), 'relayed');
  assert.equal(children.length, 1);
  children[0]!.emit('close', 1);
  t.mock.timers.tick(999);
  assert.equal(children.length, 1);
  t.mock.timers.tick(1);
  assert.equal(children.length, 2, 'the unread row should relaunch the bot without new delivery');

  children[1]!.emit('close', 1);
  assert.equal(deliver('1.2'), 'relayed');
  t.mock.timers.tick(1999);
  assert.equal(children.length, 2, 'new delivery must not bypass backoff');
  t.mock.timers.tick(1);
  assert.equal(children.length, 3);

  const last = fleet.byId.get('atlas')!.relay.after(0, 20).at(-1)!;
  mkdirSync(join(f.dir, 'atlas'));
  writeFileSync(join(f.dir, 'atlas', 'slack-cursor.json'), JSON.stringify({ seq: last.seq }));
  children[2]!.emit('close', 0);
  t.mock.timers.tick(30_000);
  assert.equal(children.length, 3, 'a consumed inbox must not relaunch');

  assert.equal(deliver('1.3'), 'relayed');
  assert.equal(fleet.enqueue({ delivery: 'beryl-pending', sender: operator, channel: 'CBERYL', ts: '1.4', text: 'pending' }), 'relayed');
  children[3]!.emit('close', 1);
  processes.stop();
  children[4]!.emit('close', 0);
  assert.equal(deliver('1.5'), 'relayed');
  t.mock.timers.tick(30_000);
  assert.equal(children.length, 5, 'shutdown cancels scheduled retries and ignores exits and new launch demands');
});

test('removing the last bot hands its pending channel messages and handoffs back to the coordinator', async t => {
  const { createSlackBots, startSlackFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const home = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = f.dir;
  t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
  const databasePath = join(f.dir, 'relay.sqlite');
  const poster = { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') };
  const profileDirectory = (id: string) => join(f.dir, 'profiles', id);
  const fleet = createSlackBots({ bots: { atlas: { channels: ['CATLAS'] } }, databasePath, profileId: PROFILE, token, poster, profileDirectory, launch: () => {} });
  try {
    fleet.enqueue(entry('CATLAS', '3.1', 'pending when the bot is removed'));
    assert.equal(fleet.handoff(undefined, 'atlas', 'handoff accepted before the removal'), true);
  } finally { fleet.close(); }
  mkdirSync(profileDirectory(PROFILE), { recursive: true });
  writeFileSync(join(profileDirectory(PROFILE), 'config.json'), JSON.stringify({ bots: {} }));

  assert.equal(startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster, warn: () => {} }), undefined);
  const main = new SlackRelay({ databasePath, profileId: PROFILE });
  t.after(() => main.close());
  const moved = main.after(0, 20);
  assert.deepEqual(moved.map(m => m.channel), ['CATLAS', HANDOFF_CHANNEL]);
  assert.equal(moved[0]!.text, 'pending when the bot is removed');
  assert.match(moved[1]!.text, /handoff accepted before the removal/);
  const sent: Record<string, unknown>[] = [];
  const coordinatorPoster = new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: async (_, init) => { const body = JSON.parse(String(init?.body)); sent.push(body); return Response.json({ ok: true, ts: '1793000000.1', channel: body.channel }); } });
  assert.equal(coordinatorPoster.canSend('CATLAS'), false);
  const held = main.heldChannels();
  coordinatorPoster.adopt(held);
  assert.deepEqual(held, ['CATLAS']);
  assert.deepEqual(main.heldChannels(), ['CATLAS'], 'an inherited channel stays adopted after its queue is consumed, so a button tap after a restart still lands');
  const adoptedChannel = new SlackChannel({ store: f.store, ledger: f.ledger, profileId: PROFILE, team, appId, relay: main, heldChannels: new Set(held) });
  f.ledger.authorize('slack', team, operator, 'operador', f.authority);
  const tap = (channel: string) => adoptedChannel.accept({ type: 'block_actions', team: { id: team }, api_app_id: appId, user: { id: operator }, channel: { id: channel }, container: { type: 'message', message_ts: '4.1', channel_id: channel }, message: { ts: '4.1', text: 'Qual caminho?' }, actions: [{ action_id: 'optchat_choice_0', value: 'Caminho A', action_ts: `5.${channel.length}` }] }).outcome;
  assert.equal(tap('CATLAS'), 'relayed', 'a tap under a coordinator question in an adopted channel is answered');
  assert.equal(tap('CUNKNOWN'), 'ignored', 'a tap in a channel nobody holds stays ignored');
  assert.notEqual(adoptedChannel.accept(slackEnvelope('event-adopted', 'new message', { channel: 'CATLAS', user: operator, ts: '1793000000.77' })).outcome, 'relayed', 'a new message in an inherited channel is not admitted as coordinator chat');
  assert.equal(coordinatorPoster.canSend('CATLAS'), true, 'the coordinator can answer the channel it inherited');
  assert.equal(coordinatorPoster.canSend(HANDOFF_CHANNEL), false);
  assert.deepEqual(main.heldChannels(new Set(['CATLAS'])), [], 'a channel a bot owns is never adopted by the coordinator');
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay: main, poster: coordinatorPoster } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const inbox = await (await fetch(`${endpoint}/inbox?after=0`, { headers })).json() as { messages: { channel: string; channelName: string | null }[] };
  const inherited = inbox.messages.find(m => m.channel === 'CATLAS')!;
  assert.equal(inherited.channelName, 'CATLAS', 'the inherited channel is named so a reply can target it');
  const reply = await fetch(`${endpoint}/send`, { method: 'POST', headers, body: JSON.stringify({ text: 'reply', channel: inherited.channelName, threadTs: null }) });
  assert.equal(reply.status, 200);
  assert.equal(sent.at(-1)?.channel, 'CATLAS');
});

test('only channels inherited from a bot are adopted; a plain channel with an old queued message is not', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id),
    poster: { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') }, launch: () => {} };
  const main = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => main.close());
  main.enqueue(entry('CPLAIN', '5.1', 'queued in a plain coordinator channel'));
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CATLAS'] } } });
  try { first.enqueue(entry('CATLAS', '5.2', 'atlas message')); } finally { first.close(); }
  const second = createSlackBots({ ...options, bots: { beryl: { channels: ['CBERYL'] } } });
  t.after(() => second.close());
  assert.deepEqual(main.heldChannels(), ['CATLAS']);
});

test('a channel assigned to a bot is adopted on removal even with an empty queue, and adoption never replaces a configured alias', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id),
    poster: { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') }, launch: () => {} };
  const main = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => main.close());
  createSlackBots({ ...options, bots: { atlas: { channels: ['CATLAS'] } } }).close();
  createSlackBots({ ...options, bots: { beryl: { channels: ['CBERYL'] } } }).close();
  assert.deepEqual(main.heldChannels(), ['CATLAS']);
  const poster = new SlackPoster({ botToken: 'xoxb-fake', operator, channels: { CATLAS: 'COTHER' }, fetch: async () => assert.fail('unexpected Slack request') });
  poster.adopt(main.heldChannels());
  assert.equal(poster.nameOf('COTHER'), 'CATLAS', 'the configured alias keeps its destination');
  assert.equal(poster.nameOf('CATLAS'), 'adopted:CATLAS', 'the inherited channel gets a key of its own');
  assert.equal(poster.canSend('adopted:CATLAS'), true);
});

test('a configured alias equal to another channel id never hides that channel, for bots and for adoption', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const base = { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') };
  const fleet = createSlackBots({
    bots: { atlas: { channels: ['CA', 'CB'] } }, databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, token,
    profileDirectory: id => join(f.dir, id), poster: { ...base, channels: { CB: 'CA' } }, launch: () => {},
  });
  t.after(() => fleet.close());
  const botPoster = fleet.byId.get('atlas')!.poster;
  assert.equal(botPoster.nameOf('CA'), 'CB');
  assert.notEqual(botPoster.nameOf('CB'), null, 'the second channel keeps a route of its own');
  assert.equal(botPoster.canSend(botPoster.nameOf('CB')!), true);
  const coordinator = new SlackPoster({ ...base, channels: { C1: 'CZ', 'adopted:C1': 'CW' } });
  coordinator.adopt(['C1']);
  assert.equal(coordinator.nameOf('CZ'), 'C1');
  assert.equal(coordinator.nameOf('CW'), 'adopted:C1');
  assert.equal(coordinator.nameOf('C1'), 'adopted:C1:1');
});

for (const [label, content] of [['malformed JSON', '{ "bots": '], ['valid JSON with an invalid bots shape', '{ "bots": [1] }']] as const) {
  test(`${label} in the bots config keeps the service up, warns and leaves the relay database alone`, async t => {
    const { startSlackFleet } = await import('../src/channels/slack-bots.ts');
    const f = channelFixture(); t.after(() => f.close());
    const home = process.env.OPTCHAT_HOME;
    process.env.OPTCHAT_HOME = f.dir;
    t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
    const databasePath = join(f.dir, 'empty-relay.sqlite');
    mkdirSync(join(f.dir, 'profiles', PROFILE), { recursive: true });
    writeFileSync(join(f.dir, 'profiles', PROFILE, 'config.json'), content);
    const warnings: string[] = [];
    const poster = { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') };
    assert.equal(startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster, warn: text => warnings.push(text) })?.invalid, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /invalid bots config.*bots stay off.*already queued for bots wait/);
    assert.doesNotMatch(warnings[0]!, /coordinator/, 'the warning makes no routing claim that depends on settings.channels');
    assert.equal(existsSync(databasePath), false, 'a broken config does not touch the relay database');
  });
}

test('an unusable bots config holds the channels a bot owned for the coordinator and moves no message', async t => {
  const { startSlackFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const home = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = f.dir;
  t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
  const databasePath = join(f.dir, 'owned-relay.sqlite');
  const seed = new DatabaseSync(databasePath);
  seed.exec("CREATE TABLE slack_assigned (channel TEXT PRIMARY KEY); INSERT INTO slack_assigned VALUES ('C0BOTONE12')");
  seed.close();
  mkdirSync(join(f.dir, 'profiles', PROFILE), { recursive: true });
  writeFileSync(join(f.dir, 'profiles', PROFILE, 'config.json'), '{ "bots": ');
  const poster = { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') };
  assert.equal(startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster, warn: () => {} })?.invalid, true, 'an invalid bots config is flagged, unlike an empty one');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE });
  t.after(() => relay.close());
  assert.deepEqual(relay.heldChannels(undefined, true), ['C0BOTONE12']);
});

test('a channel assigned to a bot is held without any write, so a start that cannot write the database still holds it', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'assigned-only.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE });
  t.after(() => relay.close());
  const seed = new DatabaseSync(databasePath);
  seed.exec("CREATE TABLE slack_assigned (channel TEXT PRIMARY KEY); INSERT INTO slack_assigned VALUES ('C0BOTONE12'), ('C0BOTTWO34')");
  seed.close();
  assert.deepEqual(relay.heldChannels(undefined, true), ['C0BOTONE12', 'C0BOTTWO34']);
  assert.deepEqual(relay.heldChannels(new Set(['C0BOTONE12']), true), ['C0BOTTWO34'], 'a channel a bot still owns is never held');
  assert.deepEqual(relay.heldChannels(), [], 'with a usable config only channels a bot lost are held: an assigned channel is not held by itself');
});

test('an unusable bots config still starts when the relay database cannot be read', async t => {
  const { startSlackFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const home = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = f.dir;
  t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
  const databasePath = join(f.dir, 'broken-relay.sqlite');
  mkdirSync(databasePath);
  mkdirSync(join(f.dir, 'profiles', PROFILE), { recursive: true });
  writeFileSync(join(f.dir, 'profiles', PROFILE, 'config.json'), '{ "bots": ');
  const warnings: string[] = [];
  const poster = { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') };
  assert.equal(startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster, warn: message => warnings.push(message) })?.invalid, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /invalid bots config/);
  assert.doesNotMatch(warnings[0]!, /unable to open/i, 'a swallowed database error would surface in this warning');
  assert.deepEqual(readdirSync(databasePath), [], 'the start never opened the database: a directory at its path cannot be opened as one');
});

test('an unreadable relay database fails in the SlackRelay constructor, before any held-channel read', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'unreadable-relay.sqlite');
  mkdirSync(databasePath);
  assert.throws(() => new SlackRelay({ databasePath, profileId: PROFILE }), /unable to open/i);
});

test('reconciling an empty database with no cursor files neither fails nor creates relay rows', async t => {
  const { startSlackFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const home = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = f.dir;
  t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
  const databasePath = join(f.dir, 'fresh-relay.sqlite');
  const poster = { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') };
  assert.equal(startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster, warn: () => {} }), undefined);
});

test('an invalid bots config holds every assigned channel and warns once; a usable one warns nothing', async t => {
  const { heldByFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'held-wiring.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE });
  t.after(() => relay.close());
  const seed = new DatabaseSync(databasePath);
  seed.exec("CREATE TABLE IF NOT EXISTS slack_assigned (channel TEXT PRIMARY KEY); INSERT OR IGNORE INTO slack_assigned VALUES ('C0BOTONE12')");
  seed.close();
  const warnings: string[] = [];
  assert.deepEqual(heldByFleet(relay, { invalid: true }, text => warnings.push(text)), ['C0BOTONE12']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /config invalid.*C0BOTONE12/);
  warnings.length = 0;
  assert.deepEqual(heldByFleet(relay, undefined, text => warnings.push(text)), []);
  assert.deepEqual(warnings, []);
});

test('a usable bots config holds only the adopted channels no bot owns, and never warns', async t => {
  const { heldByFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'held-owned.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE });
  t.after(() => relay.close());
  const seed = new DatabaseSync(databasePath);
  seed.exec("CREATE TABLE IF NOT EXISTS slack_adopted (channel TEXT PRIMARY KEY); INSERT OR IGNORE INTO slack_adopted VALUES ('C0BOTONE12'), ('C0BOTLOST1')");
  seed.close();
  const warnings: string[] = [];
  const fleet = { bots: { owners: new Map([['C0BOTONE12', 'bot-one']]) } as unknown as SlackBots };
  assert.deepEqual(heldByFleet(relay, fleet, text => warnings.push(text)), ['C0BOTLOST1']);
  assert.deepEqual(warnings, []);
});

test('a failed hand-back with no bots configured warns and keeps the service starting', async t => {
  const { startSlackFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const home = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = f.dir;
  t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
  const databasePath = join(f.dir, 'relay.sqlite');
  const seed = new DatabaseSync(databasePath);
  seed.exec("CREATE VIEW slack_assigned AS SELECT 'C0GONE' AS channel");
  seed.close();
  const warnings: string[] = [];
  const poster = { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') };
  const fleet = startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster, warn: text => warnings.push(text) });
  assert.equal(fleet?.invalid, true, 'the failure is a signal the caller can see, so heldByFleet keeps the removed bots channels held');
  assert.equal(fleet?.bots, undefined);
  fleet?.stop();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /could not move back to the coordinator \(.+\)\. They stay queued and the next start tries again/);
  assert.match(warnings[0]!, /slack_assigned/, 'the original database error is in the warning');
});

test('with no bots configured, the hand-back reports its migration notice through the service warning', async t => {
  const { startSlackFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const home = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = f.dir;
  t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
  const databasePath = join(f.dir, 'relay.sqlite');
  const old = new DatabaseSync(databasePath);
  old.exec(OLDER_TABLE.replace('%s', ''));
  const insert = old.prepare("INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev1', 'U', 'C0ONE', '1.1', 'row', 'x')");
  insert.run(); insert.run();
  old.close();
  const warnings: string[] = [];
  const poster = { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') };
  assert.equal(startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster, warn: text => warnings.push(text) }), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /dropped 1 duplicate/);
});

test('a valid bots config whose bots cannot start warns, holds the channels and keeps the service starting', async t => {
  const { startSlackFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const home = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = f.dir;
  t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
  const databasePath = join(f.dir, 'relay.sqlite');
  const seed = new DatabaseSync(databasePath);
  seed.exec("CREATE VIEW slack_assigned AS SELECT 'C0GONE' AS channel");
  seed.close();
  mkdirSync(join(f.dir, 'profiles', PROFILE), { recursive: true });
  writeFileSync(join(f.dir, 'profiles', PROFILE, 'config.json'), JSON.stringify({ bots: { atlas: { channels: ['CATLAS'], name: 'Atlas', icon: ':compass:' } } }));
  const warnings: string[] = [];
  const poster = { botToken: 'xoxb-fake', operator, fetch: async () => assert.fail('unexpected Slack request') };
  const fleet = startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster, warn: text => warnings.push(text) });
  assert.equal(fleet?.invalid, true, 'a start failure is flagged so every assigned channel is held');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /the bots could not start \(.+\).*channels are held out of task intake/);
  assert.match(warnings[0]!, /slack_assigned/, 'the original database error is in the warning');
});

test('the same delivery id in two channels is two messages, and a redelivery in the same channel is a duplicate in its profile', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const a = new SlackRelay({ databasePath, profileId: PROFILE });
  const b = new SlackRelay({ databasePath, profileId: 'atlas' });
  t.after(() => { a.close(); b.close(); });
  const message = (channel: string) => ({ delivery: 'EvShared', sender: 'U0OWNER', channel, ts: '1.1', text: 'hello' });
  assert.equal(a.enqueue(message('C0ONE')), 'relayed');
  assert.equal(b.enqueue(message('C0TWO')), 'relayed', 'the same id in another channel is not dropped');
  assert.equal(b.enqueue(message('C0ONE')), 'relayed', 'the same id in the same channel for another profile is another message');
  assert.equal(a.enqueue(message('C0ONE')), 'duplicate', 'the same id in the same channel for the same profile is a redelivery');
  assert.equal(a.enqueue(message('C0TWO')), 'relayed');
  assert.equal(b.enqueue(message('C0TWO')), 'duplicate');
});

test('the same delivery id in two channels of one profile is two rows, and its lookup is indexed', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE });
  t.after(() => relay.close());
  const message = (channel: string) => ({ delivery: 'EvShared', sender: 'U0OWNER', channel, ts: '1.1', text: channel });
  assert.equal(relay.enqueue(message('C0ONE')), 'relayed');
  assert.equal(relay.enqueue(message('C0TWO')), 'relayed', 'the second channel is not dropped by the table key');
  assert.equal(relay.enqueue(message('C0TWO')), 'duplicate');
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT channel FROM slack_relay ORDER BY seq').all().map(r => r.channel), ['C0ONE', 'C0TWO']);
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM slack_relay WHERE delivery = ? AND channel = ?').all('EvShared', 'C0ONE').map(r => String(r.detail)).join(' ');
  assert.match(plan, /USING (COVERING )?INDEX/, 'the duplicate check is not a table scan');
});

test('a database keyed on (profile, delivery) is rebuilt with every row, its sequence numbers and its counter', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const old = new DatabaseSync(databasePath);
  old.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, UNIQUE(profile, delivery));
    CREATE INDEX slack_relay_delivery ON slack_relay(delivery)`);
  const insert = old.prepare('INSERT INTO slack_relay (profile, delivery, sender, channel, ts, thread, text, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run(PROFILE, 'Ev1', 'U0OWNER', 'C0ONE', '1.1', null, 'one', '2026-01-01T00:00:00Z');
  insert.run('atlas', 'Ev2', 'U0OWNER', 'C0TWO', '2.2', '1.1', 'two', '2026-01-01T00:00:01Z');
  insert.run(PROFILE, 'Ev3', 'U0OWNER', 'C0ONE', '3.3', null, 'gone', '2026-01-01T00:00:02Z');
  old.exec('DELETE FROM slack_relay WHERE delivery = \'Ev3\'');
  old.close();
  const relay = new SlackRelay({ databasePath, profileId: PROFILE });
  t.after(() => relay.close());
  assert.equal(relay.enqueue({ delivery: 'Ev1', sender: 'U0OWNER', channel: 'C0TWO', ts: '4.4', text: 'same id, other channel' }), 'relayed');
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT seq, profile, delivery, channel, thread, text FROM slack_relay ORDER BY seq').all().map(r => ({ ...r })), [
    { seq: 1, profile: PROFILE, delivery: 'Ev1', channel: 'C0ONE', thread: null, text: 'one' },
    { seq: 2, profile: 'atlas', delivery: 'Ev2', channel: 'C0TWO', thread: '1.1', text: 'two' },
    { seq: 4, profile: PROFILE, delivery: 'Ev1', channel: 'C0TWO', thread: null, text: 'same id, other channel' },
  ], 'rows keep their seq, and the counter stays past the deleted row 3');
  const keys = (db.prepare('PRAGMA index_list(slack_relay)').all() as { name: string; unique: number }[]).filter(i => i.unique)
    .map(i => (db.prepare(`PRAGMA index_info('${i.name}')`).all() as { name: string }[]).map(c => c.name).join());
  assert.deepEqual(keys, ['profile,channel,delivery']);
  assert.deepEqual((db.prepare("PRAGMA index_info('slack_relay_delivery')").all() as { name: string }[]).map(c => c.name), ['delivery', 'channel'], 'the old lookup index is replaced by one the duplicate check can use');
  const reopened = new SlackRelay({ databasePath, profileId: PROFILE });
  t.after(() => reopened.close());
  assert.equal(db.prepare('SELECT count(*) AS n FROM slack_relay').get()!.n, 3, 'a second start does not rebuild again');
});

test('moving rows to one owner keeps two messages that share a delivery id in different channels', async t => {
  const { reconcileSlackInbox } = await import('../src/channels/slack-relay.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const seed = new SlackRelay({ databasePath, profileId: PROFILE });
  seed.close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  const insert = db.prepare('INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run('atlas', 'EvShared', 'U0OWNER', 'C0ONE', '1.1', 'one', '2026-01-01T00:00:00Z');
  insert.run('beta', 'EvShared', 'U0OWNER', 'C0TWO', '1.1', 'two', '2026-01-01T00:00:01Z');
  insert.run('beta', 'EvShared', 'U0OWNER', 'C0ONE', '1.1', 'one again', '2026-01-01T00:00:02Z');
  reconcileSlackInbox(databasePath, PROFILE, new Map(), new Set(), () => 0);
  assert.deepEqual(db.prepare('SELECT profile, channel, text FROM slack_relay ORDER BY seq').all().map(r => ({ ...r })), [
    { profile: PROFILE, channel: 'C0ONE', text: 'one' },
    { profile: PROFILE, channel: 'C0TWO', text: 'two' },
  ], 'both channels survive; only the true redelivery (same channel and id) is dropped');
});

test('moving rows rebuilds a database keyed on (profile, delivery) first, so no message is lost', async t => {
  const { reconcileSlackInbox } = await import('../src/channels/slack-relay.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, UNIQUE(profile, delivery));
    INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('atlas', 'EvShared', 'U0OWNER', 'C0ONE', '1.1', 'one', 'x'), ('beta', 'EvShared', 'U0OWNER', 'C0TWO', '1.1', 'two', 'y')`);
  reconcileSlackInbox(databasePath, PROFILE, new Map(), new Set(), () => 0);
  assert.deepEqual(db.prepare('SELECT profile, channel, text FROM slack_relay ORDER BY seq').all().map(r => ({ ...r })), [
    { profile: PROFILE, channel: 'C0ONE', text: 'one' },
    { profile: PROFILE, channel: 'C0TWO', text: 'two' },
  ]);
});

test('a delivery is a duplicate in its own profile, while other deliveries still reach their own profile', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const a = new SlackRelay({ databasePath, profileId: PROFILE });
  const b = new SlackRelay({ databasePath, profileId: 'atlas' });
  t.after(() => { a.close(); b.close(); });
  const message = (delivery: string) => ({ delivery, sender: 'U0OWNER', channel: 'C0ATLAS', ts: '1.1', text: delivery });
  assert.equal(a.enqueue(message('Ev1')), 'relayed');
  assert.equal(a.enqueue(message('Ev1')), 'duplicate', 'a Slack redelivery of an event already queued is not queued twice');
  assert.equal(b.enqueue(message('Ev1')), 'relayed', 'the same event for another profile is another message');
  assert.equal(b.enqueue(message('Ev2')), 'relayed', 'a new event for the other profile is not dropped');
  assert.equal(a.enqueue(message('Ev3')), 'relayed');
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  const rows = db.prepare('SELECT profile, delivery FROM slack_relay ORDER BY seq').all();
  assert.deepEqual(rows.map(r => `${r.profile}:${r.delivery}`), [`${PROFILE}:Ev1`, 'atlas:Ev1', 'atlas:Ev2', `${PROFILE}:Ev3`]);
  const indexes = db.prepare('PRAGMA index_list(slack_relay)').all().map(r => r.name);
  assert.ok(indexes.includes('slack_relay_delivery'), 'the delivery lookup is indexed');
});

test('a handoff id and a click id are each a duplicate only in the profile they were queued for', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const a = new SlackRelay({ databasePath, profileId: 'atlas' });
  const b = new SlackRelay({ databasePath, profileId: 'beryl' });
  t.after(() => { a.close(); b.close(); });
  const handoff = { delivery: 'reused-id', sender: 'main', channel: HANDOFF_CHANNEL, ts: '', text: 'summary' };
  assert.equal(a.enqueue(handoff), 'relayed');
  assert.equal(b.enqueue(handoff), 'relayed', 'the same handoff id for another profile is another message');
  assert.equal(a.enqueue(handoff), 'duplicate', 'and a redelivery to the same profile is still dropped');
  const click = { delivery: 'click:C0ONE:1.1:2.2', sender: 'U0OWNER', channel: 'C0ONE', ts: '2.2', text: 'yes' };
  assert.equal(a.enqueue(click), 'relayed');
  assert.equal(a.enqueue(click), 'duplicate', 'a click delivered again to the same profile is dropped');
  assert.equal(b.enqueue(click), 'relayed', 'the same click id for another profile is another message');
});

test('moving a legacy table keeps the sequence counter when the table is empty, with or without a counter row', t => {
  const legacy = (name: string) => {
    const f = channelFixture(); t.after(() => f.close());
    const databasePath = join(f.dir, `${name}.sqlite`);
    const old = new DatabaseSync(databasePath);
    old.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, UNIQUE(profile, delivery))`);
    return { old, databasePath };
  };
  const next = (databasePath: string) => {
    const relay = new SlackRelay({ databasePath, profileId: PROFILE });
    try { assert.equal(relay.enqueue({ delivery: 'EvNew', sender: 'U0OWNER', channel: 'C0ONE', ts: '9.9', text: 'new' }), 'relayed'); } finally { relay.close(); }
    const db = new DatabaseSync(databasePath);
    try { return Number(db.prepare("SELECT seq FROM slack_relay WHERE delivery = 'EvNew'").get()!.seq); } finally { db.close(); }
  };
  const used = legacy('used');
  const insert = used.old.prepare('INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const n of [1, 2, 3, 4, 5]) insert.run(PROFILE, `Ev${n}`, 'U0OWNER', 'C0ONE', `${n}.1`, 'x', 'x');
  used.old.exec('DELETE FROM slack_relay');
  used.old.close();
  assert.equal(next(used.databasePath), 6, 'rows 1-5 were handed out and consumed, so the next one is 6, never 1');
  const fresh = legacy('fresh');
  fresh.old.close();
  assert.equal(next(fresh.databasePath), 1, 'a table that never held a row starts at 1');
});

test('relays opening one legacy database at the same time rebuild it once and lose nothing', async t => {
  const { spawn } = await import('node:child_process');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const old = new DatabaseSync(databasePath);
  old.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, UNIQUE(profile, delivery))`);
  const insert = old.prepare('INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  old.exec('BEGIN');
  for (let n = 1; n <= 2000; n++) insert.run('atlas', `Ev${n}`, 'U0OWNER', 'C0ONE', `${n}.1`, 'x'.repeat(200), 'x');
  old.exec('COMMIT');
  old.exec('DELETE FROM slack_relay WHERE seq > 1990');
  old.close();
  const module = new URL('../src/channels/slack-relay.ts', import.meta.url).href;
  const script = `const { SlackRelay } = await import(${JSON.stringify(module)}); while (Date.now() < Number(process.argv[1])) {} new SlackRelay({ databasePath: ${JSON.stringify(databasePath)}, profileId: process.argv[2] }).close();`;
  const start = String(Date.now() + 1500);
  const run = (profile: string) => new Promise<{ code: number | null; stderr: string }>(resolve => {
    const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--input-type=module', '-e', script, start, profile], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stderr }));
  });
  const results = await Promise.all(['atlas', 'beryl', 'gamma'].map(run));
  assert.deepEqual(results, results.map(() => ({ code: 0, stderr: '' })));
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) AS n FROM slack_relay').get()!.n, 1990, 'no row lost or duplicated');
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'slack_relay'").get()!.seq, 2000, 'the counter is the old one, once');
  const relay = new SlackRelay({ databasePath, profileId: 'atlas' });
  t.after(() => relay.close());
  relay.enqueue({ delivery: 'EvNew', sender: 'U0OWNER', channel: 'C0ONE', ts: '9.9', text: 'new' });
  assert.equal(db.prepare("SELECT seq FROM slack_relay WHERE delivery = 'EvNew'").get()!.seq, 2001);
});

test('a fleet whose bots cannot start holds the channels its config names, though no assignment table exists yet', async t => {
  const { startSlackFleet, heldByFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const home = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = f.dir;
  t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
  const databasePath = join(f.dir, 'relay.sqlite');
  mkdirSync(join(f.dir, 'profiles', PROFILE), { recursive: true });
  writeFileSync(join(f.dir, 'profiles', PROFILE, 'config.json'), JSON.stringify({ bots: { atlas: { channels: ['CATLAS'], name: 'Atlas', icon: ':compass:' } } }));
  const warnings: string[] = [];
  const fleet = startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster: { botToken: 'not-a-token', operator }, warn: text => warnings.push(text) });
  assert.equal(fleet?.invalid, true);
  const relay = new SlackRelay({ databasePath, profileId: PROFILE });
  t.after(() => relay.close());
  assert.deepEqual(heldByFleet(relay, fleet, text => warnings.push(text)), ['CATLAS'], 'the warning says the channels are held, so they are');
  assert.match(warnings.at(-1)!, /held out of task intake until it is fixed: CATLAS/);
});

test('no bot starts until every bot is built, and a failure while building starts none', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const launches: string[] = [];
  const profileDirectory = (id: string) => join(f.dir, id);
  const options = { bots, databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, token, poster: { botToken: 'xoxb-fake', operator }, launch: (id: string) => { launches.push(id); } };
  const first = createSlackBots({ ...options, profileDirectory });
  assert.equal(first.enqueue(entry('CATLAS', '1.1', 'waiting')), 'relayed');
  first.close();
  launches.length = 0;
  const failing = (id: string) => { if (id === 'beryl') throw new Error('unreadable cursor'); return profileDirectory(id); };
  assert.throws(() => createSlackBots({ ...options, profileDirectory: failing }), /unreadable cursor/);
  assert.deepEqual(launches, [], 'atlas has unread messages but must not start while beryl failed to build');
  const restarted = createSlackBots({ ...options, profileDirectory }); t.after(() => restarted.close());
  assert.deepEqual(launches, ['atlas']);
});

test('a bot sends only to channels it owns, even when its poster knows one that another bot owns', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const posts: string[] = [];
  const fetchSlack = async (_url: unknown, init?: RequestInit) => {
    posts.push(String(JSON.parse(String(init?.body)).channel));
    return new Response(JSON.stringify({ ok: true, ts: '1793000000.2', channel: posts.at(-1) }));
  };
  const fleet = createSlackBots({
    bots: { atlas: { channels: ['CSHARED'] }, beryl: { channels: ['CSHARED', 'CBERYL'] } }, databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, token,
    profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator, fetch: fetchSlack as typeof fetch }, launch: () => {},
  });
  t.after(() => fleet.close());
  const relay = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE }); t.after(() => relay.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay, poster: new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: fetchSlack as typeof fetch }), bots: fleet } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/send`;
  const send = (bot: string, channel: string) => fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${fleet.byId.get(bot)!.token}`, 'X-OptChat-Bot': bot, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'reply', channel, threadTs: null }) });
  assert.equal(fleet.owners.get('CSHARED'), 'beryl');
  assert.equal((await send('atlas', 'CSHARED')).status, 400, 'atlas does not own CSHARED, whatever its poster knows');
  assert.equal((await send('beryl', 'CSHARED')).status, 200);
  assert.equal((await send('beryl', 'CBERYL')).status, 200);
  assert.deepEqual(posts, ['CSHARED', 'CBERYL']);
});

test('the main agent posts to a channel a bot owns, and what answers that post comes back to it, also after a restart', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  f.ledger.authorize('slack', team, operator, 'operador', f.authority);
  const databasePath = join(f.dir, 'relay.sqlite'), posted = '1793000000.7';
  const fetchSlack = (async (_url: unknown, init?: RequestInit) => Response.json({ ok: true, ts: posted, channel: JSON.parse(String(init?.body)).channel })) as typeof fetch;
  const poster = { botToken: 'xoxb-fake', operator, fetch: fetchSlack, channels: { atlas: 'CATLAS' } };
  const start = () => createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster, launch: () => {} });
  const relay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => relay.close());
  let fleet = start(); t.after(() => fleet.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay, poster: new SlackPoster(poster), bots: fleet } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const send = (body: unknown) => fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/send`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const sent = await send({ text: 'Merge it?', channel: 'atlas', threadTs: null, choices: ['Yes', 'No'] });
  assert.equal(sent.status, 200);

  const channel = new SlackChannel({ store: f.store, ledger: f.ledger, profileId: PROFILE, team, appId, relay, bots: fleet });
  const say = (id: string, text: string, thread?: string, over = {}) => channel.accept(slackEnvelope(id, text, { channel: 'CATLAS', user: operator, ts: `1793000001.${id}`, ...(thread ? { thread_ts: thread } : {}), ...over })).outcome;
  assert.equal(say('1', 'a new subject'), 'relayed');
  assert.equal(say('2', 'reply to the main agent', posted), 'relayed');
  assert.equal(say('3', 'reply in another thread', '1793000000.1'), 'relayed');
  const tap = { type: 'block_actions', api_app_id: appId, team: { id: team }, user: { id: operator }, channel: { id: 'CATLAS' }, container: { channel_id: 'CATLAS', message_ts: posted }, message: { text: 'Merge it?' }, actions: [{ action_id: 'optchat_choice_0', value: 'Yes', action_ts: '1793000002.1' }] };
  assert.equal(channel.accept(tap).outcome, 'relayed');

  const react = { type: 'event_callback', event_id: 'undo', team_id: team, api_app_id: appId, event: { type: 'reaction_added', reaction: 'leftwards_arrow_with_hook', user: operator, item_user: operator, item: { type: 'message', channel: 'CATLAS', ts: '1793000001.2' } } };
  assert.equal(channel.accept(react).outcome, 'relayed');
  const follow = await send({ text: 'Done.', channel: 'atlas', threadTs: '1793000002.1' });
  assert.equal(follow.status, 200);
  assert.equal(say('4', 'reply after the tap', '1793000002.1', { subtype: 'thread_broadcast' }), 'relayed');

  const texts = () => ({ main: relay.after(0, 20, fleet.inboxScope()).map(m => m.text), atlas: fleet.byId.get('atlas')!.relay.after(0, 20, fleet.inboxScope('atlas')).map(m => m.text) });
  const expected = { main: ['reply to the main agent', 'Sobre "Merge it?": Yes', '', 'reply after the tap'], atlas: ['a new subject', 'reply in another thread'] };
  assert.deepEqual(texts(), expected);
  fleet.close();
  fleet = start();
  assert.deepEqual(texts(), expected, 'a restart moves no kept answer to the bot');
});

test('a handoff text above the handoff limit is refused when queued, and the coordinator token is refused with a bot header', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const fleet = createSlackBots({ bots, databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} });
  t.after(() => fleet.close());
  const relay = fleet.byId.get('atlas')!.relay;
  assert.throws(() => relay.enqueue({ delivery: 'big', sender: PROFILE, channel: HANDOFF_CHANNEL, ts: '', text: 'é'.repeat(20_000) }), /larger than/);
  assert.deepEqual(relay.after(0, 5, { only: [HANDOFF_CHANNEL] }), [], 'an oversized handoff never reaches the bot, whole or cut');
  const coordinatorRelay = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE }); t.after(() => coordinatorRelay.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay: coordinatorRelay, bots: fleet } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const inbox = (bearer: string) => fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/inbox`, { headers: { Authorization: `Bearer ${bearer}`, 'X-OptChat-Bot': 'atlas' } });
  assert.equal((await inbox(token)).status, 401, 'the service token does not pass as a bot token');
  assert.equal((await inbox(fleet.byId.get('atlas')!.token)).status, 200);
});

test('a handoff over HTTP answers 400 when its envelope exceeds the limit, queues nothing, and a small one is queued', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} });
  t.after(() => fleet.close());
  const coordinatorRelay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => coordinatorRelay.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay: coordinatorRelay, bots: fleet } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const handoff = (summary: string) => fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/handoff`, { method: 'POST', headers: { Authorization: `Bearer ${fleet.byId.get('atlas')!.token}`, 'X-OptChat-Bot': 'atlas', 'Content-Type': 'application/json' }, body: JSON.stringify({ to: 'beryl', summary }) });
  const beryl = () => fleet.byId.get('beryl')!.relay.after(0, 5, { only: [HANDOFF_CHANNEL] });
  assert.equal((await handoff('x'.repeat(8180))).status, 400, 'the summary fits the body cap but its envelope does not fit the handoff cap');
  assert.deepEqual(beryl(), [], 'nothing is queued, whole or cut');
  assert.equal((await handoff('small handoff')).status, 200);
  assert.equal(beryl().length, 1);
});

test('a bot hands off to the coordinator: the row lands in the coordinator inbox, and a coordinator cannot hand off to itself', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} });
  t.after(() => fleet.close());
  const coordinatorRelay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => coordinatorRelay.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay: coordinatorRelay, bots: fleet } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/handoff`;
  const body = JSON.stringify({ to: PROFILE, summary: 'deploy dentai main, please' });
  const fromAtlas = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${fleet.byId.get('atlas')!.token}`, 'X-OptChat-Bot': 'atlas', 'Content-Type': 'application/json' }, body });
  assert.equal(fromAtlas.status, 200);
  const rows = coordinatorRelay.after(0, 5, { only: [HANDOFF_CHANNEL] });
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.text, /deploy dentai main/);
  const fromCoordinator = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body });
  assert.equal(fromCoordinator.status, 400);
});

test('moving rows onto a channel owner that already holds a copy drops the copy and says so; a redelivery after the move is still a duplicate', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id),
    poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CSHARED'] }, beryl: { channels: ['CBERYL'] } } });
  try {
    first.byId.get('atlas')!.relay.enqueue(entry('CSHARED', '1.1', 'event'));
    const db = new DatabaseSync(databasePath);
    db.prepare("INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) SELECT 'beryl', delivery, sender, channel, ts, text, received_at FROM slack_relay WHERE profile = 'atlas'").run();
    db.close();
  } finally { first.close(); }
  const warnings: string[] = [];
  const second = createSlackBots({ ...options, bots: { atlas: { channels: ['CATLAS'] }, beryl: { channels: ['CSHARED', 'CBERYL'] } }, warn: message => warnings.push(message) });
  t.after(() => second.close());
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /1 queued message/);
  assert.deepEqual(second.byId.get('beryl')!.relay.after(0, 20).map(row => row.text), ['event'], 'one copy survives');
  assert.deepEqual(second.byId.get('atlas')!.relay.after(0, 20), [], 'nothing is left with the old owner');
  assert.equal(second.byId.get('beryl')!.relay.enqueue(entry('CSHARED', '1.1', 'event')), 'duplicate', 'Slack redelivers the event after the move');
});

test('a row the owner has already confirmed is not moved, even when its cursor file is stale', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id),
    poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CATLAS'] }, beryl: { channels: ['CBERYL'] } } });
  try {
    first.enqueue(entry('CATLAS', '1.1', 'consumed by the running bot'));
    first.enqueue(entry('CATLAS', '1.2', 'still unread'));
    const [consumed] = first.byId.get('atlas')!.relay.after(0, 1);
    first.byId.get('atlas')!.relay.acknowledge('atlas', consumed!.seq);
  } finally { first.close(); }
  const second = createSlackBots({ ...options, bots: { atlas: { channels: ['CNEW'] }, beryl: { channels: ['CATLAS', 'CBERYL'] } } });
  t.after(() => second.close());
  assert.deepEqual(second.byId.get('beryl')!.relay.after(0, 20).map(row => row.text), ['still unread'], 'only the unconfirmed row changes owner');
  assert.deepEqual(second.byId.get('atlas')!.relay.after(0, 20).map(row => row.text), ['consumed by the running bot']);
});

test('rows change owner before any bot of the fleet is launched, so no bot advances its cursor during the move', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator } };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CATLAS'] }, beryl: { channels: ['CBERYL'] } }, launch: () => {} });
  try { first.enqueue(entry('CATLAS', '1.1', 'unread')); } finally { first.close(); }
  const seen: Record<string, number>[] = [];
  const second = createSlackBots({ ...options, bots: { atlas: { channels: ['CNEW'] }, beryl: { channels: ['CATLAS', 'CBERYL'] } }, launch: id => {
    const db = new DatabaseSync(databasePath);
    try { seen.push({ [id]: Number((db.prepare("SELECT COUNT(*) AS n FROM slack_relay WHERE profile = 'beryl' AND channel = 'CATLAS'").get() as { n: number }).n) }); } finally { db.close(); }
  } });
  t.after(() => second.close());
  assert.deepEqual(seen, [{ beryl: 1 }], 'when the first bot starts, the row is already with its new owner');
});

test('the inbox route records the cursor a bot polls with, never beyond the newest row', async t => {
  const f = channelFixture(); t.after(() => f.close());
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const databasePath = join(f.dir, 'relay.sqlite');
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} });
  t.after(() => fleet.close());
  const coordinatorRelay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => coordinatorRelay.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay: coordinatorRelay, bots: fleet } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  fleet.enqueue(entry('CATLAS', '1.1', 'consumed'));
  const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/inbox?after=7`, { headers: { Authorization: `Bearer ${fleet.byId.get('atlas')!.token}`, 'X-OptChat-Bot': 'atlas' } });
  assert.equal(response.status, 200);
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  assert.equal((db.prepare("SELECT seq FROM slack_acked WHERE profile = 'atlas'").get() as { seq: number }).seq, 1, 'a compromised bot cannot confirm rows that do not exist');
  assert.equal(fleet.enqueue(entry('CATLAS', '1.1', 'consumed')), 'duplicate', 'a row that was read still blocks its redelivery');
});

test('a bot that keeps exiting without reading its inbox backs off further each time, whatever its exit code or new deliveries', async t => {
  const { createSlackBots, startBotProcesses } = await import('../src/channels/slack-bots.ts');
  const { ChildProcess } = await import('node:child_process');
  const { PassThrough } = await import('node:stream');
  const f = channelFixture(); t.after(() => f.close());
  const children: InstanceType<typeof ChildProcess>[] = [];
  const processes = startBotProcesses(f.dir, { endpoint: 'http://127.0.0.1:1', token }, () => {}, () => {
    const child = new ChildProcess();
    child.stdin = new PassThrough();
    children.push(child);
    return child as never;
  });
  const fleet = createSlackBots({ bots, databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, token,
    profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: processes.launch });
  t.after(() => { processes.stop(); fleet.close(); });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const deliver = (id: string) => fleet.enqueue({ delivery: id, sender: operator, channel: 'CATLAS', ts: id, text: id });

  deliver('1.1');
  children[0]!.emit('close', 0);
  t.mock.timers.tick(1_000);
  assert.equal(children.length, 2);
  children[1]!.emit('close', 0);
  t.mock.timers.tick(1_999);
  assert.equal(children.length, 2, 'the second wait is 2s, not 1s');
  t.mock.timers.tick(1);
  assert.equal(children.length, 3);
  children[2]!.emit('close', 0);
  deliver('1.2');
  t.mock.timers.tick(3_999);
  assert.equal(children.length, 3, 'a new delivery does not reset the wait');
  t.mock.timers.tick(1);
  assert.equal(children.length, 4);
});

test('a relay whose database cannot be migrated closes its handle before the constructor throws', { skip: process.platform !== 'linux' }, async t => {
  const { readdirSync, readlinkSync } = await import('node:fs');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'broken.sqlite');
  const broken = new DatabaseSync(databasePath);
  broken.exec('CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY, other TEXT); CREATE VIEW slack_outbox AS SELECT 1 AS id');
  broken.close();
  const openHandles = () => readdirSync('/proc/self/fd').filter(fd => { try { return readlinkSync(`/proc/self/fd/${fd}`).startsWith(databasePath); } catch { return false; } }).length;
  assert.throws(() => new SlackRelay({ databasePath, profileId: PROFILE }));
  assert.equal(openHandles(), 0);
});

test('a click is identified by channel, post and action time: a repeat of that id in the same profile is a duplicate, a later click on the same post is not', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const coordinator = new SlackRelay({ databasePath, profileId: PROFILE });
  const bot = new SlackRelay({ databasePath, profileId: 'atlas' });
  t.after(() => { coordinator.close(); bot.close(); });
  const click = (at: string) => ({ delivery: `click:C0ATLAS:9.9:${at}`, sender: 'U0OWNER', channel: 'C0ATLAS', ts: at, thread: '9.9', text: 'Caminho A' });
  assert.equal(coordinator.enqueue(click('5.1')), 'relayed');
  assert.equal(coordinator.enqueue(click('5.1')), 'duplicate', 'the same click delivered again');
  assert.equal(coordinator.enqueue(click('5.2')), 'relayed', 'a second click on the same post has its own action time');
});

test('a reconcile and relays opening one legacy database at the same time rebuild it once and lose nothing', async t => {
  const { spawn } = await import('node:child_process');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const old = new DatabaseSync(databasePath);
  old.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, UNIQUE(profile, delivery))`);
  const insert = old.prepare('INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  old.exec('BEGIN');
  for (let n = 1; n <= 2000; n++) insert.run(PROFILE, `Ev${n}`, 'U0OWNER', 'C0ONE', `${n}.1`, 'x'.repeat(200), 'x');
  old.exec('COMMIT');
  old.close();
  const module = new URL('../src/channels/slack-relay.ts', import.meta.url).href;
  const wait = 'while (Date.now() < Number(process.argv[1])) {}';
  const scripts = {
    reconcile: `const { reconcileSlackInbox } = await import(${JSON.stringify(module)}); ${wait} reconcileSlackInbox(${JSON.stringify(databasePath)}, ${JSON.stringify(PROFILE)}, new Map([['C0ONE', 'atlas']]), new Set(['atlas']), () => 0);`,
    relay: `const { SlackRelay } = await import(${JSON.stringify(module)}); ${wait} new SlackRelay({ databasePath: ${JSON.stringify(databasePath)}, profileId: process.argv[2] }).close();`,
  };
  const start = String(Date.now() + 1500);
  const run = (kind: keyof typeof scripts, profile: string) => new Promise<{ code: number | null; stderr: string }>(resolve => {
    const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--input-type=module', '-e', scripts[kind], start, profile], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stderr }));
  });
  const results = await Promise.all([run('reconcile', PROFILE), run('relay', 'atlas'), run('relay', PROFILE)]);
  assert.deepEqual(results, results.map(() => ({ code: 0, stderr: '' })));
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) AS n FROM slack_relay').get()!.n, 2000, 'no row lost or duplicated');
  assert.equal(db.prepare("SELECT count(*) AS n FROM slack_relay WHERE profile = 'atlas'").get()!.n, 2000, 'every row of the channel went to its owner');
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'slack_relay'").get()!.seq, 4000, 'the old counter was kept, then each moved row took a fresh number');
  assert.equal(db.prepare('SELECT min(seq) AS n FROM slack_relay').get()!.n, 2001, 'no moved row reuses a number the old owner may have read');
});

test('a held channel name that is not a Slack channel id never reaches task intake', async () => {
  const { heldByFleet } = await import('../src/channels/slack-bots.ts');
  assert.deepEqual(heldByFleet({ heldChannels: () => [] }, { invalid: true, held: ['C0GOOD123', "C0X'; DROP", 'not a channel'] }, () => {}), ['C0GOOD123']);
});

test('a fixture directory is still there when the hooks a test registered after its close run', t => {
  const f = channelFixture();
  t.after(() => f.close());
  t.after(() => assert.equal(existsSync(f.dir), true, 'a relay closed by a later hook still has its files'));
});

test('stopping the service ends each bot by closing its input, then kills one that is still running after the grace period', async t => {
  const { startBotProcesses } = await import('../src/channels/slack-bots.ts');
  const { ChildProcess } = await import('node:child_process');
  const { PassThrough } = await import('node:stream');
  const spawned: { child: InstanceType<typeof ChildProcess>; killed: string[] }[] = [];
  const processes = startBotProcesses('/unused', { endpoint: 'http://127.0.0.1:1', token }, () => {}, () => {
    const child = new ChildProcess();
    const record = { child, killed: [] as string[] };
    child.stdin = new PassThrough();
    child.kill = (signal?: NodeJS.Signals | number) => { record.killed.push(String(signal)); return true; };
    spawned.push(record);
    return child as never;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  processes.launch('atlas', bots.atlas, () => false);
  processes.launch('beryl', bots.beryl, () => false);
  processes.stop();
  assert.equal(spawned[0]!.child.stdin!.writableEnded, true, 'the input is closed first');
  t.mock.timers.tick(4_999);
  assert.deepEqual(spawned.map(s => s.killed), [[], []], 'a bot gets the grace period to finish');
  spawned[1]!.child.emit('close', 0);
  t.mock.timers.tick(1);
  assert.deepEqual(spawned.map(s => s.killed), [['SIGTERM'], []], 'only the bot that kept running is killed');
});

test('a relay opens a legacy database that an interrupted rebuild left a spare table in', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const old = new DatabaseSync(databasePath);
  old.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, UNIQUE(profile, delivery));
    CREATE TABLE slack_relay_next (junk TEXT);
    INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev1', 'U', 'C0ONE', '1.1', 'x', 'x')`);
  old.close();
  const relay = new SlackRelay({ databasePath, profileId: 'main' });
  t.after(() => relay.close());
  assert.equal(relay.enqueue({ delivery: 'Ev1', sender: 'U', channel: 'C0ONE', ts: '1.1', text: 'x' }), 'duplicate', 'the row survived the rebuild');
});

test('a choice tapped in a bot channel reaches that bot over HTTP and retires the post; a second tap is answered in the thread, a redelivery is not', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  f.ledger.authorize('slack', team, operator, 'operador', f.authority);
  const databasePath = join(f.dir, 'relay.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => relay.close());
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchSlack: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)); calls.push({ url: String(url), body });
    return Response.json({ ok: true, ts: '1793000000.9', channel: body.channel });
  };
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator, fetch: fetchSlack }, launch: () => {} });
  t.after(() => fleet.close());
  const channel = new SlackChannel({ store: f.store, ledger: f.ledger, profileId: PROFILE, team, appId, relay, bots: fleet });
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay, poster: new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: fetchSlack }), bots: fleet } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const atlas = fleet.byId.get('atlas')!;
  const inbox = async () => (await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/inbox`, { headers: { Authorization: `Bearer ${atlas.token}`, 'X-OptChat-Bot': 'atlas' } })).json() as { messages: { text: string }[] }).messages.map(m => m.text);
  const tap = (label: string, at: string) => channel.accept({ type: 'block_actions', team: { id: team }, api_app_id: appId, user: { id: operator }, channel: { id: 'CATLAS' },
    container: { type: 'message', message_ts: '1793000000.5', channel_id: 'CATLAS', thread_ts: '1793000000.1' }, message: { ts: '1793000000.5', text: 'Qual caminho?' },
    actions: [{ action_id: 'optchat_choice_0', value: label, action_ts: at }] }).outcome;
  const said = () => calls.filter(c => c.url.endsWith('chat.postMessage') && /já tem resposta/.test(String(c.body.text)));

  assert.equal(tap('Caminho A', '1793000001.1'), 'relayed');
  assert.deepEqual(await inbox(), ['Sobre "Qual caminho?": Caminho A']);
  await atlas.relay.idle();
  assert.deepEqual(calls.filter(c => c.url.endsWith('chat.update')).map(c => [c.body.channel, c.body.ts]), [['CATLAS', '1793000000.5']]);
  assert.equal(tap('Caminho A', '1793000001.1'), 'duplicate');
  await atlas.relay.idle();
  assert.equal(said().length, 0, 'a redelivery of the first tap says nothing');
  assert.equal(tap('Caminho B', '1793000002.2'), 'duplicate');
  await atlas.relay.idle();
  assert.deepEqual(said().map(c => [c.body.channel, c.body.thread_ts, c.body.username]), [['CATLAS', '1793000000.1', 'Atlas']], 'the second tap is answered in the question thread by its bot');
  assert.deepEqual(await inbox(), ['Sobre "Qual caminho?": Caminho A'], 'the second tap reached nobody');
});

test('a relay opening a legacy database keeps its other indexes and rebuilds in one transaction, so a failed copy leaves the old table whole', t => {
  const f = channelFixture(); t.after(() => f.close());
  const legacy = (name: string, text: string) => {
    const databasePath = join(f.dir, name);
    const old = new DatabaseSync(databasePath);
    old.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text ${text}, received_at TEXT NOT NULL, UNIQUE(profile, delivery));
      CREATE INDEX slack_relay_by_ts ON slack_relay(ts);
      CREATE INDEX slack_relay_delivery ON slack_relay(delivery);
      INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev1', 'U', 'C0ONE', '1.1', ${text === 'TEXT' ? 'NULL' : "'x'"}, 'x')`);
    old.close();
    return databasePath;
  };
  const kept = legacy('kept.sqlite', 'TEXT NOT NULL');
  const relay = new SlackRelay({ databasePath: kept, profileId: 'main' });
  relay.close();
  const db = new DatabaseSync(kept);
  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'slack_relay' AND sql IS NOT NULL ORDER BY name").all() as { name: string }[]).map(i => i.name);
  assert.deepEqual(indexes, ['slack_relay_by_ts', 'slack_relay_delivery', 'slack_relay_profile_seq']);
  assert.equal((db.prepare("PRAGMA index_info('slack_relay_delivery')").all() as { name: string }[]).map(c => c.name).join(), 'delivery,channel');
  db.close();

  const broken = legacy('broken.sqlite', 'TEXT');
  assert.throws(() => new SlackRelay({ databasePath: broken, profileId: 'main' }));
  const after = new DatabaseSync(broken);
  t.after(() => after.close());
  assert.equal((after.prepare('SELECT count(*) AS n FROM slack_relay').get() as { n: number }).n, 1, 'the old rows are still there');
  assert.deepEqual((after.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'slack_relay_next%'").all()), [], 'no half-built table is left');
  assert.equal((after.prepare("PRAGMA index_list(slack_relay)").all() as { name: string }[]).some(i => i.name === 'slack_relay_by_ts'), true, 'the old table keeps its indexes');
});

test('stopping bots registers the kill timer before closing input, so a bot that exits at once is not killed later; a stopped service launches nothing', async t => {
  const { startBotProcesses } = await import('../src/channels/slack-bots.ts');
  const { ChildProcess } = await import('node:child_process');
  const { PassThrough } = await import('node:stream');
  const killed: string[] = [];
  const spawned: InstanceType<typeof ChildProcess>[] = [];
  const processes = startBotProcesses('/unused', { endpoint: 'http://127.0.0.1:1', token }, () => {}, () => {
    const child = new ChildProcess();
    const input = new PassThrough();
    const end = input.end.bind(input);
    input.end = ((...args: unknown[]) => { const result = end(...args as []); child.emit('close', 0); return result; }) as typeof input.end;
    child.stdin = input;
    child.kill = (signal?: NodeJS.Signals | number) => { killed.push(String(signal)); return true; };
    spawned.push(child);
    return child as never;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  processes.launch('atlas', bots.atlas, () => true);
  processes.stop();
  t.mock.timers.tick(60_000);
  assert.deepEqual(killed, [], 'the bot closed when its input ended and no kill follows');
  processes.launch('beryl', bots.beryl, () => true);
  assert.equal(spawned.length, 1, 'no bot starts after stop');
});

test('a Slack channel id longer than the usual eleven characters is a project channel and is held when its bot is lost', async () => {
  const { heldByFleet } = await import('../src/channels/slack-bots.ts');
  const long = 'C' + '0123456789ABCDEFGHIJ'.repeat(2);
  assert.deepEqual(heldByFleet({ heldChannels: () => [] }, { invalid: true, held: [long, 'C'.repeat(80)] }, () => {}), [long]);
});

const OLDER_TABLE = 'CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL%s, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL);';
const OLDER_SCHEMAS = [
  ['a unique index made with CREATE UNIQUE INDEX on (profile, delivery)', `${OLDER_TABLE.replace('%s', '')} CREATE UNIQUE INDEX slack_relay_once ON slack_relay(profile, delivery);`, ['kept']],
  ['a unique constraint on delivery alone', OLDER_TABLE.replace('%s', ' UNIQUE'), ['kept']],
  ['no unique constraint and a duplicate row', `${OLDER_TABLE.replace('%s', '')} INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev1', 'U', 'C0ONE', '1.0', 'first', 'x');`, ['first']],
] as const;
for (const [label, ddl, rows] of OLDER_SCHEMAS) {
  test(`a relay opens an older database with ${label} and rebuilds it with the channel in the key`, t => {
    const f = channelFixture(); t.after(() => f.close());
    const databasePath = join(f.dir, 'older.sqlite');
    const old = new DatabaseSync(databasePath);
    old.exec(ddl);
    if (!ddl.includes("'first'")) old.exec("INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev1', 'U', 'C0ONE', '1.1', 'kept', 'x')");
    old.close();
    const relay = new SlackRelay({ databasePath, profileId: 'main' });
    t.after(() => relay.close());
    assert.equal(relay.enqueue({ delivery: 'Ev1', sender: 'U', channel: 'C0TWO', ts: '2.1', text: 'same id, other channel' }), 'relayed', 'the same delivery id in another channel is a new message');
    assert.equal(relay.enqueue({ delivery: 'Ev1', sender: 'U', channel: 'C0ONE', ts: '1.1', text: 'redelivery' }), 'duplicate');
    assert.deepEqual(relay.after(0, 10).map(m => m.text), [...rows, 'same id, other channel']);
    const db = new DatabaseSync(databasePath);
    t.after(() => db.close());
    const keys = (db.prepare('PRAGMA index_list(slack_relay)').all() as { name: string; unique: number }[]).filter(index => index.unique)
      .map(index => (db.prepare(`PRAGMA index_info('${index.name}')`).all() as { name: string }[]).map(c => c.name).join());
    assert.deepEqual(keys, ['profile,channel,delivery'], 'the only unique key is the one with the channel');
  });
}

test('a consumed event stays a duplicate after its channel changes owner, an unread one moved with the channel does too, and a later tap on the same post is new', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CMOVE'] } } });
  assert.equal(first.enqueue(entry('CMOVE', '1.1', 'read by atlas', 'EvRead')), 'relayed');
  assert.equal(first.enqueue(entry('CMOVE', '1.2', 'still unread', 'EvUnread')), 'relayed');
  first.byId.get('atlas')!.relay.acknowledge('atlas', 1);
  first.close();
  const second = createSlackBots({ ...options, bots: { beryl: { channels: ['CMOVE'] } } });
  t.after(() => second.close());
  assert.equal(second.enqueue(entry('CMOVE', '1.1', 'read by atlas', 'EvRead')), 'duplicate', 'the event atlas already read is not queued again for beryl');
  assert.equal(second.enqueue(entry('CMOVE', '1.2', 'still unread', 'EvUnread')), 'duplicate', 'the unread one moved to beryl and its redelivery is dropped');
  assert.equal(second.enqueue(entry('CMOVE', '1.3', 'a new message', 'EvNew')), 'relayed');
  assert.deepEqual(second.byId.get('beryl')!.relay.after(0, 10, second.inboxScope('beryl')).map(m => m.text), ['still unread', 'a new message']);
});

test('an unusable bots config holds the channels a removed bot left rows in, even when no assignment table exists yet', async t => {
  const { startSlackFleet, heldByFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const home = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = f.dir;
  t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
  const databasePath = join(f.dir, 'relay.sqlite');
  const gone = new SlackRelay({ databasePath, profileId: 'gone' });
  gone.enqueue(entry('CGONE0001', '1.1', 'left by a removed bot'));
  gone.close();
  const coordinator = new SlackRelay({ databasePath, profileId: PROFILE });
  t.after(() => coordinator.close());
  coordinator.enqueue(entry('CMAIN0001', '1.2', 'coordinator row'));
  mkdirSync(join(f.dir, 'profiles', PROFILE), { recursive: true });
  writeFileSync(join(f.dir, 'profiles', PROFILE, 'config.json'), '{ "bots": [1] }');
  const fleet = startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster: { botToken: 'xoxb-fake', operator }, warn: () => {} });
  assert.equal(fleet?.invalid, true);
  assert.deepEqual(heldByFleet(coordinator, fleet, () => {}), ['CGONE0001'], 'the removed bot channel is held; the coordinator own channel is not');
});

test('a legacy index the rebuilt table cannot hold is skipped and the relay still opens; the other indexes are kept', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'older.sqlite');
  const old = new DatabaseSync(databasePath);
  old.exec(`${OLDER_TABLE.replace('%s', ' ').replace('received_at TEXT NOT NULL', 'received_at TEXT NOT NULL, note TEXT')} CREATE UNIQUE INDEX slack_relay_once ON slack_relay(profile, delivery);
    CREATE INDEX slack_relay_by_note ON slack_relay(note); CREATE INDEX slack_relay_by_sender ON slack_relay(sender);
    INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at, note) VALUES ('main', 'Ev1', 'U', 'C0ONE', '1.1', 'kept', 'x', 'n')`);
  old.close();
  const relay = new SlackRelay({ databasePath, profileId: 'main' });
  t.after(() => relay.close());
  assert.deepEqual(relay.after(0, 10).map(m => m.text), ['kept']);
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'slack_relay'").all() as { name: string }[]).map(i => i.name);
  assert.ok(names.includes('slack_relay_by_sender') && names.includes('slack_relay_delivery') && !names.includes('slack_relay_by_note'), names.join());
});

test('a failed bots start with no configured channel does not claim channels are held; the held list comes from the database', async t => {
  const { startSlackFleet, heldByFleet } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const home = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = f.dir;
  t.after(() => { if (home === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = home; });
  const databasePath = join(f.dir, 'relay.sqlite');
  const seed = new DatabaseSync(databasePath);
  seed.exec("CREATE VIEW slack_assigned AS SELECT 'C0GONE' AS channel");
  seed.close();
  mkdirSync(join(f.dir, 'profiles', PROFILE), { recursive: true });
  writeFileSync(join(f.dir, 'profiles', PROFILE, 'config.json'), JSON.stringify({ bots: { atlas: { channels: [] } } }));
  const warnings: string[] = [];
  const fleet = startSlackFleet({ service: { endpoint: 'http://127.0.0.1:1', token, profileId: PROFILE }, databasePath, poster: { botToken: 'xoxb-fake', operator }, warn: text => warnings.push(text) });
  assert.equal(fleet?.invalid, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /the bots could not start/);
  assert.match(warnings[0]!, /no channel is configured/);
  assert.doesNotMatch(warnings[0]!, /channels are held out of task intake/);
  assert.deepEqual(heldByFleet({ heldChannels: () => [] }, fleet, text => warnings.push(text)), []);
  assert.equal(warnings.length, 1, 'an empty held list adds no warning');
});

test('a bot that ignores the end of its input gets SIGTERM and then SIGKILL, and a bot that closes after SIGTERM is not killed', async t => {
  const { startBotProcesses } = await import('../src/channels/slack-bots.ts');
  const { ChildProcess } = await import('node:child_process');
  const { PassThrough } = await import('node:stream');
  const killed: string[] = [];
  const spawned: InstanceType<typeof ChildProcess>[] = [];
  const processes = startBotProcesses('/unused', { endpoint: 'http://127.0.0.1:1', token }, () => {}, () => {
    const child = new ChildProcess();
    child.stdin = new PassThrough();
    child.kill = (signal?: NodeJS.Signals | number) => { killed.push(`${spawned.indexOf(child)}:${String(signal)}`); if (signal === 'SIGTERM' && spawned.indexOf(child) === 1) child.emit('close', 0); return true; };
    spawned.push(child);
    return child as never;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  processes.launch('atlas', bots.atlas, () => true);
  processes.launch('beryl', bots.beryl, () => true);
  processes.stop();
  t.mock.timers.tick(5_000);
  assert.deepEqual(killed, ['0:SIGTERM', '1:SIGTERM']);
  t.mock.timers.tick(5_000);
  assert.deepEqual(killed, ['0:SIGTERM', '1:SIGTERM', '0:SIGKILL'], 'only the bot that survived SIGTERM is killed');
});

test('an invalid bots config on a database with no assignment tables holds nothing, and a legacy database holds only what another profile still has queued', async t => {
  const f = channelFixture(); t.after(() => f.close());
  const empty = new SlackRelay({ databasePath: join(f.dir, 'fresh.sqlite'), profileId: PROFILE });
  t.after(() => empty.close());
  assert.deepEqual(empty.heldChannels(undefined, true), [], 'a first start with an invalid config has nothing to hold, and does not throw');
  assert.deepEqual(empty.heldChannels(new Set(['C0BOTONE12']), true), []);
  const legacyPath = join(f.dir, 'legacy.sqlite');
  const seed = new SlackRelay({ databasePath: legacyPath, profileId: 'atlas' });
  seed.enqueue(entry('C0LEGACY12', '1.1', 'oi'));
  seed.close();
  const raw = new DatabaseSync(legacyPath);
  raw.exec('DROP TABLE IF EXISTS slack_assigned; DROP TABLE IF EXISTS slack_adopted');
  raw.close();
  const legacy = new SlackRelay({ databasePath: legacyPath, profileId: PROFILE });
  t.after(() => legacy.close());
  assert.deepEqual(legacy.heldChannels(undefined, true), ['C0LEGACY12'], 'a channel another profile still has rows for is held');
  assert.deepEqual(legacy.heldChannels(), [], 'without the invalid-config flag nothing is held');
});

test('stopping the fleet ends what a bot started too, on POSIX', { skip: process.platform === 'win32' }, async t => {
  const { startBotProcesses } = await import('../src/channels/slack-bots.ts');
  const { spawn } = await import('node:child_process');
  let grandchild = 0;
  t.after(() => { try { process.kill(grandchild, 'SIGKILL'); } catch {} });
  const processes = startBotProcesses('/unused', { endpoint: 'http://127.0.0.1:1', token }, () => {}, () => {
    const child = spawn('sh', ['-c', 'sleep 300 & echo $!; wait'], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdout?.once('data', chunk => { grandchild = Number(String(chunk).trim()); });
    return child as never;
  });
  processes.launch('atlas', bots.atlas, () => false);
  const until = async (done: () => boolean) => { for (const end = Date.now() + 5_000; !done() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 20)); };
  const alive = () => { try { process.kill(grandchild, 0); return true; } catch { return false; } };
  await until(() => grandchild > 0);
  assert.ok(alive(), 'the grandchild runs before the stop');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  processes.stop();
  t.mock.timers.tick(5_000);
  t.mock.timers.reset();
  await until(() => !alive());
  assert.equal(alive(), false, 'SIGTERM reached the whole process group, not only the child');
});

test('migrating an older database warns with the number of duplicate rows it dropped, and stays quiet when there were none', async t => {
  const { reconcileSlackInbox } = await import('../src/channels/slack-relay.ts');
  const f = channelFixture(); t.after(() => f.close());
  const duplicated = (name: string, extra: number) => {
    const path = join(f.dir, name);
    const old = new DatabaseSync(path);
    old.exec(OLDER_TABLE.replace('%s', ''));
    const insert = old.prepare("INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', ?, 'U', 'C0ONE', '1.1', 'row', 'x')");
    insert.run('Ev1');
    for (let i = 0; i < extra; i++) insert.run('Ev1');
    insert.run('Ev2');
    old.close();
    return path;
  };
  const warnings: string[] = [];
  const relay = new SlackRelay({ databasePath: duplicated('relay.sqlite', 2), profileId: 'main', warn: text => warnings.push(text) });
  t.after(() => relay.close());
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /dropped 2 duplicate/);
  assert.deepEqual(relay.after(0, 10).map(m => m.text), ['row', 'row']);
  const again = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: 'main', warn: text => warnings.push(text) });
  t.after(() => again.close());
  assert.equal(warnings.length, 1, 'an already migrated database warns no more');
  const clean = new SlackRelay({ databasePath: duplicated('clean.sqlite', 0), profileId: 'main', warn: text => warnings.push(text) });
  t.after(() => clean.close());
  assert.equal(warnings.length, 1, 'no duplicate, no warning');
  const viaReconcile: string[] = [];
  reconcileSlackInbox(duplicated('reconcile.sqlite', 1), 'main', new Map(), new Set(), () => 0, text => viaReconcile.push(text));
  assert.equal(viaReconcile.length, 1);
  assert.match(viaReconcile[0]!, /dropped 1 duplicate/);
});

test('migrating an older database warns by name about an index it could not recreate, and keeps the rows', async t => {
  const f = channelFixture(); t.after(() => f.close());
  const path = join(f.dir, 'index-lost.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`${OLDER_TABLE.replace('%s', ' UNIQUE')} ALTER TABLE slack_relay ADD COLUMN legacy TEXT; CREATE INDEX slack_relay_legacy ON slack_relay(legacy);`);
  old.prepare("INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev1', 'U', 'C0ONE', '1.1', 'row', 'x')").run();
  old.close();
  const warnings: string[] = [];
  const relay = new SlackRelay({ databasePath: path, profileId: 'main', warn: text => warnings.push(text) });
  t.after(() => relay.close());
  assert.deepEqual(relay.after(0, 10).map(m => m.text), ['row']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /slack_relay_legacy/, 'the warning names the index that was lost');
});

test('a delivery stays a duplicate after its row is gone, and rows already in an older database count as seen', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'seen.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: 'main' });
  t.after(() => relay.close());
  assert.equal(relay.enqueue(entry('C0ONE', '1.1', 'first')), 'relayed');
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.exec('DELETE FROM slack_relay');
  assert.equal(relay.enqueue(entry('C0ONE', '1.1', 'first')), 'duplicate', 'a redelivery after the row was removed is not new');
  assert.equal(relay.enqueue(entry('C0TWO', '1.1', 'first')), 'relayed', 'the same id in another channel is another message');
  const older = join(f.dir, 'older-seen.sqlite');
  const old = new DatabaseSync(older);
  old.exec(`${OLDER_TABLE.replace('%s', '')} INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev9', 'U', 'C0ONE', '1.1', 'old', 'x')`);
  old.close();
  const migrated = new SlackRelay({ databasePath: older, profileId: 'main' });
  t.after(() => migrated.close());
  const gone = new DatabaseSync(older);
  t.after(() => gone.close());
  gone.exec('DELETE FROM slack_relay');
  assert.equal(migrated.enqueue({ ...entry('C0ONE', '1.1', 'old'), delivery: 'Ev9' }), 'duplicate', 'a row from before the seen list is remembered too');
});

test('migrating duplicate rows keeps every row whose content differs under a new delivery id, and drops only identical copies', t => {
  const f = channelFixture(); t.after(() => f.close());
  const path = join(f.dir, 'differing.sqlite');
  const old = new DatabaseSync(path);
  old.exec(OLDER_TABLE.replace('%s', ''));
  const insert = old.prepare("INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev1', 'U', 'C0ONE', ?, ?, 'x')");
  insert.run('1.1', 'original'); insert.run('1.1', 'original'); insert.run('1.2', 'different');
  old.close();
  const warnings: string[] = [];
  const relay = new SlackRelay({ databasePath: path, profileId: 'main', warn: text => warnings.push(text) });
  t.after(() => relay.close());
  assert.deepEqual(relay.after(0, 10).map(m => m.text), ['original', 'different'], 'the different message is not lost');
  assert.equal(relay.enqueue({ ...entry('C0ONE', '1.1', 'original'), delivery: 'Ev1' }), 'duplicate');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /dropped 1 duplicate/);
  assert.match(warnings[0]!, /kept 1 row\(s\) whose content differed/);
});

test('stopping bots survives a bot whose input cannot be closed, and every bot still gets its kill timers', async t => {
  const { startBotProcesses } = await import('../src/channels/slack-bots.ts');
  const { ChildProcess } = await import('node:child_process');
  const { PassThrough } = await import('node:stream');
  const killed: string[] = [];
  const spawned: InstanceType<typeof ChildProcess>[] = [];
  const warnings: string[] = [];
  const processes = startBotProcesses('/unused', { endpoint: 'http://127.0.0.1:1', token }, text => warnings.push(text), () => {
    const child = new ChildProcess();
    const input = new PassThrough();
    if (!spawned.length) input.end = (() => { throw new Error('write EPIPE'); }) as typeof input.end;
    child.stdin = input;
    child.kill = (signal?: NodeJS.Signals | number) => { killed.push(`${spawned.indexOf(child)}:${String(signal)}`); return true; };
    spawned.push(child);
    return child as never;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  processes.launch('atlas', bots.atlas, () => true);
  processes.launch('beryl', bots.beryl, () => true);
  assert.doesNotThrow(() => processes.stop());
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /atlas.*EPIPE.*SIGTERM/);
  t.mock.timers.tick(5_000);
  assert.deepEqual(killed, ['0:SIGTERM', '1:SIGTERM']);
});

test('the inbox route records a bot cursor only up to the newest row of that bot, not of another profile', async t => {
  const f = channelFixture(); t.after(() => f.close());
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const databasePath = join(f.dir, 'relay.sqlite');
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} });
  t.after(() => fleet.close());
  const coordinatorRelay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => coordinatorRelay.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay: coordinatorRelay, bots: fleet } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  fleet.enqueue(entry('CATLAS', '1.1', 'atlas row'));
  fleet.enqueue(entry('CBERYL', '2.1', 'beryl row'));
  fleet.enqueue(entry('CBERYL', '2.2', 'another beryl row'));
  const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/inbox?after=3`, { headers: { Authorization: `Bearer ${fleet.byId.get('atlas')!.token}`, 'X-OptChat-Bot': 'atlas' } });
  assert.equal(response.status, 200);
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  assert.equal((db.prepare("SELECT seq FROM slack_acked WHERE profile = 'atlas'").get() as { seq: number }).seq, 1, 'atlas owns row 1 only, so it cannot confirm rows 2 and 3');
});

test('a handoff stays a duplicate for its profile after its row is gone, and the same id for another profile is new', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'handoff-seen.sqlite');
  const atlas = new SlackRelay({ databasePath, profileId: 'atlas' }); t.after(() => atlas.close());
  const beryl = new SlackRelay({ databasePath, profileId: 'beryl' }); t.after(() => beryl.close());
  const handoff = { delivery: 'handoff-1', sender: 'main', channel: HANDOFF_CHANNEL, ts: '1.1', text: 'take over' };
  assert.equal(atlas.enqueue(handoff), 'relayed');
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.exec('DELETE FROM slack_relay');
  assert.equal(atlas.enqueue(handoff), 'duplicate');
  assert.equal(beryl.enqueue(handoff), 'relayed');
});

test('the migration remembers the original delivery id of a renamed row, so its redelivery is a duplicate', t => {
  const f = channelFixture(); t.after(() => f.close());
  const path = join(f.dir, 'renamed-seen.sqlite');
  const old = new DatabaseSync(path);
  old.exec(OLDER_TABLE.replace('%s', ''));
  const insert = old.prepare("INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev1', 'U', 'C0ONE', ?, ?, 'x')");
  insert.run('1.1', 'original'); insert.run('1.2', 'different');
  old.close();
  const relay = new SlackRelay({ databasePath: path, profileId: 'main', warn: () => {} });
  t.after(() => relay.close());
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec('DELETE FROM slack_relay');
  assert.equal(relay.enqueue({ ...entry('C0ONE', '1.1', 'original'), delivery: 'Ev1' }), 'duplicate');
});

test('remembered deliveries older than thirty days are forgotten when the relay opens, newer ones are kept', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'retention.sqlite');
  const day = 24 * 60 * 60 * 1000;
  let now = Date.UTC(2025, 0, 1);
  const first = new SlackRelay({ databasePath, profileId: 'main', now: () => now });
  first.enqueue(entry('C0ONE', '1.1', 'old'));
  now += 20 * day;
  first.enqueue(entry('C0ONE', '2.1', 'newer'));
  first.close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.exec('DELETE FROM slack_relay');
  now += 15 * day;
  const reopened = new SlackRelay({ databasePath, profileId: 'main', now: () => now });
  t.after(() => reopened.close());
  assert.equal(reopened.enqueue(entry('C0ONE', '1.1', 'old')), 'relayed', 'thirty-five days later the old delivery is forgotten');
  assert.equal(reopened.enqueue(entry('C0ONE', '2.1', 'newer')), 'duplicate', 'fifteen days later the newer one is still remembered');
});

test('a message moved to a new owner by a channel change stays a duplicate after its rows are gone', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'moved-seen.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CMOVE'] } } });
  assert.equal(first.enqueue(entry('CMOVE', '1.1', 'moved')), 'relayed');
  first.close();
  const second = createSlackBots({ ...options, bots: { beryl: { channels: ['CMOVE'] } } }); t.after(() => second.close());
  assert.deepEqual(second.byId.get('beryl')!.relay.after(0, 10, second.inboxScope('beryl')).map(m => m.text), ['moved']);
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.exec('DELETE FROM slack_relay');
  assert.equal(second.enqueue(entry('CMOVE', '1.1', 'moved')), 'duplicate');
});

test('a delivery handed to a new channel owner is remembered from the handoff on, not from its old sighting', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'renewed-seen.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CMOVE'] } } });
  assert.equal(first.enqueue(entry('CMOVE', '1.1', 'moved')), 'relayed');
  first.close();
  const day = 24 * 60 * 60 * 1000;
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.prepare("UPDATE slack_seen SET at = ? WHERE profile = 'atlas'").run(Date.now() - 29 * day);
  const before = Date.now();
  const second = createSlackBots({ ...options, bots: { beryl: { channels: ['CMOVE'] } } }); t.after(() => second.close());
  const copied = db.prepare("SELECT at FROM slack_seen WHERE profile = 'beryl' AND channel = 'CMOVE'").get() as { at: number } | undefined;
  assert.ok(copied, 'the new owner remembers the delivery');
  assert.ok(copied.at >= before, 'the copy starts its thirty days at the handoff, so a late redelivery is still a duplicate');
});

test('a handoff copies remembered deliveries only for channels a bot ever owned, never from a profile that saw an unrelated channel', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'seen-scope.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CMOVE'] } } });
  assert.equal(first.enqueue(entry('CMOVE', '1.1', 'moved')), 'relayed');
  first.close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.prepare("INSERT INTO slack_seen (profile, delivery, channel, at) VALUES ('ghost', 'stray', 'CNEVER', ?), (?, 'old-main', 'CMOVE', ?)").run(Date.now(), PROFILE, Date.now());
  const second = createSlackBots({ ...options, bots: { beryl: { channels: ['CMOVE'] } } }); t.after(() => second.close());
  const copied = (profile: string) => (db.prepare('SELECT delivery, channel FROM slack_seen WHERE profile = ? ORDER BY delivery').all(profile) as { delivery: string; channel: string }[]).map(r => `${r.channel}:${r.delivery}`);
  assert.deepEqual(copied('beryl'), ['CMOVE:1.1', 'CMOVE:old-main'], 'the new owner gets what the previous owners saw on its channel');
  assert.deepEqual(copied(PROFILE), ['CMOVE:old-main'], 'the coordinator gets nothing from a profile that saw a channel no bot ever owned');
});

test('a second answer is declined only against the first answer of the same profile', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'decline-profile.sqlite');
  const main = new SlackRelay({ databasePath, profileId: 'main' }); t.after(() => main.close());
  const beryl = new SlackRelay({ databasePath, profileId: 'beryl' }); t.after(() => beryl.close());
  const idle = { nameOf: () => null } as unknown as Parameters<SlackRelay['attach']>[0];
  main.attach(idle); beryl.attach(idle);
  assert.equal(main.enqueue({ delivery: 'Tap1', sender: operator, channel: 'D0OWNER', ts: '1.1', text: 'first' }), 'relayed');
  const second = { delivery: 'Tap1', channel: 'D0OWNER', ts: '2.2', thread: '1.0' };
  assert.equal(beryl.declineSecondAnswer(second, 'already answered'), false, 'a row of another profile is no first answer');
  assert.equal(main.declineSecondAnswer(second, 'already answered'), true, 'the profile that took the first answer declines the second');
});

test('a database from before slack_assigned still hands a removed bot its remembered deliveries back', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'seen-legacy.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CGONE'] } } });
  assert.equal(first.enqueue(entry('CGONE', '1.1', 'seen by a bot')), 'relayed');
  first.close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.exec('DROP TABLE slack_assigned; DROP TABLE slack_adopted');
  const second = createSlackBots({ ...options, bots: { beryl: { channels: ['CNEW'] } } }); t.after(() => second.close());
  const seen = (db.prepare('SELECT delivery FROM slack_seen WHERE profile = ? AND channel = ?').all(PROFILE, 'CGONE') as { delivery: string }[]).map(r => r.delivery);
  assert.deepEqual(seen, ['1.1'], 'the coordinator, who owns the channel again, remembers what the removed bot saw');
});

test('a handoff does not redeliver a row whose id the new owner already consumed, and moves the rest', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'handoff-consumed.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CMOVE'] } } });
  assert.equal(first.enqueue(entry('CMOVE', '1.1', 'consumed by beryl before')), 'relayed');
  assert.equal(first.enqueue(entry('CMOVE', '2.2', 'still unread')), 'relayed');
  first.close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.prepare("INSERT INTO slack_seen (profile, delivery, channel, at) VALUES ('beryl', '1.1', 'CMOVE', ?)").run(Date.now());
  const second = createSlackBots({ ...options, bots: { beryl: { channels: ['CMOVE'] } } }); t.after(() => second.close());
  assert.deepEqual(second.byId.get('beryl')!.relay.after(0, 10, second.inboxScope('beryl')).map(m => m.text), ['still unread'], 'the id beryl already consumed is not delivered again');
  const keptByAtlas = (db.prepare("SELECT delivery FROM slack_seen WHERE profile = 'atlas' AND channel = 'CMOVE' ORDER BY delivery").all() as { delivery: string }[]).map(r => r.delivery);
  assert.deepEqual(keptByAtlas, ['1.1'], 'the old owner forgets only the id of the row that moved, not the one the new owner had already consumed');
});

test('an unread row that goes to another bot and comes back before it was read is delivered, not dropped as already seen', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'handoff-back.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const open = (bots: Record<string, { channels: string[] }>) => createSlackBots({ ...options, bots });
  const atlas = open({ atlas: { channels: ['CBACK'] } });
  assert.equal(atlas.enqueue(entry('CBACK', '1.1', 'unread twice moved')), 'relayed');
  atlas.close();
  open({ beryl: { channels: ['CBACK'] } }).close();
  const again = open({ atlas: { channels: ['CBACK'] } }); t.after(() => again.close());
  assert.deepEqual(again.byId.get('atlas')!.relay.after(0, 10, again.inboxScope('atlas')).map(m => m.text), ['unread twice moved']);
});

test('an unread row survives several owner changes through a third bot and back, and is delivered once', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'handoff-cycle.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const open = (bots: Record<string, { channels: string[] }>) => createSlackBots({ ...options, bots });
  const first = open({ atlas: { channels: ['CCYCLE'] } });
  assert.equal(first.enqueue(entry('CCYCLE', '1.1', 'travels')), 'relayed');
  first.close();
  for (const id of ['beryl', 'cobalt', 'atlas', 'beryl', 'atlas', 'cobalt', 'atlas']) open({ [id]: { channels: ['CCYCLE'] } }).close();
  const last = open({ atlas: { channels: ['CCYCLE'] } }); t.after(() => last.close());
  assert.deepEqual(last.byId.get('atlas')!.relay.after(0, 10, last.inboxScope('atlas')).map(m => m.text), ['travels']);
  assert.equal(last.enqueue(entry('CCYCLE', '1.1', 'travels')), 'duplicate');
});

test('a message moved to another bot, read and pruned there, is still a duplicate when the channel goes back and Slack redelivers it', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'handoff-read-back.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const open = (bots: Record<string, { channels: string[] }>) => createSlackBots({ ...options, bots });
  const atlas = open({ atlas: { channels: ['CRBACK'] } });
  assert.equal(atlas.enqueue(entry('CRBACK', '1.1', 'moves, is read by beryl')), 'relayed');
  atlas.close();
  const beryl = open({ beryl: { channels: ['CRBACK'] } });
  const read = beryl.byId.get('beryl')!.relay.after(0, 10, beryl.inboxScope('beryl'));
  assert.deepEqual(read.map(m => m.text), ['moves, is read by beryl']);
  beryl.byId.get('beryl')!.relay.acknowledge('beryl', read[0]!.seq);
  beryl.close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.prepare('DELETE FROM slack_relay WHERE profile = ?').run('beryl');
  const again = open({ atlas: { channels: ['CRBACK'] } }); t.after(() => again.close());
  assert.equal(again.enqueue(entry('CRBACK', '1.1', 'moves, is read by beryl')), 'duplicate', 'atlas gets the id back from beryl, so the redelivery does not run the message twice');
  assert.equal(again.byId.get('atlas')!.relay.after(0, 10, again.inboxScope('atlas')).length, 0);
});

test('a bot whose cursor file is missing and whose database has no slack_acked gets the same rows after a move as it would read itself', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'no-cursor.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CNOCUR'] } } });
  first.enqueue(entry('CNOCUR', '1.1', 'one')); first.enqueue(entry('CNOCUR', '2.2', 'two'));
  const ownRead = first.byId.get('atlas')!.relay.after(0, 10, first.inboxScope('atlas')).map(m => m.text);
  first.close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.exec('DROP TABLE slack_acked');
  const second = createSlackBots({ ...options, bots: { beryl: { channels: ['CNOCUR'] } } }); t.after(() => second.close());
  assert.deepEqual(second.byId.get('beryl')!.relay.after(0, 10, second.inboxScope('beryl')).map(m => m.text), ownRead, 'no usable checkpoint means the old owner would read these rows again too: the move adds no second delivery');
  assert.deepEqual(ownRead, ['one', 'two']);
});

test('a legacy database lends a removed bot\'s remembered ids to its channels only, never to the handoff pseudo-channel, and moves no row for it', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'legacy-handoff.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CGONE'] } } });
  first.enqueue(entry('CGONE', '1.1', 'seen'));
  assert.equal(first.handoff(PROFILE, 'atlas', 'summary'), true);
  first.close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.exec('DROP TABLE slack_assigned; DROP TABLE slack_adopted');
  const second = createSlackBots({ ...options, bots: {} }); t.after(() => second.close());
  const assigned = (db.prepare('SELECT channel FROM slack_assigned').all() as { channel: string }[]).map(r => r.channel);
  assert.deepEqual(assigned, ['CGONE'], 'only a channel a bot saw is inherited');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM slack_seen WHERE profile = ? AND channel = 'optchat-handoff'").get(PROFILE) as { n: number }).n, 0, 'no handoff id reaches the coordinator');
});

test('starting again with no owner change creates no slack_seen row and renews no timestamp', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'steady.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const open = (bots: Record<string, { channels: string[] }>) => createSlackBots({ ...options, bots });
  const first = open({ atlas: { channels: ['CSTEADY'] } });
  first.enqueue(entry('CSTEADY', '1.1', 'one')); first.enqueue(entry('CSTEADY', '2.2', 'two'));
  first.close();
  open({ beryl: { channels: ['CSTEADY'] } }).close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  const snapshot = () => JSON.stringify(db.prepare('SELECT profile, delivery, channel, at FROM slack_seen ORDER BY profile, channel, delivery').all());
  const settled = snapshot();
  for (let run = 0; run < 2; run += 1) {
    await new Promise(done => setTimeout(done, 15));
    open({ beryl: { channels: ['CSTEADY'] } }).close();
    assert.equal(snapshot(), settled, `restart ${run + 1} left slack_seen as it was`);
  }
});

test('removing every bot gives the coordinator only the ids the removed bots saw, adds no message row, and delivers new messages', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'removed-all.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CGONE'] } } });
  first.enqueue(entry('CGONE', '1.1', 'consumed by atlas'));
  const atlasRead = first.byId.get('atlas')!.relay.after(0, 10, first.inboxScope('atlas'));
  first.byId.get('atlas')!.relay.acknowledge('atlas', Math.max(...atlasRead.map(m => m.seq)));
  first.close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  const rowsBefore = (db.prepare('SELECT COUNT(*) AS n FROM slack_relay').get() as { n: number }).n;
  const second = createSlackBots({ ...options, bots: {} }); t.after(() => second.close());
  const mainSeen = (db.prepare('SELECT delivery FROM slack_seen WHERE profile = ? AND channel = ?').all(PROFILE, 'CGONE') as { delivery: string }[]).map(r => r.delivery);
  assert.deepEqual(mainSeen, ['1.1'], 'the coordinator remembers what the removed bot saw');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM slack_relay WHERE profile = ?').get(PROFILE) as { n: number }).n, 0, 'no message row appears for the coordinator');
  assert.ok((db.prepare('SELECT COUNT(*) AS n FROM slack_relay').get() as { n: number }).n <= rowsBefore);
});

test('opening a relay seeds slack_seen from the rows of an older slack_relay it rebuilds, also when slack_seen already exists', async t => {
  const f = channelFixture(); t.after(() => f.close());
  const path = join(f.dir, 'seen-rebuild.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`${OLDER_TABLE.replace('%s', ' UNIQUE')} CREATE TABLE slack_seen (profile TEXT NOT NULL, delivery TEXT NOT NULL, channel TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (profile, delivery, channel));`);
  old.prepare("INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev1', 'U', 'C0ONE', '1.1', 'row', 'x')").run();
  old.close();
  const relay = new SlackRelay({ databasePath: path, profileId: 'main' }); t.after(() => relay.close());
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT profile, delivery, channel FROM slack_seen').all().map(r => `${r.profile}:${r.channel}:${r.delivery}`), ['main:C0ONE:Ev1']);
});

test('the retention prune of remembered deliveries has an index on their time', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'seen-index.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: 'main' }); t.after(() => relay.close());
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  const indexed = (db.prepare("PRAGMA index_list('slack_seen')").all() as { name: string }[]).map(({ name }) => (db.prepare(`PRAGMA index_info('${name}')`).all() as { name: string }[]).map(c => c.name).join(','));
  assert.ok(indexed.includes('at'), `an index on slack_seen(at) exists, found ${JSON.stringify(indexed)}`);
  assert.match((db.prepare('EXPLAIN QUERY PLAN DELETE FROM slack_seen WHERE at < ?').all(0) as { detail: string }[]).map(r => r.detail).join(' '), /USING (COVERING )?INDEX/, 'the prune is not a table scan');
});

test('a delivery is remembered per profile: the same id and channel in another profile is a new message', t => {
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'per-profile.sqlite');
  const atlas = new SlackRelay({ databasePath, profileId: 'atlas' }); t.after(() => atlas.close());
  const beryl = new SlackRelay({ databasePath, profileId: 'beryl' }); t.after(() => beryl.close());
  assert.equal(atlas.enqueue(entry('C0ONE', '1.1', 'first')), 'relayed');
  assert.equal(atlas.enqueue(entry('C0ONE', '1.1', 'first')), 'duplicate');
  assert.equal(beryl.enqueue(entry('C0ONE', '1.1', 'first')), 'relayed');
});

test('a kill that throws does not escape the stop timers, and the SIGKILL still follows a failed SIGTERM', async t => {
  const { startBotProcesses } = await import('../src/channels/slack-bots.ts');
  const { ChildProcess } = await import('node:child_process');
  const { PassThrough } = await import('node:stream');
  const signals: string[] = [];
  const warnings: string[] = [];
  const processes = startBotProcesses('/unused', { endpoint: 'http://127.0.0.1:1', token }, text => warnings.push(text), () => {
    const child = new ChildProcess();
    child.stdin = new PassThrough();
    child.kill = (signal?: NodeJS.Signals | number) => { signals.push(String(signal)); if (signal === 'SIGTERM') throw new Error('kill EPERM'); return true; };
    return child as never;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  processes.launch('atlas', bots.atlas, () => true);
  processes.stop();
  assert.doesNotThrow(() => t.mock.timers.tick(5_000));
  assert.doesNotThrow(() => t.mock.timers.tick(5_000));
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.match(warnings.join('\n'), /atlas.*EPERM/);
});

test('the migration also remembers the renamed delivery id of a kept differing row', t => {
  const f = channelFixture(); t.after(() => f.close());
  const path = join(f.dir, 'renamed-id-seen.sqlite');
  const old = new DatabaseSync(path);
  old.exec(OLDER_TABLE.replace('%s', ''));
  const insert = old.prepare("INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('main', 'Ev1', 'U', 'C0ONE', ?, ?, 'x')");
  insert.run('1.1', 'original'); insert.run('1.2', 'different');
  old.close();
  const relay = new SlackRelay({ databasePath: path, profileId: 'main', warn: () => {} });
  t.after(() => relay.close());
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const kept = (db.prepare('SELECT delivery FROM slack_relay ORDER BY seq').all() as { delivery: string }[]).map(r => r.delivery);
  db.exec('DELETE FROM slack_relay');
  for (const delivery of kept) assert.equal(relay.enqueue({ ...entry('C0ONE', '1.1', 'x'), delivery }), 'duplicate', delivery);
});

test('a handoff above the byte cap is refused by the relay instead of being cut, and queues nothing', t => {
  const f = channelFixture(); t.after(() => f.close());
  const relay = new SlackRelay({ databasePath: join(f.dir, 'cap.sqlite'), profileId: 'atlas' });
  t.after(() => relay.close());
  const handoff = (text: string, delivery: string) => ({ delivery, sender: 'main', channel: HANDOFF_CHANNEL, ts: '', text });
  assert.throws(() => relay.enqueue(handoff('x'.repeat(8 * 1024 + 1), 'big')), /larger than/);
  assert.deepEqual(relay.after(0, 10), []);
  assert.equal(relay.enqueue(handoff('x'.repeat(8 * 1024), 'fits')), 'relayed');
  assert.equal(relay.after(0, 10)[0]?.text.length, 8 * 1024);
});

test('a channel that changes owner passes on the deliveries its old owner saw, even when their rows are gone', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'moved-gone.sqlite');
  const options = { databasePath, profileId: PROFILE, token, profileDirectory: (id: string) => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {} };
  const first = createSlackBots({ ...options, bots: { atlas: { channels: ['CGONE'] } } });
  assert.equal(first.enqueue(entry('CGONE', '1.1', 'read by atlas', 'EvGone')), 'relayed');
  first.close();
  const db = new DatabaseSync(databasePath);
  t.after(() => db.close());
  db.exec('DELETE FROM slack_relay');
  const second = createSlackBots({ ...options, bots: { beryl: { channels: ['CGONE'] } } }); t.after(() => second.close());
  assert.equal(second.enqueue(entry('CGONE', '1.1', 'read by atlas', 'EvGone')), 'duplicate');
});

test('the default poster sends the configured persona, and nothing extra without one', async () => {
  const sent = async (persona?: { name?: string; icon?: string }) => {
    const posts: Record<string, unknown>[] = [];
    const fetchSlack: typeof fetch = async (url, init) => {
      if (String(url).endsWith('conversations.open')) return Response.json({ ok: true, channel: { id: 'D0BOTDM' } });
      const body = JSON.parse(String(init?.body)); posts.push(body); return Response.json({ ok: true, ts: '1793000000.1', channel: body.channel }); };
    await new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: fetchSlack, ...(persona ? { persona } : {}) }).send('hello');
    return posts.map(({ username, icon_emoji, icon_url }) => [username, icon_emoji, icon_url]);
  };
  assert.deepEqual(await sent({ name: 'Jarvis', icon: ':robot_face:' }), [['Jarvis', ':robot_face:', undefined]]);
  assert.deepEqual(await sent({ icon: 'https://example.test/jarvis.png' }), [[undefined, undefined, 'https://example.test/jarvis.png']]);
  assert.deepEqual(await sent(), [[undefined, undefined, undefined]]);
});

test('a persona DM goes to the bot DM channel, never to the user id (Slack would route it to the Slackbot notifications DM)', async () => {
  const posts: string[] = [];
  let opened = 0;
  const fetchSlack: typeof fetch = async (url, init) => {
    if (String(url).endsWith('conversations.open')) { opened++; return Response.json({ ok: true, channel: { id: 'D0BOTDM' } }); }
    const body = JSON.parse(String(init?.body)); posts.push(body.channel);
    return Response.json({ ok: true, ts: '1793000000.1', channel: body.channel });
  };
  const poster = new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: fetchSlack, persona: { name: 'Jarvis' } });
  await poster.send('one');
  await poster.send('two');
  assert.deepEqual(posts, ['D0BOTDM', 'D0BOTDM']);
  assert.equal(opened, 1);
});

test('a persona send is refused, not misdelivered, when the bot DM cannot be opened, and retries the open next time', async () => {
  const posts: unknown[] = [];
  let opens = 0;
  const fetchSlack: typeof fetch = async (url, init) => {
    if (String(url).endsWith('conversations.open')) { opens++; return Response.json(opens === 1 ? { ok: false, error: 'missing_scope' } : { ok: true, channel: { id: 'D0BOTDM' } }); }
    posts.push(JSON.parse(String(init?.body)).channel);
    return Response.json({ ok: true, ts: '1793000000.1', channel: 'D0BOTDM' });
  };
  const poster = new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: fetchSlack, persona: { name: 'Jarvis' } });
  await assert.rejects(poster.send('one'), /slack_missing_scope/);
  assert.deepEqual(posts, []);
  await poster.send('two');
  assert.deepEqual(posts, ['D0BOTDM']);
  assert.equal(opens, 2);
});

test('GET /v1/fleet lists each bot with name, icon, channels and process state, never tokens or tool config', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => relay.close());
  const config = { ...bots, beryl: { ...bots.beryl, tools: { deny: ['bash'] }, envAllow: ['SECRET_NAME'] } };
  const fleet = createSlackBots({ bots: config, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator }, launch: () => {}, running: id => id === 'atlas' });
  t.after(() => fleet.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay, bots: fleet } });
  server.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/fleet`;
  assert.equal((await fetch(base)).status, 401);
  assert.equal((await fetch(base, { headers: { authorization: `Bearer ${token}`, 'x-optchat-bot': 'atlas' } })).status, 401);
  assert.equal((await fetch(base, { headers: { authorization: `Bearer ${fleet.byId.get('atlas')!.token}`, 'x-optchat-bot': 'atlas' } })).status, 404, 'a bot never reads the whole fleet');
  const [first] = fleet.status();
  first!.channels.push('CMUTATED');
  assert.deepEqual(config.atlas.channels, ['CATLAS'], 'the panel gets a copy of the channels');
  const response = await fetch(base, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.deepEqual(JSON.parse(text), {
    coordinator: PROFILE,
    bots: [
      { id: 'atlas', name: 'Atlas', icon: ':compass:', channels: ['CATLAS'], running: true, busy: null, unread: false },
      { id: 'beryl', name: 'Beryl', icon: 'https://example.test/beryl.png', channels: ['CBERYL'], running: false, busy: null, unread: false },
    ],
  });
  for (const secret of [token, 'xoxb-fake', 'SECRET_NAME', 'bash']) assert.ok(!text.includes(secret), `fleet JSON leaks ${secret}`);
  const inbox = (busy: string) => fetch(`${base.replace('/v1/fleet', '')}/v1/slack/inbox?after=0${busy}`, { headers: { authorization: `Bearer ${fleet.byId.get('atlas')!.token}`, 'x-optchat-bot': 'atlas' } });
  const atlas = async () => (await (await fetch(base, { headers: { authorization: `Bearer ${token}` } })).json()).bots[0].busy;
  assert.equal((await inbox('&busy=1')).status, 200);
  assert.equal(await atlas(), true, 'a read made during a turn marks the bot as working');
  assert.equal((await inbox('')).status, 200);
  assert.equal(await atlas(), false, 'a read made between turns marks the bot as idle');
});

test('GET /v1/fleet answers an empty fleet when no bots are configured', async t => {
  const f = channelFixture(); t.after(() => f.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE });
  server.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/fleet`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual(await response.json(), { coordinator: PROFILE, bots: [] });
});

test('x-optchat-bot read and download routes enforce strict channel ownership in slack.bots.owners', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => relay.close());
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://files.slack.com/')) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (url.endsWith('conversations.info')) return Response.json({ ok: true, channel: { is_channel: true, is_private: false } });
    if (url.endsWith('conversations.replies')) {
      return Response.json({ ok: true, has_more: false, messages: [{ ts: '1793000000.000100', user: 'U0ALICE', user_profile: { display_name: 'Alice' }, text: 'root' }] });
    }
    if (url.endsWith('conversations.history')) {
      return Response.json({ ok: true, has_more: false, messages: [{ ts: '1793000000.000100', user: 'U0ALICE', user_profile: { display_name: 'Alice' }, text: 'msg' }] });
    }
    if (url.endsWith('conversations.list')) {
      return Response.json({
        ok: true,
        channels: [
          { id: 'CATLAS', name: 'atlas', is_private: false, is_im: false, is_member: true },
          { id: 'CBERYL', name: 'beryl', is_private: false, is_im: false, is_member: true },
          { id: 'CMAIN', name: 'main', is_private: false, is_im: false, is_member: true },
          { id: 'D0OWNER', is_private: false, is_im: true, is_member: true },
        ],
      });
    }
    return Response.json({ ok: true });
  };
  const poster = new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: fakeFetch });
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator, fetch: fakeFetch }, launch: () => {} });
  t.after(() => fleet.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay, poster, filesDir: f.dir, bots: fleet } });
  server.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const atlasToken = fleet.byId.get('atlas')!.token;
  const botPost = (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${atlasToken}`, 'x-optchat-bot': 'atlas', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  assert.equal((await botPost('/v1/slack/fetch', { channel: 'CATLAS', ts: '1793000000.000100', thread: '1793000000.000100' })).status, 200);
  assert.equal((await botPost('/v1/slack/thread', { channel: 'CATLAS', thread: '1793000000.000100', limit: 20 })).status, 200);
  assert.equal((await botPost('/v1/slack/history', { channel: 'CATLAS', limit: 50 })).status, 200);
  assert.equal((await botPost('/v1/slack/download', { channel: 'CATLAS', url: 'https://files.slack.com/files-pri/T1-F1/a.png', name: 'a.png' })).status, 200);

  const channelsRes = await botPost('/v1/slack/channels', { types: 'public_channel,private_channel,im' });
  assert.equal(channelsRes.status, 200);
  assert.deepEqual((await channelsRes.json()).channels.map((c: any) => c.id), ['CATLAS'], 'bot sees only its owned channel, never DMs or other channels');

  for (const forbidden of ['CBERYL', 'CMAIN', 'D0OWNER']) {
    assert.equal((await botPost('/v1/slack/fetch', { channel: forbidden, ts: '1793000000.000100', thread: '1793000000.000100' })).status, 403, `fetch ${forbidden}`);
    assert.equal((await botPost('/v1/slack/thread', { channel: forbidden, thread: '1793000000.000100' })).status, 403, `thread ${forbidden}`);
    assert.equal((await botPost('/v1/slack/history', { channel: forbidden })).status, 403, `history ${forbidden}`);
    assert.equal((await botPost('/v1/slack/download', { channel: forbidden, url: 'https://files.slack.com/files-pri/T1-F1/a.png', name: 'a.png' })).status, 403, `download ${forbidden}`);
  }
  assert.equal((await botPost('/v1/slack/download', { url: 'https://files.slack.com/files-pri/T1-F1/a.png', name: 'a.png' })).status, 400, 'bot download without channel is refused');
  assert.equal((await botPost('/v1/slack/home', {})).status, 404, 'unlisted routes stay blocked for project bots');
});

test('fleet bots can download files by fileId only from channels they own', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture();
  const databasePath = join(f.dir, 'relay.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE });
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://files.slack.com/')) {
      return new Response(new Uint8Array([7, 8, 9]), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
    if (url.endsWith('files.info')) {
      if (body.file === 'F0ATLAS') {
        return Response.json({
          ok: true,
          file: { id: 'F0ATLAS', name: 'atlas.png', mimetype: 'image/png', size: 3, url_private_download: 'https://files.slack.com/files-pri/T1-F0ATLAS/atlas.png', channels: ['CATLAS'] },
        });
      }
      if (body.file === 'F0BERYL') {
        return Response.json({
          ok: true,
          file: { id: 'F0BERYL', name: 'beryl.png', mimetype: 'image/png', size: 3, url_private_download: 'https://files.slack.com/files-pri/T1-F0BERYL/beryl.png', channels: ['CBERYL'] },
        });
      }
      return Response.json({ ok: false, error: 'file_not_found' });
    }
    if (url.endsWith('conversations.info')) {
      return Response.json({ ok: true, channel: { is_channel: true, is_private: false } });
    }
    return Response.json({ ok: true });
  };
  const poster = new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: fakeFetch });
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator, fetch: fakeFetch }, launch: () => {} });
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay, poster, filesDir: f.dir, bots: fleet } });
  server.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    fleet.close();
    relay.close();
    f.close();
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const atlasToken = fleet.byId.get('atlas')!.token;
  const botPost = (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${atlasToken}`, 'x-optchat-bot': 'atlas', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const ownExplicit = await botPost('/v1/slack/download', { fileId: 'F0ATLAS', channel: 'CATLAS' });
  assert.equal(ownExplicit.status, 200);
  assert.equal((await ownExplicit.json()).name, 'atlas.png');

  const ownInferred = await botPost('/v1/slack/download', { fileId: 'F0ATLAS' });
  assert.equal(ownInferred.status, 200);

  assert.equal((await botPost('/v1/slack/download', { fileId: 'F0BERYL', channel: 'CBERYL' })).status, 403, 'unowned explicit channel is forbidden');
  assert.equal((await botPost('/v1/slack/download', { fileId: 'F0BERYL' })).status, 403, 'file only in unowned channel is forbidden when channel is omitted');
  assert.equal((await botPost('/v1/slack/download', { fileId: 'F0BERYL', channel: 'CATLAS' })).status, 403, 'spoofing owned channel for file in unowned channel is forbidden');
});

test('fleet bots can execute Slack actions on owned channels and receive 403 on unowned channels', async t => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture(); t.after(() => f.close());
  const databasePath = join(f.dir, 'relay.sqlite');
  const relay = new SlackRelay({ databasePath, profileId: PROFILE }); t.after(() => relay.close());
  const calls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url.split('/').pop() ?? url);
    if (url.endsWith('conversations.info')) return Response.json({ ok: true, channel: { is_channel: true, is_private: false } });
    if (url.endsWith('reactions.get')) {
      return Response.json({ ok: true, message: { reactions: [{ name: 'eyes', count: 1, users: ['U0OWNER'] }] } });
    }
    if (url.endsWith('pins.list')) {
      return Response.json({ ok: true, items: [{ type: 'message', channel: 'CATLAS', message: { ts: '1793000000.000100', text: 'pinned', user: 'U0BOT' } }] });
    }
    if (url.endsWith('users.info')) {
      return Response.json({ ok: true, user: { id: 'U0OWNER', name: 'lucas', real_name: 'Lucas', profile: { display_name: 'lucas' } } });
    }
    if (url.endsWith('emoji.list')) {
      return Response.json({ ok: true, emoji: { shipit: 'https://emoji.slack-edge.com/shipit.png' } });
    }
    return Response.json({ ok: true });
  };
  const poster = new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: fakeFetch });
  const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator, fetch: fakeFetch }, launch: () => {} });
  t.after(() => fleet.close());
  const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay, poster, filesDir: f.dir, bots: fleet } });
  server.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const atlas = fleet.byId.get('atlas')!;
  const botPost = (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${atlas.token}`, 'x-optchat-bot': 'atlas', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const ts = '1793000000.000100';
  const routes: [string, (channel: string) => Record<string, unknown>][] = [
    ['/v1/slack/update', channel => ({ channel, ts, text: 'edited by atlas' })],
    ['/v1/slack/delete', channel => ({ channel, ts })],
    ['/v1/slack/react', channel => ({ channel, ts, name: 'eyes', remove: false })],
    ['/v1/slack/reactions', channel => ({ channel, ts })],
    ['/v1/slack/pin', channel => ({ channel, ts })],
    ['/v1/slack/unpin', channel => ({ channel, ts })],
    ['/v1/slack/pins', channel => ({ channel })],
  ];

  for (const [path, makeBody] of routes) {
    assert.equal((await botPost(path, makeBody('CATLAS'))).status, 200, `${path} allowed on owned channel`);
    for (const forbidden of ['CBERYL', 'CMAIN', 'D0OWNER']) {
      assert.equal((await botPost(path, makeBody(forbidden))).status, 403, `${path} forbidden on ${forbidden}`);
    }
  }
  const memberRes = await botPost('/v1/slack/member', { user: 'U0OWNER' });
  assert.equal(memberRes.status, 200, '/v1/slack/member allowed for fleet bots');
  assert.equal((await memberRes.json()).member.id, 'U0OWNER');

  const emojisRes = await botPost('/v1/slack/emojis', {});
  assert.equal(emojisRes.status, 200, '/v1/slack/emojis allowed for fleet bots');
  assert.deepEqual(await emojisRes.json(), { emojis: { shipit: 'https://emoji.slack-edge.com/shipit.png' } });

  const outboxKinds = atlas.relay.outbox.list('sent').map(row => row.kind);
  assert.deepEqual(outboxKinds.sort(), ['delete', 'pin', 'react', 'unpin', 'update']);
});

test('mention-gated fleet bot channel routes bot-initiated thread replies to the bot and main-initiated replies to main via slack_kept', async () => {
  const { createSlackBots } = await import('../src/channels/slack-bots.ts');
  const f = channelFixture();
  const databasePath = join(f.dir, 'relay.sqlite');
  let seq = 0;
  const fetchSlack: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    seq += 1;
    return Response.json({ ok: true, ts: `1793000100.000${seq}`, channel: body.channel });
  };
  let botPostTs = '';
  let mainPostTs = '';
  try {
    f.ledger.authorize('slack', team, operator, 'operador', f.authority);
    const relay = new SlackRelay({ databasePath, profileId: PROFILE });
    const fleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator, fetch: fetchSlack }, launch: () => {} });
    const poster = new SlackPoster({ botToken: 'xoxb-fake', operator, fetch: fetchSlack, channels: { atlas: 'CATLAS' } });
    const server = createAssistantServer({ store: f.store, token, profileId: PROFILE, slack: { relay, poster, channels: { atlas: 'CATLAS' }, bots: fleet } });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack`;
    const atlasToken = fleet.byId.get('atlas')!.token;
    try {
      const botRes = await fetch(`${base}/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${atlasToken}`, 'x-optchat-bot': 'atlas', 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'alerta do atlas', channel: 'CATLAS', threadTs: null }),
      });
      assert.equal(botRes.status, 200);
      botPostTs = ((await botRes.json()) as { ts: string }).ts;

      const mainRes = await fetch(`${base}/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'aviso do coordenador', channel: 'atlas', threadTs: null }),
      });
      assert.equal(mainRes.status, 200);
      mainPostTs = ((await mainRes.json()) as { ts: string }).ts;
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      fleet.close();
      relay.close();
    }

    const db = new DatabaseSync(databasePath);
    try {
      const keptIds = (db.prepare('SELECT id FROM slack_kept WHERE channel = ? ORDER BY id').all('CATLAS') as { id: string }[]).map(r => r.id);
      assert.deepEqual(keptIds, [mainPostTs], 'only main-profile cross-owner post is recorded in slack_kept');
    } finally { db.close(); }

    const restartedRelay = new SlackRelay({ databasePath, profileId: PROFILE });
    const restartedFleet = createSlackBots({ bots, databasePath, profileId: PROFILE, token, profileDirectory: id => join(f.dir, id), poster: { botToken: 'xoxb-fake', operator, fetch: fetchSlack }, launch: () => {} });
    const channel = new SlackChannel({
      store: f.store, ledger: f.ledger, profileId: PROFILE, team, appId, relay: restartedRelay,
      bots: restartedFleet,
      mentionChannels: new Set(['CATLAS']),
      botUserId: 'U0BOT',
    });
    try {
      assert.equal(channel.accept(slackEnvelope('EvBotThreadReply', 'ok atlas', { channel: 'CATLAS', user: operator, ts: '1793000200.0001', thread_ts: botPostTs })).outcome, 'relayed');
      assert.equal(channel.accept(slackEnvelope('EvMainThreadReply', 'ok coordenador', { channel: 'CATLAS', user: operator, ts: '1793000200.0002', thread_ts: mainPostTs })).outcome, 'relayed');
      assert.equal(channel.accept(slackEnvelope('EvUnrelatedBotChannel', 'sem mencao', { channel: 'CATLAS', user: operator, ts: '1793000200.0003', thread_ts: '1793000999.0001' })).outcome, 'ignored');
      assert.deepEqual(restartedFleet.byId.get('atlas')!.relay.after(0, 10, restartedFleet.inboxScope('atlas')).map(m => [m.thread, m.text]), [[botPostTs, 'ok atlas']]);
      assert.deepEqual(restartedRelay.after(0, 10, restartedFleet.inboxScope()).map(m => [m.thread, m.text]), [[mainPostTs, 'ok coordenador']]);
    } finally {
      restartedFleet.close();
      restartedRelay.close();
    }
  } finally {
    f.close();
  }
});

