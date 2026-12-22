import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SlackChannel } from '../src/channels/slack.ts';
import { fleetView, reconcileSlackInbox, SlackPoster, SlackRelay, slackText } from '../src/channels/slack-relay.ts';
import { createAssistantServer } from '../src/http/server.ts';
import { channelFixture, PROFILE, slackEnvelope } from './channel-support.ts';

const TEAM = 'T0TEST'; const APP = 'A0TEST'; const TOKEN = 'relay-test-token';

const CHANNELS = { dentai: 'C0DENTAI', harness: 'C0HARNESS' };

function relayFixture(now = () => 1_793_000_000_000) {
  const f = channelFixture();
  f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
  const relay = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, now });
  const channel = new SlackChannel({ store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay, relayChannels: new Set(Object.values(CHANNELS)), reviewLink: id => `http://127.0.0.1:1/#tarefa=${id}` });
  return { f, relay, channel, close() { relay.close(); f.close(); } };
}

function fakeSlack() {
  const calls: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ ok: true, ts: `1793000000.00${calls.length}`, channel: 'D0OWNER' }), { status: 200 });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

test('reaction_added queues only the authorized operator’s own message, once', () => {
  const r = relayFixture();
  try {
    const event = { type: 'reaction_added', user: 'U0OWNER', item_user: 'U0OWNER', reaction: 'leftwards_arrow_with_hook', item: { type: 'message', channel: 'D0OWNER', ts: '1793000000.000100' } };
    const envelope = { type: 'event_callback', team_id: TEAM, api_app_id: APP, event_id: 'EvFakeUndo', event };
    assert.equal(r.channel.accept({ ...envelope, team_id: 'T0OTHER' }).outcome, 'foreign_workspace');
    assert.equal(r.channel.accept({ ...envelope, event: { ...event, item_user: 'U0BOT' } }).outcome, 'ignored');
    assert.equal(r.channel.accept({ ...envelope, event: { ...event, item_user: 'U0OTHER', user: 'U0OTHER' } }).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(envelope).outcome, 'relayed');
    assert.equal(r.channel.accept(envelope).outcome, 'duplicate');
    const page = r.relay.after(0, 10);
    assert.deepEqual(page.map(m => [m.channel, m.undoTs, m.text]), [['D0OWNER', '1793000000.000100', '']]);
  } finally { r.close(); }
});

test('an operator DM in relay mode is queued for the chat, not turned into a task; redelivery stays single', () => {
  const r = relayFixture();
  try {
    const first = r.channel.accept(slackEnvelope('EvRelay1', 'como ta o deploy?'));
    assert.equal(first.outcome, 'relayed');
    assert.equal(r.channel.accept(slackEnvelope('EvRelay1', 'como ta o deploy?')).outcome, 'duplicate');
    assert.equal(r.f.store.list(null, 10).tasks.length, 0, 'a chat message is not a suggested task');
    const page = r.relay.after(0, 10);
    assert.equal(page.length, 1);
    assert.deepEqual({ ...page[0], receivedAt: undefined }, { seq: 1, sender: 'U0OWNER', channel: 'D0OWNER', ts: '1793000000.000100', thread: null, text: 'como ta o deploy?', receivedAt: undefined, operatorText: { text: 'como ta o deploy?', ts: '1793000000.000100' } });
    assert.equal(r.relay.after(1, 10).length, 0);
  } finally { r.close(); }
});

test('relay keeps the sender and human checks: strangers, bots and edits are not queued', () => {
  const r = relayFixture();
  try {
    assert.equal(r.channel.accept(slackEnvelope('EvX1', 'oi', { user: 'U0STRANGER' })).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(slackEnvelope('EvX2', 'oi', { bot_id: 'B1' })).outcome, 'ignored_not_human');
    assert.equal(r.channel.accept(slackEnvelope('EvX3', 'oi', { subtype: 'message_changed' })).outcome, 'ignored_not_human');
    assert.equal(r.channel.accept(slackEnvelope('EvX4', 'oi', {}, { team_id: 'T0OTHER' })).outcome, 'foreign_workspace');
    assert.equal(r.relay.after(0, 10).length, 0);
  } finally { r.close(); }
});

test('operator messages in a configured project channel join the chat; other channels and strangers do not', () => {
  const r = relayFixture();
  try {
    assert.equal(r.channel.accept(slackEnvelope('EvCh1', 'e o deploy?', { channel: 'C0DENTAI' })).outcome, 'relayed');
    assert.equal(r.channel.accept(slackEnvelope('EvCh2', 'oi', { channel: 'C0DENTAI', user: 'U0STRANGER' })).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(slackEnvelope('EvCh3', 'oi', { channel: 'C0DENTAI', bot_id: 'B1' })).outcome, 'ignored_not_human', 'the bot\'s own reports are not echoed back');
    assert.notEqual(r.channel.accept(slackEnvelope('EvCh4', 'oi', { channel: 'C0RANDOM' })).outcome, 'relayed');
    assert.deepEqual(r.relay.after(0, 10).map(m => [m.channel, m.text]), [['C0DENTAI', 'e o deploy?']]);
  } finally { r.close(); }
});

test('the poster sends to a configured channel by name and refuses unknown names', async () => {
  const slack = fakeSlack();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch });
  await poster.send('PR #121 mergeada', undefined, 'dentai');
  assert.equal(slack.calls[0].body.channel, 'C0DENTAI');
  await assert.rejects(poster.send('x', undefined, 'C0DENTAI'), /unknown_channel/, 'a raw id is not a name');
  await assert.rejects(poster.send('x', undefined, 'constructor'), /unknown_channel/);
  assert.equal(slack.calls.length, 1);
  assert.equal(poster.nameOf('C0HARNESS'), 'harness');
  assert.equal(poster.nameOf('C0OTHER'), null);
});

