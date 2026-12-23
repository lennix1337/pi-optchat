import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { TaskStore } from '../src/store/db.ts';
import { createAssistantServer } from '../src/http/server.ts';
import type { Event } from '../src/contracts/events.ts';
import type { PromptSource } from '../src/channels/web.ts';
import { mutationHash } from '../web/src/state.js';

const token = 'disposable-web-test-token';
async function fixture(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, prompt?: PromptSource) {
  const f = await setup(prompt);
  try { await fn(f); } finally { await new Promise<void>(resolve => f.server.close(() => resolve())); f.store.close(); }
}
async function setup(prompt?: PromptSource) {
  const store = new TaskStore(':memory:', 'panel-test');
  const server = createAssistantServer({ store, token, profileId: 'panel-test', web: true, ...(prompt ? { prompt } : {}) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = (path: string, options: RequestInit = {}) => fetch(base + path, options);
  const login = async () => {
    const res = await request('/web/session', { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie')!.split(';')[0];
    const { csrf } = await res.json() as { csrf: string };
    return { cookie, csrf };
  };

  const poster = (session: { cookie: string; csrf: string }) => (path: string, input: object) => request(path, { method: 'POST',
    headers: { origin: base, cookie: session.cookie, 'x-assistant-csrf': session.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID(), channelId: 'Pessoal', ...input }) });
  return { store, server, base, request, login, poster };
}
function event(store: TaskStore, taskId: string): Event {
  return { version: 1, eventId: randomUUID(), correlationId: randomUUID(), profileId: 'panel-test', taskId, sessionId: 'worker-session', channelId: 'test-channel', runId: 'test-run', source: { actorId: 'fixture-worker', sourceKind: 'worker', sourceEventId: randomUUID() }, observedAt: new Date().toISOString(), sequence: store.nextSequence(), evidence: { kind: 'observed', reference: 'optchat://test/original/7' } };
}

test('web assets have restrictive headers, no credentials, path traversal or inline scripts', async () => fixture(async f => {
  for (const path of ['/', '/app/app.js', '/app/focus.js', '/app/format.js', '/app/live-region.js', '/app/state.js', '/app/triage.js', '/app/app.css']) {
    const res = await f.request(path); assert.equal(res.status, 200, path);
    const body = await res.text(); assert.doesNotMatch(body, /disposable-web-test-token/);
    assert.match(res.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    if (path === '/') { assert.match(body, /lang="pt-BR"/); assert.doesNotMatch(body, /<script(?![^>]*src=)/); }
  }
  assert.equal((await f.request('/app/unknown')).status, 404);
  assert.equal((await f.request('/app/%2e%2e%2fpackage.json')).status, 404);
  assert.equal((await f.request('/web/api/tasks')).status, 401);
  assert.equal((await f.request('/web/api/tasks', { headers: { authorization: `Bearer ${token}` } })).status, 401);
}));

test('cookie plus same-origin CSRF, not bearer, gates browser mutations and logout revokes', async () => fixture(async f => {
  const body = JSON.stringify({ requestId: randomUUID(), title: 'Tarefa local', channelId: 'Pessoal' });
  const headers = { 'content-type': 'application/json', origin: f.base };
  assert.equal((await f.request('/web/session', { method: 'POST', headers: { ...headers, origin: 'https://foreign.test' }, body: JSON.stringify({ token }) })).status, 403);
  const session = await f.login();
  for (const extra of [{}, { 'x-assistant-csrf': 'wrong' }, { 'x-assistant-csrf': session.csrf, origin: 'https://foreign.test' }, { 'x-assistant-csrf': session.csrf, 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await f.request('/web/api/tasks', { method: 'POST', headers: { ...headers, cookie: session.cookie, ...extra }, body })).status, 403);
  }
  assert.deepEqual(f.store.list().tasks, []);
  const res = await f.request('/web/api/tasks', { method: 'POST', headers: { ...headers, cookie: session.cookie, 'x-assistant-csrf': session.csrf }, body });
  assert.equal(res.status, 200);
  const task = await res.json() as { taskId: string };
  assert.equal(f.store.get(task.taskId)?.title, 'Tarefa local');
  const listed = await (await f.request('/web/api/tasks', { headers: { cookie: session.cookie } })).json() as { tasks: { taskId: string }[]; channels: Record<string, string> };
  assert.deepEqual(listed.channels, { [task.taskId]: 'Pessoal' }, 'the page names the channel of each listed task');

  assert.equal(f.store.events()[0].event.source.sourceKind, 'external');
  assert.equal((await f.request('/web/session/logout', { method: 'POST', headers: { ...headers, cookie: session.cookie, 'x-assistant-csrf': session.csrf } })).status, 200);
  assert.equal((await f.request('/web/api/tasks', { headers: { cookie: session.cookie } })).status, 401);
}));

test('current input, replay conflict, review, resolution and evidence use the same persisted task', async () => fixture(async f => {
  const session = await f.login();
  const post = f.poster(session);
  const created = await post('/web/api/tasks', { title: 'Revisar entrega <script>alert(1)</script>' });
  const task = await created.json() as { taskId: string };
  const id = encodeURIComponent(task.taskId);
  f.store.transition(task.taskId, 1, 'working', event(f.store, task.taskId));
  f.store.transition(task.taskId, 2, 'needs_input', event(f.store, task.taskId));
  const res = await post(`/web/api/tasks/${id}/respond`, { revision: 3, inputRevision: 2, text: 'PRIVATE-ANSWER-CANARY' });
  assert.equal(res.status, 200); assert.equal(f.store.get(task.taskId)?.status, 'working');
  const stale = await post(`/web/api/tasks/${id}/respond`, { revision: 3, inputRevision: 2, text: 'STALE-ANSWER' });
  assert.equal(stale.status, 409); assert.equal((await stale.json() as any).task.revision, 4);
  f.store.transition(task.taskId, 4, 'ready_for_review', event(f.store, task.taskId));
  assert.equal((await post(`/web/api/tasks/${id}/transition`, { expectedRevision: 5, nextStatus: 'succeeded' })).status, 200);
  assert.equal((await post(`/web/api/tasks/${id}/transition`, { expectedRevision: 6, nextStatus: 'resolved' })).status, 200);
  const snapshot = f.store.get(task.taskId); assert.equal(snapshot?.status, 'resolved'); assert.equal(snapshot?.verification, 'not_verified');
  const evidence = await f.request('/web/api/events?after=2&limit=2', { headers: { cookie: session.cookie } });
  const text = await evidence.text(); const entries = JSON.parse(text);
  assert.deepEqual(entries.map((item: any) => item.event.sequence), [3, 4]);
  assert.doesNotMatch(text, /PRIVATE-ANSWER-CANARY|STALE-ANSWER/);
  assert.equal(entries[0].event.evidence.reference, 'optchat://test/original/7');
  const before = f.store.events().length;
  await f.request('/web/api/events?after=0', { headers: { cookie: session.cookie } });
  assert.equal(f.store.events().length, before, 'inspection must be read-only');
}));

test('a waiting task\'s quick answers are read for its current revision only, and an old click is a conflict', async () => {
  const asked: number[] = [];
  await fixture(async f => {
    const session = await f.login();
    const post = f.poster(session);
    const prompt = async (id: string) => { const res = await f.request(`/web/api/tasks/${id}/prompt`, { headers: { cookie: session.cookie } }); return { status: res.status, body: await res.json() as any }; };
    const { taskId } = await (await post('/web/api/tasks', { title: 'Marcar reunião' })).json() as { taskId: string };
    assert.deepEqual((await prompt(taskId)).body, { taskId, revision: 1, inputRevision: 1, prompt: null }, 'a queued task asks nothing');
    f.store.transition(taskId, 1, 'working', event(f.store, taskId));
    f.store.transition(taskId, 2, 'needs_input', event(f.store, taskId));
    assert.deepEqual((await prompt(taskId)).body, { taskId, revision: 3, inputRevision: 2, prompt: { question: 'Qual dia?', options: ['Segunda', 'Terça'] } });
    assert.deepEqual(asked, [1, 3], 'the source is asked about the current snapshot each time');
    assert.equal((await post(`/web/api/tasks/${taskId}/respond`, { revision: 3, inputRevision: 2, text: 'Segunda' })).status, 200);
    assert.equal((await post(`/web/api/tasks/${taskId}/respond`, { revision: 3, inputRevision: 2, text: 'Terça' })).status, 409, 'the other option of the answered question expired');
    assert.equal((await prompt(taskId)).body.prompt, null);
    assert.equal((await prompt('missing')).status, 404);
    assert.equal((await f.request(`/web/api/tasks/${taskId}/prompt?x=1`, { headers: { cookie: session.cookie } })).status, 400);
    assert.equal((await f.request(`/web/api/tasks/${taskId}/prompt`)).status, 401);
  }, task => { asked.push(task.revision); return task.status === 'needs_input' ? { question: 'Qual dia?', options: ['Segunda', 'Terça'] } : null; });
});

test('malformed and privileged requests fail closed, no journal changes', async () => fixture(async f => {
  const session = await f.login();
  const headers = { cookie: session.cookie, origin: f.base, 'x-assistant-csrf': session.csrf, 'content-type': 'application/json' };
  for (const extra of [{ sourceKind: 'trusted-local-human' }, { profileId: 'foreign' }, { verification: 'verified' }, { title: '   ' }]) {
    const res = await f.request('/web/api/tasks', { method: 'POST', headers, body: JSON.stringify({ requestId: randomUUID(), title: 'Allowed title', channelId: 'Pessoal', ...extra }) });
    assert.equal(res.status, 400); assert.match(res.headers.get('content-security-policy')!, /default-src 'none'/);
  }
  for (const path of ['/web/api/tasks?profileId=foreign', '/web/api/events?after=-1', '/web/api/events?limit=101', '/web/api/tasks?limit=1&limit=2']) {
    assert.equal((await f.request(path, { headers })).status, 400);
  }
  assert.deepEqual(f.store.events(), []);
}));

test('task create replay is a conflict, never a second task', async () => fixture(async f => {
  const session = await f.login();
  const headers = { cookie: session.cookie, origin: f.base, 'x-assistant-csrf': session.csrf, 'content-type': 'application/json' };
  const reqId = randomUUID();
  const body = JSON.stringify({ requestId: reqId, title: 'Once', channelId: 'Pessoal' });
  const post = () => f.request('/web/api/tasks', { method: 'POST', headers, body });
  const first = await post();
  assert.equal(first.status, 200);
  const created = await first.json() as { taskId: string };
  const second = await post();
  assert.equal(second.status, 409);
  const conflict = await second.json() as { error: string; task?: { taskId: string; sourceEventId: string } };
  assert.equal(conflict.task?.taskId, created.taskId);
  assert.equal(conflict.task?.sourceEventId, reqId);
  assert.equal(f.store.list().tasks.length, 1);
}));

test('GET /web/api/requests/:requestId reports committed and absent requests with auth, validation, and read-only guarantees', async () => fixture(async f => {
  const session = await f.login();
  const authHeaders = { cookie: session.cookie };
  const postHeaders = { cookie: session.cookie, origin: f.base, 'x-assistant-csrf': session.csrf, 'content-type': 'application/json' };
  const missingId = randomUUID();

  assert.equal((await f.request(`/web/api/requests/${missingId}`)).status, 401);
  assert.equal((await f.request(`/web/api/requests/${missingId}`, { headers: { authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await f.request('/web/api/requests/not-a-uuid', { headers: authHeaders })).status, 400);
  assert.equal((await f.request(`/web/api/requests/${missingId}?profileId=foreign`, { headers: authHeaders })).status, 400);

  const absentRes = await f.request(`/web/api/requests/${missingId}`, { headers: authHeaders });
  assert.equal(absentRes.status, 200);
  assert.match(absentRes.headers.get('content-security-policy')!, /default-src 'none'/);
  assert.deepEqual(await absentRes.json(), { committed: false, entry: null });

  const createReqId = randomUUID();
  const createRes = await f.request('/web/api/tasks', {
    method: 'POST',
    headers: postHeaders,
    body: JSON.stringify({ requestId: createReqId, title: 'Verificar envio', channelId: 'Pessoal' }),
  });
  assert.equal(createRes.status, 200);
  const task = await createRes.json() as { taskId: string };

  const eventsBefore = f.store.events().length;
  const committedCreate = await f.request(`/web/api/requests/${createReqId}`, { headers: authHeaders });
  assert.equal(committedCreate.status, 200);
  const createBody = await committedCreate.json() as { committed: boolean; entry: { operation: string; event: { source: { sourceEventId: string }; profileId: string }; task: { taskId: string; title: string } } };
  assert.equal(createBody.committed, true);
  assert.equal(createBody.entry.operation, 'create');
  assert.equal(createBody.entry.event.profileId, 'panel-test');
  assert.equal(createBody.entry.event.source.sourceEventId, createReqId);
  assert.equal(createBody.entry.task.taskId, task.taskId);
  assert.equal(f.store.events().length, eventsBefore, 'request lookup must be strictly read-only');

  f.store.transition(task.taskId, 1, 'working', event(f.store, task.taskId));
  f.store.transition(task.taskId, 2, 'needs_input', event(f.store, task.taskId));
  const respondReqId = randomUUID();
  const respondRes = await f.request(`/web/api/tasks/${encodeURIComponent(task.taskId)}/respond`, {
    method: 'POST',
    headers: postHeaders,
    body: JSON.stringify({ requestId: respondReqId, revision: 3, inputRevision: 2, text: 'PRIVATE-LOOKUP-CANARY', channelId: 'Pessoal' }),
  });
  assert.equal(respondRes.status, 200);
  const committedRespond = await f.request(`/web/api/requests/${respondReqId}`, { headers: authHeaders });
  assert.equal(committedRespond.status, 200);
  const respondText = await committedRespond.text();
  assert.doesNotMatch(respondText, /PRIVATE-LOOKUP-CANARY/);
  const respondBody = JSON.parse(respondText) as { committed: boolean; entry: { operation: string; task: { revision: number; status: string } } };
  assert.equal(respondBody.committed, true);
  assert.equal(respondBody.entry.operation, 'respond');
  assert.equal(respondBody.entry.task.revision, 4);
  assert.equal(respondBody.entry.task.status, 'working');
}));

test('POST /web/api/requests/:requestId/cancel records the request as cancelled, so a late original POST is refused and creates nothing', async () => fixture(async f => {
  const session = await f.login();
  const post = f.poster(session);
  const requests = (path: string, headers: Record<string, string> = {}) => f.request(path, { method: 'POST', headers: { origin: f.base, 'content-type': 'application/json', ...headers }, body: '{}' });
  const lateId = randomUUID();
  const cancelPath = (id: string) => `/web/api/requests/${id}/cancel`;

  assert.equal((await requests(cancelPath(lateId), { cookie: session.cookie })).status, 403, 'cancel needs the CSRF token');
  assert.equal((await requests(cancelPath('not-a-uuid'), { cookie: session.cookie, 'x-assistant-csrf': session.csrf })).status, 400);
  const cancelled = await requests(cancelPath(lateId), { cookie: session.cookie, 'x-assistant-csrf': session.csrf });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { committed: false, entry: null, cancelled: true });
  assert.equal((await requests(cancelPath(lateId), { cookie: session.cookie, 'x-assistant-csrf': session.csrf })).status, 200, 'cancelling twice is harmless');

  const lookedUp = await f.request(`/web/api/requests/${lateId}`, { headers: { cookie: session.cookie } });
  assert.deepEqual(await lookedUp.json(), { committed: false, entry: null, cancelled: true }, 'a lookup after a lost cancel reply still sees the cancellation');

  const late = await post('/web/api/tasks', { requestId: lateId, title: 'Chegou tarde' });
  assert.equal(late.status, 409);
  assert.deepEqual(await late.json(), { error: 'Cancelled', cancelled: true });
  assert.deepEqual(f.store.list().tasks, [], 'the late POST must not create a task');
  assert.deepEqual(f.store.events(), []);

  const created = await post('/web/api/tasks', { title: 'Criada antes' });
  assert.equal(created.status, 200);
  const task = await created.json() as { taskId: string; revision: number };
  const lateTransition = randomUUID();
  assert.equal((await requests(cancelPath(lateTransition), { cookie: session.cookie, 'x-assistant-csrf': session.csrf })).status, 200);
  const refused = await post(`/web/api/tasks/${encodeURIComponent(task.taskId)}/transition`, { requestId: lateTransition, expectedRevision: task.revision, nextStatus: 'cancelled' });
  assert.equal(refused.status, 409);
  assert.equal(f.store.get(task.taskId)!.status, 'queued', 'a late transition with a cancelled request ID must not apply');

  const committedId = f.store.events()[0].event.source.sourceEventId;
  const committed = await requests(cancelPath(committedId), { cookie: session.cookie, 'x-assistant-csrf': session.csrf });
  assert.equal(committed.status, 200);
  const body = await committed.json() as { committed: boolean; entry: { task: { taskId: string } }; cancelled?: boolean };
  assert.equal(body.committed, true, 'a request that already committed cannot be cancelled');
  assert.equal(body.cancelled, undefined);
  assert.equal(body.entry.task.taskId, task.taskId);
}));

test('a cancelled request ID is refused as Cancelled even when the task moved on, for transitions and responses', async () => fixture(async f => {
  const session = await f.login();
  const post = f.poster(session);
  const cancel = (id: string) => f.request(`/web/api/requests/${id}/cancel`, { method: 'POST', headers: { cookie: session.cookie, origin: f.base, 'content-type': 'application/json', 'x-assistant-csrf': session.csrf }, body: '{}' });
  const task = await (await post('/web/api/tasks', { title: 'Avançou' })).json() as { taskId: string; revision: number };
  const staleTransition = randomUUID();
  const staleRespond = randomUUID();
  assert.equal((await cancel(staleTransition)).status, 200);
  assert.equal((await cancel(staleRespond)).status, 200);
  f.store.transition(task.taskId, 1, 'working', event(f.store, task.taskId));
  f.store.transition(task.taskId, 2, 'needs_input', event(f.store, task.taskId));
  const transition = await post(`/web/api/tasks/${encodeURIComponent(task.taskId)}/transition`, { requestId: staleTransition, expectedRevision: task.revision, nextStatus: 'cancelled' });
  assert.equal(transition.status, 409);
  assert.deepEqual(await transition.json(), { error: 'Cancelled', cancelled: true });
  const respond = await post(`/web/api/tasks/${encodeURIComponent(task.taskId)}/respond`, { requestId: staleRespond, revision: 1, inputRevision: 1, text: 'tarde', channelId: 'Pessoal' });
  assert.equal(respond.status, 409);
  assert.deepEqual(await respond.json(), { error: 'Cancelled', cancelled: true });
}));

test('a request lookup answers match, mismatch or unknown for the full mutation body and never returns its text', async () => fixture(async f => {
  const session = await f.login();
  const authHeaders = { cookie: session.cookie };
  const postHeaders = { cookie: session.cookie, origin: f.base, 'x-assistant-csrf': session.csrf, 'content-type': 'application/json' };
  const create = { channelId: 'Pessoal', title: 'Verificar envio' };
  const createId = randomUUID();
  const created = await f.request('/web/api/tasks', { method: 'POST', headers: postHeaders, body: JSON.stringify({ requestId: createId, ...create }) });
  const task = await created.json() as { taskId: string };
  f.store.transition(task.taskId, 1, 'working', event(f.store, task.taskId));
  f.store.transition(task.taskId, 2, 'needs_input', event(f.store, task.taskId));
  const reply = { channelId: 'Pessoal', revision: 3, inputRevision: 2, text: 'PRIVATE-HASH-CANARY' };
  const respondId = randomUUID();
  const responded = await f.request(`/web/api/tasks/${encodeURIComponent(task.taskId)}/respond`, { method: 'POST', headers: postHeaders, body: JSON.stringify({ requestId: respondId, ...reply }) });
  assert.equal(responded.status, 200);

  type Marker = { action: string; taskId?: string; payload: Record<string, unknown> };
  const lookup = async (id: string, marker: Marker | null) => {
    const hash = marker ? `?hash=${await mutationHash(marker)}` : '';
    const res = await f.request(`/web/api/requests/${id}${hash}`, { headers: authHeaders });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.doesNotMatch(text, /PRIVATE-HASH-CANARY/);
    return (JSON.parse(text) as { body?: string }).body;
  };
  const answer: Marker = { action: 'respond', taskId: task.taskId, payload: reply };
  assert.equal(await lookup(respondId, answer), 'match');
  assert.equal(await lookup(respondId, { ...answer, payload: { ...reply, text: 'another reply' } }), 'mismatch', 'same ID, task and channel, different text');
  assert.equal(await lookup(respondId, { ...answer, payload: { ...reply, channelId: 'Operação' } }), 'mismatch');
  assert.equal(await lookup(respondId, { ...answer, payload: { ...reply, inputRevision: 1 } }), 'mismatch');
  assert.equal(await lookup(respondId, { ...answer, taskId: 'other-task' }), 'mismatch');
  assert.equal(await lookup(respondId, { ...answer, action: 'transition' }), 'mismatch');
  assert.equal(await lookup(respondId, null), 'unknown', 'without a client hash the service cannot confirm');
  assert.equal(await lookup(createId, { action: 'create', payload: create }), 'match');
  assert.equal(await lookup(createId, { action: 'create', payload: { ...create, title: 'Outro título' } }), 'mismatch');
  assert.equal(await lookup(createId, { action: 'create', payload: { ...create, channelId: 'Operação' } }), 'mismatch');
  assert.equal((await f.request(`/web/api/requests/${respondId}?hash=not-a-hash`, { headers: authHeaders })).status, 400);

  const cancel = async (marker: Marker) => {
    const res = await f.request(`/web/api/requests/${respondId}/cancel`, { method: 'POST', headers: postHeaders, body: JSON.stringify({ bodyHash: await mutationHash(marker) }) });
    assert.equal(res.status, 200);
    return await res.json() as { committed: boolean; body?: string };
  };
  const wrong = await cancel({ ...answer, payload: { ...reply, text: 'another reply' } });
  assert.equal(wrong.committed, true, 'a committed request cannot be cancelled');
  assert.equal(wrong.body, 'mismatch');
  assert.equal((await cancel(answer)).body, 'match');
}));

function contrastRatio(hexA: string, hexB: string): number {
  const lum = (hex: string) => {
    const clean = hex.replace('#', '');
    const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean;
    const [r, g, b] = [0, 2, 4].map(offset => {
      const s = parseInt(full.slice(offset, offset + 2), 16) / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [l1, l2] = [lum(hexA), lum(hexB)].sort((a, b) => b - a);
  return (l1 + 0.05) / (l2 + 0.05);
}

test('assistant stylesheet separates --control-border from decorative --line with >= 3:1 contrast', async () => fixture(async f => {
  const res = await f.request('/app/app.css');
  assert.equal(res.status, 200);
  const css = await res.text();
  const [lightRoot, darkMedia, darkAttr] = css.split('\n');
  const token = (line: string, name: string) => {
    const match = line.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{3,6})`));
    assert.ok(match, `missing --${name}`);
    return match[1];
  };

  assert.equal(token(lightRoot, 'line'), '#d5d9d3');
  assert.equal(token(lightRoot, 'control-border'), '#727b75');
  for (const bg of ['paper', 'surface', 'wash']) {
    assert.ok(contrastRatio(token(lightRoot, 'control-border'), token(lightRoot, bg)) >= 3, `light contrast on --${bg}`);
  }
  for (const darkLine of [darkMedia, darkAttr]) {
    assert.equal(token(darkLine, 'line'), '#46554a');
    assert.equal(token(darkLine, 'control-border'), '#75887b');
    for (const bg of ['paper', 'surface', 'wash']) {
      assert.ok(contrastRatio(token(darkLine, 'control-border'), token(darkLine, bg)) >= 3, `dark contrast on --${bg}`);
    }
  }

  assert.match(css, /button, select, input, textarea \{[^}]*border: 1px solid var\(--control-border\)/);
  assert.match(css, /\.button-link \{[^}]*border: 1px solid var\(--control-border\)/);
  assert.match(css, /#preview-frame \{[^}]*border: 1px solid var\(--control-border\)/);
  assert.match(css, /\* \{ scrollbar-color: var\(--control-border\) var\(--paper\)/);
  assert.match(css, /\.masthead \{[^}]*border-bottom: 1px solid var\(--line\)/);
  assert.match(css, /\.inbox \{[^}]*border-inline: 1px solid var\(--line\)/);
  assert.match(css, /\.task \{[^}]*border-bottom: 1px solid var\(--line\)/);
  assert.match(css, /footer \{ border-top: 1px solid var\(--line\)/);
}));

test('assistant web markup uses labeled tasks section, sequential headings, and no prohibited aria-label on #task-list', async () => fixture(async f => {
  const htmlRes = await f.request('/');
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /<section id="tasks-section" aria-labelledby="tasks-heading"><h2 id="tasks-heading" class="sr-only">Tarefas<\/h2><div id="task-list"><\/div><button id="more" type="button" hidden>Carregar mais tarefas<\/button><\/section>/);
  assert.doesNotMatch(html, /<div id="task-list"[^>]*aria-label=/);

  const briefingRes = await f.request('/app/briefing.js');
  assert.equal(briefingRes.status, 200);
  const briefingJs = await briefingRes.text();
  assert.match(briefingJs, /node\('h2', 'Preparo para reuniões · próximas 24 horas'\)/);
  assert.doesNotMatch(briefingJs, /node\('h3', 'Preparo para reuniões · próximas 24 horas'\)/);

  const appRes = await f.request('/app/app.js');
  assert.equal(appRes.status, 200);
  const appJs = await appRes.text();
  assert.match(appJs, /panel\.hidden = panel\.dataset\.viewPanel !== activeView;/);
  assert.match(appJs, /activeView === 'voice' && view !== 'voice'\) cancelVoiceCapture\(\)/);
  assert.match(appJs, /activeView === 'setup'\) \{\s+void showSetup\(\);\s+startInspection\(request\);\s+\} else if/);
  assert.match(html, /<section id="view-tasks"[^>]*data-view-panel="tasks"/);
}));

test('GET /web/api/tasks supports q and status filters beyond 100 rows with cursor pagination and strict validation', async () => fixture(async f => {
  const session = await f.login();
  const headers = { cookie: session.cookie };
  for (let i = 0; i < 115; i++) {
    const id = `task-${String(i).padStart(3, '0')}`;
    const channelId = i === 112 ? 'Financeiro-Especial' : 'Pessoal';
    const title = i === 110 ? 'Fechar relatorio trimestral' : i === 111 ? 'Revisar relatorio mensal' : `Item comum ${i}`;
    const entry: Event = {
      version: 1, eventId: randomUUID(), correlationId: randomUUID(), profileId: 'panel-test', taskId: id,
      sessionId: 'seed', channelId, runId: 'seed',
      source: { actorId: 'seed', sourceKind: 'worker', sourceEventId: randomUUID() },
      observedAt: new Date().toISOString(), sequence: f.store.nextSequence(),
      evidence: { kind: 'observed', reference: 'seed://task' },
    };
    f.store.create({
      version: 1, profileId: 'panel-test', taskId: id, title,
      status: i >= 110 ? 'suggested' : 'queued',
      verification: 'not_verified', revision: 1, inputRevision: 1,
      sourceEventId: entry.source.sourceEventId,
    }, entry);
  }
  const byTitle = await (await f.request('/web/api/tasks?q=RELATORIO&limit=1', { headers })).json() as { tasks: { taskId: string }[]; nextCursor: string | null };
  assert.deepEqual(byTitle.tasks.map(t => t.taskId), ['task-110']);
  assert.equal(byTitle.nextCursor, 'task-110');
  const page2 = await (await f.request(`/web/api/tasks?q=relatorio&limit=1&cursor=${encodeURIComponent(byTitle.nextCursor!)}`, { headers })).json() as { tasks: { taskId: string }[]; nextCursor: string | null };
  assert.deepEqual(page2.tasks.map(t => t.taskId), ['task-111']);
  assert.equal(page2.nextCursor, null);

  const byId = await (await f.request('/web/api/tasks?q=task-114', { headers })).json() as { tasks: { taskId: string }[] };
  assert.deepEqual(byId.tasks.map(t => t.taskId), ['task-114']);

  const byChannel = await (await f.request('/web/api/tasks?q=financeiro-especial', { headers })).json() as { tasks: { taskId: string }[]; channels: Record<string, string> };
  assert.deepEqual(byChannel.tasks.map(t => t.taskId), ['task-112']);
  assert.equal(byChannel.channels['task-112'], 'Financeiro-Especial');

  const byStatus = await (await f.request('/web/api/tasks?status=suggested', { headers })).json() as { tasks: { taskId: string }[] };
  assert.deepEqual(byStatus.tasks.map(t => t.taskId), ['task-110', 'task-111', 'task-112', 'task-113', 'task-114']);

  const combined = await (await f.request('/web/api/tasks?status=suggested,queued&q=task-113', { headers })).json() as { tasks: { taskId: string }[] };
  assert.deepEqual(combined.tasks.map(t => t.taskId), ['task-113']);

  for (const invalid of ['/web/api/tasks?q=', '/web/api/tasks?q=%20%20', `/web/api/tasks?q=${'a'.repeat(201)}`, '/web/api/tasks?status=', '/web/api/tasks?status=bogus', '/web/api/tasks?status=queued,queued', '/web/api/tasks?unknown=1']) {
    assert.equal((await f.request(invalid, { headers })).status, 400, invalid);
  }
}));

test('POST /web/api/tasks/bulk-transition commits atomically, rolls back on conflict or invalid transition, and enforces CSRF', async () => fixture(async f => {
  const session = await f.login();
  const post = f.poster(session);
  const createSeed = (taskId: string, status: 'suggested' | 'queued') => {
    const entry = event(f.store, taskId);
    f.store.create({ version: 1, profileId: 'panel-test', taskId, title: `Tarefa ${taskId}`, status, verification: 'not_verified', revision: 1, inputRevision: 1, sourceEventId: entry.source.sourceEventId }, entry);
  };
  createSeed('done-1', 'queued');
  f.store.transition('done-1', 1, 'working', event(f.store, 'done-1'));
  f.store.transition('done-1', 2, 'succeeded', event(f.store, 'done-1'));
  createSeed('done-2', 'queued');
  f.store.transition('done-2', 1, 'working', event(f.store, 'done-2'));
  f.store.transition('done-2', 2, 'failed', event(f.store, 'done-2'));
  createSeed('sugg-1', 'suggested');
  createSeed('work-1', 'queued');
  f.store.transition('work-1', 1, 'working', event(f.store, 'work-1'));

  const noCsrf = await f.request('/web/api/tasks/bulk-transition', {
    method: 'POST',
    headers: { origin: f.base, cookie: session.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID(), channelId: 'Pessoal', items: [{ taskId: 'done-1', expectedRevision: 3, nextStatus: 'resolved' }] }),
  });
  assert.equal(noCsrf.status, 403);

  const disallowed = await post('/web/api/tasks/bulk-transition', {
    items: [
      { taskId: 'done-1', expectedRevision: 3, nextStatus: 'resolved' },
      { taskId: 'work-1', expectedRevision: 2, nextStatus: 'resolved' },
    ],
  });
  assert.equal(disallowed.status, 400);
  assert.equal(f.store.get('done-1')?.status, 'succeeded', 'disallowed item rolls back the entire batch');

  const conflict = await post('/web/api/tasks/bulk-transition', {
    items: [
      { taskId: 'done-1', expectedRevision: 3, nextStatus: 'resolved' },
      { taskId: 'done-2', expectedRevision: 2, nextStatus: 'resolved' },
    ],
  });
  assert.equal(conflict.status, 409);
  const conflictBody = await conflict.json() as { error: string; conflicts: { taskId: string; currentRevision: number }[]; tasks: { taskId: string; revision: number }[] };
  assert.equal(conflictBody.error, 'Conflict');
  assert.equal(conflictBody.conflicts.length, 1);
  assert.equal(conflictBody.conflicts[0].taskId, 'done-2');
  assert.equal(conflictBody.conflicts[0].currentRevision, 3);
  assert.equal(conflictBody.tasks[0].taskId, 'done-2');
  assert.equal(f.store.get('done-1')?.status, 'succeeded', 'conflict rolls back earlier valid items');

  const requestId = randomUUID();
  const payload = {
    requestId,
    channelId: 'Pessoal',
    items: [
      { taskId: 'done-1', expectedRevision: 3, nextStatus: 'resolved' },
      { taskId: 'done-2', expectedRevision: 3, nextStatus: 'resolved' },
      { taskId: 'sugg-1', expectedRevision: 1, nextStatus: 'cancelled' },
    ],
  };
  const ok = await f.request('/web/api/tasks/bulk-transition', {
    method: 'POST',
    headers: { origin: f.base, cookie: session.cookie, 'x-assistant-csrf': session.csrf, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(ok.status, 200);
  const okBody = await ok.json() as { tasks: { taskId: string; status: string; revision: number }[] };
  assert.deepEqual(okBody.tasks.map(t => [t.taskId, t.status, t.revision]), [
    ['done-1', 'resolved', 4],
    ['done-2', 'resolved', 4],
    ['sugg-1', 'cancelled', 2],
  ]);
  assert.equal(f.store.get('done-1')?.status, 'resolved');
  assert.equal(f.store.get('done-2')?.status, 'resolved');
  assert.equal(f.store.get('sugg-1')?.status, 'cancelled');

  const replay = await f.request('/web/api/tasks/bulk-transition', {
    method: 'POST',
    headers: { origin: f.base, cookie: session.cookie, 'x-assistant-csrf': session.csrf, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(replay.status, 409);

  const duplicateIds = await post('/web/api/tasks/bulk-transition', {
    items: [
      { taskId: 'sugg-1', expectedRevision: 2, nextStatus: 'resolved' },
      { taskId: 'sugg-1', expectedRevision: 2, nextStatus: 'resolved' },
    ],
  });
  assert.equal(duplicateIds.status, 400);

  const missing = await post('/web/api/tasks/bulk-transition', {
    items: [{ taskId: 'missing-task', expectedRevision: 1, nextStatus: 'resolved' }],
  });
  assert.equal(missing.status, 404);
}));

test('single and bulk reopen transitions increment revision monotonically, preserve metadata, and reject conflicts or disallowed jumps', async () => fixture(async f => {
  const session = await f.login();
  const post = f.poster(session);
  const seed = (taskId: string, status: 'suggested' | 'queued') => {
    const entry = event(f.store, taskId);
    f.store.create({ version: 1, profileId: 'panel-test', taskId, title: `Tarefa ${taskId}`, status, verification: 'not_verified', revision: 1, inputRevision: 1, sourceEventId: entry.source.sourceEventId }, entry);
    return entry.source.sourceEventId;
  };

  const srcSucceeded = seed('reopen-ok', 'queued');
  f.store.transition('reopen-ok', 1, 'working', event(f.store, 'reopen-ok'));
  f.store.transition('reopen-ok', 2, 'succeeded', event(f.store, 'reopen-ok'));
  f.store.transition('reopen-ok', 3, 'resolved', event(f.store, 'reopen-ok'));

  const srcFailed = seed('reopen-fail', 'queued');
  f.store.transition('reopen-fail', 1, 'working', event(f.store, 'reopen-fail'));
  f.store.transition('reopen-fail', 2, 'failed', event(f.store, 'reopen-fail'));
  f.store.transition('reopen-fail', 3, 'resolved', event(f.store, 'reopen-fail'));

  const srcSuggested = seed('reopen-sugg', 'suggested');
  f.store.transition('reopen-sugg', 1, 'cancelled', event(f.store, 'reopen-sugg'));

  const srcQueued = seed('reopen-queued', 'queued');
  f.store.transition('reopen-queued', 1, 'cancelled', event(f.store, 'reopen-queued'));

  for (const bad of ['working', 'needs_input', 'ready_for_review', 'queued'] as const) {
    const res = await post('/web/api/tasks/reopen-ok/transition', { expectedRevision: 4, nextStatus: bad });
    assert.equal(res.status, 400, `resolved -> ${bad}`);
  }
  for (const bad of ['working', 'needs_input', 'ready_for_review', 'succeeded', 'failed'] as const) {
    const res = await post('/web/api/tasks/reopen-sugg/transition', { expectedRevision: 2, nextStatus: bad });
    assert.equal(res.status, 400, `cancelled -> ${bad}`);
  }

  const eventsBefore = f.store.events(0, 100).length;
  const reopenedSingle = await post('/web/api/tasks/reopen-sugg/transition', { expectedRevision: 2, nextStatus: 'suggested' });
  assert.equal(reopenedSingle.status, 200);
  const singleTask = await reopenedSingle.json() as { status: string; revision: number; sourceEventId: string; verification: string };
  assert.equal(singleTask.status, 'suggested');
  assert.equal(singleTask.revision, 3);
  assert.equal(singleTask.sourceEventId, srcSuggested);
  assert.equal(singleTask.verification, 'not_verified');
  assert.equal(f.store.events(0, 100).length, eventsBefore + 1);

  const reopenedQueued = await post('/web/api/tasks/reopen-queued/transition', { expectedRevision: 2, nextStatus: 'queued' });
  assert.equal(reopenedQueued.status, 200);
  const queuedTask = await reopenedQueued.json() as { status: string; revision: number; sourceEventId: string };
  assert.equal(queuedTask.status, 'queued');
  assert.equal(queuedTask.revision, 3);
  assert.equal(queuedTask.sourceEventId, srcQueued);

  const staleSingle = await post('/web/api/tasks/reopen-sugg/transition', { expectedRevision: 2, nextStatus: 'suggested' });
  assert.equal(staleSingle.status, 409);
  const staleSingleBody = await staleSingle.json() as { task: { revision: number; status: string } };
  assert.equal(staleSingleBody.task.revision, 3);
  assert.equal(staleSingleBody.task.status, 'suggested');

  const eventsBeforeBulk = f.store.events(0, 100).length;
  const bulkReopen = await post('/web/api/tasks/bulk-transition', {
    items: [
      { taskId: 'reopen-ok', expectedRevision: 4, nextStatus: 'succeeded' },
      { taskId: 'reopen-fail', expectedRevision: 4, nextStatus: 'failed' },
    ],
  });
  assert.equal(bulkReopen.status, 200);
  const bulkBody = await bulkReopen.json() as { tasks: Array<{ taskId: string; status: string; revision: number; sourceEventId: string; verification: string }> };
  assert.deepEqual(bulkBody.tasks.map(t => [t.taskId, t.status, t.revision, t.sourceEventId, t.verification]), [
    ['reopen-ok', 'succeeded', 5, srcSucceeded, 'not_verified'],
    ['reopen-fail', 'failed', 5, srcFailed, 'not_verified'],
  ]);
  assert.equal(f.store.events(0, 100).length, eventsBeforeBulk + 2);

  const bulkStale = await post('/web/api/tasks/bulk-transition', {
    items: [
      { taskId: 'reopen-ok', expectedRevision: 4, nextStatus: 'suggested' },
      { taskId: 'reopen-fail', expectedRevision: 5, nextStatus: 'resolved' },
    ],
  });
  assert.equal(bulkStale.status, 409);
  assert.equal(f.store.get('reopen-ok')?.revision, 5);
  assert.equal(f.store.get('reopen-fail')?.status, 'failed');
}));
