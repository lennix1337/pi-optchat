import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../src/store/db.ts';
import { createAssistantServer } from '../src/http/server.ts';
import { HOME_CHANNEL, SlackPoster, SlackRelay } from '../src/channels/slack-relay.ts';
import { SessionControlsStore } from '../src/channels/session-controls.ts';

const TOKEN = 'session-controls-test-token';
const BOT_TOKEN = ['xoxb', 'disposable', 'controls'].join('-');
const PROFILE = 'controls-test';

const HOME_PAYLOAD = {
  down: [],
  items: [],
  jarvis: '🟢 *Livre*.',
  status: '🟢 Cota ok',
  details: [],
  working: false,
  settings: {
    model: 'anthropic-account-1/claude-opus-5-5',
    models: [
      { value: 'anthropic-account-1/claude-opus-5-5', label: 'Opus 5.5 · conta 1' },
      { value: 'anthropic-account-1/claude-sonnet-5-5', label: 'Sonnet 5.5 · conta 1' },
      { value: 'anthropic-account-2/claude-opus-5-5', label: 'Opus 5.5 · conta 2' },
    ],
    level: 'high',
    levels: ['off', 'low', 'medium', 'high'],
  },
  compaction: {
    state: 'idle' as const,
    updatedAt: 1_793_000_000_000,
  },
};

