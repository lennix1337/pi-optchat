import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { TaskStore } from '../src/store/db.ts';
import { createAssistantServer } from '../src/http/server.ts';
import type { SetupActions } from '../src/channels/web.ts';
import type { SetupComponent } from '../src/setup.ts';

const token = 'disposable-setup-test-token';
const components: SetupComponent[] = [
  { id: 'store', label: 'Tarefas', fix: 'Inicie o servi\ço', capabilities: ['tasks'], probe: async () => ({ kind: 'exercised', detail: 'ok', evidence: 'select', at: Date.now() }) },
  { id: 'google', label: 'Google', fix: 'Conecte a conta', capabilities: ['email-briefing'], probe: async () => ({ kind: 'missing', detail: 'N\ão conectado.' }) },
];

type AuthSession = { cookie: string; csrf: string };

async function withServer(
  fn: (base: string, login: () => Promise<AuthSession>) => Promise<void>,
  setup?: () => SetupComponent[],
  setupActions?: SetupActions,
) {
  const store = new TaskStore(':memory:', 'setup-test');
  const server = createAssistantServer({ store, token, profileId: 'setup-test', web: true, ...(setup ? { setup } : {}), ...(setupActions ? { setupActions } : {}) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const login = async (): Promise<AuthSession> => {
    const res = await fetch(`${base}/web/session`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    const body = await res.json() as { csrf: string };
    return { cookie: res.headers.get('set-cookie')!.split(';')[0], csrf: body.csrf };
  };
  try { await fn(base, login); } finally { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); }
}

test('setup status needs a browser session, is read-only and labels declined sources', async () => withServer(async (base, login) => {
  assert.equal((await fetch(`${base}/web/api/setup`)).status, 401);
  const { cookie } = await login();
  const res = await fetch(`${base}/web/api/setup?declined=google`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const body = await res.json() as { items: { id: string; status: string }[]; capabilities: { capability: string; available: boolean; reason: string }[] };
  assert.deepEqual(body.items.map(item => [item.id, item.status]), [['store', 'ready'], ['google', 'needs_setup']]);
  assert.equal(body.capabilities.find(cap => cap.capability === 'tasks')!.available, true);
  assert.match(body.capabilities.find(cap => cap.capability === 'email-briefing')!.reason, /Agora n\ão/);
  assert.equal((await fetch(`${base}/web/api/setup?declined=../x`, { headers: { cookie } })).status, 400);
  assert.equal((await fetch(`${base}/web/api/setup?other=1`, { headers: { cookie } })).status, 400);
  assert.equal((await fetch(`${base}/web/api/setup`, { method: 'POST', headers: { cookie, origin: base } })).status, 403, 'no CSRF, no write path');
}, () => components));

test('without a configured setup source the endpoint does not exist', async () => withServer(async (base, login) => {
  const { cookie } = await login();
  assert.equal((await fetch(`${base}/web/api/setup`, { headers: { cookie } })).status, 404);
}));

test('the browser panel reads the bot fleet with a session, the same list as /v1/fleet', async () => withServer(async (base, login) => {
  assert.equal((await fetch(`${base}/web/api/fleet`)).status, 401);
  const res = await fetch(`${base}/web/api/fleet`, { headers: { cookie: (await login()).cookie } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { coordinator: 'setup-test', bots: [] });
}));

test('authenticated setup action endpoints require CSRF, start Google consent, toggle notifications, and re-run probes honestly', async () => {
  let notificationsLocal = false;
  let probeRuns = 0;
  const dynamicComponents = (): SetupComponent[] => {
    probeRuns++;
    return [
      ...components,
      {
        id: 'notifications',
        label: 'Notifica\ç\ões',
        fix: 'Autorize as notifica\ç\ões locais.',
        capabilities: ['alerts'],
        probe: async () => notificationsLocal
          ? { kind: 'present', detail: 'Notifica\ç\ões locais autorizadas; entrega n\ão verificada.' }
          : { kind: 'missing', detail: 'Notifica\ç\ões n\ão autorizadas.' },
      },
    ];
  };
  const actions: SetupActions = {
    async startGoogleConsent({ name, email }) {
      return { connectionName: name, email, consentUrl: `https://accounts.google.com/o/oauth2/v2/auth?login_hint=${encodeURIComponent(email)}&state=${name}`, status: 'pending' };
    },
    async setNotifications(enabled) {
      notificationsLocal = enabled;
      return { local: notificationsLocal };
    },
    describe() {
      return {
        google: { canConnect: true },
        notifications: { canToggleLocal: true, local: notificationsLocal },
        isolation: { terminalCommand: 'docker pull node:22.23.4-alpine3.23' },
      };
    },
  };

  await withServer(async (base, login) => {
    const { cookie, csrf } = await login();
    const post = (path: string, body: unknown, withCsrf = true) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        cookie,
        origin: base,
        'content-type': 'application/json',
        ...(withCsrf ? { 'x-assistant-csrf': csrf } : {}),
      },
      body: JSON.stringify(body),
    });

    assert.equal((await post('/web/api/setup/probe', {}, false)).status, 403, 'CSRF is required');
    assert.equal((await post('/web/api/setup/google/connect', { name: 'pessoal', email: 'a@b.test' }, false)).status, 403);
    assert.equal((await post('/web/api/setup/notifications', { local: true }, false)).status, 403);

    const badGoogle = await post('/web/api/setup/google/connect', { name: '../bad', email: 'not-an-email' });
    assert.equal(badGoogle.status, 400);

    const consentRes = await post('/web/api/setup/google/connect', { name: 'pessoal', email: 'user@example.test' });
    assert.equal(consentRes.status, 200);
    const consent = await consentRes.json() as { connectionName: string; email: string; consentUrl: string; status: string };
    assert.equal(consent.connectionName, 'pessoal');
    assert.equal(consent.status, 'pending');
    assert.match(consent.consentUrl, /^https:\/\/accounts\.google\.com\//);

    const notifRes = await post('/web/api/setup/notifications', { local: true, browser: true });
    assert.equal(notifRes.status, 200);
    const notifBody = await notifRes.json() as { notifications: { local: boolean; browser: boolean }; items: { id: string; status: string }[]; actions: Record<string, { terminalCommand?: string; local?: boolean }> };
    assert.deepEqual(notifBody.notifications, { local: true, browser: true });
    assert.equal(notifBody.items.find(item => item.id === 'notifications')?.status, 'not_verified', 'toggling consent never fakes ready');
    assert.equal(notifBody.actions.notifications?.local, true);
    assert.equal(notifBody.actions.isolation?.terminalCommand, 'docker pull node:22.23.4-alpine3.23');

    const before = probeRuns;
    const probeRes = await post('/web/api/setup/probe', { declined: ['google'] });
    assert.equal(probeRes.status, 200);
    assert.ok(probeRuns > before, 'probe endpoint re-runs setup checks');
  }, dynamicComponents, actions);
});
