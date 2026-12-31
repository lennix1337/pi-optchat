import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRoutineAdmin, TASK_KIND } from '../src/routines/service.ts';
import { FakeSlack, noService, startService, until } from './service-host.ts';

const PROFILE = 'routine-http-owner';

test('/v1/routines endpoints enforce auth, Origin rejection, profile ownership, and idempotent manual runs', { skip: noService, timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'routine-http-'));
  const database = join(dir, 'tasks.sqlite');
  const service = await startService({ database, profileId: PROFILE, config: { routines: true } });
  const admin = openRoutineAdmin(database);
  const auth = { authorization: `Bearer ${service.token}` };
  const jsonHeaders = { ...auth, 'content-type': 'application/json' };
  try {
    const anchor = Date.UTC(2026, 10, 1, 12, 0);
    admin.routines.create({ id: 'daily-check', profileId: PROFILE, kind: TASK_KIND, input: { title: 'Check', channelId: 'Pessoal' }, schedule: { kind: 'interval', minutes: 60, anchor } });
    admin.routines.create({ id: 'other-check', profileId: 'foreign-profile', kind: TASK_KIND, input: { title: 'Other', channelId: 'Pessoal' }, schedule: { kind: 'interval', minutes: 60, anchor } });

    const unauth = await fetch(`${service.endpoint}/v1/routines`);
    assert.equal(unauth.status, 401);
    const badToken = await fetch(`${service.endpoint}/v1/routines`, { headers: { authorization: 'Bearer wrong' } });
    assert.equal(badToken.status, 401);
    const origin = await fetch(`${service.endpoint}/v1/routines`, { headers: { ...auth, origin: 'https://evil.example' } });
    assert.equal(origin.status, 403);

    const listRes = await fetch(`${service.endpoint}/v1/routines`, { headers: auth });
    assert.equal(listRes.status, 200);
    const listed = await listRes.json() as { routines: { id: string; state: string; nextRunAt: number | null; lastRun: unknown }[] };
    assert.deepEqual(listed.routines.map(r => r.id), ['daily-check']);
    assert.equal(listed.routines[0]!.state, 'paused');

    const resumeRes = await fetch(`${service.endpoint}/v1/routines/daily-check/resume`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ activatedBy: 'operator' }) });
    assert.equal(resumeRes.status, 200);
    const resumed = await resumeRes.json() as { routine: { state: string; nextRunAt: number | null } };
    assert.equal(resumed.routine.state, 'active');
    assert.ok(typeof resumed.routine.nextRunAt === 'number' && resumed.routine.nextRunAt > 0);
    const scheduledNext = resumed.routine.nextRunAt;

    const runRes = await fetch(`${service.endpoint}/v1/routines/daily-check/run`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ key: 'btn-1' }) });
    assert.equal(runRes.status, 200);
    const runData = await runRes.json() as { status: string; slot: string; jobId: string | null };
    assert.equal(runData.status, 'claimed');
    assert.equal(runData.slot, 'manual:btn-1');
    assert.equal(runData.jobId, 'routine:daily-check:manual:btn-1');

    const dupRes = await fetch(`${service.endpoint}/v1/routines/daily-check/run`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ key: 'btn-1' }) });
    assert.equal(dupRes.status, 200);
    assert.equal((await dupRes.json() as { status: string }).status, 'duplicate');

    const overlapRes = await fetch(`${service.endpoint}/v1/routines/daily-check/run`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ key: 'btn-2' }) });
    assert.equal(overlapRes.status, 200);
    assert.equal((await overlapRes.json() as { status: string }).status, 'skipped_overlap');

    assert.equal(admin.routines.get('daily-check').nextRunAt, scheduledNext, 'manual run leaves nextRunAt unchanged');

    const histRes = await fetch(`${service.endpoint}/v1/routines/daily-check/history?limit=10`, { headers: auth });
    assert.equal(histRes.status, 200);
    const hist = await histRes.json() as { routineId: string; runs: { slot: string; status: string }[] };
    assert.equal(hist.routineId, 'daily-check');
    assert.deepEqual(hist.runs.map(r => [r.slot, r.status]), [['manual:btn-2', 'skipped_overlap'], ['manual:btn-1', 'claimed']]);

    const pauseRes = await fetch(`${service.endpoint}/v1/routines/daily-check/pause`, { method: 'POST', headers: jsonHeaders, body: '{}' });
    assert.equal(pauseRes.status, 200);
    const paused = await pauseRes.json() as { routine: { state: string; nextRunAt: number | null } };
    assert.equal(paused.routine.state, 'paused');
    assert.equal(paused.routine.nextRunAt, null);

    for (const [method, path] of [
      ['GET', '/v1/routines/unknown/history'],
      ['GET', '/v1/routines/other-check/history'],
      ['POST', '/v1/routines/unknown/pause'],
      ['POST', '/v1/routines/other-check/pause'],
      ['POST', '/v1/routines/unknown/resume'],
      ['POST', '/v1/routines/other-check/resume'],
      ['POST', '/v1/routines/unknown/run'],
      ['POST', '/v1/routines/other-check/run'],
    ] as const) {
      const res = await fetch(`${service.endpoint}${path}`, { method, headers: method === 'POST' ? jsonHeaders : auth, ...(method === 'POST' ? { body: '{}' } : {}) });
      assert.equal(res.status, 404, `${method} ${path} must return 404`);
    }
  } finally {
    admin.close();
    await service.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Slack App Home renders routines and routes Pause, Resume, and Run-now taps to home commands', { skip: noService, timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'routine-home-tap-'));
  const slack = new FakeSlack(dir);
  await slack.open();
  const service = await startService({
    database: join(dir, 'tasks.sqlite'),
    profileId: PROFILE,
    config: {
      routines: true,
      slack: { appToken: 'xapp-1-disposable', team: 'T0TEST', appId: 'A0TEST', operators: ['U0OWNER'], botToken: 'xoxb-disposable' },
    },
    env: { ...slack.env, HOME: dir, OPTCHAT_HOME: join(dir, 'home'), OPTCHAT_DOT_PATH: '/nonexistent' },
  });
  const auth = { authorization: `Bearer ${service.token}`, 'content-type': 'application/json' };
  try {
    const homeRes = await fetch(`${service.endpoint}/v1/slack/home`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        down: [], items: [], jarvis: '🟢 *Livre*.', status: '⚪ Cota sem leitura', details: [], working: false,
        routines: [
          { id: 'daily-brief', state: 'active', text: '🟢 *daily-brief* · ativa' },
          { id: 'weekly-audit', state: 'paused', text: '⏸️ *weekly-audit* · pausada' },
        ],
      }),
    });
    assert.equal(homeRes.status, 200);
    const publish = slack.calls.find(c => c.call === 'views.publish')!;
    const blocks = (publish.sent as { view: { blocks: { type: string; elements?: { action_id: string; value: string }[] }[] } }).view.blocks;
    const actionIds = blocks.flatMap(b => b.elements?.map(e => `${e.action_id}=${e.value}`) ?? []);
    assert.ok(actionIds.includes('optchat_home_routine_pause_0=daily-brief'));
    assert.ok(actionIds.includes('optchat_home_routine_run_0=daily-brief'));
    assert.ok(actionIds.includes('optchat_home_routine_resume_1=weekly-audit'));
    assert.ok(actionIds.includes('optchat_home_routine_run_1=weekly-audit'));

    for (const [actionId, value, ts] of [
      ['optchat_home_routine_pause_0', 'daily-brief', '1700000001.000100'],
      ['optchat_home_routine_resume_1', 'weekly-audit', '1700000002.000100'],
      ['optchat_home_routine_run_0', 'daily-brief', '1700000003.000100'],
    ]) {
      await slack.event('interactive', {
        type: 'block_actions',
        team: { id: 'T0TEST' },
        api_app_id: 'A0TEST',
        user: { id: 'U0OWNER' },
        view: { type: 'home' },
        actions: [{ action_id: actionId, value, action_ts: ts }],
      });
    }

    let texts: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const inbox = await fetch(`${service.endpoint}/v1/slack/inbox?after=0&limit=20`, { headers: { authorization: `Bearer ${service.token}` } });
      const data = await inbox.json() as { messages: { channel: string; text: string }[] };
      texts = data.messages.filter(m => m.channel === 'home').map(m => m.text);
      if (texts.length >= 3) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(texts, [
      'rotinas pausar daily-brief',
      'rotinas retomar weekly-audit',
      'rotinas rodar daily-brief',
    ]);
  } finally {
    await service.kill();
    await slack.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
