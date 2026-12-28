import type { HomeBody } from '../src/channels/home-view.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SlackChannel } from '../src/channels/slack.ts';
import { FORWARD_CHANNEL, SlackPoster, SlackRelay } from '../src/channels/slack-relay.ts';
import { channelFixture, PROFILE, slackEnvelope } from './channel-support.ts';
import { SlackBridge } from '../../src/slack-bridge.ts';
import { DEFAULT_HEARTBEAT, wakeText } from '../../src/heartbeat.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';

const TEAM = 'T0TEST'; const APP = 'A0TEST';

function fixture() {
  const f = channelFixture();
  f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
  const relay = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE });
  const channel = new SlackChannel({ store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay, relayChannels: new Set(['C0HARNESS']) });
  return { f, relay, channel, close() { relay.close(); f.close(); } };
}

const FILE = { id: 'F0IMG', name: 'tela.png', mimetype: 'image/png', url_private_download: 'https://files.slack.com/files-pri/T0TEST-F0IMG/download/tela.png', size: 10 };

function shortcut(over: Record<string, unknown> = {}) {
  return {
    type: 'message_action', callback_id: 'optchat_forward', trigger_id: '1.2.abc', action_ts: '1793000001.000200',
    team: { id: TEAM, domain: 'lennix' }, api_app_id: APP, user: { id: 'U0OWNER' }, channel: { id: 'C0OTHER', name: 'geral' },
    message: { user: 'U0ALICE', ts: '1793000000.123456', text: 'o deploy quebrou de novo', files: [FILE] }, ...over,
  };
}

test('a file the operator sends in the DM reaches the chat with its attachment, instead of being dropped as file_share', () => {
  const r = fixture();
  try {
    assert.equal(r.channel.accept(slackEnvelope('EvF1', 'olha isso', { subtype: 'file_share', files: [FILE] })).outcome, 'relayed');
    const [m] = r.relay.after(0, 10);
    assert.equal(m!.text, 'olha isso');
    assert.deepEqual(m!.files, [{ id: 'F0IMG', name: 'tela.png', mimetype: 'image/png', url: FILE.url_private_download }]);

    assert.equal(r.channel.accept(slackEnvelope('EvF2', '', { subtype: 'file_share', files: [FILE] })).outcome, 'relayed');

    assert.equal(r.channel.accept(slackEnvelope('EvF3', 'x', { subtype: 'file_share', files: [{ ...FILE, url_private_download: 'https://evil.example/x' }] })).outcome, 'relayed');
    assert.equal(r.relay.after(2, 10)[0]!.files, undefined);
  } finally { r.close(); }
});

