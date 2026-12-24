import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ChannelLedger } from '../src/channels/inbound.ts';
import { SlackChannel } from '../src/channels/slack.ts';
import { DEFAULT_SUGGESTED_PROMPTS, STOP_CHANNEL, SlackPoster, SlackRelay } from '../src/channels/slack-relay.ts';
import { createAssistantServer } from '../src/http/server.ts';
import { TaskStore } from '../src/store/db.ts';

function setupChannel() {
  const dir = mkdtempSync(join(tmpdir(), 'slack-stream-channel-'));
  const store = new TaskStore(join(dir, 'tasks.sqlite'), 'p1');
  const authority = {};
  const ledger = new ChannelLedger({ databasePath: join(dir, 'channels.sqlite'), profileId: 'p1', operatorAuthority: authority });
  ledger.authorize('slack', 'T1', 'U01OP', 'operador', authority);
  const relay = new SlackRelay({ databasePath: join(dir, 'relay.sqlite'), profileId: 'p1' });
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const poster = new SlackPoster({
    botToken: 'xoxb-test-token',
    operator: 'U01OP',
    channels: { optchat: 'C01OPT' },
    fetch: async (input, init) => {
      const url = String(input);
      const body = init?.headers && String((init.headers as Record<string, string>)['content-type']).includes('form')
        ? Object.fromEntries(new URLSearchParams(String(init.body)))
        : JSON.parse(String(init?.body ?? '{}'));
      calls.push({ url, body });
      if (url.endsWith('conversations.open')) return Response.json({ ok: true, channel: { id: 'D01OP' } });
      if (url.endsWith('chat.startStream')) return Response.json({ ok: true, channel: body.channel ?? 'D01OP', ts: '1700.900' });
      return Response.json({ ok: true, channel: body.channel ?? 'D01OP', ts: body.ts ?? '1700.100' });
    },
  });
  relay.attach(poster);
  const channel = new SlackChannel({
    store,
    ledger,
    profileId: 'p1',
    team: 'T1',
    appId: 'A1',
    relay,
    relayChannels: new Set(['C01OPT']),
  });
  return {
    dir, store, ledger, relay, poster, channel, calls,
    close() {
      relay.close();
      ledger.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('slack-manifest.json declares assistant:write and subscribes to assistant and stop events', () => {
  const manifest = JSON.parse(readFileSync(new URL('../slack-manifest.json', import.meta.url), 'utf8')) as {
    features: { app_home: { agent_tasks_enabled: boolean } };
    oauth_config: { scopes: { bot: string[] } };
    settings: { event_subscriptions: { bot_events: string[] } };
  };
  assert.equal(manifest.features.app_home.agent_tasks_enabled, true);
  assert.ok(manifest.oauth_config.scopes.bot.includes('assistant:write'));
  for (const ev of ['assistant_thread_started', 'assistant_thread_context_changed', 'agent_session_stopped']) {
    assert.ok(manifest.settings.event_subscriptions.bot_events.includes(ev), `manifest must subscribe to ${ev}`);
  }
});

test('SlackChannel.accept handles assistant_thread_started with suggested prompts and rejects unauthorized or foreign events', async () => {
  const f = setupChannel();
  try {
    const base = {
      type: 'event_callback',
      team_id: 'T1',
      api_app_id: 'A1',
      event_id: 'EvStart1',
      event: {
        type: 'assistant_thread_started',
        assistant_thread: { user_id: 'U01OP', channel_id: 'D01OP', thread_ts: '1700.001' },
      },
    };
    assert.deepEqual(f.channel.accept({ ...base, team_id: 'T_OTHER' }), { outcome: 'foreign_workspace' });
    assert.deepEqual(f.channel.accept({ ...base, api_app_id: 'A_OTHER' }), { outcome: 'foreign_workspace' });
    assert.deepEqual(f.channel.accept({
      ...base,
      event: { ...base.event, assistant_thread: { user_id: 'U02BAD', channel_id: 'D01OP', thread_ts: '1700.001' } },
    }), { outcome: 'unauthorized_sender' });

    assert.deepEqual(f.channel.accept(base), { outcome: 'relayed' });
    assert.deepEqual(f.channel.accept(base), { outcome: 'duplicate' });
    await f.relay.idle();

    const promptCall = f.calls.find(c => c.url.endsWith('assistant.threads.setSuggestedPrompts'));
    assert.ok(promptCall, 'assistant.threads.setSuggestedPrompts should be called');
    assert.equal(promptCall.body.channel_id, 'D01OP');
    assert.equal(promptCall.body.thread_ts, '1700.001');
    assert.deepEqual(promptCall.body.prompts, DEFAULT_SUGGESTED_PROMPTS);
  } finally { f.close(); }
});

test('SlackChannel.accept validates assistant_thread_context_changed authorization', () => {
  const f = setupChannel();
  try {
    const base = {
      type: 'event_callback',
      team_id: 'T1',
      api_app_id: 'A1',
      event_id: 'EvCtx1',
      event: {
        type: 'assistant_thread_context_changed',
        assistant_thread: { user_id: 'U01OP', channel_id: 'D01OP', thread_ts: '1700.001' },
      },
    };
    assert.deepEqual(f.channel.accept({ ...base, team_id: 'T_BAD' }), { outcome: 'foreign_workspace' });
    assert.deepEqual(f.channel.accept({
      ...base,
      event: { ...base.event, assistant_thread: { user_id: 'U02BAD', channel_id: 'D01OP', thread_ts: '1700.001' } },
    }), { outcome: 'unauthorized_sender' });
    assert.deepEqual(f.channel.accept(base), { outcome: 'ignored' });
  } finally { f.close(); }
});

test('SlackChannel.accept routes authorized agent_session_stopped to STOP_CHANNEL and rejects unauthorized or foreign events', async () => {
  const f = setupChannel();
  try {
    const base = {
      type: 'event_callback',
      team_id: 'T1',
      api_app_id: 'A1',
      event_id: 'EvStop1',
      event: {
        type: 'agent_session_stopped',
        user: 'U01OP',
        channel: 'D01OP',
        thread_ts: '1700.001',
        event_ts: '1700.002',
      },
    };
    assert.deepEqual(f.channel.accept({ ...base, team_id: 'T_OTHER' }), { outcome: 'foreign_workspace' });
    assert.deepEqual(f.channel.accept({ ...base, event: { ...base.event, user: 'U02BAD' } }), { outcome: 'unauthorized_sender' });
    assert.deepEqual(f.channel.accept({ ...base, event: { ...base.event, channel: 'C99UNKNOWN' } }), { outcome: 'ignored' });

    assert.deepEqual(f.channel.accept(base), { outcome: 'relayed' });
    assert.deepEqual(f.channel.accept(base), { outcome: 'duplicate' });
    await f.relay.idle();

    const rows = f.relay.after(0, 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.channel, STOP_CHANNEL);
    assert.equal(rows[0]!.thread, '1700.001');
    assert.equal(rows[0]!.text, 'D01OP');
    assert.equal(f.calls.length, 0, 'stop event must not post an offline receipt');
  } finally { f.close(); }
});

test('SlackPoster refuses chat.startStream when a chat:write.customize persona is configured', async () => {
  const poster = new SlackPoster({
    botToken: 'xoxb-test-token',
    operator: 'U01OP',
    persona: { name: 'Revisor', icon: ':mag:' },
    fetch: async () => Response.json({ ok: true, channel: 'D01OP', ts: '1.1' }),
  });
  await assert.rejects(
    () => poster.startStream({ channel: 'D01OP', threadTs: '1700.001', markdownText: 'Oi' }),
    /stream_persona_unsupported/,
  );
});

test('HTTP: /v1/slack/status and /v1/slack/stream/{start,append,stop} enforce auth, schema validation, and outbox recording', async () => {
  const f = setupChannel();
  const server = createAssistantServer({
    store: f.store,
    token: 'secret-token',
    profileId: 'p1',
    slack: { relay: f.relay, poster: f.poster, channels: { optchat: 'C01OPT' } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const post = (path: string, body: unknown, auth = true) => fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer secret-token' } : {}) },
    body: JSON.stringify(body),
  });
  try {
    const unauth = await post('/v1/slack/status', { channel: 'D01OP', threadTs: '1700.001', status: 'rodando os testes' }, false);
    assert.equal(unauth.status, 401);

    const statusOk = await post('/v1/slack/status', { channel: 'D01OP', threadTs: '1700.001', status: 'rodando os testes' });
    assert.equal(statusOk.status, 200);
    const clearOk = await post('/v1/slack/status', { channel: 'D01OP', threadTs: '1700.001', status: '' });
    assert.equal(clearOk.status, 200);

    const badChunk = await post('/v1/slack/stream/start', {
      channel: 'D01OP',
      threadTs: '1700.001',
      chunks: [{ type: 'unknown', text: 'bad' }],
    });
    assert.equal(badChunk.status, 400);

    const startRes = await post('/v1/slack/stream/start', {
      channel: 'D01OP',
      threadTs: '1700.001',
      taskDisplayMode: 'plan',
      chunks: [
        { type: 'plan_update', title: 'Rodar testes' },
        { type: 'task_update', id: 'task_1', title: 'rodando os testes', status: 'in_progress' },
      ],
    });
    assert.equal(startRes.status, 200);
    const started = await startRes.json() as { channel: string; ts: string; streamed: boolean };
    assert.deepEqual(started, { channel: 'D01OP', ts: '1700.900', streamed: true });

    const emptyAppend = await post('/v1/slack/stream/append', { channel: 'D01OP', ts: started.ts });
    assert.equal(emptyAppend.status, 400);

    const appendRes = await post('/v1/slack/stream/append', {
      channel: 'D01OP',
      ts: started.ts,
      chunks: [
        { type: 'task_update', id: 'task_1', title: 'rodando os testes', status: 'complete' },
        { type: 'task_update', id: 'task_2', title: 'lendo arquivos', status: 'in_progress' },
      ],
    });
    assert.equal(appendRes.status, 200);

    const stopRes = await post('/v1/slack/stream/stop', {
      channel: 'D01OP',
      ts: started.ts,
      chunks: [
        { type: 'task_update', id: 'task_2', title: 'lendo arquivos', status: 'complete' },
        { type: 'markdown_text', text: 'Tudo verde!' },
      ],
    });
    assert.equal(stopRes.status, 200);

    assert.deepEqual(
      f.calls.map(c => c.url.split('/api/')[1]),
      ['assistant.threads.setStatus', 'assistant.threads.setStatus', 'chat.startStream', 'chat.appendStream', 'chat.stopStream'],
    );
    const sentOutbox = f.relay.outbox.list('sent', 20).map(r => r.kind);
    assert.ok(sentOutbox.includes('stream_start'));
    assert.ok(sentOutbox.includes('stream_stop'));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    f.close();
  }
});
