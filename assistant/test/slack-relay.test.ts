import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SlackChannel } from '../src/channels/slack.ts';
import type { HomeBody } from '../src/channels/home-view.ts';
import { MAX_TEXT, reconcileSlackInbox, SlackPoster, SlackRelay, slackText, type SlackLifecycleEvent } from '../src/channels/slack-relay.ts';
import { createAssistantServer } from '../src/http/server.ts';
import { channelFixture, PROFILE, slackEnvelope } from './channel-support.ts';

const TEAM = 'T0TEST'; const APP = 'A0TEST'; const TOKEN = 'relay-test-token';

const CHANNELS = { dentai: 'C0DENTAI', harness: 'C0HARNESS' };

function relayFixture(now = () => 1_793_000_000_000) {
  const f = channelFixture();
  f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
  const relay = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE, now });
  const channel = new SlackChannel({ store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay, relayChannels: new Set(Object.values(CHANNELS)) });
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
  const binaryWithUrls = Buffer.concat([
    Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00]),
    Buffer.from('https://api.example.com/v2?k=9fK2mP8xQ4vL7nR3wZ6yB1cT5jH0dG8sA /var/log/app/run.log Zq8XvB3kLmN0pR7tYw2HcJ5sDf9GaE4uQi6KoT1x\n'.repeat(2000)),
  ]);
  await poster.upload(file('grande-binario.pdf', binaryWithUrls));
  assert.equal(sent.at(-1), 'grande-binario.pdf', 'binary buffers with null bytes skip entropy scrubbing');
  await assert.rejects(poster.upload(file('grande-binario-vazou.pdf', Buffer.concat([binaryWithUrls, Buffer.from(token)]))), /file_has_secret/, 'binary buffers with null bytes still reject named secrets');
  await poster.upload(file('manual.pdf', Buffer.concat([Buffer.alloc(9000), Buffer.from('exemplo: [segredo:github]')])));
  assert.equal(sent.at(-1), 'manual.pdf', 'a literal redaction marker in a binary is not a secret');
  const big = file('grande.zip', ''); truncateSync(big, 50 * 1024 * 1024 + 1);
  await assert.rejects(poster.upload(big), /file_size_not_allowed/);
  assert.equal(sent.length, 9, 'a refused file never reaches Slack');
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
  assert.equal(slackText('- **Gate em `a**b`: vermelho.**'), '- *Gate em `a**b`: vermelho.*');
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

test('a task review button decides nothing and never reaches the chat, even with the relay on', () => {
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

test('HTTP: send returns the DM id of the post, and update rewrites only a post in the DM or a configured channel, dropping its buttons', async () => {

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
    assert.equal((await post('/v1/slack/update', { channel: 'C0DENTAI', ts: sent.ts, text: 'passo' })).status, 200, 'a card in a configured channel');
    const calls = slack.calls.length;
    assert.notEqual((await post('/v1/slack/update', { channel: 'C0OTHER', ts: sent.ts, text: 'x' })).status, 200, 'a channel nobody configured');
    for (const body of [{ channel: 'D0OWNER', ts: 'nope', text: 'x' }, { channel: 'D0OWNER', ts: sent.ts }, { channel: 'D0OWNER', ts: sent.ts, text: 'x', extra: 1 }])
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
    assert.equal(r.channel.accept(homeClick('optchat_home_refresh', '1793000001.000100')).outcome, 'relayed');
    assert.equal(r.channel.accept(homeClick('optchat_home_open_0', '1793000001.000150')).outcome, 'ignored', 'the link opened by itself');
    assert.equal(r.channel.accept(homeClick('optchat_home_stop', '1793000001.000200')).outcome, 'relayed');
    assert.equal(r.channel.accept(homeClick('optchat_home_approve', '1793000001.000300', {}, POST_TS)).outcome, 'relayed');
    assert.equal(r.channel.accept(homeClick('optchat_home_approve', '1793000001.000300', {}, POST_TS)).outcome, 'duplicate');
    assert.equal(r.channel.accept(homeClick('optchat_home_approve', '1793000001.000400', {}, 'not-a-ts')).outcome, 'ignored', 'Aprovar needs the post it decides');
    assert.equal(r.channel.accept(homeClick('optchat_home_stop', '1793000001.000500', { user: { id: 'U0STRANGER' } })).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(homeClick('optchat_home_stop', '1793000001.000600', { view: { type: 'modal' } })).outcome, 'ignored', 'only the Home view');
    assert.equal(r.channel.accept(homeClick('optchat_home_stop', '1793000001.000700', { team: { id: 'T0OTHER' } })).outcome, 'foreign_workspace');
    assert.deepEqual(r.relay.after(0, 10).map(m => [m.channel, m.thread ?? null, m.text]),
      [['home', null, 'atualizar'], ['home', null, 'parar'], ['home', POST_TS, 'aprovar']]);
  } finally { r.close(); }
});

const HOME: HomeBody = { down: [], items: [], jarvis: '🟢 *Livre*.', status: 'Conferido agora', details: [], working: false };
async function homeService(run: (publish: (body: unknown) => Promise<{ status: number; blocks: any[] }>, fixture: ReturnType<typeof relayFixture>) => Promise<void>) {
  const slack = fakeSlack(), r = relayFixture();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', fetch: slack.fetch });
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/slack/home`, headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  try { await run(async body => ({ status: (await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })).status, blocks: (slack.calls.at(-1)?.body.view as { blocks: any[] })?.blocks ?? [] }), r); }
  finally { await new Promise(done => server.close(done)); r.close(); }
}
const buttons = (blocks: any[]) => blocks.filter(b => b.type === 'actions').flatMap(b => b.elements);

test('HTTP: the Home carries Atualizar, Parar (with confirm) while working, and each item with its own buttons under it', () => homeService(async (publish, r) => {
  const free = await publish(HOME);
  assert.equal(free.status, 200);
  assert.deepEqual(buttons(free.blocks).map(e => e.action_id), ['optchat_home_refresh', 'optchat_home_instruction']);
  const items = [{ title: 'Aprovar: git push', approval: POST_TS }, { title: 'Comprar <um> teste', text: 'Pelo celular.', url: 'https://loja.example/x', choices: ['Já comprei', 'Depois'] }];
  const { blocks } = await publish({ ...HOME, working: true, items });
  assert.deepEqual(blocks.map(b => b.type), ['header', 'section', 'actions', 'section', 'actions', 'header', 'section', 'context', 'actions']);
  assert.equal(blocks[0].text.text, 'Precisa de você (2)');
  assert.equal(blocks[3].text.text, '*Comprar &lt;um&gt; teste*\nPelo celular.');
  assert.deepEqual(buttons(blocks).map(e => [e.text.text, e.url ?? e.value]), [['Aprovar', POST_TS], ['Negar', POST_TS], ['Abrir', 'https://loja.example/x'],
    ['Já comprei', 'Sobre "Comprar <um> teste": Já comprei'], ['Depois', 'Sobre "Comprar <um> teste": Depois'], ['Atualizar', 'optchat_home_refresh'], ['Nova instrução', 'optchat_home_instruction'], ['Parar', 'optchat_home_stop']]);
  assert.ok(buttons(blocks).at(-1).confirm, 'Parar asks before stopping');
  const choiceButton = buttons(blocks).find(e => e.text.text === 'Já comprei')!;
  assert.equal(r.channel.accept(homeClick(choiceButton.action_id, '1793000003.000100', {}, choiceButton.value)).outcome, 'relayed', 'the service reads back the answer it wrote');
  for (const bad of [{ working: 'yes' }, { items: [{ title: 'x', approval: 'nope' }] }, { items: [{ title: 'x', url: 'javascript:alert(1)' }] }, { items: [{ title: 'x', choices: ['x'.repeat(41)] }] }, { items: [{ title: '' }] }, { extra: 1 }, { card: { title: 'x', figures: [], rows: [] } }])
    assert.equal((await publish({ ...HOME, ...bad })).status, 400, JSON.stringify(bad));
}));

test('Home menus: model and thinking are selects inside the closed details; a pick becomes the modelo/thinking DM command, odd values never pass', async () => {
  const settings = { model: 'anthropic/claude-opus-5-5', models: [{ value: 'anthropic/claude-opus-5-5', label: 'Opus 5.5 \u00b7 conta 1' }, { value: 'openai-codex/gpt-6.1-sol', label: 'gpt-6.1-sol \u00b7 Codex conta 1' }], level: 'high', levels: ['off', 'low', 'high'] };
  await homeService(async publish => {
    const { blocks } = await publish({ ...HOME, details: ['*PRs abertas (1)*'], settings });
    const box = blocks.find(b => b.type === 'container');
    assert.deepEqual([box.is_collapsible, box.default_collapsed, box.child_blocks.length], [true, true, 2]);
    assert.deepEqual(buttons(box.child_blocks).map(s => [s.type, s.action_id, s.initial_option?.value, s.options?.length]), [['static_select', 'optchat_home_model', 'anthropic/claude-opus-5-5', 2], ['static_select', 'optchat_home_thinking', 'high', 3]]);
    for (const bad of [{ ...settings, model: 'x y' }, { ...settings, levels: ['$(rm)'] }, { ...settings, extra: 1 }, { ...settings, models: [{ value: 'a b', label: 'x' }] }])
      assert.equal((await publish({ ...HOME, settings: bad })).status, 400, JSON.stringify(bad));
  });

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

test('App Home answers: a tap queues its value as the operator\'s DM reply', () => {
  const r = relayFixture();
  try {
    r.relay.after(0, 0);
    assert.equal(r.channel.accept(homeClick('optchat_home_choice_0_1', '1793000002.000100', {}, 'Sobre "Resumo das 07:00": não chegou')).outcome, 'relayed');
    assert.equal(r.channel.accept(homeClick('optchat_home_choice_0_0', '1793000002.000200', {}, 'aprovar')).outcome, 'ignored', 'only the answer text this service wrote');
    assert.equal(r.channel.accept(homeClick('optchat_home_choice_0_0', '1793000002.000300', { user: { id: 'U0STRANGER' } }, 'Sobre "x": y')).outcome, 'unauthorized_sender');
    assert.deepEqual(r.relay.after(0, 10).map(m => [m.channel, m.thread ?? null, m.text]),
      [['home', null, 'Sobre "Resumo das 07:00": não chegou']]);
  } finally { r.close(); }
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

test('offline receipts omit thread_ts for FORWARD_CHANNEL and non-approval HOME_CHANNEL taps, and keep real thread_ts for approvals and channels', async () => {
  let now = 1_793_000_000_000;
  const slack = fakeSlack();
  const r = relayFixture(() => now);
  try {
    r.relay.attach(new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch }));
    now += 10 * 60_000;

    assert.equal(r.channel.accept({
      type: 'message_action', callback_id: 'optchat_forward', team: { id: TEAM, domain: 'acme' }, api_app_id: APP,
      user: { id: 'U0OWNER' }, channel: { id: 'C0RANDOM' }, action_ts: '1793000600.000100',
      message: { ts: '1793000000.000010', user: 'U0OTHER', text: 'olha isso' },
    }).outcome, 'relayed');
    assert.equal(r.channel.accept({
      type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' },
      container: { type: 'view', view_id: 'V0HOME' }, view: { type: 'home' },
      actions: [{ action_id: 'optchat_home_refresh', value: 'optchat_home_refresh', action_ts: '1793000600.000200' }],
    }).outcome, 'relayed');
    assert.equal(r.channel.accept({
      type: 'block_actions', team: { id: TEAM }, api_app_id: APP, user: { id: 'U0OWNER' },
      container: { type: 'view', view_id: 'V0HOME' }, view: { type: 'home' },
      actions: [{ action_id: 'optchat_home_approve_0', value: '1793000000.000999', action_ts: '1793000600.000300' }],
    }).outcome, 'relayed');
    assert.equal(r.channel.accept(slackEnvelope('EvOffDm', 'oi', { channel: 'D0OWNER', ts: '1793000600.000400' })).outcome, 'relayed');

    await r.relay.idle();
    const posts = slack.calls.filter(c => c.url === 'https://slack.com/api/chat.postMessage');
    assert.equal(posts.length, 4);
    assert.equal(posts[0]!.body.thread_ts, undefined, 'FORWARD_CHANNEL shortcut receipt omits bogus action_ts thread_ts');
    assert.equal(posts[1]!.body.thread_ts, undefined, 'non-approval HOME_CHANNEL tap receipt omits bogus action_ts thread_ts');
    assert.equal(posts[2]!.body.thread_ts, '1793000000.000999', 'approval HOME_CHANNEL tap receipt keeps the approval post thread_ts');
    assert.equal(posts[3]!.body.thread_ts, '1793000600.000400', 'real DM message receipt threads under message ts');
  } finally { r.close(); }
});

test('legacy slack_relay table without approval_action migrates cleanly in SlackRelay and reconcileSlackInbox', () => {
  const f = channelFixture();
  try {
    const dbPath = join(f.dir, 'pre-approval-action.sqlite');
    const oldDb = new DatabaseSync(dbPath);
    oldDb.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, files TEXT, operator_text TEXT, undo_ts TEXT, UNIQUE(profile, channel, delivery));
      INSERT INTO slack_relay (profile, delivery, sender, channel, ts, thread, text, received_at) VALUES ('old-bot', 'EvOld', 'U0OWNER', 'C0DENTAI', '1.1', NULL, 'oi', '2026-01-01T00:00:00.000Z');`);
    oldDb.close();
    reconcileSlackInbox(dbPath, PROFILE, new Map(), new Set(), () => 0);
    const relay = new SlackRelay({ databasePath: dbPath, profileId: PROFILE });
    try {
      assert.equal(relay.enqueue({ delivery: 'click:D0OWNER:1.2:2.0', sender: 'U0OWNER', channel: 'D0OWNER', ts: '2.0', thread: '1.2', text: 'aprovar', approvalAction: 'aprovar' }), 'relayed');
      const rows = relay.after(0, 10);
      assert.deepEqual(rows.map(m => [m.text, m.approvalAction]), [['oi', undefined], ['aprovar', 'aprovar']]);
    } finally { relay.close(); }
  } finally { f.close(); }
});