test('the offline receipt answers a channel message in that channel, not in the DM', async () => {
  let now = 1_793_000_000_000;
  const slack = fakeSlack();
  const r = relayFixture(() => now);
  try {
    r.relay.attach(new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch }));
    now += 10 * 60_000;
    r.channel.accept(slackEnvelope('EvOffCh', 'status?', { channel: 'C0HARNESS' }));
    await r.relay.idle();
    assert.equal(slack.calls.length, 1);
    assert.equal(slack.calls[0].body.channel, 'C0HARNESS');
    assert.equal(slack.calls[0].body.thread_ts, '1793000000.000100');
  } finally { r.close(); }
});

test('the poster uploads a picture through the external flow into a channel thread or the DM, and refuses other files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-upload-'));
  const png = join(dir, 'prévia.png'); writeFileSync(png, Buffer.from('png-bytes'));
  const secret = join(dir, '.env'); writeFileSync(secret, 'TOKEN=x');
  const calls: { url: string; body: string }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: typeof init.body === 'string' ? init.body : `bytes:${(init.body as Buffer).length}` });
    if (url.endsWith('files.getUploadURLExternal')) return new Response(JSON.stringify({ ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F0ONE' }));
    if (url.endsWith('conversations.open')) return new Response(JSON.stringify({ ok: true, channel: { id: 'D0OWNER' } }));
    return new Response(JSON.stringify({ ok: true }));
  }) as typeof globalThis.fetch;
  const poster = new SlackPoster({ botToken: 'xoxb-test-upload', operator: 'U0OWNER', channels: CHANNELS, fetch });
  assert.deepEqual(await poster.upload(png, { channel: 'dentai', threadTs: '1793000000.000100' }), { file: 'F0ONE' });
  assert.deepEqual(calls.map(c => c.url.split('/').pop()), ['files.getUploadURLExternal', 'abc', 'files.completeUploadExternal']);
  assert.match(calls[0]!.body, /length=9/);
  assert.equal(calls[1]!.body, 'bytes:9');
  assert.deepEqual(JSON.parse(calls[2]!.body), { files: [{ id: 'F0ONE', title: 'prévia.png' }], channel_id: 'C0DENTAI', thread_ts: '1793000000.000100' });
  calls.length = 0;
  await poster.upload(png);
  assert.equal(JSON.parse(calls.at(-1)!.body).channel_id, 'D0OWNER', 'without a channel the DM is opened by the operator id');
  const before = calls.length;
  await assert.rejects(poster.upload(secret), /file_is_credential/);
  await assert.rejects(poster.upload('relativo.png'), /file_type_not_allowed/);
  await assert.rejects(poster.upload(join(dir, 'nada.png')), /file_not_found/);
  await assert.rejects(poster.upload(png, { channel: 'C0DENTAI' }), /unknown_channel/);
  assert.equal(calls.length, before, 'a refused file never reaches Slack');
});

