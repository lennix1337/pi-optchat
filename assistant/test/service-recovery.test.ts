import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TaskStore } from '../src/store/db.ts';
import { FakeSlack, noService, pause, startService, until, type Service } from './service-host.ts';

const profileId = 'recovery';
const config = { slack: { appToken: 'xapp-1-disposable', team: 'T0TEST', appId: 'A0TEST', operators: ['U0OWNER'], botToken: 'xoxb-disposable' } };
const message = (id: string, text: string, more = {}) => ({ type: 'event_callback', team_id: 'T0TEST', api_app_id: 'A0TEST', event_id: id, event: { type: 'message', channel: 'D0OWNER', user: 'U0OWNER', ts: '1793000000.000100', text, ...more } });
const approval = { type: 'block_actions', team: { id: 'T0TEST' }, api_app_id: 'A0TEST', user: { id: 'U0OWNER' }, channel: { id: 'D0OWNER' }, container: { channel_id: 'D0OWNER', message_ts: '1793000000.000200' }, message: { text: 'Posso?' }, actions: [{ action_id: 'optchat_approve', value: 'optchat_approve', action_ts: '1793000001.000100' }] };

async function rig(run: (parts: { slack: FakeSlack; start: () => Promise<Service>; read: (service: Service, path?: string, body?: unknown) => Promise<any>; outbox: () => unknown[]; database: string }) => Promise<void>, name?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-recovery-')), slack = new FakeSlack(dir, name), database = join(dir, 'tasks.sqlite'), services: Service[] = [];
  await slack.open();
  try {
    await run({ slack, database,
      start: async () => { const service = await startService({ database, profileId, config, env: { ...slack.env, OPTCHAT_HOME: join(dir, 'home'), HOME: dir } }); services.push(service); return service; },
      read: async (service, path = '/v1/slack/inbox', body) => (await fetch(service.endpoint + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${service.token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json(),
      outbox: () => { const db = new DatabaseSync(join(dir, 'slack-relay.sqlite'), { readOnly: true }); try { return db.prepare('SELECT kind, state, reason, attempts FROM outbox ORDER BY rowid').all().map(row => ({ ...row })); } finally { db.close(); } } });
  } finally { for (const service of services) await service.kill(); await slack.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('a crash inside a call to Slack leaves the effect uncertain and never repeats it', { skip: noService, timeout: 60_000 }, () => rig(async ({ slack, start, read, outbox }) => {
  let service = await start();
  slack.answer = call => call.call === 'chat.update' || call.call === 'chat.postMessage' ? new Promise(() => {}) : { ok: true };
  void read(service, '/v1/slack/send', { text: 'once', threadTs: null }).catch(() => {});
  assert.equal(await slack.event('interactive', approval), true);
  await until(() => slack.calls.length === 2, 'both calls');
  await service.kill();
  slack.answer = () => ({ ok: true });
  service = await start();
  await slack.linked(); await pause(400);
  assert.equal(slack.calls.length, 2, 'nothing is sent again');
  assert.deepEqual(outbox().sort((a: any, b: any) => a.kind < b.kind ? -1 : 1), [{ kind: 'retire', state: 'uncertain', reason: 'interrupted', attempts: 1 }, { kind: 'send', state: 'uncertain', reason: 'interrupted', attempts: 1 }]);
  assert.deepEqual((await read(service)).messages.map((m: any) => m.text), ['aprovar'], 'the tap itself was kept');
}));

test('an event Slack delivers again after a lost link or a restart is acknowledged and kept once', { skip: noService, timeout: 60_000 }, () => rig(async ({ slack, start, read }) => {
  let service = await start();
  assert.equal(await slack.event('events_api', message('E1', 'first')), true);
  const links = slack.links;
  slack.unlink();
  await until(() => slack.links > links, 'a new link');
  assert.equal(await slack.event('events_api', message('E1', 'first')), true);
  assert.deepEqual(await service.stop(), [0, null]);
  service = await start();
  assert.equal(await slack.event('events_api', message('E1', 'first')), true);
  assert.equal(await slack.event('events_api', message('E2', 'second')), true);
  assert.deepEqual((await read(service)).messages.map((m: any) => m.text), ['first', 'second']);
}));

test('a server that cannot prove it is Slack gets no token', { skip: noService, timeout: 60_000 }, () => rig(async ({ slack, start }) => {
  const service = await start();
  await until(() => service.output().includes('connection failed: network'), 'the refusal');
  assert.deepEqual([slack.links, slack.calls.length], [0, 0]);
}, 'DNS:example.com'));

test('the databases stay the ones the TypeScript task store reads and writes', { skip: noService, timeout: 60_000 }, () => rig(async ({ slack, start, read, database }) => {
  const service = await start();
  await slack.event('events_api', message('E3', 'vira tarefa', { channel: 'C0OTHER' }));
  const store = new TaskStore(database, profileId);
  try {
    const [task] = store.list().tasks;
    assert.deepEqual([task!.title, task!.status], ['vira tarefa', 'suggested']);
    const [{ event }] = store.events() as [ReturnType<TaskStore['events']>[number]];
    store.transition(task!.taskId, 1, 'queued', { ...event, eventId: 'by-node', sequence: 2, source: { ...event.source, sourceEventId: 'by-node' } });
    assert.equal((await read(service, `/v1/tasks/${task!.taskId}`)).status, 'queued', 'both see each other while the service runs');
  } finally { store.close(); }
}));

test('a reader that outlasts the wait costs one event, not every later one', { skip: noService, timeout: 60_000 }, () => rig(async ({ slack, start, read, database }) => {
  const service = await start();
  const reader = new DatabaseSync(database.replace(/tasks\.sqlite$/, 'slack-relay.sqlite'), { readOnly: true });
  try {
    reader.exec('BEGIN'); reader.prepare('SELECT count(*) FROM outbox').get();
    assert.equal(await slack.event('events_api', message('E1', 'during')), null, 'left for Slack to send again');
    await pause(2500);
    reader.exec('COMMIT');
    assert.equal(await slack.event('events_api', message('E2', 'after')), true);
  } finally { reader.close(); }
  assert.deepEqual((await read(service)).messages.map((m: any) => m.text), ['after']);
}));

test('a secret that opens with a letter of several bytes is masked and the service stays up', { skip: noService, timeout: 60_000 }, () => rig(async ({ slack, start, read }) => {
  const service = await start();
  assert.deepEqual(await read(service, '/v1/slack/update', { channel: 'D0OWNER', ts: '1793000000.000100', text: 'DB_PASSWORD=••••••••\nAPI_TOKEN=“çabcdef”' }), { ok: true });
  assert.equal((slack.calls.at(-1)!.sent as { text: string }).text, 'DB_PASSWORD=[segredo:env]\nAPI_TOKEN=[segredo:env]');
  assert.deepEqual((await read(service)).messages, []);
}));