test('slack-manifest.json declares /optchat slash command, app_mentions:read scope, and app_mention event', () => {
  const manifest = JSON.parse(readFileSync(new URL('../slack-manifest.json', import.meta.url), 'utf8')) as {
    features: { slash_commands?: { command: string }[] };
    oauth_config: { scopes: { bot: string[] } };
    settings: { event_subscriptions: { bot_events: string[] } };
  };
  assert.ok(manifest.features.slash_commands?.some(cmd => cmd.command === '/optchat'));
  assert.ok(manifest.oauth_config.scopes.bot.includes('app_mentions:read'));
  assert.ok(manifest.oauth_config.scopes.bot.includes('pins:read'));
  assert.ok(manifest.oauth_config.scopes.bot.includes('pins:write'));
  assert.ok(manifest.settings.event_subscriptions.bot_events.includes('app_mention'));
  for (const eventName of ['reaction_removed', 'pin_added', 'pin_removed', 'member_joined_channel', 'member_left_channel', 'channel_rename']) {
    assert.ok(manifest.settings.event_subscriptions.bot_events.includes(eventName), `manifest subscribes to ${eventName}`);
  }
});

test('slash_commands /optchat authenticates, authorizes, validates response_url, and enqueues without offline receipt', async () => {
  let now = 1_793_000_000_000;
  const slack = fakeSlack();
  const r = relayFixture(() => now);
  try {
    r.relay.attach(new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch }));
    now += 10 * 60_000;
    const base = {
      team_id: TEAM, api_app_id: APP, command: '/optchat', text: 'status',
      user_id: 'U0OWNER', channel_id: 'C0DENTAI', trigger_id: 'trig-1',
      response_url: 'https://hooks.slack.com/commands/T0TEST/1/secret',
    };
    assert.equal(r.channel.accept({ ...base, team_id: 'T0OTHER' }, 'slash_commands').outcome, 'foreign_workspace');
    assert.equal(r.channel.accept({ ...base, api_app_id: 'A0OTHER' }, 'slash_commands').outcome, 'foreign_workspace');
    assert.equal(r.channel.accept({ ...base, command: '/other' }, 'slash_commands').outcome, 'ignored');
    assert.equal(r.channel.accept({ ...base, user_id: 'U0STRANGER' }, 'slash_commands').outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(base, 'slash_commands').outcome, 'relayed');
    assert.equal(r.channel.accept(base, 'slash_commands').outcome, 'duplicate');
    assert.equal(r.channel.accept({ ...base, text: '   ', trigger_id: 'trig-2', response_url: 'https://evil.example/hook' }, 'slash_commands').outcome, 'relayed');
    await r.relay.idle();
    assert.equal(slack.calls.length, 0, 'slash commands never post a public offline receipt');
    const page = r.relay.after(0, 10);
    assert.equal(page.length, 2);
    assert.equal(page[0]!.slash, true);
    assert.equal(page[0]!.sender, 'U0OWNER');
    assert.equal(page[0]!.channel, 'C0DENTAI');
    assert.equal(page[0]!.text, 'status');
    assert.equal(page[0]!.responseUrl, 'https://hooks.slack.com/commands/T0TEST/1/secret');
    assert.equal(page[1]!.text, 'comandos');
    assert.equal(page[1]!.responseUrl, undefined, 'untrusted response_url is dropped');
  } finally { r.close(); }
});

test('mention-gated channels ignore unmentioned messages, strip bot mentions, deduplicate message+app_mention, and allow active bot-thread replies', () => {
  const f = channelFixture();
  f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
  const relay = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE });
  const channel = new SlackChannel({
    store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay,
    relayChannels: new Set(['C0DENTAI', 'C0SHARED']),
    mentionChannels: new Set(['C0SHARED']),
    botUserId: 'U0BOT',
  });
  try {
    assert.equal(channel.accept(slackEnvelope('EvUnm1', 'conversa do time', { channel: 'C0SHARED', ts: '1793000001.000100' })).outcome, 'ignored');
    assert.equal(channel.accept(slackEnvelope('EvUnm2', 'oi pessoal', { channel: 'C0SHARED', user: 'U0STRANGER', ts: '1793000001.000200' })).outcome, 'ignored');
    assert.equal(channel.accept(slackEnvelope('EvAppMent1', '<@U0BOT> qual o status?', { type: 'app_mention', channel: 'C0SHARED', ts: '1793000002.000100' })).outcome, 'relayed');
    assert.equal(channel.accept(slackEnvelope('EvMsgDup1', '<@U0BOT> qual o status?', { type: 'message', channel: 'C0SHARED', ts: '1793000002.000100' })).outcome, 'duplicate');
    assert.equal(channel.accept(slackEnvelope('EvMsgFirst', '<@U0BOT>: roda os testes', { type: 'message', channel: 'C0SHARED', ts: '1793000003.000100' })).outcome, 'relayed');
    assert.equal(channel.accept(slackEnvelope('EvAppDup2', '<@U0BOT>: roda os testes', { type: 'app_mention', channel: 'C0SHARED', ts: '1793000003.000100' })).outcome, 'duplicate');
    assert.equal(channel.accept(slackEnvelope('EvThreadOk', 'pode seguir', { type: 'message', channel: 'C0SHARED', ts: '1793000004.000100', thread_ts: '1793000002.000100' })).outcome, 'relayed');
    assert.equal(channel.accept(slackEnvelope('EvOtherThread', 'nada a ver', { type: 'message', channel: 'C0SHARED', ts: '1793000005.000100', thread_ts: '1793000001.000100' })).outcome, 'ignored');
    assert.equal(channel.accept(slackEnvelope('EvStrangerMent', '<@U0BOT> oi', { type: 'app_mention', channel: 'C0SHARED', user: 'U0STRANGER', ts: '1793000006.000100' })).outcome, 'unauthorized_sender');
    assert.equal(channel.accept(slackEnvelope('EvOpenMsg', '<@U0BOT> oi', { type: 'message', channel: 'C0DENTAI', ts: '1793000007.000100' })).outcome, 'relayed');
    assert.equal(channel.accept(slackEnvelope('EvOpenMentDup', '<@U0BOT> oi', { type: 'app_mention', channel: 'C0DENTAI', ts: '1793000007.000100' })).outcome, 'duplicate');
    assert.deepEqual(relay.after(0, 10).map(m => [m.channel, m.thread, m.text]), [
      ['C0SHARED', null, 'qual o status?'],
      ['C0SHARED', null, 'roda os testes'],
      ['C0SHARED', '1793000002.000100', 'pode seguir'],
      ['C0DENTAI', null, 'oi'],
    ]);
  } finally { relay.close(); f.close(); }
});

test('SlackPoster.sendEphemeral validates response_url host, scrubs secrets, and supports chat.postEphemeral and HTTP /v1/slack/ephemeral', async () => {
  const slack = fakeSlack();
  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch });
  const secretToken = 'ghp_' + 'a'.repeat(36);
  const viaUrl = await poster.sendEphemeral(`ok token=${secretToken}`, { responseUrl: 'https://hooks.slack.com/commands/T0TEST/1/abc' });
  assert.deepEqual(viaUrl, { parts: 1, via: 'response_url' });
  assert.equal(slack.calls[0]!.url, 'https://hooks.slack.com/commands/T0TEST/1/abc');
  assert.equal(slack.calls[0]!.auth, null, 'response_url never receives bot token');
  assert.equal(slack.calls[0]!.body.response_type, 'ephemeral');
  assert.ok(!String(slack.calls[0]!.body.text).includes(secretToken), 'secrets are scrubbed from ephemeral replies');
  await assert.rejects(poster.sendEphemeral('x', { responseUrl: 'https://evil.example/hook' }), /invalid_response_url/);
  const viaApi = await poster.sendEphemeral(`status ${secretToken}`, { channel: 'C0DENTAI', user: 'U0OWNER' });
  assert.deepEqual(viaApi, { parts: 1, via: 'ephemeral' });
  assert.equal(slack.calls[1]!.url, 'https://slack.com/api/chat.postEphemeral');
  assert.equal(slack.calls[1]!.body.channel, 'C0DENTAI');
  assert.equal(slack.calls[1]!.body.user, 'U0OWNER');
  assert.ok(!String(slack.calls[1]!.body.text).includes(secretToken));

  const r = relayFixture();
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster, channels: CHANNELS } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  try {
    const bad = await fetch(`${base}/v1/slack/ephemeral`, { method: 'POST', headers, body: JSON.stringify({ text: 'oi', responseUrl: 'https://evil.example/hook' }) });
    assert.equal(bad.status, 400);
    const ok = await fetch(`${base}/v1/slack/ephemeral`, { method: 'POST', headers, body: JSON.stringify({ text: `segredo ${secretToken}`, channel: 'C0DENTAI', user: 'U0OWNER' }) });
    assert.equal(ok.status, 200);
    const outbox = r.relay.outbox.list('sent');
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0]!.kind, 'ephemeral');
    assert.equal((outbox[0]!.payload as { via?: string }).via, 'ephemeral');
    assert.ok(!JSON.stringify(outbox[0]!.payload).includes(secretToken), 'outbox log scrubs secrets');
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('SlackPoster.sendEphemeral takes the API when the link was never reached, and keeps a hard-cut command whole in the DM', async () => {
  const webhook = 'https://hooks.slack.com/commands/T0TEST/1/abc';
  const texts: string[] = [];
  let linkFault = 'ENOTFOUND';
  let ephemeralError: string | null = null;
  let linkCalls = 0;
  const fetch = (async (url: string, init: RequestInit) => {
    if (url === webhook) {
      if (linkCalls++ === 0 && linkFault === 'partial') return new Response('ok');
      const code = linkFault === 'partial' ? 'ECONNREFUSED' : linkFault;
      throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
    }
    if (url.endsWith('/conversations.open')) return Response.json({ ok: true, channel: { id: 'D0OWNER' } });
    if (url.endsWith('/chat.postEphemeral') && ephemeralError) return Response.json({ ok: false, error: ephemeralError });
    texts.push(String((JSON.parse(String(init.body)) as { text: string }).text));
    return Response.json({ ok: true, ts: '1793000000.000200', channel: 'D0OWNER' });
  }) as typeof globalThis.fetch;
  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch });
  const target = { responseUrl: webhook, channel: 'C0DENTAI', user: 'U0OWNER' };

  assert.deepEqual(await poster.sendEphemeral('oi', target), { parts: 1, via: 'ephemeral' });

  linkFault = 'ECONNRESET';
  await assert.rejects(poster.sendEphemeral('oi', target), /fetch failed/);
  assert.deepEqual(texts, ['oi'], 'a part that may have arrived is not sent twice');

  texts.length = 0;
  linkCalls = 0;
  linkFault = 'partial';
  ephemeralError = 'not_in_channel';
  const command = 'x'.repeat(9_000);
  assert.deepEqual(await poster.sendEphemeral(command, target), { parts: 3, via: 'dm' });
  assert.equal(texts.length, 2);
  assert.equal(texts[0]!.replace(/^[\s\S]*\n\n/, '') + texts[1], 'x'.repeat(9_000 - 3_900));
});

