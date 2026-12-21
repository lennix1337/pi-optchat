import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../src/store/db.ts';
import { createAssistantServer } from '../src/http/server.ts';
import { RoutineService, TASK_KIND } from '../src/routines/service.ts';
import { createPrivateDirectory } from '../src/store/private-directory.ts';

const PROFILE = 'panel-routines-owner';
const TOKEN = 'disposable-routines-web-token';

async function withServer(
  options: { enabled?: boolean; executorChannels?: string[]; now?: () => number },
  fn: (ctx: {
    base: string;
    store: TaskStore;
    routines?: RoutineService;
    request: (path: string, init?: RequestInit) => Promise<Response>;
    login: () => Promise<{ cookie: string; csrf: string }>;
    post: (session: { cookie: string; csrf: string }, path: string, body: unknown) => Promise<Response>;
  }) => Promise<void>,
) {
  const dir = join(tmpdir(), `web-routines-${randomUUID()}`);
  createPrivateDirectory(dir);
  const tasksDatabase = join(dir, 'tasks.sqlite');
  const store = new TaskStore(tasksDatabase, PROFILE);
  const routines = options.enabled === false
    ? undefined
    : new RoutineService({ store, profileId: PROFILE, tasksDatabase, ...(options.now ? { now: options.now } : {}) });
  const server = createAssistantServer({
    store,
    token: TOKEN,
    profileId: PROFILE,
    web: true,
    ...(routines ? { routines } : {}),
    ...(options.executorChannels ? { executorChannels: options.executorChannels } : {}),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = (path: string, init: RequestInit = {}) => fetch(base + path, init);
  const login = async () => {
    const res = await request('/web/session', {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie')!.split(';')[0];
    const { csrf } = await res.json() as { csrf: string };
    return { cookie, csrf };
  };
  const post = (session: { cookie: string; csrf: string }, path: string, body: unknown) => request(path, {
    method: 'POST',
    headers: {
      origin: base,
      cookie: session.cookie,
      'x-assistant-csrf': session.csrf,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  try {
    await fn({ base, store, routines, request, login, post });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await routines?.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('GET /web/api/routines returns structured disabled state when routines are not configured', async () => withServer({ enabled: false }, async ctx => {
  const session = await ctx.login();
  const res = await ctx.request('/web/api/routines', { headers: { cookie: session.cookie } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { enabled: false, routines: [] });

  assert.equal((await ctx.request('/web/api/routines/r1/history', { headers: { cookie: session.cookie } })).status, 503);
  assert.equal((await ctx.post(session, '/web/api/routines', { id: 'r1', title: 'Teste', channelId: 'Pessoal', schedule: { kind: 'daily', at: '09:00', timeZone: 'UTC' } })).status, 503);
  assert.equal((await ctx.post(session, '/web/api/routines/r1/pause', {})).status, 503);
}));

test('web routines asset serves with strict CSP and routines API enforces session, CSRF, same-origin, and profile isolation', async () => withServer({ enabled: true, executorChannels: ['Pessoal'] }, async ctx => {
  const asset = await ctx.request('/app/routines.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-security-policy')!, /script-src 'self'/);
  assert.equal(asset.headers.get('cache-control'), 'no-store');

  ctx.routines!.routines.create({
    id: 'foreign-routine',
    profileId: 'other-profile',
    kind: TASK_KIND,
    input: { title: 'Outro perfil', channelId: 'Pessoal' },
    schedule: { kind: 'daily', at: '08:00', timeZone: 'UTC' },
  });
  ctx.routines!.routines.create({
    id: 'own-routine',
    profileId: PROFILE,
    kind: TASK_KIND,
    input: { title: 'Meu perfil', channelId: 'Pessoal' },
    schedule: { kind: 'daily', at: '09:00', timeZone: 'UTC' },
  });

  assert.equal((await ctx.request('/web/api/routines')).status, 401);
  assert.equal((await ctx.request('/web/api/routines', { headers: { authorization: `Bearer ${TOKEN}` } })).status, 401);

  const session = await ctx.login();
  const baseHeaders = { 'content-type': 'application/json', origin: ctx.base, cookie: session.cookie };
  for (const extra of [
    {},
    { 'x-assistant-csrf': 'wrong' },
    { 'x-assistant-csrf': session.csrf, origin: 'https://foreign.test' },
    { 'x-assistant-csrf': session.csrf, 'sec-fetch-site': 'cross-site' },
  ]) {
    const res = await ctx.request('/web/api/routines/own-routine/pause', {
      method: 'POST',
      headers: { ...baseHeaders, ...extra },
      body: '{}',
    });
    assert.equal(res.status, 403);
  }

  const listRes = await ctx.request('/web/api/routines', { headers: { cookie: session.cookie } });
  assert.equal(listRes.status, 200);
  const listed = await listRes.json() as { enabled: boolean; routines: Array<{ id: string; executorChannel: boolean; latestRun: unknown }> };
  assert.equal(listed.enabled, true);
  assert.deepEqual(listed.routines.map(item => item.id), ['own-routine']);
  assert.equal(listed.routines[0].executorChannel, true);
  assert.equal(listed.routines[0].latestRun, null);

  assert.equal((await ctx.request('/web/api/routines/foreign-routine/history', { headers: { cookie: session.cookie } })).status, 404);
  assert.equal((await ctx.post(session, '/web/api/routines/foreign-routine/pause', {})).status, 404);
  assert.equal((await ctx.post(session, '/web/api/routines/foreign-routine/resume', {})).status, 404);
  assert.equal((await ctx.post(session, '/web/api/routines/foreign-routine/run', { requestId: randomUUID() })).status, 404);
  assert.equal((await ctx.post(session, '/web/api/routines/foreign-routine/delete', {})).status, 404);
  assert.equal(ctx.routines!.routines.get('foreign-routine').state, 'paused');
}));

test('full routine web lifecycle: create (all schedule kinds), resume with web-operator, pause, idempotent manual run, history, and delete preserving runs', async () => {
  const clock = { now: Date.UTC(2026, 9, 29, 12, 0, 0) };
  await withServer({ enabled: true, executorChannels: ['Pessoal'], now: () => clock.now }, async ctx => {
    const session = await ctx.login();

    const schedules = [
      { id: 'daily-r', title: 'Resumo diário', channelId: 'Pessoal', schedule: { kind: 'daily', at: '09:00', timeZone: 'America/Sao_Paulo' }, missed: 'once' },
      { id: 'weekly-r', title: 'Revisão semanal', channelId: 'Trabalho', schedule: { kind: 'weekly', days: [1, 3, 5], at: '10:30', timeZone: 'UTC' } },
      { id: 'interval-r', title: 'Checar fila', channelId: 'Ops', schedule: { kind: 'interval', minutes: 30, anchor: clock.now }, missed: 'skip' },
      { id: 'event-r', title: 'Webhook GitHub', channelId: 'Dev', schedule: { kind: 'event', source: 'github' } },
    ];
    for (const spec of schedules) {
      const res = await ctx.post(session, '/web/api/routines', spec);
      assert.equal(res.status, 200, spec.id);
      const body = await res.json() as { routine: { id: string; state: string; pausedReason: string; nextRunAt: number | null; executorChannel: boolean } };
      assert.equal(body.routine.id, spec.id);
      assert.equal(body.routine.state, 'paused');
      assert.equal(body.routine.pausedReason, 'not_activated');
      assert.equal(body.routine.nextRunAt, null);
      assert.equal(body.routine.executorChannel, spec.channelId === 'Pessoal');
    }

    assert.equal((await ctx.post(session, '/web/api/routines', schedules[0])).status, 409);
    assert.equal((await ctx.post(session, '/web/api/routines', { id: 'bad-sched', title: 'X', channelId: 'Pessoal', schedule: { kind: 'hourly' } })).status, 400);
    assert.equal((await ctx.post(session, '/web/api/routines', { id: 'bad-title', title: 'linha1\nlinha2', channelId: 'Pessoal', schedule: { kind: 'daily', at: '09:00', timeZone: 'UTC' } })).status, 400);

    const resumedRes = await ctx.post(session, '/web/api/routines/daily-r/resume', {});
    assert.equal(resumedRes.status, 200);
    const resumed = (await resumedRes.json() as { routine: { state: string; activatedBy: string; nextRunAt: number | null; pausedReason: string | null } }).routine;
    assert.equal(resumed.state, 'active');
    assert.equal(resumed.activatedBy, 'web-operator');
    assert.equal(resumed.pausedReason, null);
    assert.equal(typeof resumed.nextRunAt, 'number');

    const pausedRes = await ctx.post(session, '/web/api/routines/daily-r/pause', {});
    assert.equal(pausedRes.status, 200);
    const paused = (await pausedRes.json() as { routine: { state: string; pausedReason: string | null; nextRunAt: number | null } }).routine;
    assert.equal(paused.state, 'paused');
    assert.equal(paused.pausedReason, 'operator');
    assert.equal(paused.nextRunAt, null);

    assert.equal((await ctx.post(session, '/web/api/routines/daily-r/run', { requestId: 'not-a-uuid' })).status, 400);

    const reqId = randomUUID();
    const firstRunRes = await ctx.post(session, '/web/api/routines/daily-r/run', { requestId: reqId });
    assert.equal(firstRunRes.status, 200);
    const firstRun = await firstRunRes.json() as { slot: string; jobId: string; enqueued: boolean; duplicate: boolean; routine: { latestRun: { slot: string; status: string } | null } };
    assert.equal(firstRun.slot, `manual:${reqId}`);
    assert.equal(firstRun.duplicate, false);
    assert.equal(firstRun.enqueued, true);
    assert.equal(firstRun.routine.latestRun?.slot, `manual:${reqId}`);
    assert.equal(firstRun.routine.latestRun?.status, 'done');

    const replayRunRes = await ctx.post(session, '/web/api/routines/daily-r/run', { requestId: reqId });
    assert.equal(replayRunRes.status, 200);
    const replayRun = await replayRunRes.json() as { slot: string; enqueued: boolean; duplicate: boolean };
    assert.equal(replayRun.slot, `manual:${reqId}`);
    assert.equal(replayRun.duplicate, true);
    assert.equal(replayRun.enqueued, false);

    const tasks = ctx.store.list().tasks;
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].title, 'Resumo diário');
    assert.equal(tasks[0].status, 'queued');
    const origin = ctx.store.creation(tasks[0].taskId)!.event;
    assert.equal(origin.channelId, 'Pessoal');
    assert.equal(ctx.routines!.created(origin), true);

    const historyRes = await ctx.request('/web/api/routines/daily-r/history?limit=50', { headers: { cookie: session.cookie } });
    assert.equal(historyRes.status, 200);
    const history = await historyRes.json() as { routineId: string; runs: Array<{ slot: string; status: string; missed: number }> };
    assert.equal(history.routineId, 'daily-r');
    assert.equal(history.runs.length, 1);
    assert.equal(history.runs[0].slot, `manual:${reqId}`);
    assert.equal(history.runs[0].status, 'done');
    assert.equal(history.runs[0].missed, 0);

    const deleteRes = await ctx.post(session, '/web/api/routines/daily-r/delete', {});
    assert.equal(deleteRes.status, 200);
    const afterDelete = await (await ctx.request('/web/api/routines', { headers: { cookie: session.cookie } })).json() as { routines: Array<{ id: string }> };
    assert.equal(afterDelete.routines.some(item => item.id === 'daily-r'), false);
    assert.equal(ctx.routines!.routines.history('daily-r').length, 1);
  });
});