async function createFixture(options: { withSlack?: boolean; now?: () => number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-web-controls-'));
  const now = options.now ?? (() => 1_793_000_000_000);
  const store = new TaskStore(':memory:', PROFILE);
  const relay = options.withSlack ? new SlackRelay({ databasePath: join(dir, 'relay.sqlite'), profileId: PROFILE, now }) : undefined;
  const poster = options.withSlack
    ? new SlackPoster({
        botToken: BOT_TOKEN,
        operator: 'U0OWNER',
        fetch: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof globalThis.fetch,
      })
    : undefined;
  const sessionControls = new SessionControlsStore({ relay, now });
  const server = createAssistantServer({
    store,
    token: TOKEN,
    profileId: PROFILE,
    web: true,
    sessionControls,
    ...(relay && poster ? { slack: { relay, poster } } : {}),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const login = async () => {
    const res = await fetch(`${base}/web/session`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    const { csrf } = await res.json() as { csrf: string };
    return { cookie, csrf };
  };
  return {
    base,
    relay,
    login,
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      relay?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('GET /web/api/session-controls requires authentication and reports disabled relay honestly', async () => {
  const f = await createFixture({ withSlack: false });
  try {
    assert.equal((await fetch(`${f.base}/web/api/session-controls`)).status, 401);
    assert.equal((await fetch(`${f.base}/web/api/session-controls`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 401);

    const session = await f.login();
    const res = await fetch(`${f.base}/web/api/session-controls`, { headers: { cookie: session.cookie } });
    assert.equal(res.status, 200);
    const body = await res.json() as { available: boolean; reason: string | null; models: unknown[] };
    assert.equal(body.available, false);
    assert.equal(body.reason, 'slack_relay_disabled');
    assert.deepEqual(body.models, []);

    const write = await fetch(`${f.base}/web/api/session-controls`, {
      method: 'POST',
      headers: { origin: f.base, cookie: session.cookie, 'x-assistant-csrf': session.csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'compact' }),
    });
    assert.equal(write.status, 503);
    assert.equal((await write.json() as { reason: string }).reason, 'slack_relay_disabled');
  } finally {
    await f.close();
  }
});

test('POST /web/api/session-controls enforces CSRF, caches /v1/slack/home snapshot, queues commands, and gates cross-account switches', async () => {
  let clock = 1_793_000_000_000;
  const f = await createFixture({ withSlack: true, now: () => clock });
  try {
    const session = await f.login();

    const offline = await (await fetch(`${f.base}/web/api/session-controls`, { headers: { cookie: session.cookie } })).json() as { available: boolean; reason: string };
    assert.equal(offline.available, false);
    assert.equal(offline.reason, 'pi_offline');

    const homeRes = await fetch(`${f.base}/v1/slack/home`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(HOME_PAYLOAD),
    });
    assert.equal(homeRes.status, 200);

    const snap = await (await fetch(`${f.base}/web/api/session-controls`, { headers: { cookie: session.cookie } })).json() as {
      available: boolean; model: string; models: { value: string; label: string }[]; level: string; levels: string[]; compaction: { state: string };
    };
    assert.equal(snap.available, true);
    assert.equal(snap.model, 'anthropic-account-1/claude-opus-5-5');
    assert.equal(snap.models.length, 3);
    assert.equal(snap.level, 'high');
    assert.deepEqual(snap.levels, ['off', 'low', 'medium', 'high']);
    assert.equal(snap.compaction.state, 'idle');

    for (const badHeaders of [
      { origin: f.base, cookie: session.cookie },
      { origin: f.base, cookie: session.cookie, 'x-assistant-csrf': 'wrong' },
      { origin: 'https://evil.test', cookie: session.cookie, 'x-assistant-csrf': session.csrf },
    ]) {
      const rejected = await fetch(`${f.base}/web/api/session-controls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...badHeaders },
        body: JSON.stringify({ action: 'compact' }),
      });
      assert.equal(rejected.status, 403);
    }

    const post = (payload: Record<string, unknown>) => fetch(`${f.base}/web/api/session-controls`, {
      method: 'POST',
      headers: { origin: f.base, cookie: session.cookie, 'x-assistant-csrf': session.csrf, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const sameAccount = await post({ action: 'model', value: 'anthropic-account-1/claude-sonnet-5-5' });
    assert.equal(sameAccount.status, 200);
    const sameBody = await sameAccount.json() as { ok: boolean; queued: boolean; crossAccount: boolean; snapshot: { model: string } };
    assert.equal(sameBody.ok, true);
    assert.equal(sameBody.queued, true);
    assert.equal(sameBody.crossAccount, false);
    assert.equal(sameBody.snapshot.model, 'anthropic-account-1/claude-sonnet-5-5');

    const crossUnconfirmed = await post({ action: 'model', value: 'anthropic-account-2/claude-opus-5-5' });
    assert.equal(crossUnconfirmed.status, 200);
    const crossBody = await crossUnconfirmed.json() as { ok: boolean; confirmationRequired: boolean; currentAccount: string; targetAccount: string };
    assert.equal(crossBody.ok, false);
    assert.equal(crossBody.confirmationRequired, true);
    assert.equal(crossBody.currentAccount, 'anthropic-account-1');
    assert.equal(crossBody.targetAccount, 'anthropic-account-2');

    const crossConfirmed = await post({ action: 'model', value: 'anthropic-account-2/claude-opus-5-5', confirmCrossAccount: true });
    assert.equal(crossConfirmed.status, 200);
    assert.equal((await crossConfirmed.json() as { ok: boolean; crossAccount: boolean }).crossAccount, true);

    const thinking = await post({ action: 'thinking', value: 'medium' });
    assert.equal(thinking.status, 200);
    assert.equal((await thinking.json() as { ok: boolean; snapshot: { level: string } }).snapshot.level, 'medium');

    const compact = await post({ action: 'compact' });
    assert.equal(compact.status, 200);
    assert.equal((await compact.json() as { ok: boolean; snapshot: { compaction: { state: string } } }).snapshot.compaction.state, 'running');

    const queued = f.relay!.after(0, 10);
    assert.deepEqual(
      queued.map(m => [m.channel, m.text]),
      [
        [HOME_CHANNEL, 'modelo anthropic-account-1/claude-sonnet-5-5'],
        [HOME_CHANNEL, 'modelo anthropic-account-2/claude-opus-5-5'],
        [HOME_CHANNEL, 'thinking medium'],
        [HOME_CHANNEL, 'compactar'],
      ],
    );

    clock += 5 * 60_000;
    const stale = await (await fetch(`${f.base}/web/api/session-controls`, { headers: { cookie: session.cookie } })).json() as { available: boolean; reason: string };
    assert.equal(stale.available, false);
    assert.equal(stale.reason, 'pi_offline');
    assert.equal((await post({ action: 'compact' })).status, 503);
  } finally {
    await f.close();
  }
});