test('SlackPoster.sendEphemeral falls back from expired response_url to chat.postEphemeral and operator DM while preserving choices, scrubbing, and guardrails', async () => {
  const secretToken = 'ghp_' + 'b'.repeat(36);
  const webhook = 'https://hooks.slack.com/commands/T0TEST/1/expired';
  const calls: { url: string; auth: string | null; body: Record<string, unknown> | string }[] = [];
  let webhookStatuses: number[] = [404];
  let ephemeralError: string | null = null;

  const mockFetch = (async (url: string, init: RequestInit) => {
    const raw = String(init.body ?? '');
    const parsed = raw.startsWith('{') ? JSON.parse(raw) as Record<string, unknown> : raw;
    calls.push({ url, auth: new Headers(init.headers).get('authorization'), body: parsed });
    if (url.startsWith('https://hooks.slack.com/')) {
      const status = webhookStatuses.length > 1 ? webhookStatuses.shift()! : webhookStatuses[0]!;
      return new Response(status === 200 ? 'ok' : 'expired', { status });
    }
    if (url.endsWith('/chat.postEphemeral')) {
      if (ephemeralError) return new Response(JSON.stringify({ ok: false, error: ephemeralError }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, message_ts: '1793000000.000100' }), { status: 200 });
    }
    if (url.endsWith('/conversations.open')) {
      return new Response(JSON.stringify({ ok: true, channel: { id: 'D0OWNER' } }), { status: 200 });
    }
    if (url.endsWith('/chat.postMessage')) {
      return new Response(JSON.stringify({ ok: true, ts: '1793000000.000200', channel: 'D0OWNER' }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof globalThis.fetch;

  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch: mockFetch });

  const viaEphemeral404 = await poster.sendEphemeral(`thinking high ${secretToken}`, {
    responseUrl: webhook,
    channel: 'C0DENTAI',
    user: 'U0OWNER',
    choices: ['Sim', 'Não'],
  });
  assert.deepEqual(viaEphemeral404, { parts: 1, via: 'ephemeral' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.url, webhook);
  assert.equal(calls[1]!.url, 'https://slack.com/api/chat.postEphemeral');
  const epBody = calls[1]!.body as Record<string, unknown>;
  assert.equal(epBody.channel, 'C0DENTAI');
  assert.equal(epBody.user, 'U0OWNER');
  assert.ok(!String(epBody.text).includes(secretToken), 'secrets scrubbed on chat.postEphemeral fallback');
  assert.ok(Array.isArray(epBody.blocks) && epBody.blocks.length === 2, 'choices preserved on chat.postEphemeral fallback');

  calls.length = 0;
  webhookStatuses = [410];
  ephemeralError = 'not_in_channel';
  const viaDm = await poster.sendEphemeral(`status ${secretToken}`, {
    responseUrl: webhook,
    channel: 'C0UNJOINED',
    user: 'U0OWNER',
    choices: ['Continuar', 'Cancelar'],
  });
  assert.deepEqual(viaDm, { parts: 1, via: 'dm' });
  assert.deepEqual(calls.map(c => c.url), [
    webhook,
    'https://slack.com/api/chat.postEphemeral',
    'https://slack.com/api/conversations.open',
    'https://slack.com/api/chat.postMessage',
  ]);
  const dmBody = calls[3]!.body as Record<string, unknown>;
  assert.equal(dmBody.channel, 'D0OWNER', 'DM fallback posts only to operator DM, never public channel');
  assert.match(String(dmBody.text), /\/optchat/, 'DM fallback includes delayed /optchat context prefix');
  assert.ok(!String(dmBody.text).includes(secretToken), 'secrets scrubbed on DM fallback');
  assert.ok(Array.isArray(dmBody.blocks) && dmBody.blocks.length === 2, 'choices preserved on DM fallback');

  calls.length = 0;
  await assert.rejects(
    poster.sendEphemeral('x', { responseUrl: 'https://evil.example/hook', channel: 'C0DENTAI', user: 'U0OWNER' }),
    /invalid_response_url/,
  );
  assert.equal(calls.length, 0, 'invalid response_url fails fast without fallback');

  calls.length = 0;
  webhookStatuses = [410];
  ephemeralError = 'not_in_channel';
  await assert.rejects(
    poster.sendEphemeral('x', { responseUrl: webhook, channel: 'C0UNJOINED', user: 'U0OTHER' }),
    /slack_not_in_channel/,
  );
  assert.equal(calls.filter(c => c.url.endsWith('/chat.postMessage')).length, 0, 'never falls back to operator DM for a different user');

  calls.length = 0;
  webhookStatuses = [410];
  ephemeralError = null;
  await assert.rejects(
    poster.sendEphemeral('x', { responseUrl: webhook }),
    /slack_http_410/,
  );
  assert.equal(calls.length, 1, 'does not fall back when channel and user are missing');

  calls.length = 0;
  webhookStatuses = [200, 410];
  ephemeralError = null;
  const multiPart = `${'a'.repeat(3900)}${'z'.repeat(300)}`;
  assert.deepEqual(
    await poster.sendEphemeral(multiPart, { responseUrl: webhook, channel: 'C0DENTAI', user: 'U0OWNER', choices: ['Sim', 'Não'] }),
    { parts: 2, via: 'ephemeral' },
  );
  assert.equal(calls.length, 3);
  const rest = calls[2]!.body as Record<string, unknown>;
  assert.equal(rest.text, 'z'.repeat(300), 'only the undelivered part takes the other route');
  assert.ok(Array.isArray(rest.blocks), 'the buttons go with the last part');

  calls.length = 0;
  webhookStatuses = [200, 429];
  ephemeralError = 'not_in_channel';
  assert.deepEqual(await poster.sendEphemeral(multiPart, { responseUrl: webhook, channel: 'C0UNJOINED', user: 'U0OWNER' }), { parts: 2, via: 'dm' });
  const lastDm = String((calls.at(-1)!.body as Record<string, unknown>).text);
  assert.ok(lastDm.endsWith('z'.repeat(300)) && !lastDm.includes('aaa'), 'the DM holds only the undelivered part');

  calls.length = 0;
  webhookStatuses = [429];
  ephemeralError = 'missing_scope';
  await assert.rejects(
    poster.sendEphemeral('x', { responseUrl: webhook, channel: 'C0DENTAI', user: 'U0OWNER' }),
    (error: Error & { retryable?: boolean }) => error.message === 'slack_http_429' && error.retryable === true,
  );

  const r = relayFixture();
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster, channels: CHANNELS } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  try {
    webhookStatuses = [200];
    ephemeralError = null;
    const resUrl = await fetch(`${base}/v1/slack/ephemeral`, {
      method: 'POST', headers,
      body: JSON.stringify({ text: `online ${secretToken}`, channel: 'C0DENTAI', user: 'U0OWNER', responseUrl: webhook }),
    });
    assert.equal(resUrl.status, 200);
    assert.deepEqual(await resUrl.json(), { parts: 1, via: 'response_url' });

    webhookStatuses = [410];
    ephemeralError = null;
    const resEph = await fetch(`${base}/v1/slack/ephemeral`, {
      method: 'POST', headers,
      body: JSON.stringify({ text: `delayed ${secretToken}`, channel: 'C0DENTAI', user: 'U0OWNER', responseUrl: webhook }),
    });
    assert.equal(resEph.status, 200);
    assert.deepEqual(await resEph.json(), { parts: 1, via: 'ephemeral' });

    webhookStatuses = [410];
    ephemeralError = 'channel_not_found';
    const resDm = await fetch(`${base}/v1/slack/ephemeral`, {
      method: 'POST', headers,
      body: JSON.stringify({ text: `unjoined ${secretToken}`, channel: 'C0UNJOINED', user: 'U0OWNER', responseUrl: webhook }),
    });
    assert.equal(resDm.status, 200);
    assert.deepEqual(await resDm.json(), { parts: 1, via: 'dm' });

    const outbox = r.relay.outbox.list('sent');
    assert.equal(outbox.length, 3);
    assert.deepEqual(outbox.map(row => (row.payload as { via?: string }).via), ['response_url', 'ephemeral', 'dm']);
    for (const row of outbox) {
      assert.equal(row.kind, 'ephemeral');
      assert.ok(!JSON.stringify(row.payload).includes(secretToken), 'outbox audit scrubs secrets across all delivery paths');
    }
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('SlackPoster message delete, reactions, and pins enforce channel boundaries, handle idempotency, and translate missing_scope', async () => {
  const calls: { method: string; body: Record<string, unknown> | string }[] = [];
  let mode: 'ok' | 'idempotent' | 'missing_scope' = 'ok';
  const fetch = (async (url: string, init: RequestInit) => {
    const method = url.split('/').pop() ?? url;
    const raw = String(init.body ?? '');
    calls.push({ method, body: raw.startsWith('{') ? JSON.parse(raw) : raw });
    if (method === 'conversations.info') {
      const ch = new URLSearchParams(raw).get('channel');
      return new Response(JSON.stringify({ ok: true, channel: ch === 'D0OWNER' ? { is_im: true, user: 'U0OWNER' } : { is_channel: false, is_private: true } }));
    }
    if (method === 'conversations.members') return new Response(JSON.stringify({ ok: true, members: new URLSearchParams(raw).get('channel') === 'C0DENTAI' ? ['U0OWNER'] : [] }));
    if (mode === 'missing_scope' && method.startsWith('pins.')) {
      return new Response(JSON.stringify({ ok: false, error: 'missing_scope' }));
    }
    if (mode === 'idempotent' && method === 'pins.add') return new Response(JSON.stringify({ ok: false, error: 'already_pinned' }));
    if (mode === 'idempotent' && method === 'pins.remove') return new Response(JSON.stringify({ ok: false, error: 'no_pin' }));
    if (mode === 'idempotent' && method === 'reactions.add') return new Response(JSON.stringify({ ok: false, error: 'already_reacted' }));
    if (mode === 'idempotent' && method === 'reactions.remove') return new Response(JSON.stringify({ ok: false, error: 'no_reaction' }));
    if (method === 'reactions.get') {
      return new Response(JSON.stringify({ ok: true, message: { reactions: [{ name: 'thumbsup', count: 2, users: ['U0OWNER', 'U0BOT'] }] } }));
    }
    if (method === 'pins.list') {
      return new Response(JSON.stringify({
        ok: true,
        items: [
          { type: 'message', channel: 'C0DENTAI', created: 1793000000, created_by: 'U0OWNER', message: { ts: '1793000000.000100', text: 'Release v2', user: 'U0BOT', permalink: 'https://x.slack.com/p1' } },
          { type: 'file', file: { id: 'F1' } },
        ],
      }));
    }
    return new Response(JSON.stringify({ ok: true }));
  }) as typeof globalThis.fetch;

  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch });
  const ts = '1793000000.000100';

  await poster.deleteMessage('C0DENTAI', ts);
  await poster.deleteMessage('D0OWNER', ts);
  await assert.rejects(poster.deleteMessage('C0UNCONFIGURED', ts), /unknown_channel/);
  await assert.rejects(poster.pin('C0UNCONFIGURED', ts), /unknown_channel/);
  await assert.rejects(poster.unpin('C0UNCONFIGURED', ts), /unknown_channel/);

  const reactions = await poster.getReactions('C0DENTAI', ts);
  assert.deepEqual(reactions, { reactions: [{ name: 'thumbsup', count: 2, users: ['U0OWNER', 'U0BOT'] }] });
  await assert.rejects(poster.getReactions('C0HIDDEN', ts), /channel_not_visible/);

  await poster.pin('C0DENTAI', ts);
  await poster.unpin('C0DENTAI', ts);
  const pins = await poster.listPins('C0DENTAI');
  assert.deepEqual(pins, {
    pins: [{ ts, channel: 'C0DENTAI', text: 'Release v2', user: 'U0BOT', createdBy: 'U0OWNER', created: 1793000000, permalink: 'https://x.slack.com/p1' }],
  });
  await assert.rejects(poster.listPins('C0HIDDEN'), /channel_not_visible/);

  mode = 'idempotent';
  await poster.pin('C0DENTAI', ts);
  await poster.unpin('C0DENTAI', ts);
  await poster.react('C0DENTAI', ts, 'thumbsup', false);
  await poster.react('C0DENTAI', ts, 'thumbsup', true);

  mode = 'missing_scope';
  await assert.rejects(poster.pin('C0DENTAI', ts), /slack_missing_pin_scope/);
  await assert.rejects(poster.unpin('C0DENTAI', ts), /slack_missing_pin_scope/);
  await assert.rejects(poster.listPins('C0DENTAI'), /slack_missing_pin_scope/);
  await poster.deleteMessage('C0DENTAI', ts);

  const methods = calls.map(c => c.method);
  assert.ok(methods.includes('chat.delete'));
  assert.ok(methods.includes('reactions.get'));
  assert.ok(methods.includes('pins.add'));
  assert.ok(methods.includes('pins.remove'));
  assert.ok(methods.includes('pins.list'));
});

test('HTTP Slack action routes scrub secrets on update, record mutating calls in outbox, and return actionable pin scope errors', async () => {
  const slackCalls: { url: string; body: string }[] = [];
  let missingPinScope = false;
  const fetchMock = (async (url: string, init: RequestInit) => {
    const raw = String(init.body ?? '');
    slackCalls.push({ url, body: raw });
    if (missingPinScope && url.includes('/pins.')) {
      return new Response(JSON.stringify({ ok: false, error: 'missing_scope' }));
    }
    if (url.endsWith('conversations.info')) return new Response(JSON.stringify({ ok: true, channel: { is_channel: true, is_private: false } }));
    if (url.endsWith('reactions.get')) {
      return new Response(JSON.stringify({ ok: true, message: { reactions: [{ name: 'eyes', count: 1, users: ['U0OWNER'] }] } }));
    }
    if (url.endsWith('pins.list')) {
      return new Response(JSON.stringify({ ok: true, items: [{ type: 'message', channel: 'C0DENTAI', message: { ts: '1793000000.000100', text: 'pinned note', user: 'U0BOT' } }] }));
    }
    return new Response(JSON.stringify({ ok: true }));
  }) as typeof globalThis.fetch;

  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch: fetchMock });
  const r = relayFixture();
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster, channels: CHANNELS } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const secretToken = 'ghp_' + 'b'.repeat(36);
    const ts = '1793000000.000100';

    const up = await post('/v1/slack/update', { channel: 'C0DENTAI', ts, text: `fixed token=${secretToken}` });
    assert.equal(up.status, 200);
    assert.ok(!slackCalls.at(-1)!.body.includes(secretToken), 'edited text sent to Slack is scrubbed');

    assert.equal((await post('/v1/slack/delete', { channel: 'C0DENTAI', ts })).status, 200);
    assert.equal((await post('/v1/slack/react', { channel: 'C0DENTAI', ts, name: 'eyes', remove: false })).status, 200);
    const rx = await post('/v1/slack/reactions', { channel: 'C0DENTAI', ts });
    assert.equal(rx.status, 200);
    assert.deepEqual(await rx.json(), { reactions: [{ name: 'eyes', count: 1, users: ['U0OWNER'] }] });

    assert.equal((await post('/v1/slack/pin', { channel: 'C0DENTAI', ts })).status, 200);
    assert.equal((await post('/v1/slack/unpin', { channel: 'C0DENTAI', ts })).status, 200);
    const pins = await post('/v1/slack/pins', { channel: 'C0DENTAI' });
    assert.equal(pins.status, 200);
    assert.deepEqual(await pins.json(), { pins: [{ ts, channel: 'C0DENTAI', text: 'pinned note', user: 'U0BOT' }] });

    const outbox = r.relay.outbox.list('sent');
    assert.deepEqual(outbox.map(row => row.kind).sort(), ['delete', 'pin', 'react', 'unpin', 'update']);
    const updateRow = outbox.find(row => row.kind === 'update')!;
    assert.ok(!JSON.stringify(updateRow.payload).includes(secretToken), 'outbox update payload scrubs secrets');

    missingPinScope = true;
    const pinFail = await post('/v1/slack/pin', { channel: 'C0DENTAI', ts });
    assert.equal(pinFail.status, 502);
    const pinFailBody = await pinFail.json() as { error?: string; message?: string };
    assert.equal(pinFailBody.error, 'slack_missing_pin_scope');
    assert.match(pinFailBody.message ?? '', /pins:read.*pins:write/);

    const listFail = await post('/v1/slack/pins', { channel: 'C0DENTAI' });
    assert.equal(listFail.status, 502);
    assert.equal((await listFail.json()).error, 'slack_missing_pin_scope');
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('SlackPoster getMemberInfo and listEmojis normalize payloads, validate user IDs, and map missing_scope', async () => {
  let missingEmojiScope = false;
  let now = 1_000_000;
  const fetchMock = (async (url: string, init: RequestInit) => {
    const method = url.split('/').pop() ?? url;
    const params = new URLSearchParams(String(init.body ?? ''));
    if (method === 'users.info') {
      const userId = params.get('user');
      if (userId === 'U0MISSING') return new Response(JSON.stringify({ ok: false, error: 'user_not_found' }));
      return new Response(JSON.stringify({
        ok: true,
        user: {
          id: userId,
          name: 'alice',
          real_name: 'Alice Smith',
          tz: 'America/Sao_Paulo',
          is_bot: false,
          is_admin: true,
          is_owner: false,
          deleted: false,
          profile: {
            display_name_normalized: 'alice.s',
            real_name_normalized: 'Alice Smith',
            title: 'Staff Engineer',
            status_text: 'Focusing',
            status_emoji: ':coffee:',
          },
        },
      }));
    }
    if (method === 'emoji.list') {
      if (missingEmojiScope) return new Response(JSON.stringify({ ok: false, error: 'missing_scope' }));
      return new Response(JSON.stringify({
        ok: true,
        emoji: {
          shipit: 'https://emoji.slack-edge.com/shipit.png',
          lgtm: 'alias:shipit',
          ignored: 123,
        },
      }));
    }
    return new Response(JSON.stringify({ ok: true }));
  }) as typeof globalThis.fetch;

  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch: fetchMock, now: () => now });

  const info = await poster.getMemberInfo('U0ALICE');
  assert.deepEqual(info, {
    member: {
      id: 'U0ALICE',
      name: 'alice',
      realName: 'Alice Smith',
      displayName: 'alice.s',
      title: 'Staff Engineer',
      statusText: 'Focusing',
      statusEmoji: ':coffee:',
      tz: 'America/Sao_Paulo',
      isBot: false,
      isAdmin: true,
      isOwner: false,
      deleted: false,
    },
  });
  await assert.rejects(poster.getMemberInfo('not-a-user'), /invalid_user_id/);
  await assert.rejects(poster.getMemberInfo('U0MISSING'), /slack_user_not_found/);

  const emojis = await poster.listEmojis();
  assert.deepEqual(emojis, {
    emojis: [
      { name: 'lgtm', alias: 'shipit' },
      { name: 'shipit' },
    ],
    total: 2,
    truncated: false,
  });

  now += 10 * 60_000 + 1;
  missingEmojiScope = true;
  await assert.rejects(poster.listEmojis(), /slack_missing_emoji_scope/);
});