test('the poster attaches any generated file, PDF and Markdown included, but never a credential file or a text holding a secret', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-upload-any-'));
  const sent: string[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    if (url.endsWith('files.getUploadURLExternal')) { sent.push(new URLSearchParams(String(init.body)).get('filename') ?? ''); return new Response(JSON.stringify({ ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F0ONE' })); }
    if (url.endsWith('conversations.open')) return new Response(JSON.stringify({ ok: true, channel: { id: 'D0OWNER' } }));
    return new Response(JSON.stringify({ ok: true }));
  }) as typeof globalThis.fetch;
  const poster = new SlackPoster({ botToken: 'xoxb' + '-disposable', operator: 'U0OWNER', channels: CHANNELS, fetch });
  const file = (name: string, body: string | Buffer) => { const path = join(dir, name); writeFileSync(path, body); return path; };
  for (const name of ['relatorio.pdf', 'plano.md', 'dados.csv', 'pacote.zip', 'notas.txt']) await poster.upload(file(name, name === 'pacote.zip' ? Buffer.from([0x50, 0x4b, 0, 0]) : '# Título\nconteúdo'));
  assert.deepEqual(sent, ['relatorio.pdf', 'plano.md', 'dados.csv', 'pacote.zip', 'notas.txt']);
  for (const name of ['.env.production', 'server.pem', 'id_ed25519', '.npmrc', 'gcp-credentials.json', 'service-account.json', '.bash_history', 'terraform.tfstate', 'app.sqlite', 'kubeconfig', '.bashrc', '.zshrc', '.s3cfg', '.vault-token', 'AuthKey.p8', 'vpn.ovpn']) await assert.rejects(poster.upload(file(name, 'x')), /file_is_credential/, name);
  for (const folder of ['.ssh', '.aws', '.gnupg']) { mkdirSync(join(dir, folder)); await assert.rejects(poster.upload(file(`${folder}/config`, 'x')), /file_is_credential/, folder); }
  const link = join(dir, 'inocente.md'); symlinkSync(join(dir, '.ssh', 'config'), link);
  await assert.rejects(poster.upload(link), /file_is_credential/, 'a symlink is judged by the file it points to');
  const okLink = join(dir, 'atalho.md'); symlinkSync(join(dir, 'plano.md'), okLink);
  await poster.upload(okLink);
  assert.equal(sent.at(-1), 'atalho.md', 'a symlink to an allowed file still uploads');
  await assert.rejects(poster.upload('/dev/zero'), /file_outside_generated_folders/, 'devices are refused by path');
  await assert.rejects(poster.upload('/proc/self/environ'), /file_outside_generated_folders/);
  mkdirSync(join(dir, '.git')); await assert.rejects(poster.upload(file('.git/config', '[core]')), /file_is_credential/);
  await assert.rejects(poster.upload('/etc/hostname'), /file_outside_generated_folders/, 'only the generated-file folders can leave');
  await assert.rejects(poster.upload(join(dir, 'sem-permissao.md')), /file_not_found/);
  await assert.rejects(poster.upload(dir), /file_not_regular/, 'a directory is not a file');
  const token = 'ghp_' + 'a'.repeat(36);
  await assert.rejects(poster.upload(file('vazou.md', `token: ${token}`)), /file_has_secret/);
  await assert.rejects(poster.upload(file('dump.bin', Buffer.concat([Buffer.alloc(9000), Buffer.from(token)]))), /file_has_secret/, 'a binary is scanned too');
  await poster.upload(file('ilustrado.pdf', Buffer.concat([Buffer.alloc(9000), Buffer.from('Zq8XvB3kLmN0pR7tYw2HcJ5sDf9GaE4uQi6KoT1x')])));
  assert.equal(sent.at(-1), 'ilustrado.pdf', 'random bytes in a binary (compressed images) are not a secret');
  await poster.upload(file('manual.pdf', Buffer.concat([Buffer.alloc(9000), Buffer.from('exemplo: [segredo:github]')])));
  assert.equal(sent.at(-1), 'manual.pdf', 'a literal redaction marker in a binary is not a secret');
  const big = file('grande.zip', ''); truncateSync(big, 50 * 1024 * 1024 + 1);
  await assert.rejects(poster.upload(big), /file_size_not_allowed/);
  assert.equal(sent.length, 8, 'a refused file never reaches Slack');
});

test('the poster sends to the operator DM with the bot token and splits long text', async () => {
  const slack = fakeSlack();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', fetch: slack.fetch });
  const result = await poster.send('a'.repeat(5000));
  assert.equal(result.parts, 2);
  assert.equal(slack.calls.length, 2);
  assert.equal(slack.calls[0].url, 'https://slack.com/api/chat.postMessage');
  assert.equal(slack.calls[0].auth, 'Bearer xoxb-disposable');
  assert.equal(slack.calls[0].body.channel, 'U0OWNER');
  assert.ok((slack.calls[0].body.text as string).length <= 3900);
  await poster.send('resposta', '1793000000.000100');
  assert.equal(slack.calls[2].body.thread_ts, '1793000000.000100');
  assert.throws(() => new SlackPoster({ botToken: 'xapp-wrong', operator: 'U0OWNER' }), /invalid_bot_token/);
});

test('slack text converts Markdown emphasis, headings and links to mrkdwn', () => {
  assert.equal(slackText('## Feito\n**PR #13** pronto: [link](https://x.test/a)'), '*Feito*\n*PR #13* pronto: <https://x.test/a|link>');
});

test('slack text turns Markdown tables into key/value records a phone can read', () => {
  const table = '| PR | Estado | CI |\n| --- | :---: | ---: |\n| #13 | merged | verde |\n| #14 | aberta | `red` |';
  assert.equal(slackText(table), '*#13*\nEstado: merged\nCI: verde\n\n*#14*\nEstado: aberta\nCI: `red`');
  assert.equal(slackText('antes\n\n' + table + '\n\ndepois'), 'antes\n\n*#13*\nEstado: merged\nCI: verde\n\n*#14*\nEstado: aberta\nCI: `red`\n\ndepois');
  assert.equal(slackText('a | b\nsem separador'), 'a | b\nsem separador');
});

test('slack text leaves fenced and inline code untouched', () => {
  const fenced = 'antes **negrito**\n```\n**nao** ~~risca~~ [x](https://x.test) | a | b |\n| --- | --- |\n# titulo\n```\ndepois **negrito**';
  assert.equal(slackText(fenced), 'antes *negrito*\n```\n**nao** ~~risca~~ [x](https://x.test) | a | b |\n| --- | --- |\n# titulo\n```\ndepois *negrito*');
  assert.equal(slackText('use `**x**` e `[a](https://x.test)` mas **y**'), 'use `**x**` e `[a](https://x.test)` mas *y*');
  assert.equal(slackText('```\n**aberto sem fim**'), '```\n**aberto sem fim**');
});

test('slack text converts strikethrough, task lists and file links', () => {
  assert.equal(slackText('~~velho~~ novo'), '~velho~ novo');
  assert.equal(slackText('- [x] feito\n  - [ ] falta'), '\u2611 feito\n  \u2610 falta');
  assert.equal(slackText('veja [a.ts](file:///home/ana/proj/src/a.ts#L10) e [b](file:///C:/proj/b.ts#L3-L9) e [c](file:///home/ana/c.ts)'), 'veja `/home/ana/proj/src/a.ts:10` e `C:/proj/b.ts:3` e `/home/ana/c.ts`');
});

test('when nobody polled recently, a new DM gets one automatic receipt', async () => {
  let now = 1_793_000_000_000;
  const slack = fakeSlack();
  const r = relayFixture(() => now);
  try {
    const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', fetch: slack.fetch });
    r.relay.attach(poster);
    r.relay.after(0, 10);
    now += 10_000;
    r.channel.accept(slackEnvelope('EvOnline', 'oi'));
    await r.relay.idle();
    assert.equal(slack.calls.length, 0, 'an active chat answers by itself');
    now += 10 * 60_000;
    r.channel.accept(slackEnvelope('EvOffline', 'oi de novo'));
    await r.relay.idle();
    assert.equal(slack.calls.length, 1);
    assert.match(String(slack.calls[0].body.text), /fila/);
  } finally { r.close(); }
});

test('right after a service restart the reader gets the grace period before a DM is called offline', async () => {


  let now = 1_793_000_000_000;
  const slack = fakeSlack();
  const r = relayFixture(() => now);
  try {
    r.relay.attach(new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', fetch: slack.fetch }));
    now += 30_000;
    r.channel.accept(slackEnvelope('EvAfterRestart', 'aprovar'));
    await r.relay.idle();
    assert.equal(slack.calls.length, 0, 'no reader has had the chance to poll yet');
    now += 3 * 60_000;
    r.channel.accept(slackEnvelope('EvNobody', 'tem alguém?'));
    await r.relay.idle();
    assert.equal(slack.calls.length, 1, 'with no reader for the whole grace period the receipt still goes out');
  } finally { r.close(); }
});

test('HTTP: authenticated inbox paging and send; absent relay is 404', async () => {
  const slack = fakeSlack();
  const r = relayFixture();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch });
  r.channel.accept(slackEnvelope('EvHttp', 'status?'));
  r.channel.accept(slackEnvelope('EvHttpCh', 'e o CI?', { channel: 'C0DENTAI' }));
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster, channels: CHANNELS } });
  const bare = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  await new Promise<void>(done => bare.listen(0, '127.0.0.1', done));
  const base = (s: typeof server) => `http://127.0.0.1:${(s.address() as { port: number }).port}`;
  const auth = { authorization: `Bearer ${TOKEN}` };
  try {
    assert.equal((await fetch(`${base(server)}/v1/slack/inbox?after=0`)).status, 401);
    const inbox = await (await fetch(`${base(server)}/v1/slack/inbox?after=0`, { headers: auth })).json() as { messages: { seq: number; text: string; channelName: string | null }[] };
    assert.deepEqual(inbox.messages.map(m => [m.seq, m.text, m.channelName]), [[1, 'status?', null], [2, 'e o CI?', 'dentai']]);
    const toChannel = await fetch(`${base(server)}/v1/slack/send`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'verde', threadTs: null, channel: 'dentai' }) });
    assert.equal(toChannel.status, 200);
    assert.equal(slack.calls.at(-1)!.body.channel, 'C0DENTAI');
    const sent = await fetch(`${base(server)}/v1/slack/send`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'tudo certo', threadTs: null }) });
    assert.equal(sent.status, 200);
    assert.equal(slack.calls.at(-1)!.body.text, 'tudo certo');
    const badShape = await fetch(`${base(server)}/v1/slack/send`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x', channel: 'C0OTHER' }) });
    assert.equal(badShape.status, 400, 'the destination is fixed to the operator');
    assert.equal((await fetch(`${base(server)}/v1/slack/inbox?after=0`, { headers: auth }).then(x => x.status)), 200);
    assert.equal((await fetch(`${base(bare)}/v1/slack/inbox?after=0`, { headers: auth })).status, 404);
  } finally {
    await new Promise(done => server.close(done)); await new Promise(done => bare.close(done)); r.close();
  }
});