test('the "Mandar pro Jarvis" shortcut forwards any message with author, place, link and files to the DM chat', () => {
  const r = fixture();
  try {
    assert.equal(r.channel.accept(shortcut()).outcome, 'relayed');
    assert.equal(r.channel.accept(shortcut()).outcome, 'duplicate', 'a redelivered shortcut stays single');
    const [m] = r.relay.after(0, 10);
    assert.equal(m!.channel, FORWARD_CHANNEL);
    assert.match(m!.text, /Encaminhada por você/);
    assert.match(m!.text, /<@U0ALICE>/);
    assert.match(m!.text, /<#C0OTHER>/);
    assert.match(m!.text, /https:\/\/lennix\.slack\.com\/archives\/C0OTHER\/p1793000000123456/);
    assert.match(m!.text, /o deploy quebrou de novo/);
    assert.equal(m!.files?.length, 1);
    assert.equal(r.channel.accept(shortcut({ user: { id: 'U0STRANGER' } })).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(shortcut({ team: { id: 'T0OTHER' } })).outcome, 'foreign_workspace');
    assert.equal(r.channel.accept(shortcut({ callback_id: 'other' })).outcome, 'ignored');
  } finally { r.close(); }
});

test('only a direct authorized human message carries the original operator words and timestamp', () => {
  const r = fixture();
  try {
    assert.equal(r.channel.accept(slackEnvelope('EvDirect', 'não', { ts: '123.456', thread_ts: '100.1', subtype: 'file_share', files: [FILE] })).outcome, 'relayed');
    assert.deepEqual((r.relay.after(0, 10)[0] as any).operatorText, { text: 'não', ts: '123.456' });
    assert.equal(r.channel.accept(shortcut()).outcome, 'relayed');
    assert.equal((r.relay.after(1, 10)[0] as any).operatorText, undefined);
    assert.equal(r.channel.accept(slackEnvelope('EvStranger', 'não', { user: 'U0STRANGER', ts: '124.0' })).outcome, 'unauthorized_sender');
    assert.equal(r.relay.after(0, 10).length, 2);
  } finally { r.close(); }
});

function fakeSlack(reply: (url: string, body: unknown) => unknown = () => ({ ok: true })) {
  const calls: { url: string; body: any }[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === 'string' ? (init.body.startsWith('{') ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body))) : undefined;
    calls.push({ url, body });
    if (url.startsWith('https://files.slack.com/')) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    return new Response(JSON.stringify(reply(url, body)), { status: 200 });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

test('authorized Slack reply reaches the bridge with its original refusal and creates a rule for the posted wake', async () => {
  const r = fixture();
  try {
    const bridge = new SlackBridge({ sendUserMessage: (() => {}) as never }, () => ({ dir: r.f.dir, name: PROFILE }), {
      now: () => 2_000_000,
      request: async (_owner, path) => path.startsWith('/v1/slack/inbox')
        ? { messages: r.relay.after(0, 10).map(m => ({ ...m, channelName: 'wakes' })) }
        : { parts: 1, ts: '100.1', channel: 'C0HARNESS' },
    });
    bridge.sawUserMessage(wakeText('revisar alertas do projeto mercurio', 'fixture', 30, DEFAULT_HEARTBEAT));
    await bridge.runEnded([{ role: 'assistant', content: [{ type: 'text', text: 'Proponho revisar alertas do projeto mercurio.' }] }] as unknown as AgentMessage[]);
    assert.equal(r.channel.accept(slackEnvelope('EvReply', '  não quero  ', { channel: 'C0HARNESS', thread_ts: '100.1', ts: '101.2', subtype: 'file_share', files: [FILE] })).outcome, 'relayed');
    await bridge.poll();
    const state = JSON.parse(readFileSync(join(r.f.dir, 'wake-suppressions.json'), 'utf8'));
    assert.deepEqual(state.rules.map((rule: any) => [rule.text, rule.origin, rule.ts]), [['  não quero  ', 'slack', '101.2']]);
  } finally { r.close(); }
});

test('multipart posts expose each message timestamp so replies can be attributed', async () => {
  let n = 0;
  const slack = fakeSlack(() => ({ ok: true, ts: `${++n}.0`, channel: 'C0HARNESS' }));
  const poster = new SlackPoster({ botToken: 'xoxb-test', operator: 'U0OWNER', channels: { harness: 'C0HARNESS' }, fetch: slack.fetch });
  const sent = await poster.send('word '.repeat(1200), undefined, 'harness');
  assert.ok(sent.parts > 1);
  assert.deepEqual((sent as any).timestamps, Array.from({ length: sent.parts }, (_, i) => `${i + 1}.0`));
});

const HOME: HomeBody = { down: [], items: [], jarvis: '🟢 *Livre*.', status: 'Conferido agora', details: [], working: false };

test('poster: reactions, reading a linked message, the home tab, broadcast replies and file downloads', async () => {
  const r = fixture();
  try {
    const slack = fakeSlack(url => url.endsWith('conversations.info') ? { ok: true, channel: { is_channel: true, is_private: false } } : url.endsWith('conversations.replies') ? { ok: true, messages: [{ user: 'U0ALICE', text: 'texto original', ts: '1793000000.123456', files: [FILE] }] } : { ok: true, ts: '1.1' });
    const poster = new SlackPoster({ botToken: 'xoxb-test', operator: 'U0OWNER', channels: { harness: 'C0HARNESS' }, fetch: slack.fetch });
    await poster.react('D0OWNER', '1793000000.000100', 'eyes');
    await poster.react('D0OWNER', '1793000000.000100', 'eyes', true);
    assert.deepEqual(slack.calls.map(c => c.url.split('/').pop()), ['reactions.add', 'reactions.remove']);
    await assert.rejects(poster.react('C0STRANGER', '1.1', 'eyes'), /unknown_channel/);
    const linked = await poster.fetchMessage('C0OTHER', '1793000000.123456');
    assert.deepEqual(linked, { user: 'U0ALICE', text: 'texto original', files: [{ id: 'F0IMG', name: 'tela.png', mimetype: 'image/png', url: FILE.url_private_download }] });
    await poster.publishHome(HOME);
    const home = slack.calls.at(-1)!;
    assert.equal(home.url, 'https://slack.com/api/views.publish');
    assert.equal(home.body.user_id, 'U0OWNER');
    await poster.send('pronto', '1793000000.000100', undefined, { broadcast: true });
    assert.equal(slack.calls.at(-1)!.body.reply_broadcast, true);
    const saved = await poster.download(FILE.url_private_download, 'tela.png', r.f.dir);
    assert.ok(existsSync(saved.path));
    assert.deepEqual([...readFileSync(saved.path)], [1, 2, 3]);
    await assert.rejects(poster.download('https://evil.example/x', 'x', r.f.dir), /invalid_file_url/);
    const evil = await poster.download(FILE.url_private_download, '../../escape.png', r.f.dir);
    assert.ok(evil.path.startsWith(join(r.f.dir, 'slack-files')), 'a file name never leaves the download folder');
  } finally { r.close(); }
});

test('loopback API: react, fetch, home and download go through the poster; bad shapes are refused', async () => {
  const { createAssistantServer } = await import('../src/http/server.ts');
  const r = fixture();
  const slack = fakeSlack(url => url.endsWith('conversations.info') ? { ok: true, channel: { is_channel: true, is_private: false } } : url.endsWith('conversations.replies') ? { ok: true, messages: [{ user: 'U0ALICE', text: 'oi', ts: '1793000000.123456' }] } : { ok: true });
  const poster = new SlackPoster({ botToken: 'xoxb-test', operator: 'U0OWNER', fetch: slack.fetch });
  const server = createAssistantServer({ store: r.f.store, token: 'tok', profileId: PROFILE, slack: { relay: r.relay, poster, filesDir: r.f.dir } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/v1/slack/react', { channel: 'D0OWNER', ts: '1793000000.000100', name: 'eyes', remove: false })).status, 200);
    assert.equal((await post('/v1/slack/react', { channel: 'D0OWNER', ts: '1793000000.000100', name: 'eyes; drop' , remove: false })).status, 400);
    assert.deepEqual(await (await post('/v1/slack/fetch', { channel: 'C0OTHER', ts: '1793000000.123456', thread: '1793000000.123456' })).json(), { user: 'U0ALICE', text: 'oi', files: [] });
    assert.equal((await post('/v1/slack/home', HOME)).status, 200);
    assert.match(JSON.stringify(slack.calls.at(-1)!.body), /🟢 \*Livre\*/);
    assert.equal((await post('/v1/slack/home', { text: 'livre' })).status, 400, 'an older session is refused, not shown half empty');
    const saved = await (await post('/v1/slack/download', { url: FILE.url_private_download, name: 'tela.png' })).json() as { path: string };
    assert.ok(existsSync(saved.path));
    assert.equal((await post('/v1/slack/download', { url: 'https://evil.example/a', name: 'a' })).status, 502);
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('poster read methods: fetchThread, fetchHistory, listChannels and TTL-cached users.info resolution', async () => {
  let clock = 1_000_000;
  let userLookups = 0;
  const slack = fakeSlack((url, body) => {
    if (url.endsWith('users.info')) {
      userLookups++;
      if (body.user === 'U0ALICE') return { ok: true, user: { id: 'U0ALICE', profile: { display_name_normalized: 'Alice Silva' } } };
      return { ok: false, error: 'user_not_found' };
    }
    if (url.endsWith('conversations.info')) {
      // external: C0PUB is public, D0STRANGER is another person's DM with the bot, G0ALIEN is private without the operator.
      if (body.channel === 'D0STRANGER') return { ok: true, channel: { is_im: true, user: 'U0BOB' } };
      return { ok: true, channel: { is_channel: true, is_private: body.channel !== 'C0PUB' } };
    }
    if (url.endsWith('conversations.members')) return { ok: true, members: body.channel === 'G0PRIV' ? ['U0OWNER'] : ['U0BOB'] };
    if (url.endsWith('conversations.replies')) {
      return {
        ok: true,
        has_more: true,
        messages: [
          { ts: '1793000000.000100', user: 'U0ALICE', text: 'root post', files: [FILE] },
          { ts: '1793000000.000200', user: 'U0BOB', user_profile: { display_name: 'Bob Inline' }, text: 'inline profile' },
          { ts: '1793000000.000300', user: 'U0MISS', text: 'missing user fallback' },
          { ts: '1793000000.000400', username: 'DeployBot', text: 'bot post' },
        ],
      };
    }
    if (url.endsWith('conversations.history')) {
      return {
        ok: true,
        has_more: false,
        messages: [
          { ts: '1793000002.000000', user: 'U0ALICE', text: 'newer message' },
          { ts: '1793000001.000000', user: 'U0ALICE', text: 'older message', reply_count: 3 },
        ],
      };
    }
    if (url.endsWith('conversations.list')) {
      return {
        ok: true,
        channels: [
          { id: 'C0PUB', name: 'general', is_private: false, is_im: false, is_member: true, topic: { value: 'Main room' } },
          { id: 'G0PRIV', name: 'ops', is_private: true, is_im: false, is_member: true, purpose: { value: 'Ops only' } },
          { id: 'D0OWNER', is_private: false, is_im: true, is_member: true, user: 'U0OWNER' },
          { id: 'D0STRANGER', is_private: false, is_im: true, is_member: true, user: 'U0BOB' },
          { id: 'G0ALIEN', name: 'alien', is_private: true, is_im: false, is_member: true },
        ],
      };
    }
    return { ok: true };
  });
  const poster = new SlackPoster({ botToken: 'xoxb-test', operator: 'U0OWNER', fetch: slack.fetch, now: () => clock });
  const thread = await poster.fetchThread('C0PUB', '1793000000.000100', { limit: 20, after: '2026-01-01T00:00:00Z', before: '1793000000.000500' });
  assert.equal(thread.hasMore, true);
  assert.deepEqual(thread.messages.map(m => [m.ts, m.author, m.text]), [
    ['1793000000.000100', 'Alice Silva', 'root post'],
    ['1793000000.000200', 'Bob Inline', 'inline profile'],
    ['1793000000.000300', '<@U0MISS>', 'missing user fallback'],
    ['1793000000.000400', 'DeployBot', 'bot post'],
  ]);
  assert.equal(thread.messages[0]!.files.length, 1);
  assert.equal(userLookups, 2, 'U0ALICE and U0MISS looked up; U0BOB used user_profile');
  const repliesCall = slack.calls.find(c => c.url.endsWith('conversations.replies'))!;
  assert.equal(repliesCall.body.oldest, '1767225600.000000');
  assert.equal(repliesCall.body.latest, '1793000000.000500');
  assert.equal(repliesCall.body.inclusive, 'false');

  const history = await poster.fetchHistory('C0PUB', { limit: 250 });
  assert.deepEqual(history.messages.map(m => [m.ts, m.author, m.text, m.replyCount]), [
    ['1793000001.000000', 'Alice Silva', 'older message', 3],
    ['1793000002.000000', 'Alice Silva', 'newer message', undefined],
  ]);
  assert.equal(userLookups, 2, 'U0ALICE came from in-memory TTL cache');
  assert.equal(slack.calls.find(c => c.url.endsWith('conversations.history'))!.body.limit, '200');

  clock += 16 * 60_000;
  await poster.fetchHistory('C0PUB', { limit: 5 });
  assert.equal(userLookups, 3, 'expired cache entry refreshes via users.info');

  await assert.rejects(poster.fetchHistory('C0PUB', { after: '1793000002.000000', before: '1793000001.000000' }), /invalid_time_range/);

  await assert.rejects(poster.fetchMessage('C0PUB', 'not-a-ts'), /invalid_ts/);
  await assert.rejects(poster.fetchMessage('C0PUB', '1793000000.000100', 'not-a-thread'), /invalid_thread_ts/);

  for (const hidden of ['D0STRANGER', 'G0ALIEN']) {
    await assert.rejects(poster.fetchMessage(hidden, '1793000000.000100'), /channel_not_visible/);
    await assert.rejects(poster.fetchHistory(hidden), /channel_not_visible/);
    await assert.rejects(poster.fetchThread(hidden, '1793000000.000100'), /channel_not_visible/);
  }

  const all = await poster.listChannels();
  assert.deepEqual(all.channels.map(c => [c.id, c.name, c.isPrivate, c.isIm]), [
    ['C0PUB', 'general', false, false],
    ['G0PRIV', 'ops', true, false],
    ['D0OWNER', 'D0OWNER', false, true],
  ]);
  const scoped = await poster.listChannels({ onlyIds: new Set(['G0PRIV']) });
  assert.deepEqual(scoped.channels.map(c => c.id), ['G0PRIV']);
});

test('loopback API: /v1/slack/thread, /v1/slack/history and /v1/slack/channels validate parameters and return results', async () => {
  const { createAssistantServer } = await import('../src/http/server.ts');
  const r = fixture();
  const slack = fakeSlack(url => {
    if (url.endsWith('users.info')) return { ok: true, user: { id: 'U0ALICE', profile: { display_name: 'Alice' } } };
    if (url.endsWith('conversations.info')) return { ok: true, channel: { is_channel: true, is_private: false } };
    if (url.endsWith('conversations.replies')) return { ok: true, has_more: false, messages: [{ ts: '1793000000.000100', user: 'U0ALICE', text: 'root' }] };
    if (url.endsWith('conversations.history')) return { ok: true, has_more: false, messages: [{ ts: '1793000000.000100', user: 'U0ALICE', text: 'msg' }] };
    if (url.endsWith('conversations.list')) return { ok: true, channels: [{ id: 'C0PUB', name: 'general', is_private: false, is_im: false, is_member: true }] };
    return { ok: true };
  });
  const poster = new SlackPoster({ botToken: 'xoxb-test', operator: 'U0OWNER', fetch: slack.fetch });
  const server = createAssistantServer({ store: r.f.store, token: 'tok', profileId: PROFILE, slack: { relay: r.relay, poster, filesDir: r.f.dir } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const threadRes = await post('/v1/slack/thread', { channel: 'C0PUB', thread: '1793000000.000100', limit: 20 });
    assert.equal(threadRes.status, 200);
    assert.equal((await threadRes.json()).messages[0].author, 'Alice');
    assert.equal((await post('/v1/slack/thread', { channel: 'C0PUB', thread: '1793000000.000100', limit: 201 })).status, 400);
    assert.equal((await post('/v1/slack/history', { channel: 'C0PUB', after: '1793000002.000000', before: '1793000001.000000' })).status, 400);
    assert.equal((await post('/v1/slack/history', { channel: 'C0PUB', before: 'not-a-timestamp' })).status, 400);
    const histRes = await post('/v1/slack/history', { channel: 'C0PUB', limit: 50, after: '2026-01-01T00:00:00Z' });
    assert.equal(histRes.status, 200);
    assert.equal((await histRes.json()).messages[0].text, 'msg');
    const chanRes = await post('/v1/slack/channels', { limit: 10, types: 'public_channel,private_channel' });
    assert.equal(chanRes.status, 200);
    assert.deepEqual((await chanRes.json()).channels.map((c: any) => c.id), ['C0PUB']);
    assert.equal((await post('/v1/slack/channels', { types: 'invalid_type' })).status, 400);
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('downloadById and /v1/slack/download by fileId enforce visibility, Slack host, HTML refusal, missing files, and 50 MB limit', async () => {
  const { createAssistantServer } = await import('../src/http/server.ts');
  const r = fixture();
  const files: Record<string, Record<string, unknown>> = {
    F0OK: {
      id: 'F0OK',
      name: 'shot.png',
      mimetype: 'image/png',
      size: 3,
      url_private_download: 'https://files.slack.com/files-pri/T1-F0OK/shot.png',
      channels: ['C0PUB'],
    },
    F0MULTI: {
      id: 'F0MULTI',
      name: 'shared.pdf',
      mimetype: 'application/pdf',
      size: 3,
      url_private: 'https://files.slack.com/files-pri/T1-F0MULTI/shared.pdf',
      groups: ['G0ALIEN'],
      shares: { private: { G0PRIV: [{ ts: '1.1' }] } },
    },
    F0HIDDEN: {
      id: 'F0HIDDEN',
      name: 'secret.txt',
      mimetype: 'text/plain',
      size: 3,
      url_private_download: 'https://files.slack.com/files-pri/T1-F0HIDDEN/secret.txt',
      ims: ['D0STRANGER'],
    },
    F0UNSHARED: {
      id: 'F0UNSHARED',
      name: 'orphan.txt',
      mimetype: 'text/plain',
      size: 3,
      url_private_download: 'https://files.slack.com/files-pri/T1-F0UNSHARED/orphan.txt',
    },
    F0EVIL: {
      id: 'F0EVIL',
      name: 'evil.bin',
      mimetype: 'application/octet-stream',
      size: 3,
      url_private_download: 'https://evil.example/evil.bin',
      channels: ['C0PUB'],
    },
    F0HTML: {
      id: 'F0HTML',
      name: 'login.png',
      mimetype: 'image/png',
      size: 16,
      url_private_download: 'https://files.slack.com/files-pri/T1-F0HTML/login.png',
      channels: ['C0PUB'],
    },
    F0BIG: {
      id: 'F0BIG',
      name: 'huge.zip',
      mimetype: 'application/zip',
      size: 50 * 1024 * 1024 + 1,
      url_private_download: 'https://files.slack.com/files-pri/T1-F0BIG/huge.zip',
      channels: ['C0PUB'],
    },
    F0BIGHEADER: {
      id: 'F0BIGHEADER',
      name: 'stream.zip',
      mimetype: 'application/zip',
      url_private_download: 'https://files.slack.com/files-pri/T1-F0BIGHEADER/stream.zip',
      channels: ['C0PUB'],
    },
  };
  const customFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://files.slack.com/')) {
      if (url.includes('F0HTML')) return new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (url.includes('F0BIGHEADER')) return new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'application/zip', 'content-length': String(50 * 1024 * 1024 + 1) } });
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
    if (url.endsWith('files.info')) {
      const f = files[body.file ?? ''];
      return Response.json(f ? { ok: true, file: f } : { ok: false, error: 'file_not_found' });
    }
    if (url.endsWith('conversations.info')) {
      if (body.channel === 'D0STRANGER') return Response.json({ ok: true, channel: { is_im: true, user: 'U0BOB' } });
      if (body.channel === 'C0PUB') return Response.json({ ok: true, channel: { is_channel: true, is_private: false } });
      return Response.json({ ok: true, channel: { is_channel: true, is_private: true } });
    }
    if (url.endsWith('conversations.members')) {
      return Response.json({ ok: true, members: body.channel === 'G0PRIV' ? ['U0OWNER'] : ['U0BOB'] });
    }
    return Response.json({ ok: true });
  };
  const poster = new SlackPoster({ botToken: 'xoxb-test', operator: 'U0OWNER', fetch: customFetch });
  const server = createAssistantServer({ store: r.f.store, token: 'tok', profileId: PROFILE, slack: { relay: r.relay, poster, filesDir: r.f.dir } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const okRes = await post('/v1/slack/download', { fileId: 'F0OK' });
    assert.equal(okRes.status, 200);
    const saved = await okRes.json() as { id: string; name: string; mimetype: string; path: string; bytes: number };
    assert.equal(saved.id, 'F0OK');
    assert.equal(saved.name, 'shot.png');
    assert.equal(saved.mimetype, 'image/png');
    assert.equal(saved.bytes, 3);
    assert.ok(saved.path.startsWith(join(r.f.dir, 'slack-files')));
    assert.ok(existsSync(saved.path));

    const multiRes = await post('/v1/slack/download', { fileId: 'F0MULTI' });
    assert.equal(multiRes.status, 200, 'succeeds when at least one shared channel is visible to the operator');
    assert.equal((await multiRes.json()).name, 'shared.pdf');

    assert.equal((await post('/v1/slack/download', { fileId: 'F0OK', channel: 'G0PRIV' })).status, 403, 'rejects channel where file is not shared');
    assert.equal((await post('/v1/slack/download', { fileId: 'F0HIDDEN' })).status, 403, 'rejects file only in stranger DM');
    assert.equal((await post('/v1/slack/download', { fileId: 'F0UNSHARED' })).status, 403, 'fails closed when file has no shared channels');
    assert.equal((await post('/v1/slack/download', { fileId: 'F0MISSING' })).status, 404, 'returns 404 for missing file');
    assert.equal((await post('/v1/slack/download', { fileId: 'F0EVIL' })).status, 502, 'rejects download URLs outside files.slack.com');
    assert.equal((await post('/v1/slack/download', { fileId: 'F0HTML' })).status, 403, 'rejects HTML responses indicating missing permissions');
    assert.equal((await post('/v1/slack/download', { fileId: 'F0BIG' })).status, 413, 'rejects files exceeding 50 MB via metadata');
    assert.equal((await post('/v1/slack/download', { fileId: 'F0BIGHEADER' })).status, 413, 'rejects files exceeding 50 MB via content-length');
    assert.equal((await post('/v1/slack/download', { fileId: 'not-a-file-id' })).status, 400, 'rejects malformed fileId');
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('loopback API: /v1/slack/fetch enforces operator visibility and blocks invisible DMs and private channels', async () => {
  const { createAssistantServer } = await import('../src/http/server.ts');
  const r = fixture();
  const repliesChannels: string[] = [];
  const slack = fakeSlack((url, body) => {
    if (url.endsWith('conversations.info')) {
      if (body.channel === 'D0OTHERDM1') return { ok: true, channel: { is_im: true, user: 'U0OTHER' } };
      if (body.channel === 'D0OWNER') return { ok: true, channel: { is_im: true, user: 'U0OWNER' } };
      if (body.channel === 'G0ALIENPRIV' || body.channel === 'G0PRIV') return { ok: true, channel: { is_channel: false, is_private: true } };
      return { ok: true, channel: { is_channel: true, is_private: false } };
    }
    if (url.endsWith('conversations.members')) {
      return { ok: true, members: body.channel === 'G0PRIV' ? ['U0OWNER'] : ['U0OTHER'] };
    }
    if (url.endsWith('conversations.replies')) {
      repliesChannels.push(String(body.channel ?? ''));
      return { ok: true, messages: [{ user: 'U0OTHER', text: `msg:${body.channel}`, ts: '1793000000.000100', files: [FILE] }] };
    }
    return { ok: true };
  });
  const poster = new SlackPoster({ botToken: 'xoxb-test', operator: 'U0OWNER', fetch: slack.fetch });
  const server = createAssistantServer({ store: r.f.store, token: 'tok', profileId: PROFILE, slack: { relay: r.relay, poster, filesDir: r.f.dir } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (body: unknown) => fetch(`${base}/v1/slack/fetch`, { method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (const hidden of ['D0OTHERDM1', 'G0ALIENPRIV']) {
      const res = await post({ channel: hidden, ts: '1793000000.000100', thread: '1793000000.000100' });
      assert.equal(res.status, 403, `expected 403 for ${hidden}`);
      assert.deepEqual(await res.json(), { error: 'channel_not_visible' });
    }
    assert.deepEqual(repliesChannels, [], 'invisible channels must never reach conversations.replies');

    for (const visible of ['C0PUBLIC01', 'D0OWNER', 'G0PRIV']) {
      const res = await post({ channel: visible, ts: '1793000000.000100', thread: '1793000000.000100' });
      assert.equal(res.status, 200, `expected 200 for ${visible}`);
      const payload = await res.json() as { text: string };
      assert.equal(payload.text, `msg:${visible}`);
    }
    assert.deepEqual(repliesChannels, ['C0PUBLIC01', 'D0OWNER', 'G0PRIV']);
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('poster.download streams chunked responses, aborts over 50 MiB without Content-Length, handles null body, and cleans up partial files', async () => {
  const r = fixture();
  const filesDir = join(r.f.dir, 'slack-files');
  try {
    let chunksSent = 0;
    let cancelled = false;
    const oneMiB = new Uint8Array(1024 * 1024);
    const oversizedFetch: typeof fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksSent >= 60) {
            controller.close();
            return;
          }
          chunksSent++;
          controller.enqueue(oneMiB);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    };
    const oversizedPoster = new SlackPoster({ botToken: 'xoxb-test', operator: 'U0OWNER', fetch: oversizedFetch });
    await assert.rejects(oversizedPoster.download(FILE.url_private_download, 'huge.bin', r.f.dir), /file_too_large/);
    assert.equal(cancelled, true, 'oversized stream is cancelled when limit is exceeded');
    assert.ok(chunksSent <= 52, `download stops streaming once over 50 MiB (sent ${chunksSent} MiB)`);
    assert.deepEqual(readdirSync(filesDir), [], 'partial file is removed after file_too_large');

    const nullBodyPoster = new SlackPoster({
      botToken: 'xoxb-test',
      operator: 'U0OWNER',
      fetch: async () => new Response(null, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    });
    const empty = await nullBodyPoster.download(FILE.url_private_download, 'empty.txt', r.f.dir);
    assert.equal(empty.bytes, 0);
    assert.ok(existsSync(empty.path));
    assert.equal(readFileSync(empty.path).length, 0);

    const beforeErrorFiles = readdirSync(filesDir);
    const dropPoster = new SlackPoster({
      botToken: 'xoxb-test',
      operator: 'U0OWNER',
      fetch: async () => {
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new Uint8Array([1, 2, 3, 4]));
              return;
            }
            controller.error(new Error('connection_reset'));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      },
    });
    await assert.rejects(dropPoster.download(FILE.url_private_download, 'dropped.bin', r.f.dir), /connection_reset/);
    assert.deepEqual(readdirSync(filesDir), beforeErrorFiles, 'partial temp file is removed after mid-transfer stream error');
  } finally { r.close(); }
});