test('HTTP /v1/slack/member and /v1/slack/emojis routes are read-only and map errors cleanly', async () => {
  let missingEmojiScope = false;
  let now = 2_000_000;
  const fetchMock = (async (url: string, init: RequestInit) => {
    const method = url.split('/').pop() ?? url;
    const params = new URLSearchParams(String(init.body ?? ''));
    if (method === 'users.info') {
      if (params.get('user') === 'U0MISSING') return new Response(JSON.stringify({ ok: false, error: 'user_not_found' }));
      return new Response(JSON.stringify({
        ok: true,
        user: { id: 'U0OWNER', name: 'lucas', real_name: 'Lucas', is_owner: true, profile: { display_name: 'lucas' } },
      }));
    }
    if (method === 'emoji.list') {
      if (missingEmojiScope) return new Response(JSON.stringify({ ok: false, error: 'missing_scope' }));
      return new Response(JSON.stringify({ ok: true, emoji: { parrot: 'https://emoji.slack-edge.com/parrot.gif' } }));
    }
    return new Response(JSON.stringify({ ok: true }));
  }) as typeof globalThis.fetch;

  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch: fetchMock, now: () => now });
  const r = relayFixture();
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster, channels: CHANNELS } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const memberOk = await post('/v1/slack/member', { user: 'U0OWNER' });
    assert.equal(memberOk.status, 200);
    assert.deepEqual(await memberOk.json(), {
      member: { id: 'U0OWNER', name: 'lucas', realName: 'Lucas', displayName: 'lucas', isBot: false, isAdmin: false, isOwner: true, deleted: false },
    });

    const memberBad = await post('/v1/slack/member', { user: 'bad-id' });
    assert.equal(memberBad.status, 400);

    const memberMissing = await post('/v1/slack/member', { user: 'U0MISSING' });
    assert.equal(memberMissing.status, 404);
    assert.equal((await memberMissing.json()).error, 'slack_user_not_found');

    const emojisOk = await post('/v1/slack/emojis', {});
    assert.equal(emojisOk.status, 200);
    assert.deepEqual(await emojisOk.json(), { emojis: [{ name: 'parrot' }], total: 1, truncated: false });

    assert.equal((await post('/v1/slack/emojis', { limit: 0 })).status, 400);
    assert.equal((await post('/v1/slack/emojis', { limit: 201 })).status, 400);
    assert.equal((await post('/v1/slack/emojis', { limit: '50' })).status, 400);

    now += 10 * 60_000 + 1;
    missingEmojiScope = true;
    const emojisFail = await post('/v1/slack/emojis', {});
    assert.equal(emojisFail.status, 502);
    const emojisFailBody = await emojisFail.json() as { error?: string; message?: string };
    assert.equal(emojisFailBody.error, 'slack_missing_emoji_scope');
    assert.match(emojisFailBody.message ?? '', /emoji:read/);

    assert.equal(r.relay.outbox.list('sent').length, 0, 'read-only member and emoji lookups are not recorded in outbox');
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('SlackPoster.listEmojis caches with 10-minute TTL, refreshes on expiry, never caches errors, strips URLs, and bounds 5,000-emoji HTTP payloads', async () => {
  let now = 5_000_000;
  let emojiCalls = 0;
  let mode: 'missing_scope' | 'v1' | 'v2' | 'large' = 'missing_scope';
  const largeMap: Record<string, string> = {};
  for (let i = 1; i <= 5_000; i++) {
    const key = `custom_emoji_${String(i).padStart(4, '0')}`;
    largeMap[key] = i % 10 === 0
      ? `alias:custom_emoji_${String(i - 1).padStart(4, '0')}`
      : `https://emoji.slack-edge.com/T0123456789/${key}/abcdef1234567890abcdef1234567890.png`;
  }
  const fetchMock = (async (url: string) => {
    const method = url.split('/').pop() ?? url;
    if (method === 'emoji.list') {
      emojiCalls += 1;
      if (mode === 'missing_scope') return new Response(JSON.stringify({ ok: false, error: 'missing_scope' }));
      if (mode === 'v1') {
        return new Response(JSON.stringify({
          ok: true,
          emoji: {
            zebra: 'https://emoji.slack-edge.com/T1/zebra/1.png',
            alpha: 'https://emoji.slack-edge.com/T1/alpha/1.png',
            lgtm: 'alias:alpha',
            empty_alias: 'alias:',
          },
        }));
      }
      if (mode === 'v2') {
        return new Response(JSON.stringify({
          ok: true,
          emoji: {
            beta: 'https://emoji.slack-edge.com/T1/beta/2.png',
          },
        }));
      }
      return new Response(JSON.stringify({ ok: true, emoji: largeMap }));
    }
    return new Response(JSON.stringify({ ok: true }));
  }) as typeof globalThis.fetch;

  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch: fetchMock, now: () => now });

  await assert.rejects(poster.listEmojis(), /slack_missing_emoji_scope/);
  assert.equal(emojiCalls, 1);

  mode = 'v1';
  const first = await poster.listEmojis({ limit: 2 });
  assert.equal(emojiCalls, 2, 'failed emoji.list call is not cached');
  assert.deepEqual(first, {
    emojis: [
      { name: 'alpha' },
      { name: 'empty_alias' },
    ],
    total: 4,
    truncated: true,
  });

  now += 5 * 60_000;
  const cached = await poster.listEmojis({ limit: 10 });
  assert.equal(emojiCalls, 2, 'cache serves subsequent calls within 10-minute TTL');
  assert.deepEqual(cached, {
    emojis: [
      { name: 'alpha' },
      { name: 'empty_alias' },
      { name: 'lgtm', alias: 'alpha' },
      { name: 'zebra' },
    ],
    total: 4,
    truncated: false,
  });
  assert.equal(JSON.stringify(cached).includes('https://'), false, 'CDN image URLs are stripped');

  now += 5 * 60_000;
  mode = 'v2';
  const refreshed = await poster.listEmojis();
  assert.equal(emojiCalls, 3, 'cache refreshes after 10-minute TTL expires');
  assert.deepEqual(refreshed, {
    emojis: [{ name: 'beta' }],
    total: 1,
    truncated: false,
  });

  now += 10 * 60_000;
  mode = 'large';
  const r = relayFixture();
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster, channels: CHANNELS } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (body: unknown) => fetch(`${base}/v1/slack/emojis`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const defaultRes = await post({});
    assert.equal(defaultRes.status, 200);
    const defaultRaw = await defaultRes.text();
    const defaultBytes = Buffer.byteLength(defaultRaw, 'utf8');
    const defaultJson = JSON.parse(defaultRaw) as { emojis: { name: string; alias?: string }[]; total: number; truncated: boolean };
    assert.equal(defaultJson.emojis.length, 50);
    assert.equal(defaultJson.total, 5_000);
    assert.equal(defaultJson.truncated, true);
    assert.equal(defaultRaw.includes('slack-edge.com'), false);
    assert.ok(defaultBytes < 8 * 1024, `expected default 50-emoji payload well below 256 KiB, got ${defaultBytes} bytes`);

    const maxRes = await post({ limit: 200 });
    assert.equal(maxRes.status, 200);
    const maxRaw = await maxRes.text();
    const maxBytes = Buffer.byteLength(maxRaw, 'utf8');
    const maxJson = JSON.parse(maxRaw) as { emojis: { name: string; alias?: string }[]; total: number; truncated: boolean };
    assert.equal(maxJson.emojis.length, 200);
    assert.equal(maxJson.total, 5_000);
    assert.equal(maxJson.truncated, true);
    assert.equal(maxJson.emojis.find(e => e.name === 'custom_emoji_0010')?.alias, 'custom_emoji_0009');
    assert.ok(maxBytes < 32 * 1024, `expected max 200-emoji payload well below 256 KiB, got ${maxBytes} bytes`);

    assert.equal(emojiCalls, 4, 'both 5,000-emoji HTTP requests share one cached emoji.list fetch');
  } finally { await new Promise(done => server.close(done)); r.close(); }
});