const POST_TS = '1793000000.000200';
function click(action: 'optchat_approve' | 'optchat_deny', actionTs: string, over: Record<string, unknown> = {}) {
  return {
    type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' }, channel: { id: 'D0OWNER' },
    container: { type: 'message', message_ts: POST_TS, channel_id: 'D0OWNER' },
    message: { ts: POST_TS, text: '⏸ *Aprovação pendente* · bash: rm -rf x' },
    actions: [{ action_id: action, value: action, action_ts: actionTs }], ...over,
  };
}

test('an approval button click from the operator becomes their aprovar/negar in that post\'s thread', async () => {
  const slack = fakeSlack();
  const r = relayFixture();
  try {
    r.relay.attach(new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', fetch: slack.fetch }));
    r.relay.after(0, 0);
    assert.equal(r.channel.accept(click('optchat_approve', '1793000001.000300')).outcome, 'relayed');
    assert.equal(r.channel.accept(click('optchat_approve', '1793000001.000300')).outcome, 'duplicate', 'a redelivered click stays one');
    assert.equal(r.channel.accept(click('optchat_deny', '1793000002.000400')).outcome, 'relayed');
    assert.equal(r.channel.accept(click('optchat_approve', '1793000003.000500', { user: { id: 'U0STRANGER' } })).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(click('optchat_approve', '1793000004.000600', { channel: { id: 'C0DENTAI' }, container: { type: 'message', message_ts: POST_TS, channel_id: 'C0DENTAI' } })).outcome, 'ignored', 'approval posts live in the DM');
    assert.equal(r.channel.accept(click('optchat_approve', '1793000005.000700', { team: { id: 'T0OTHER' } })).outcome, 'foreign_workspace');
    assert.deepEqual(r.relay.after(0, 10).map(m => [m.sender, m.thread, m.text]), [['U0OWNER', POST_TS, 'aprovar'], ['U0OWNER', POST_TS, 'negar']]);
    await r.relay.idle();
    const updates = slack.calls.filter(c => c.url === 'https://slack.com/api/chat.update');
    assert.equal(updates.length, 2, 'each admitted click retires the buttons on that post');
    assert.equal(updates[0].body.channel, 'D0OWNER');
    assert.equal(updates[0].body.ts, POST_TS);
    assert.deepEqual(updates[0].body.blocks, []);
    assert.match(String(updates[0].body.text), /Aprovação pendente[\s\S]*Aprovar/);
    assert.equal(slack.calls.length, 2, 'no other post');
  } finally { r.close(); }
});

test('a task review button still points to the authenticated panel, even with the relay on', () => {
  const r = relayFixture();
  try {
    const result = r.channel.accept({ type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' }, channel: { id: 'D0OWNER' }, container: { message_ts: POST_TS }, actions: [{ action_id: 'approve', value: 'review-1', action_ts: '1793000001.000300' }] });
    assert.equal(result.outcome, 'review_required');
    assert.equal(r.relay.after(0, 10).length, 0);
  } finally { r.close(); }
});

test('an approval post carries Aprovar/Negar buttons under its text', async () => {
  const slack = fakeSlack();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', fetch: slack.fetch });
  await poster.send('⏸ *Aprovação pendente* · bash: rm', undefined, undefined, { approval: true });
  const body = slack.calls[0].body as { text: string; blocks: { type: string; text?: { text: string }; elements?: { action_id: string; text: { text: string } }[] }[] };
  assert.equal(body.text, '⏸ *Aprovação pendente* · bash: rm', 'the notification keeps the text');
  assert.equal(body.blocks[0].type, 'section');
  assert.equal(body.blocks[0].text!.text, '⏸ *Aprovação pendente* · bash: rm');
  assert.deepEqual(body.blocks[1].elements!.map(e => [e.action_id, e.text.text]), [['optchat_approve', 'Aprovar'], ['optchat_deny', 'Negar']]);
  await poster.send('normal');
  assert.equal(slack.calls[1].body.blocks, undefined);
});

test('HTTP: send returns the DM id of the post, and update rewrites only a DM post, dropping its buttons', async () => {

  const slack = fakeSlack();
  const r = relayFixture();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch });
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster, channels: CHANNELS } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    const sent = await (await post('/v1/slack/send', { text: 'pendente', threadTs: null, approval: true })).json() as { ts: string; channel?: string };
    assert.equal(sent.channel, 'D0OWNER');
    assert.equal((await post('/v1/slack/update', { channel: 'D0OWNER', ts: sent.ts, text: '✅ Aprovado no terminal' })).status, 200);
    const update = slack.calls.at(-1)!;
    assert.equal(update.url, 'https://slack.com/api/chat.update');
    assert.deepEqual([update.body.channel, update.body.ts, update.body.text, update.body.blocks], ['D0OWNER', sent.ts, '✅ Aprovado no terminal', []]);
    const calls = slack.calls.length;
    for (const body of [{ channel: 'C0DENTAI', ts: sent.ts, text: 'x' }, { channel: 'D0OWNER', ts: 'nope', text: 'x' }, { channel: 'D0OWNER', ts: sent.ts }, { channel: 'D0OWNER', ts: sent.ts, text: 'x', extra: 1 }])
      assert.equal((await post('/v1/slack/update', body)).status, 400, `reject ${JSON.stringify(body)}`);
    assert.equal(slack.calls.length, calls, 'a refused update reaches no Slack API');
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('HTTP: send accepts the approval flag and passes it to the poster', async () => {
  const slack = fakeSlack();
  const r = relayFixture();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', fetch: slack.fetch });
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/send`;
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  try {
    assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ text: 'pendente', threadTs: null, approval: true }) })).status, 200);
    assert.equal((slack.calls[0].body.blocks as unknown[]).length, 2);
    assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ text: 'x', threadTs: null, approval: 'yes' }) })).status, 400);
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

function homeClick(action: string, actionTs: string, over: Record<string, unknown> = {}, value: string = action) {
  return { type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' }, container: { type: 'view', view_id: 'V0HOME' }, view: { type: 'home' },
    actions: [{ action_id: action, value, action_ts: actionTs }], ...over };
}

test('App Home buttons become the operator\'s DM commands; Aprovar answers the named approval post\'s thread', () => {
  const r = relayFixture();
  try {
    r.relay.after(0, 0);
    assert.equal(r.channel.accept(homeClick('optchat_home_status', '1793000001.000100')).outcome, 'relayed');
    assert.equal(r.channel.accept(homeClick('optchat_home_stop', '1793000001.000200')).outcome, 'relayed');
    assert.equal(r.channel.accept(homeClick('optchat_home_approve', '1793000001.000300', {}, POST_TS)).outcome, 'relayed');
    assert.equal(r.channel.accept(homeClick('optchat_home_approve', '1793000001.000300', {}, POST_TS)).outcome, 'duplicate');
    assert.equal(r.channel.accept(homeClick('optchat_home_approve', '1793000001.000400', {}, 'not-a-ts')).outcome, 'ignored', 'Aprovar needs the post it decides');
    assert.equal(r.channel.accept(homeClick('optchat_home_stop', '1793000001.000500', { user: { id: 'U0STRANGER' } })).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(homeClick('optchat_home_stop', '1793000001.000600', { view: { type: 'modal' } })).outcome, 'ignored', 'only the Home view');
    assert.equal(r.channel.accept(homeClick('optchat_home_stop', '1793000001.000700', { team: { id: 'T0OTHER' } })).outcome, 'foreign_workspace');
    assert.deepEqual(r.relay.after(0, 10).map(m => [m.channel, m.thread ?? null, m.text]),
      [['home', null, 'status'], ['home', null, 'parar'], ['home', POST_TS, 'aprovar']]);
  } finally { r.close(); }
});

test('Home Fleet button opens the fleet modal for the operator only, from the Home', async () => {
  const f = channelFixture();
  f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
  const opened: string[] = [];
  const channel = new SlackChannel({ store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay: new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE }), openFleet: t => opened.push(t), reviewLink: () => '' });
  try {
    assert.equal(channel.accept(homeClick('optchat_home_fleet', '1793000002.000100', { trigger_id: 'TR1' })).outcome, 'responded');
    assert.equal(channel.accept(homeClick('optchat_home_fleet', '1793000002.000200', { trigger_id: 'TR2', user: { id: 'U0STRANGER' } })).outcome, 'unauthorized_sender');
    assert.equal(channel.accept(homeClick('optchat_home_fleet', '1793000002.000300', { trigger_id: 'TR3', view: { type: 'modal' } })).outcome, 'ignored');
    assert.deepEqual(opened, ['TR1']);
  } finally { f.close(); }
  const view = fleetView([{ id: 'dara', name: 'Dara', channels: ['C0DENTAI'], running: true, busy: true, unread: true }, { id: 'nexo', name: 'Nexo <x>', channels: [], running: false, unread: null }]);
  const text = JSON.stringify(view);
  assert.equal(view.type, 'modal');
  const idle = JSON.stringify(fleetView([{ id: 'dara', name: 'Dara', channels: [], running: true, busy: false, unread: false }]));
  assert.ok(idle.includes('ocioso, esperando mensagem') && !idle.includes('trabalhando'), 'a bot process waiting for messages is not shown as working');
  for (const part of ['*Dara*', 'trabalhando', '<#C0DENTAI>', 'não lidas', 'Nexo &lt;x&gt;', 'parado', 'nenhum']) assert.ok(text.includes(part), part);
  assert.match(JSON.stringify(fleetView([])), /Nenhum bot configurado/);
  const many = fleetView(Array.from({ length: 95 }, (_, i) => ({ id: `b${i}`, name: `B${i}`, channels: ['C0X', 'x><y'], running: null, unread: null })));
  const blocks = many.blocks as unknown[];
  assert.equal(blocks.length, 91);
  assert.match(JSON.stringify(blocks.at(-1)), /E mais 5 bots/);
  assert.ok(JSON.stringify(blocks[0]).includes('`x&gt;&lt;y`') && !JSON.stringify(blocks[0]).includes('<#x>'));
  const slack = fakeSlack();
  await new SlackPoster({ botToken: 'xoxb-test', operator: 'U0OWNER', fetch: slack.fetch }).openView('TR1', view);
  assert.match(slack.calls[0].url, /views\.open$/);
  assert.equal(slack.calls[0].body.trigger_id, 'TR1');
});

test('HTTP: the Home carries Status agora, Parar (with confirm) while working and Aprovar for a waiting call; old bodies still work', async () => {
  const slack = fakeSlack();
  const r = relayFixture();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', fetch: slack.fetch });
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/home`;
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  const ids = (i: number) => (slack.calls[i].body.view as { blocks: { elements?: { action_id: string; value: string; confirm?: unknown }[] }[] }).blocks.flatMap(b => b.elements ?? []);
  try {
    assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ text: 'Livre' }) })).status, 200);
    assert.deepEqual(ids(0).map(e => e.action_id), ['optchat_home_status', 'optchat_home_fleet']);
    assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ text: 'Trabalhando', working: true, approval: POST_TS }) })).status, 200);
    assert.deepEqual(ids(1).map(e => e.action_id), ['optchat_home_approve', 'optchat_home_status', 'optchat_home_fleet', 'optchat_home_stop']);
    assert.equal(ids(1)[0].value, POST_TS);
    assert.ok(ids(1)[3].confirm, 'Parar asks before stopping');
    for (const body of [{ text: 'x', working: 'yes' }, { text: 'x', approval: 'nope' }, { text: 'x', extra: 1 }])
      assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })).status, 400, JSON.stringify(body));
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('Home menus: model and thinking are selects; a pick becomes the modelo/thinking DM command, odd values never pass', async () => {
  const slack = fakeSlack();
  const r = relayFixture();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', fetch: slack.fetch });
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/home`;
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  const settings = { model: 'anthropic/claude-opus-5-5', models: [{ value: 'anthropic/claude-opus-5-5', label: 'Opus 5.5 \u00b7 conta 1' }, { value: 'openai-codex/gpt-6.1-sol', label: 'gpt-6.1-sol \u00b7 Codex conta 1' }], level: 'high', levels: ['off', 'low', 'high'] };
  try {
    assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ text: 'Livre', settings }) })).status, 200);
    const selects = (slack.calls[0].body.view as { blocks: { elements?: { type: string; action_id: string; initial_option?: { value: string }; options?: unknown[] }[] }[] }).blocks
      .flatMap(b => b.elements ?? []).filter(e => e.type === 'static_select');
    assert.deepEqual(selects.map(s => [s.action_id, s.initial_option?.value, s.options?.length]), [['optchat_home_model', 'anthropic/claude-opus-5-5', 2], ['optchat_home_thinking', 'high', 3]]);
    for (const bad of [{ ...settings, model: 'x y' }, { ...settings, levels: ['$(rm)'] }, { ...settings, extra: 1 }, { ...settings, models: [{ value: 'a b', label: 'x' }] }])
      assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ text: 'x', settings: bad }) })).status, 400, JSON.stringify(bad));
  } finally { await new Promise(done => server.close(done)); r.close(); }

  const c = relayFixture();
  const pick = (action: string, ts: string, value: string, over: Record<string, unknown> = {}) => ({ ...homeClick(action, ts, over), actions: [{ action_id: action, action_ts: ts, selected_option: { value } }] });
  try {
    c.relay.after(0, 0);
    assert.equal(c.channel.accept(pick('optchat_home_model', '1793000002.000100', 'openai-codex/gpt-6.1-sol')).outcome, 'relayed');
    assert.equal(c.channel.accept(pick('optchat_home_thinking', '1793000002.000200', 'low')).outcome, 'relayed');
    assert.equal(c.channel.accept(pick('optchat_home_thinking', '1793000002.000300', 'low; parar')).outcome, 'ignored');
    assert.equal(c.channel.accept(pick('optchat_home_thinking', '1793000002.000400', 'low', { user: { id: 'U0STRANGER' } })).outcome, 'unauthorized_sender');
    assert.deepEqual(c.relay.after(0, 10).map(m => [m.channel, m.text]), [['home', 'modelo openai-codex/gpt-6.1-sol'], ['home', 'thinking low']]);
  } finally { c.close(); }
});

test('HTTP Home accepts a bounded graph and rejects unsafe graph identifiers', async () => {
  const slack = fakeSlack();
  const r = relayFixture();
  const poster = new SlackPoster({ botToken: 'xoxb-test', operator: 'U123', fetch: slack.fetch, dotPath: '/no/such/dot' });
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/home`;
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  const postGraph = (graph: unknown) => fetch(url, { method: 'POST', headers, body: JSON.stringify({ text: 'Status', graph }) });
  try {
    assert.equal((await postGraph({ nodes: [{ id: 'session', label: 'Sessão' }], edges: [] })).status, 200);
    assert.equal((await postGraph({ nodes: [{ id: 'bad;id', label: 'x' }], edges: [] })).status, 400);
    assert.equal((await postGraph({ nodes: [{ id: 'session', label: 'x' }], edges: [{ from: 'session', to: 'missing' }] })).status, 400);
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('long poll: a waiting inbox read ends when a message arrives, not at its deadline', async () => {
  const r = relayFixture();
  try {
    const waiting = r.relay.waitAfter(0, 20, 5000);
    const started = Date.now();
    r.channel.accept(slackEnvelope('EvWait', 'oi?'));
    assert.deepEqual((await waiting).map(m => m.text), ['oi?']);
    assert.ok(Date.now() - started < 1000, 'the arrival ends the wait');
    assert.deepEqual(await r.relay.waitAfter(1, 20, 30), [], 'with nothing new the read ends at its deadline, empty');
  } finally { r.close(); }
});

test('long poll: closing the relay ends a held read with an empty answer, not a read of the closed database', async () => {
  const r = relayFixture();
  const waiting = r.relay.waitAfter(0, 20, 5000);
  const started = Date.now();
  r.close();
  assert.deepEqual(await waiting, []);
  assert.ok(Date.now() - started < 1000, 'close ends the wait');
});

test('HTTP: inbox wait= holds the read until a message arrives; wait above the limit is refused', async () => {
  const slack = fakeSlack();
  const r = relayFixture();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch });
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster, channels: CHANNELS } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { authorization: `Bearer ${TOKEN}` };
  try {
    const started = Date.now();
    const pending = fetch(`${base}/v1/slack/inbox?after=0&limit=20&wait=5000`, { headers: auth }).then(x => x.json()) as Promise<{ messages: { text: string }[] }>;
    setTimeout(() => r.channel.accept(slackEnvelope('EvLong', 'chegou')), 150);
    assert.deepEqual((await pending).messages.map(m => m.text), ['chegou']);
    assert.ok(Date.now() - started < 2000, 'answered by the arrival, not by the 5 s deadline');
    const empty = await (await fetch(`${base}/v1/slack/inbox?after=1&wait=50`, { headers: auth })).json() as { messages: unknown[] };
    assert.deepEqual(empty.messages, []);
    assert.equal((await fetch(`${base}/v1/slack/inbox?after=1&wait=20000`, { headers: auth })).status, 400, 'the hold is bounded');
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('App Home answers: a tap queues its value as the operator\'s DM reply; Ver tudo / Ver menos become tudo / menos', () => {
  const r = relayFixture();
  try {
    r.relay.after(0, 0);
    assert.equal(r.channel.accept(homeClick('optchat_home_choice_0_1', '1793000002.000100', {}, 'Sobre "Resumo das 07:00": não chegou')).outcome, 'relayed');
    assert.equal(r.channel.accept(homeClick('optchat_home_choice_0_0', '1793000002.000200', {}, 'aprovar')).outcome, 'ignored', 'only the answer text this service wrote');
    assert.equal(r.channel.accept(homeClick('optchat_home_choice_0_0', '1793000002.000300', { user: { id: 'U0STRANGER' } }, 'Sobre "x": y')).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(homeClick('optchat_home_more', '1793000002.000400')).outcome, 'relayed');
    assert.equal(r.channel.accept(homeClick('optchat_home_less', '1793000002.000500')).outcome, 'relayed');
    assert.deepEqual(r.relay.after(0, 10).map(m => [m.channel, m.thread ?? null, m.text]),
      [['home', null, 'Sobre "Resumo das 07:00": não chegou'], ['home', null, 'tudo'], ['home', null, 'menos']]);
  } finally { r.close(); }
});

test('HTTP: the Home splits a long text into sections, puts each item\'s answers under it and offers Ver tudo; bad answers are refused', async () => {
  const slack = fakeSlack();
  const r = relayFixture();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch });
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/home`;
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  type Block = { type: string; text?: { text: string }; elements?: { action_id?: string; value?: string; text: { text: string } }[] };
  try {
    const text = Array.from({ length: 80 }, (_, i) => `linha ${i} ${'x'.repeat(60)}`).join('\n');
    const body = { text, choices: [{ label: 'Resumo das 07:00', options: ['chegou', 'não chegou'] }], fold: 'more' };
    assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })).status, 200);
    const blocks = (slack.calls[0].body.view as { blocks: Block[] }).blocks;
    const sections = blocks.filter(b => b.type === 'section');
    assert.ok(sections.length >= 2 && sections.every(s => s.text!.text.length <= 3000), 'split at lines, each within Slack\'s limit');
    assert.ok(sections.some(s => s.text!.text.includes('Resumo das 07:00')), 'the actionable question stays visible');
    const answers = blocks.find(b => b.type === 'actions' && b.elements!.some(e => e.action_id?.startsWith('optchat_home_choice_')))!;
    assert.deepEqual(answers.elements!.map(e => [e.text.text, e.value]), [['chegou', 'Sobre "Resumo das 07:00": chegou'], ['não chegou', 'Sobre "Resumo das 07:00": não chegou']]);
    assert.ok(blocks.at(-1)!.elements!.some(e => e.action_id === 'optchat_home_more'), 'Ver tudo with the main buttons');
    assert.ok(JSON.stringify(blocks).includes('linha 79'), 'remaining details are preserved');
    const two = { text: 'x', choices: [{ label: 'um dois três quatro cinco seis sete oito nove dez', options: ['a'] }, { label: 'outra', options: ['b'] }] };
    assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify(two) })).status, 200);
    const captions = (slack.calls.at(-1)!.body.view as { blocks: Block[] }).blocks.filter(b => b.type === 'section').map(b => b.text?.text);
    assert.ok(captions.some(c => c?.includes('um dois três quatro cinco seis sete oito nove dez')));
    assert.ok(captions.some(c => c?.includes('outra')));
    for (const bad of [{ text: 'x', choices: [{ label: 'a', options: [] }] }, { text: 'x', choices: [{ label: 'a', options: ['y'.repeat(41)] }] }, { text: 'x', choices: [{ label: 'a', options: ['b'], extra: 1 }] }, { text: 'x', fold: 'all' }])
      assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify(bad) })).status, 400, JSON.stringify(bad));
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('slack_relay_profile_seq exists after fresh creation and legacy migration, and drives after/hasAfter/acknowledge plans without temp B-tree', () => {
  const f = channelFixture();
  try {
    const freshPath = join(f.dir, 'fresh.sqlite');
    const fresh = new SlackRelay({ databasePath: freshPath, profileId: PROFILE });
    fresh.close();
    const freshDb = new DatabaseSync(freshPath);
    try {
      assert.deepEqual(
        (freshDb.prepare("PRAGMA index_info('slack_relay_profile_seq')").all() as { name: string }[]).map(c => c.name),
        ['profile', 'seq'],
      );
      const plans = [
        ['after_only', 'SELECT seq, sender, channel, ts, thread, text, received_at, files, operator_text, undo_ts FROM slack_relay WHERE profile = ? AND seq > ? AND channel IN (SELECT value FROM json_each(?)) ORDER BY seq LIMIT ?', [PROFILE, 0, JSON.stringify(['C0DENTAI']), 20]],
        ['after_except', 'SELECT seq, sender, channel, ts, thread, text, received_at, files, operator_text, undo_ts FROM slack_relay WHERE profile = ? AND seq > ? AND channel NOT IN (SELECT value FROM json_each(?)) ORDER BY seq LIMIT ?', [PROFILE, 0, JSON.stringify(['C0DENTAI']), 20]],
        ['hasAfter', 'SELECT 1 FROM slack_relay WHERE profile = ? AND seq > ? LIMIT 1', [PROFILE, 0]],
        ['acknowledge', 'INSERT INTO slack_acked (profile, seq) VALUES (?, MIN(?, COALESCE((SELECT MAX(seq) FROM slack_relay WHERE profile = ?), 0))) ON CONFLICT(profile) DO UPDATE SET seq = MAX(seq, excluded.seq)', [PROFILE, 0, PROFILE]],
      ] as const;
      for (const [label, sql, args] of plans) {
        const details = (freshDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(r => r.detail);
        assert.ok(
          details.some(d => /SEARCH slack_relay USING (?:COVERING )?INDEX slack_relay_profile_seq/.test(d)),
          `${label} should use slack_relay_profile_seq: ${details.join(' | ')}`,
        );
        assert.ok(
          details.every(d => !d.includes('USE TEMP B-TREE FOR ORDER BY')),
          `${label} should not use temp B-tree: ${details.join(' | ')}`,
        );
      }
    } finally { freshDb.close(); }

    const legacyPath = join(f.dir, 'legacy.sqlite');
    const oldDb = new DatabaseSync(legacyPath);
    oldDb.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, UNIQUE(profile, delivery));
      INSERT INTO slack_relay (profile, delivery, sender, channel, ts, text, received_at) VALUES ('${PROFILE}', 'EvLegacy', 'U0OWNER', 'C0DENTAI', '1.1', 'old', '2026-01-01T00:00:00.000Z');`);
    oldDb.close();
    reconcileSlackInbox(legacyPath, PROFILE, new Map(), new Set(), () => 0);
    const migratedDb = new DatabaseSync(legacyPath);
    try {
      assert.deepEqual(
        (migratedDb.prepare("PRAGMA index_info('slack_relay_profile_seq')").all() as { name: string }[]).map(c => c.name),
        ['profile', 'seq'],
      );
    } finally { migratedDb.close(); }
  } finally { f.close(); }
});

