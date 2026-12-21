import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { TaskStore } from '../src/store/db.ts';
import { createAssistantServer } from '../src/http/server.ts';
import type { Event } from '../src/contracts/events.ts';
import type { PromptSource } from '../src/channels/web.ts';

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
  const body = JSON.stringify({ requestId: randomUUID(), title: 'Once', channelId: 'Pessoal' });
  const post = () => f.request('/web/api/tasks', { method: 'POST', headers, body });
  assert.equal((await post()).status, 200); assert.equal((await post()).status, 409);
  assert.equal(f.store.list().tasks.length, 1);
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