test('mention-gated active threads survive restart, refresh on unmentioned replies, enforce auth, and prune after 30 days', () => {
  const f = channelFixture();
  const day = 24 * 60 * 60 * 1000;
  let now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const databasePath = join(f.dir, 'active-threads.sqlite');
  const open = () => {
    const relay = new SlackRelay({ databasePath, profileId: PROFILE, now: () => now });
    const channel = new SlackChannel({
      store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay,
      relayChannels: new Set(['C0SHARED']),
      mentionChannels: new Set(['C0SHARED']),
      botUserId: 'U0BOT',
      now: () => now,
    });
    return { relay, channel };
  };
  try {
    f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
    const first = open();
    try {
      assert.equal(first.channel.accept(slackEnvelope('EvMent1', '<@U0BOT> thread ativa', { type: 'app_mention', channel: 'C0SHARED', ts: '1793000010.000100' })).outcome, 'relayed');
      assert.equal(first.channel.accept(slackEnvelope('EvMent2', '<@U0BOT> thread parada', { type: 'app_mention', channel: 'C0SHARED', ts: '1793000020.000100' })).outcome, 'relayed');
    } finally { first.relay.close(); }

    now += 20 * day;
    const second = open();
    try {
      assert.equal(second.channel.accept(slackEnvelope('EvReplyAfterRestart', 'continua sem mencao', { type: 'message', channel: 'C0SHARED', ts: '1793000010.000200', thread_ts: '1793000010.000100' })).outcome, 'relayed');
      assert.equal(second.channel.accept(slackEnvelope('EvStrangerInThread', 'intruso', { type: 'message', channel: 'C0SHARED', user: 'U0STRANGER', ts: '1793000010.000300', thread_ts: '1793000010.000100' })).outcome, 'unauthorized_sender');
      assert.equal(second.channel.accept(slackEnvelope('EvUnrelated', 'outra thread', { type: 'message', channel: 'C0SHARED', ts: '1793000099.000200', thread_ts: '1793000099.000100' })).outcome, 'ignored');
      assert.equal(second.channel.accept(slackEnvelope('EvTopUnm', 'solto', { type: 'message', channel: 'C0SHARED', ts: '1793000099.000300' })).outcome, 'ignored');
    } finally { second.relay.close(); }

    now += 15 * day;
    const third = open();
    try {
      assert.equal(third.channel.accept(slackEnvelope('EvRefreshedStillAlive', 'ainda ativa', { type: 'message', channel: 'C0SHARED', ts: '1793000010.000400', thread_ts: '1793000010.000100' })).outcome, 'relayed', 'refreshed thread survives past initial 30 days');
      assert.equal(third.channel.accept(slackEnvelope('EvExpiredThread', 'tarde demais', { type: 'message', channel: 'C0SHARED', ts: '1793000020.000200', thread_ts: '1793000020.000100' })).outcome, 'ignored', 'inactive thread older than 30 days is pruned');
      const db = new DatabaseSync(databasePath);
      try {
        const rows = db.prepare('SELECT channel, thread FROM slack_active_threads ORDER BY thread').all() as { channel: string; thread: string }[];
        assert.deepEqual(rows.map(r => [r.channel, r.thread]), [['C0SHARED', '1793000010.000100']]);
        const kept = db.prepare('SELECT COUNT(*) AS n FROM slack_kept').get() as { n: number };
        assert.equal(kept.n, 0, 'mention-gated active threads never write into slack_kept');
      } finally { db.close(); }
    } finally { third.relay.close(); }
  } finally { f.close(); }
});