test('startup pruning removes only acknowledged rows older than 30 days, keeping unread, recent, unacked profiles, and monotonic seq', () => {
  const f = channelFixture();
  const day = 24 * 60 * 60 * 1000;
  let now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const databasePath = join(f.dir, 'prune.sqlite');
  try {
    const first = new SlackRelay({ databasePath, profileId: PROFILE, now: () => now });
    const unacked = new SlackRelay({ databasePath, profileId: 'unacked-bot', now: () => now });
    try {
      first.enqueue({ delivery: 'EvOldAcked', sender: 'U0OWNER', channel: 'D0OWNER', ts: '1.1', text: 'old acked' });
      unacked.enqueue({ delivery: 'EvUnackedOld', sender: 'U0OWNER', channel: 'C0DENTAI', ts: '1.2', text: 'no watermark' });
      now += 10 * day;
      first.enqueue({ delivery: 'EvRecentAcked', sender: 'U0OWNER', channel: 'D0OWNER', ts: '2.1', text: 'recent acked' });
      first.acknowledge(PROFILE, 3);
      now -= 10 * day;
      first.enqueue({ delivery: 'EvOldUnread', sender: 'U0OWNER', channel: 'D0OWNER', ts: '3.1', text: 'old unread' });
    } finally {
      first.close();
      unacked.close();
    }

    now = Date.UTC(2026, 0, 1, 0, 0, 0) + 31 * day;
    const reopened = new SlackRelay({ databasePath, profileId: PROFILE, now: () => now });
    try {
      const db = new DatabaseSync(databasePath);
      try {
        const remaining = db.prepare('SELECT seq, profile, delivery FROM slack_relay ORDER BY seq').all() as { seq: number; profile: string; delivery: string }[];
        assert.deepEqual(remaining.map(r => [r.seq, r.profile, r.delivery]), [
          [2, 'unacked-bot', 'EvUnackedOld'],
          [3, PROFILE, 'EvRecentAcked'],
          [4, PROFILE, 'EvOldUnread'],
        ]);
      } finally { db.close(); }

      assert.equal(reopened.enqueue({ delivery: 'EvRecentAcked', sender: 'U0OWNER', channel: 'D0OWNER', ts: '2.1', text: 'dup' }), 'duplicate');
      assert.equal(reopened.enqueue({ delivery: 'EvAfterPrune', sender: 'U0OWNER', channel: 'D0OWNER', ts: '4.1', text: 'next' }), 'relayed');
      const nextRows = reopened.after(4, 10);
      assert.equal(nextRows.length, 1);
      assert.equal(nextRows[0]!.seq, 5, 'sqlite_sequence stays monotonic after pruning');
    } finally { reopened.close(); }
  } finally { f.close(); }
});

test('HTTP: coordinator /v1/slack/inbox poll records its confirmed after cursor in slack_acked', async () => {
  const slack = fakeSlack();
  const r = relayFixture();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch });
  r.channel.accept(slackEnvelope('EvCoord1', 'primeira'));
  r.channel.accept(slackEnvelope('EvCoord2', 'segunda'));
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster, channels: CHANNELS } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { authorization: `Bearer ${TOKEN}` };
  try {
    assert.equal((await fetch(`${base}/v1/slack/inbox?after=1`, { headers: auth })).status, 200);
    const db = new DatabaseSync(join(r.f.dir, 'relay.sqlite'));
    try {
      const acked = db.prepare('SELECT seq FROM slack_acked WHERE profile = ?').get(PROFILE) as { seq: number } | undefined;
      assert.equal(acked?.seq, 1);
      assert.equal((await fetch(`${base}/v1/slack/inbox?after=999`, { headers: auth })).status, 200);
      const clamped = db.prepare('SELECT seq FROM slack_acked WHERE profile = ?').get(PROFILE) as { seq: number } | undefined;
      assert.equal(clamped?.seq, 2, 'coordinator ack is clamped to its newest row');
    } finally { db.close(); }
  } finally { await new Promise(done => server.close(done)); r.close(); }
});