test('upgrading a pre-existing database backfills recent slack_relay thread roots into slack_active_threads', () => {
  const f = channelFixture();
  const day = 24 * 60 * 60 * 1000;
  const now = Date.UTC(2026, 2, 1, 0, 0, 0);
  const databasePath = join(f.dir, 'upgrade-backfill.sqlite');
  try {
    f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
    const oldDb = new DatabaseSync(databasePath);
    try {
      oldDb.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, files TEXT, operator_text TEXT, undo_ts TEXT, approval_action TEXT, slash INTEGER, response_url TEXT, UNIQUE(profile, channel, delivery));`);
      const insert = oldDb.prepare('INSERT INTO slack_relay (profile, delivery, sender, channel, ts, thread, text, received_at, undo_ts, slash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run(PROFILE, 'EvRecentTop', 'U0OWNER', 'C0SHARED', '1793000100.000100', null, 'oi', new Date(now - 5 * day).toISOString(), null, null);
      insert.run(PROFILE, 'EvRecentReply', 'U0OWNER', 'G0PRIV', '1793000200.000200', '1793000200.000100', 'reply', new Date(now - 2 * day).toISOString(), null, null);
      insert.run(PROFILE, 'EvTooOld', 'U0OWNER', 'C0SHARED', '1793000300.000100', null, 'velho', new Date(now - 35 * day).toISOString(), null, null);
      insert.run(PROFILE, 'EvDm', 'U0OWNER', 'D0OWNER', '1793000400.000100', null, 'dm', new Date(now - day).toISOString(), null, null);
      insert.run(PROFILE, 'EvSlash', 'U0OWNER', 'C0SHARED', '1793000500.000100', null, 'status', new Date(now - day).toISOString(), null, 1);
      insert.run(PROFILE, 'EvUndo', 'U0OWNER', 'C0SHARED', '1793000600.000100', null, '', new Date(now - day).toISOString(), '1793000600.000100', null);
    } finally { oldDb.close(); }

    const relay = new SlackRelay({ databasePath, profileId: PROFILE, now: () => now });
    const channel = new SlackChannel({
      store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay,
      relayChannels: new Set(['C0SHARED', 'G0PRIV']),
      mentionChannels: new Set(['C0SHARED', 'G0PRIV']),
      botUserId: 'U0BOT',
      now: () => now,
    });
    try {
      assert.equal(channel.accept(slackEnvelope('EvAfterUp1', 'seguindo', { channel: 'C0SHARED', ts: '1793000100.000200', thread_ts: '1793000100.000100' })).outcome, 'relayed');
      assert.equal(channel.accept(slackEnvelope('EvAfterUp2', 'seguindo priv', { channel: 'G0PRIV', ts: '1793000200.000300', thread_ts: '1793000200.000100' })).outcome, 'relayed');
      assert.equal(channel.accept(slackEnvelope('EvAfterUpOld', 'expirada', { channel: 'C0SHARED', ts: '1793000300.000200', thread_ts: '1793000300.000100' })).outcome, 'ignored');
      assert.equal(channel.accept(slackEnvelope('EvAfterUpSlash', 'slash', { channel: 'C0SHARED', ts: '1793000500.000200', thread_ts: '1793000500.000100' })).outcome, 'ignored');
      assert.equal(channel.accept(slackEnvelope('EvAfterUpUndo', 'undo', { channel: 'C0SHARED', ts: '1793000600.000200', thread_ts: '1793000600.000100' })).outcome, 'ignored');
    } finally { relay.close(); }
  } finally { f.close(); }
});

test('POST /v1/slack/send from main profile to its own mention-gated channel registers active thread roots across restarts', async () => {
  const f = channelFixture();
  const databasePath = join(f.dir, 'send-active.sqlite');
  const channels = { shared: 'C0SHARED' };
  const slack = fakeSlack();
  const poster = new SlackPoster({ botToken: 'xoxb-disposable', operator: 'U0OWNER', channels, fetch: slack.fetch });
  f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
  const relay = new SlackRelay({ databasePath, profileId: PROFILE });
  const server = createAssistantServer({ store: f.store, token: TOKEN, profileId: PROFILE, slack: { relay, poster, channels } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  let postedTs = '';
  try {
    const res = await fetch(`${base}/v1/slack/send`, { method: 'POST', headers, body: JSON.stringify({ text: 'alerta no canal', channel: 'shared', threadTs: null }) });
    assert.equal(res.status, 200);
    postedTs = ((await res.json()) as { ts: string }).ts;
    assert.ok(postedTs);
  } finally {
    await new Promise(done => server.close(done));
    relay.close();
  }

  const reopened = new SlackRelay({ databasePath, profileId: PROFILE });
  const channel = new SlackChannel({
    store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay: reopened,
    relayChannels: new Set(['C0SHARED']),
    mentionChannels: new Set(['C0SHARED']),
    botUserId: 'U0BOT',
  });
  try {
    assert.equal(channel.accept(slackEnvelope('EvReplyToBotPost', 'entendido', { channel: 'C0SHARED', ts: '1793000999.000100', thread_ts: postedTs })).outcome, 'relayed');
    assert.deepEqual(reopened.after(0, 10).map(m => [m.channel, m.thread, m.text]), [['C0SHARED', postedTs, 'entendido']]);
    const db = new DatabaseSync(databasePath);
    try {
      const kept = db.prepare('SELECT COUNT(*) AS n FROM slack_kept').get() as { n: number };
      assert.equal(kept.n, 0, 'main profile posting to its own channel does not write slack_kept');
    } finally { db.close(); }
  } finally {
    reopened.close();
    f.close();
  }
});

test('slash_commands /optchat returns ephemeral acks when unauthorized or offline, and stays silent when online', async () => {
  let now = 1_793_000_000_000;
  const slack = fakeSlack();
  const r = relayFixture(() => now);
  try {
    r.relay.attach(new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch }));
    const base = {
      team_id: TEAM, api_app_id: APP, command: '/optchat', text: 'status',
      user_id: 'U0OWNER', channel_id: 'C0DENTAI', trigger_id: 'trig-online',
      response_url: 'https://hooks.slack.com/commands/T0TEST/1/secret',
    };

    const unauth = r.channel.accept({ ...base, user_id: 'U0STRANGER', trigger_id: 'trig-unauth' }, 'slash_commands');
    assert.equal(unauth.outcome, 'unauthorized_sender');
    assert.equal(unauth.ack?.response_type, 'ephemeral');
    assert.match(String(unauth.ack?.text), /autoriza/i);

    r.relay.after(0, 10);
    const online = r.channel.accept(base, 'slash_commands');
    assert.equal(online.outcome, 'relayed');
    assert.equal(online.ack, undefined, 'online slash command keeps Socket Mode ack silent');

    now += 3 * 60_000;
    const offline = r.channel.accept({ ...base, trigger_id: 'trig-offline' }, 'slash_commands');
    assert.equal(offline.outcome, 'relayed');
    assert.equal(offline.ack?.response_type, 'ephemeral');
    assert.match(String(offline.ack?.text), /fila/i);
    assert.match(String(offline.ack?.text), /voltar/i);

    const dupOffline = r.channel.accept({ ...base, trigger_id: 'trig-offline' }, 'slash_commands');
    assert.equal(dupOffline.outcome, 'duplicate');
    assert.equal(dupOffline.ack, undefined);

    await r.relay.idle();
    assert.equal(slack.calls.length, 0, 'offline slash commands never post public receipts to shared channels');
  } finally { r.close(); }
});

test('SlackPoster.fetchThread tail mode caches private-channel visibility, skips intermediate users.info, and beats legacy paging', async () => {
  let clock = 1_793_000_000_000;
  let memberAllowed = true;
  const rootTs = '1793000000.000100';
  const currentTs = '1793000000.000600';
  const makeMsg = (idx: number, user: string, text: string) => ({
    ts: `1793000000.${String(100 + idx).padStart(6, '0')}`,
    user,
    text,
  });
  const page1 = [
    { ts: rootTs, user: 'U0ROOT', text: 'root message' },
    ...Array.from({ length: 199 }, (_, i) => makeMsg(i + 1, `U0P1A${i}`, `p1-${i + 1}`)),
  ];
  const page2 = [
    { ts: rootTs, user: 'U0ROOT', text: 'root message' },
    ...Array.from({ length: 200 }, (_, i) => makeMsg(200 + i, `U0P2A${i}`, `p2-${i + 1}`)),
  ];
  const page3 = [
    { ts: rootTs, user: 'U0ROOT', text: 'root message' },
    ...Array.from({ length: 15 }, (_, i) => makeMsg(400 + i, `U0TAIL${i}`, `tail-${i + 1}`)),
    { ts: currentTs, user: 'U0CURR', text: 'triggering reply' },
  ];
  const allPages = [page1, page2, page3];
  const shortPage = [
    { ts: rootTs, user: 'U0ROOT', text: 'short root' },
    { ts: '1793000000.000101', user: 'U0TAIL0', text: 'short reply' },
  ];

  const makeMockSlack = () => {
    const counts = { info: 0, members: 0, replies: 0, users: 0 };
    const lookedUpUsers = new Set<string>();
    const fetch = (async (url: string, init: RequestInit) => {
      const u = new URL(url);
      const body = Object.fromEntries(new URLSearchParams(String(init.body ?? '')).entries());
      if (u.pathname.endsWith('conversations.info')) {
        counts.info++;
        return new Response(JSON.stringify({ ok: true, channel: { is_channel: true, is_private: true } }), { status: 200 });
      }
      if (u.pathname.endsWith('conversations.members')) {
        counts.members++;
        return new Response(JSON.stringify({ ok: true, members: memberAllowed ? ['U0OWNER'] : ['U0OTHER'] }), { status: 200 });
      }
      if (u.pathname.endsWith('users.info')) {
        counts.users++;
        lookedUpUsers.add(body.user ?? '');
        return new Response(JSON.stringify({ ok: true, user: { id: body.user, profile: { display_name_normalized: `Name-${body.user}` } } }), { status: 200 });
      }
      if (u.pathname.endsWith('conversations.replies')) {
        counts.replies++;
        if (body.ts === '1793000001.000100') {
          return new Response(JSON.stringify({ ok: true, has_more: false, messages: shortPage }), { status: 200 });
        }
        const pageIdx = body.cursor === 'c2' ? 1 : body.cursor === 'c3' ? 2
          : body.oldest === page1.at(-1)!.ts ? 1
            : body.oldest === page2.at(-1)!.ts ? 2
              : 0;
        const nextCursor = pageIdx === 0 ? 'c2' : pageIdx === 1 ? 'c3' : '';
        return new Response(JSON.stringify({
          ok: true,
          has_more: pageIdx < 2,
          ...(nextCursor ? { response_metadata: { next_cursor: nextCursor } } : {}),
          messages: allPages[pageIdx],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof globalThis.fetch;
    return { counts, lookedUpUsers, fetch };
  };

  const tailSlack = makeMockSlack();
  const tailPoster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', fetch: tailSlack.fetch, now: () => clock });
  const tailResult = await tailPoster.fetchThread('G0PRIV', rootTs, { limit: 20, tail: true, excludeTs: currentTs });

  assert.equal(tailResult.hasMore, false);
  assert.equal(tailResult.messages.length, 21, 'root + 20 kept tail replies');
  assert.equal(tailResult.messages[0]!.ts, rootTs);
  assert.equal(tailResult.messages[0]!.author, 'Name-U0ROOT');
  assert.equal(tailResult.messages[1]!.text, 'p2-196');
  assert.equal(tailResult.messages.at(-1)!.text, 'tail-15');
  assert.equal(tailResult.messages.some(m => m.ts === currentTs), false, 'excludeTs is omitted');

  assert.equal(tailSlack.counts.info, 1, 'conversations.info runs once for 3-page thread');
  assert.equal(tailSlack.counts.members, 1, 'conversations.members runs once for 3-page thread');
  assert.equal(tailSlack.counts.replies, 3, 'raw conversations.replies scans all 3 pages server-side');
  assert.equal(tailSlack.counts.users, 21, 'users.info runs only for root + 20 kept tail replies');
  assert.equal(tailSlack.lookedUpUsers.has('U0P1A0'), false, 'discarded page-1 author never triggers users.info');
  assert.equal(tailSlack.lookedUpUsers.has('U0P2A0'), false, 'discarded page-2 author never triggers users.info');
  assert.equal(tailSlack.lookedUpUsers.has('U0CURR'), false, 'excluded triggering message author never triggers users.info');

  await tailPoster.fetchThread('G0PRIV', rootTs, { limit: 20, tail: true, excludeTs: currentTs });
  assert.equal(tailSlack.counts.info, 1, 'repeated reply within 60s TTL reuses cached visibility');
  assert.equal(tailSlack.counts.members, 1, 'repeated reply within 60s TTL skips conversations.members');

  const shortBefore = tailSlack.counts.replies;
  const shortRes = await tailPoster.fetchThread('G0PRIV', '1793000001.000100', { limit: 20, tail: true });
  assert.equal(tailSlack.counts.replies - shortBefore, 1, 'short thread runs a single conversations.replies call');
  assert.equal(shortRes.messages.length, 2);

  clock += 61_000;
  memberAllowed = false;
  await assert.rejects(tailPoster.fetchThread('G0PRIV', rootTs, { limit: 20, tail: true }), /channel_not_visible/);
  assert.equal(tailSlack.counts.info, 2, 'visibility cache expires after 60s TTL and detects revoked access');
  assert.equal(tailSlack.counts.members, 2);

  memberAllowed = true;
  const legacySlack = makeMockSlack();
  const legacyPoster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', fetch: legacySlack.fetch, now: () => clock });
  const p1 = await legacyPoster.fetchThread('G0PRIV', rootTs, { limit: 200 });
  assert.equal(p1.hasMore, true, 'non-tail fetchThread preserves forward pagination and hasMore');
  const p2 = await legacyPoster.fetchThread('G0PRIV', rootTs, { limit: 200, after: p1.messages.at(-1)!.ts });
  const p3 = await legacyPoster.fetchThread('G0PRIV', rootTs, { limit: 200, after: p2.messages.at(-1)!.ts });
  assert.equal(p3.hasMore, false);
  const legacyCombined = [
    p1.messages[0]!,
    ...[...p1.messages.slice(1), ...p2.messages.filter(m => m.ts !== rootTs), ...p3.messages.filter(m => m.ts !== rootTs)]
      .filter(m => m.ts !== currentTs)
      .slice(-20),
  ];
  assert.deepEqual(tailResult.messages, legacyCombined, 'tail mode returns identical normalized messages as legacy forward paging');
  assert.ok(tailSlack.counts.users < legacySlack.counts.users, `tail users.info (${tailSlack.counts.users}) < legacy (${legacySlack.counts.users})`);
});

test('HTTP /v1/slack/thread supports tail hydration, validates tail options, and preserves forward pagination', async () => {
  const r = relayFixture();
  const rootTs = '1793000000.000100';
  const fetch = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const body = Object.fromEntries(new URLSearchParams(String(init.body ?? '')).entries());
    if (u.pathname.endsWith('conversations.info')) {
      const ch = body.channel;
      return new Response(JSON.stringify({ ok: true, channel: { is_channel: true, is_private: ch !== 'C0PUB' } }), { status: 200 });
    }
    if (u.pathname.endsWith('conversations.members')) {
      return new Response(JSON.stringify({ ok: true, members: ['U0OTHER'] }), { status: 200 });
    }
    if (u.pathname.endsWith('users.info')) {
      const user = body.user;
      return new Response(JSON.stringify({ ok: true, user: { id: user, profile: { display_name: `User-${user}` } } }), { status: 200 });
    }
    if (u.pathname.endsWith('conversations.replies')) {
      const page2 = body.cursor === 'next';
      return new Response(JSON.stringify(page2
        ? { ok: true, has_more: false, messages: [{ ts: rootTs, user: 'U0ROOT', text: 'root' }, { ts: '1793000000.000200', user: 'U0B', text: 'r2' }, { ts: '1793000000.000300', user: 'U0C', text: 'curr' }] }
        : { ok: true, has_more: true, response_metadata: { next_cursor: 'next' }, messages: [{ ts: rootTs, user: 'U0ROOT', text: 'root' }, { ts: '1793000000.000150', user: 'U0A', text: 'r1' }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof globalThis.fetch;
  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', fetch });
  const server = createAssistantServer({ store: r.f.store, token: TOKEN, profileId: PROFILE, slack: { relay: r.relay, poster } });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (body: unknown) => globalThis.fetch(`${base}/v1/slack/thread`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const tailRes = await post({ channel: 'C0PUB', thread: rootTs, limit: 1, tail: true, excludeTs: '1793000000.000300' });
    assert.equal(tailRes.status, 200);
    const tailJson = await tailRes.json() as { messages: { ts: string; author: string; text: string }[]; hasMore: boolean };
    assert.equal(tailJson.hasMore, false);
    assert.deepEqual(tailJson.messages.map(m => [m.ts, m.author, m.text]), [
      [rootTs, 'User-U0ROOT', 'root'],
      ['1793000000.000200', 'User-U0B', 'r2'],
    ]);

    const fwdRes = await post({ channel: 'C0PUB', thread: rootTs, limit: 20 });
    assert.equal(fwdRes.status, 200);
    const fwdJson = await fwdRes.json() as { messages: { ts: string }[]; hasMore: boolean };
    assert.equal(fwdJson.hasMore, true);
    assert.deepEqual(fwdJson.messages.map(m => m.ts), [rootTs, '1793000000.000150']);

    assert.equal((await post({ channel: 'G0HIDDEN', thread: rootTs, limit: 20, tail: true })).status, 403);
    assert.equal((await post({ channel: 'C0PUB', thread: rootTs, tail: true, after: '1793000000.000150' })).status, 400);
    assert.equal((await post({ channel: 'C0PUB', thread: rootTs, tail: true, before: '1793000000.000200' })).status, 400);
    assert.equal((await post({ channel: 'C0PUB', thread: rootTs, excludeTs: '1793000000.000300' })).status, 400);
    assert.equal((await post({ channel: 'C0PUB', thread: rootTs, tail: 'yes' })).status, 400);
  } finally {
    await new Promise(done => server.close(done));
    r.close();
  }
});

test('SlackPoster.listChannels uses paginated users.conversations for 50 private channels and preserves visibility and onlyIds filters', async () => {
  const privateCount = 50;
  const visiblePrivateIds = new Set<string>();
  const listChannelsPayload: Record<string, unknown>[] = [
    { id: 'C0PUB001', name: 'general', is_private: false, is_im: false, is_member: true, topic: { value: 'Public' } },
    { id: 'D0OWNER1', is_private: false, is_im: true, is_member: true, user: 'U0OWNER' },
    { id: 'D0OTHER1', is_private: false, is_im: true, is_member: true, user: 'U0STRANGER' },
  ];
  for (let i = 0; i < privateCount; i++) {
    const id = `G0PRIV${String(i).padStart(2, '0')}`;
    listChannelsPayload.push({ id, name: `priv-${i}`, is_private: true, is_im: false, is_member: true, purpose: { value: `Private ${i}` } });
    if (i % 2 === 0) visiblePrivateIds.add(id);
  }
  const visibleList = [...visiblePrivateIds];
  const page1 = visibleList.slice(0, 15).map(id => ({ id }));
  const page2 = visibleList.slice(15).map(id => ({ id }));

  const calls: { method: string; params: Record<string, string> }[] = [];
  const simulatedRttMs = 5;
  const fetchMock = (async (url: string, init?: RequestInit) => {
    await new Promise(resolve => setTimeout(resolve, simulatedRttMs));
    const method = url.split('/').pop() ?? '';
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')).entries());
    calls.push({ method, params });
    if (method === 'conversations.list') {
      return new Response(JSON.stringify({ ok: true, channels: listChannelsPayload }));
    }
    if (method === 'users.conversations') {
      if (!params.cursor) {
        return new Response(JSON.stringify({ ok: true, channels: page1, response_metadata: { next_cursor: 'cursor-page-2' } }));
      }
      if (params.cursor === 'cursor-page-2') {
        return new Response(JSON.stringify({ ok: true, channels: page2, response_metadata: { next_cursor: '' } }));
      }
    }
    throw new Error(`unexpected_slack_call:${method}`);
  }) as typeof globalThis.fetch;

  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', fetch: fetchMock });
  const startedAt = performance.now();
  const res = await poster.listChannels();
  const elapsedMs = performance.now() - startedAt;

  assert.equal(calls.filter(c => c.method === 'conversations.list').length, 1);
  const userConvCalls = calls.filter(c => c.method === 'users.conversations');
  assert.equal(userConvCalls.length, 2, 'paginates users.conversations across next_cursor');
  assert.equal(userConvCalls[0]!.params.user, 'U0OWNER');
  assert.equal(userConvCalls[0]!.params.exclude_archived, 'true');
  assert.equal(userConvCalls[0]!.params.types, 'private_channel');
  assert.equal(userConvCalls[1]!.params.cursor, 'cursor-page-2');
  assert.equal(calls.filter(c => c.method === 'conversations.info').length, 0, 'never calls conversations.info');
  assert.equal(calls.filter(c => c.method === 'conversations.members').length, 0, 'never falls back to per-channel conversations.members');
  assert.equal(calls.length, 3, 'cold 50-private-channel listChannels uses 3 calls instead of 101');
  assert.ok(elapsedMs < 5_000, `cold 50-private-channel listChannels completed in ${elapsedMs.toFixed(1)} ms, well below 20000 ms`);

  const returnedIds = res.channels.map(c => c.id);
  assert.deepEqual(returnedIds, ['C0PUB001', 'D0OWNER1', ...visibleList]);
  assert.ok(!returnedIds.includes('D0OTHER1'), 'excludes other users DMs');
  assert.ok(!returnedIds.includes('G0PRIV01'), 'excludes private channels where operator is not a member');
  assert.equal(res.channels[0]!.topic, 'Public');
  assert.equal(res.channels[2]!.purpose, 'Private 0');

  const scoped = await poster.listChannels({ onlyIds: new Set(['C0PUB001', 'G0PRIV00', 'G0PRIV01']) });
  assert.deepEqual(scoped.channels.map(c => c.id), ['C0PUB001', 'G0PRIV00'], 'onlyIds keeps bot ownership and excludes non-member private channels');
});

test('SlackPoster.listChannels falls back to bounded parallel cached conversations.members on missing_scope without conversations.info', async () => {
  let clock = 1_000_000;
  let inFlight = 0;
  let maxInFlight = 0;
  const counts: Record<string, number> = {};
  const privateChannels = Array.from({ length: 12 }, (_, i) => ({
    id: `G0FALL${String(i).padStart(2, '0')}`,
    name: `fall-${i}`,
    is_private: true,
    is_im: false,
    is_member: true,
  }));
  const visibleIds = new Set(privateChannels.filter((_, i) => i % 2 === 0).map(c => c.id));
  const userConvTypesSeen: string[] = [];

  const fetchMock = (async (url: string, init?: RequestInit) => {
    const method = url.split('/').pop() ?? '';
    counts[method] = (counts[method] ?? 0) + 1;
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')).entries());
    if (method === 'conversations.list') {
      return new Response(JSON.stringify({
        ok: true,
        channels: [
          { id: 'C0PUB001', name: 'general', is_private: false, is_im: false, is_member: true },
          { id: 'D0OWNER1', is_private: false, is_im: true, is_member: true, user: 'U0OWNER' },
          { id: 'D0OTHER1', is_private: false, is_im: true, is_member: true, user: 'U0STRANGER' },
          ...privateChannels,
        ],
      }));
    }
    if (method === 'users.conversations') {
      userConvTypesSeen.push(params.types ?? '');
      return new Response(JSON.stringify({ ok: false, error: 'missing_scope' }));
    }
    if (method === 'conversations.members') {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await new Promise(resolve => setTimeout(resolve, 10));
        return new Response(JSON.stringify({ ok: true, members: visibleIds.has(params.channel ?? '') ? ['U0OWNER'] : ['U0STRANGER'] }));
      } finally {
        inFlight--;
      }
    }
    throw new Error(`unexpected_slack_call:${method}`);
  }) as typeof globalThis.fetch;

  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', fetch: fetchMock, now: () => clock });
  const first = await poster.listChannels({ types: 'public_channel,private_channel,im,mpim' });
  assert.deepEqual(userConvTypesSeen, ['private_channel,mpim']);
  assert.equal(counts['conversations.info'] ?? 0, 0, 'fallback never calls conversations.info');
  assert.equal(counts['conversations.members'], 12, 'cold fallback checks each private channel once');
  assert.ok(maxInFlight > 1, `fallback runs in parallel (observed maxInFlight=${maxInFlight})`);
  assert.ok(maxInFlight <= 5, `fallback concurrency stays bounded to <= 5 (observed maxInFlight=${maxInFlight})`);
  assert.deepEqual(first.channels.map(c => c.id), ['C0PUB001', 'D0OWNER1', ...visibleIds]);

  const warm = await poster.listChannels({ types: 'public_channel,private_channel,im,mpim' });
  assert.deepEqual(warm.channels.map(c => c.id), ['C0PUB001', 'D0OWNER1', ...visibleIds]);
  assert.equal(counts['conversations.members'], 12, 'warm fallback reuses short-TTL membership cache');

  clock += 61_000;
  const expired = await poster.listChannels({ types: 'public_channel,private_channel,im,mpim' });
  assert.deepEqual(expired.channels.map(c => c.id), ['C0PUB001', 'D0OWNER1', ...visibleIds]);
  assert.equal(counts['conversations.members'], 24, 'expired membership cache refreshes via conversations.members');
});

test('SlackPoster.listChannels skips users.conversations when no private channels exist and propagates transient rate-limit errors', async () => {
  let mode: 'public_only' | 'ratelimited' = 'public_only';
  const methods: string[] = [];
  const fetchMock = (async (url: string) => {
    const method = url.split('/').pop() ?? '';
    methods.push(method);
    if (method === 'conversations.list') {
      return new Response(JSON.stringify({
        ok: true,
        channels: mode === 'public_only'
          ? [{ id: 'C0PUB001', name: 'general', is_private: false, is_im: false, is_member: true }]
          : [{ id: 'G0PRIV01', name: 'secret', is_private: true, is_im: false, is_member: true }],
      }));
    }
    if (method === 'users.conversations' && mode === 'ratelimited') {
      return new Response(JSON.stringify({ ok: false, error: 'ratelimited' }));
    }
    throw new Error(`unexpected_slack_call:${method}`);
  }) as typeof globalThis.fetch;

  const poster = new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', fetch: fetchMock });
  const pub = await poster.listChannels({ types: 'public_channel' });
  assert.deepEqual(pub.channels.map(c => c.id), ['C0PUB001']);
  assert.deepEqual(methods, ['conversations.list']);

  mode = 'ratelimited';
  await assert.rejects(poster.listChannels(), /slack_ratelimited/);
  assert.ok(!methods.includes('conversations.members'), 'rate-limit error does not fan out into conversations.members');
});

test('SlackChannel routes message_changed, message_deleted, reactions, pins, membership, and channel_rename as typed lifecycle events', () => {
  const r = relayFixture();
  try {
    const wrap = (event_id: string, event: Record<string, unknown>) => ({ type: 'event_callback', team_id: TEAM, api_app_id: APP, event_id, event });
    const edit = wrap('EvEdit1', {
      type: 'message', subtype: 'message_changed', channel: 'C0DENTAI', ts: '1793000001.000100',
      message: { type: 'message', user: 'U0OWNER', text: 'corrigido: deploy agora', ts: '1793000000.000100', thread_ts: '1793000000.000050' },
      previous_message: { type: 'message', user: 'U0OWNER', text: 'typo: deply agora', ts: '1793000000.000100' },
    });
    assert.equal(r.channel.accept(edit).outcome, 'relayed');
    assert.equal(r.channel.accept(edit).outcome, 'duplicate');
    assert.equal(r.channel.accept(wrap('EvEditUnfurl', {
      type: 'message', subtype: 'message_changed', channel: 'C0DENTAI', ts: '1793000001.000110',
      message: { type: 'message', user: 'U0OWNER', text: 'same text', ts: '1793000000.000100' },
      previous_message: { type: 'message', user: 'U0OWNER', text: 'same text', ts: '1793000000.000100' },
    })).outcome, 'ignored');
    assert.equal(r.channel.accept(wrap('EvEditBot', {
      type: 'message', subtype: 'message_changed', channel: 'C0DENTAI', ts: '1793000001.000120',
      message: { type: 'message', bot_id: 'B0BOT', user: 'U0OWNER', text: 'bot edit', ts: '1793000000.000100' },
      previous_message: { type: 'message', user: 'U0OWNER', text: 'old', ts: '1793000000.000100' },
    })).outcome, 'ignored_not_human');
    assert.equal(r.channel.accept(wrap('EvEditStranger', {
      type: 'message', subtype: 'message_changed', channel: 'C0DENTAI', ts: '1793000001.000130',
      message: { type: 'message', user: 'U0STRANGER', text: 'new', ts: '1793000000.000100' },
      previous_message: { type: 'message', user: 'U0STRANGER', text: 'old', ts: '1793000000.000100' },
    })).outcome, 'unauthorized_sender');
    assert.equal(r.channel.accept(wrap('EvEditNonRelay', {
      type: 'message', subtype: 'message_changed', channel: 'C0RANDOM', ts: '1793000001.000140',
      message: { type: 'message', user: 'U0OWNER', text: 'new', ts: '1793000000.000100' },
      previous_message: { type: 'message', user: 'U0OWNER', text: 'old', ts: '1793000000.000100' },
    })).outcome, 'ignored_not_human');

    assert.equal(r.channel.accept(wrap('EvDel1', {
      type: 'message', subtype: 'message_deleted', channel: 'C0DENTAI', ts: '1793000001.000200',
      deleted_ts: '1793000000.000100',
      previous_message: { type: 'message', user: 'U0OWNER', text: 'mensagem errada', ts: '1793000000.000100', thread_ts: '1793000000.000050' },
    })).outcome, 'relayed');
    assert.equal(r.channel.accept(wrap('EvDelStranger', {
      type: 'message', subtype: 'message_deleted', channel: 'C0DENTAI', ts: '1793000001.000210',
      deleted_ts: '1793000000.000101',
      previous_message: { type: 'message', user: 'U0STRANGER', text: 'nope', ts: '1793000000.000101' },
    })).outcome, 'unauthorized_sender');

    assert.equal(r.channel.accept(wrap('EvReactAdd1', {
      type: 'reaction_added', user: 'U0OWNER', item_user: 'U0BOT', reaction: 'thumbsup',
      item: { type: 'message', channel: 'C0DENTAI', ts: '1793000000.000100' }, event_ts: '1793000001.000300',
    })).outcome, 'relayed');
    assert.equal(r.channel.accept(wrap('EvReactRem1', {
      type: 'reaction_removed', user: 'U0OWNER', item_user: 'U0BOT', reaction: 'thumbsup',
      item: { type: 'message', channel: 'C0DENTAI', ts: '1793000000.000100' }, event_ts: '1793000001.000310',
    })).outcome, 'relayed');
    assert.equal(r.channel.accept(wrap('EvReactStranger', {
      type: 'reaction_added', user: 'U0STRANGER', item_user: 'U0BOT', reaction: 'thumbsup',
      item: { type: 'message', channel: 'C0DENTAI', ts: '1793000000.000100' },
    })).outcome, 'unauthorized_sender');

    assert.equal(r.channel.accept(wrap('EvPinAdd1', {
      type: 'pin_added', user: 'U0OWNER', channel_id: 'C0DENTAI', event_ts: '1793000001.000400',
      item: { type: 'message', channel: 'C0DENTAI', message: { ts: '1793000000.000100', user: 'U0BOT', text: 'Checklist' } },
    })).outcome, 'relayed');
    assert.equal(r.channel.accept(wrap('EvPinRem1', {
      type: 'pin_removed', user: 'U0OWNER', channel_id: 'C0DENTAI', event_ts: '1793000001.000410',
      item: { type: 'message', channel: 'C0DENTAI', message: { ts: '1793000000.000100', user: 'U0BOT', text: 'Checklist' } },
    })).outcome, 'relayed');
    assert.equal(r.channel.accept(wrap('EvPinStranger', {
      type: 'pin_added', user: 'U0STRANGER', channel_id: 'C0DENTAI',
      item: { type: 'message', channel: 'C0DENTAI', message: { ts: '1793000000.000100' } },
    })).outcome, 'unauthorized_sender');

    assert.equal(r.channel.accept(wrap('EvJoin1', {
      type: 'member_joined_channel', user: 'U0TEAMMATE', inviter: 'U0OWNER', channel: 'C0DENTAI', event_ts: '1793000001.000500',
    })).outcome, 'relayed');
    assert.equal(r.channel.accept(wrap('EvLeft1', {
      type: 'member_left_channel', user: 'U0TEAMMATE', channel: 'C0DENTAI', event_ts: '1793000001.000510',
    })).outcome, 'relayed');
    assert.equal(r.channel.accept(wrap('EvRenameOk', {
      type: 'channel_rename', channel: { id: 'C0DENTAI', name: 'dentai-v2' }, event_ts: '1793000001.000600',
    })).outcome, 'relayed');
    assert.equal(r.channel.accept(wrap('EvRenameForeign', {
      type: 'channel_rename', channel: { id: 'C0RANDOM', name: 'other' }, event_ts: '1793000001.000610',
    })).outcome, 'ignored');

    const rows = r.relay.after(0, 20);
    assert.deepEqual(rows.map(m => m.lifecycleEvent?.kind), [
      'message_changed', 'message_deleted', 'reaction_added', 'reaction_removed',
      'pin_added', 'pin_removed', 'member_joined_channel', 'member_left_channel', 'channel_rename',
    ]);
    assert.deepEqual(rows[0]!.lifecycleEvent, {
      kind: 'message_changed', targetTs: '1793000000.000100', text: 'corrigido: deploy agora',
      previousText: 'typo: deply agora', user: 'U0OWNER', threadTs: '1793000000.000050',
    });
    assert.equal(rows[0]!.thread, '1793000000.000050');
    assert.deepEqual(rows[1]!.lifecycleEvent, {
      kind: 'message_deleted', targetTs: '1793000000.000100', previousText: 'mensagem errada',
      user: 'U0OWNER', threadTs: '1793000000.000050',
    });
    assert.deepEqual(rows[2]!.lifecycleEvent, {
      kind: 'reaction_added', emoji: 'thumbsup', targetTs: '1793000000.000100', user: 'U0OWNER', itemUser: 'U0BOT',
    });
    assert.deepEqual(rows[8]!.lifecycleEvent, { kind: 'channel_rename', name: 'dentai-v2' });
  } finally { r.close(); }
});

test('mention-gated channels scope edits, deletes, reactions, and pins to active threads or kept bot posts', () => {
  const f = channelFixture();
  f.ledger.authorize('slack', TEAM, 'U0OWNER', 'operador', f.authority);
  const relay = new SlackRelay({ databasePath: join(f.dir, 'relay.sqlite'), profileId: PROFILE });
  try {
    const channel = new SlackChannel({
      store: f.store, ledger: f.ledger, profileId: PROFILE, team: TEAM, appId: APP, relay,
      relayChannels: new Set(['C0DENTAI']), mentionChannels: new Set(['C0DENTAI']), botUserId: 'U0BOT',
    });
    const wrap = (event_id: string, event: Record<string, unknown>) => ({ type: 'event_callback', team_id: TEAM, api_app_id: APP, event_id, event });
    assert.equal(channel.accept(wrap('EvEditUnrelated', {
      type: 'message', subtype: 'message_changed', channel: 'C0DENTAI', ts: '1793000001.000100',
      message: { type: 'message', user: 'U0OWNER', text: 'edited', ts: '1793000000.000999' },
      previous_message: { type: 'message', user: 'U0OWNER', text: 'orig', ts: '1793000000.000999' },
    })).outcome, 'ignored');
    assert.equal(channel.accept(wrap('EvDelUnrelated', {
      type: 'message', subtype: 'message_deleted', channel: 'C0DENTAI', ts: '1793000001.000101',
      deleted_ts: '1793000000.000999',
      previous_message: { type: 'message', user: 'U0OWNER', text: 'orig', ts: '1793000000.000999' },
    })).outcome, 'ignored');
    assert.equal(channel.accept(wrap('EvReactUnrelated', {
      type: 'reaction_added', user: 'U0OWNER', item_user: 'U0BOT', reaction: 'eyes',
      item: { type: 'message', channel: 'C0DENTAI', ts: '1793000000.000999' },
    })).outcome, 'ignored');
    assert.equal(channel.accept(wrap('EvPinUnrelated', {
      type: 'pin_added', user: 'U0OWNER', channel_id: 'C0DENTAI',
      item: { type: 'message', channel: 'C0DENTAI', message: { ts: '1793000000.000999', text: 'note' } },
    })).outcome, 'ignored');

    relay.rememberThread('C0DENTAI', '1793000000.000100');
    relay.opened('C0DENTAI', ['1793000000.000200']);

    assert.equal(channel.accept(wrap('EvEditActive', {
      type: 'message', subtype: 'message_changed', channel: 'C0DENTAI', ts: '1793000001.000200',
      message: { type: 'message', user: 'U0OWNER', text: '<@U0BOT> corrigido', ts: '1793000000.000100' },
      previous_message: { type: 'message', user: 'U0OWNER', text: '<@U0BOT> errado', ts: '1793000000.000100' },
    })).outcome, 'relayed');
    assert.equal(channel.accept(wrap('EvDelActive', {
      type: 'message', subtype: 'message_deleted', channel: 'C0DENTAI', ts: '1793000001.000201',
      deleted_ts: '1793000000.000150',
      previous_message: { type: 'message', user: 'U0OWNER', text: 'reply', ts: '1793000000.000150', thread_ts: '1793000000.000100' },
    })).outcome, 'relayed');
    assert.equal(channel.accept(wrap('EvReactKept', {
      type: 'reaction_added', user: 'U0OWNER', item_user: 'U0BOT', reaction: 'white_check_mark',
      item: { type: 'message', channel: 'C0DENTAI', ts: '1793000000.000200' },
    })).outcome, 'relayed');
    assert.equal(channel.accept(wrap('EvPinKept', {
      type: 'pin_added', user: 'U0OWNER', channel_id: 'C0DENTAI',
      item: { type: 'message', channel: 'C0DENTAI', message: { ts: '1793000000.000200', text: 'pinned bot post' } },
    })).outcome, 'relayed');

    const rows = relay.after(0, 10);
    assert.deepEqual(rows.map(m => m.lifecycleEvent?.kind), ['message_changed', 'message_deleted', 'reaction_added', 'pin_added']);
    assert.equal(rows[0]!.text, 'corrigido');
  } finally { relay.close(); f.close(); }
});

test('SlackRelay migrates lifecycle_event, bounds payloads to MAX_TEXT, preserves across reconcileSlackInbox, and never stages offline receipts', async () => {
  let now = 1_793_000_000_000;
  const f = channelFixture();
  const dbPath = join(f.dir, 'legacy-lifecycle.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, UNIQUE(profile, channel, delivery));`);
  legacy.prepare(`INSERT INTO slack_relay (profile, delivery, sender, channel, ts, thread, text, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(PROFILE, 'EvLegacy', 'U0OWNER', 'C0DENTAI', '1793000000.000010', null, 'oi', new Date(now).toISOString());
  legacy.close();

  const slack = fakeSlack();
  const relay = new SlackRelay({ databasePath: dbPath, profileId: PROFILE, now: () => now });
  try {
    relay.attach(new SlackPoster({ botToken: 'xoxb-1', operator: 'U0OWNER', channels: CHANNELS, fetch: slack.fetch }));
    now += 10 * 60_000;
    const huge = 'x'.repeat(MAX_TEXT + 500);
    const ev: SlackLifecycleEvent = { kind: 'message_changed', targetTs: '1793000000.000010', text: huge, previousText: huge, user: 'U0OWNER' };
    assert.equal(relay.enqueue({ delivery: 'EvHugeEdit', sender: 'U0OWNER', channel: 'C0DENTAI', ts: '1793000000.000010', text: huge, silent: true, lifecycleEvent: ev }), 'relayed');
    await relay.idle();
    assert.equal(slack.calls.length, 0, 'lifecycle events never stage offline receipts');
    const rows = relay.after(0, 10);
    assert.equal(rows.length, 2);
    assert.equal(rows[1]!.lifecycleEvent?.kind, 'message_changed');
    if (rows[1]!.lifecycleEvent?.kind === 'message_changed') {
      assert.equal(rows[1]!.lifecycleEvent.text.length, MAX_TEXT);
      assert.equal(rows[1]!.lifecycleEvent.previousText?.length, MAX_TEXT);
    }
  } finally { relay.close(); }

  reconcileSlackInbox(dbPath, PROFILE, new Map([['C0DENTAI', 'bot-dentai']]), new Set(['bot-dentai']), () => 0);
  const botRelay = new SlackRelay({ databasePath: dbPath, profileId: 'bot-dentai', now: () => now });
  try {
    const moved = botRelay.after(0, 10);
    assert.equal(moved.length, 2);
    assert.equal(moved[1]!.lifecycleEvent?.kind, 'message_changed');
    if (moved[1]!.lifecycleEvent?.kind === 'message_changed') {
      assert.equal(moved[1]!.lifecycleEvent.targetTs, '1793000000.000010');
      assert.equal(moved[1]!.lifecycleEvent.text.length, MAX_TEXT);
    }
  } finally { botRelay.close(); f.close(); }
});
