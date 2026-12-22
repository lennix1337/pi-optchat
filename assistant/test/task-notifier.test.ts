import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TaskStore } from '../src/store/db.ts';
import { createNotificationCenter, type DeliveredNotification } from '../src/notifications/center.ts';
import { TaskNotifier, windowsToast } from '../src/notifications/task-notifier.ts';
import { queuedTask, storeEvent } from './task-fixtures.ts';
import { withDir } from './runtime-support.ts';

const PROFILE = 'p';
const operator = {};
let ids = 0;
function event(store: TaskStore, taskId: string, channelId = 'channel') {
  const n = ++ids;
  return { ...storeEvent(PROFILE, taskId, store.nextSequence(), { eventId: `e${n}`, sourceEventId: `s${n}`, correlationId: `c${n}`, actorId: 'a', sourceKind: 'external', reference: `r${n}` }), channelId };
}
function suggest(store: TaskStore, taskId: string, title: string) {
  const ev = event(store, taskId);
  return store.create({ ...queuedTask(PROFILE, taskId, title, ev.source.sourceEventId), status: 'suggested' }, ev);
}
function open(dir: string) {
  const store = new TaskStore(join(dir, 'tasks.sqlite'), PROFILE);
  const center = createNotificationCenter({ databasePath: join(dir, 'notifications.sqlite'), operatorAuthority: operator });
  center.setConsent('local', true, operator);
  const sent: DeliveredNotification[] = [];
  const notifier = new TaskNotifier({ store, center, channel: 'local', transport: note => { sent.push(note); } });
  return { store, center, sent, notifier, close() { center.close(); store.close(); } };
}

test('a new suggested task and a task needing input each push one fixed-text notice; titles never leave', () => withDir('notifier-', async dir => {
  const h = open(dir);
  try {
    await h.notifier.poll();
    suggest(h.store, 'slack-1', 'Segredo: senha do banco 1234');
    await h.notifier.poll();
    assert.deepEqual(h.sent, [{ id: 'slack-1:r1', text: 'A new task was suggested to the assistant.', ref: 'slack-1' }]);
    h.store.transition('slack-1', 1, 'queued', event(h.store, 'slack-1'));
    h.store.transition('slack-1', 2, 'working', event(h.store, 'slack-1'));
    h.store.transition('slack-1', 3, 'needs_input', event(h.store, 'slack-1'));
    await h.notifier.poll();
    await h.notifier.poll();
    assert.deepEqual(h.sent.map(n => n.id), ['slack-1:r1', 'slack-1:r4'], 'queued/working are silent; a repeated poll pushes nothing');
    assert.equal(h.sent[1].text, 'An assistant task needs your input.');
    assert.ok(h.sent.every(n => !n.text.includes('1234')));
  } finally { h.close(); }
}));



test('only the end of an OptChat turn toasts; shells, subagents, wakes and Slack runs mirrored as tasks stay silent', () => withDir('notifier-quiet-', async dir => {
  const h = open(dir);
  try {
    await h.notifier.poll();
    const run = (taskId: string, channel: string, last: 'succeeded' | 'ready_for_review' | 'failed' | 'needs_input') => {
      const first = event(h.store, taskId, channel);
      h.store.create(queuedTask(PROFILE, taskId, taskId, first.source.sourceEventId), first);
      h.store.transition(taskId, 1, 'working', event(h.store, taskId, channel));
      h.store.transition(taskId, 2, last, event(h.store, taskId, channel));
    };
    run('shell-ok', 'Shell · harness', 'succeeded');
    run('shell-bad', 'Shell', 'failed');
    run('sub', 'Subagente · harness', 'ready_for_review');
    run('wake', 'Wake', 'ready_for_review');
    run('slack', 'Slack #harness', 'ready_for_review');
    run('turn', 'OptChat · harness', 'ready_for_review');
    run('turn-ask', 'OptChat', 'needs_input');
    run('turn-bad', 'OptChat', 'failed');
    await h.notifier.poll();
    assert.deepEqual(h.sent.map(n => n.ref).sort(), ['turn', 'turn-ask', 'turn-bad']);
  } finally { h.close(); }
}));

test('history before the first start is not pushed, and a restart does not push again', () => withDir('notifier-restart-', async dir => {
  let h = open(dir);
  try { suggest(h.store, 'old', 'old'); await h.notifier.poll(); assert.deepEqual<DeliveredNotification[]>(h.sent, [], 'first start begins at the end of history'); suggest(h.store, 'new', 'new'); await h.notifier.poll(); }
  finally { h.close(); }
  assert.deepEqual(h.sent.map(n => n.ref), ['new']);
  h = open(dir);
  try { await h.notifier.poll(); assert.deepEqual(h.sent, [], 'restart resumes after the stored cursor'); }
  finally { h.close(); }
}));

test('a notice recorded before a crash is not duplicated when its event is replayed', () => withDir('notifier-crash-', async dir => {
  let h = open(dir);
  try { await h.notifier.poll(); suggest(h.store, 't', 't'); await h.notifier.poll(); h.center.setCursor('tasks:local', 0); }
  finally { h.close(); }
  h = open(dir);
  try { await h.notifier.poll(); assert.deepEqual(h.sent, [], 'same id is a no-op and an accepted notice is not pushed twice'); }
  finally { h.close(); }
}));

test('the Windows toast asks the environment port for the toast action with only the fixed text, and a failed toast rejects', async () => {
  const requests: unknown[] = [];
  const env = (code: number) => ({ run: async (request: unknown) => { requests.push(request); return { code, stdout: '', stderr: '', uncertain: false }; }, open: () => { throw new Error('unused'); } });
  await windowsToast(env(0))({ id: 'x:r1', text: 'An assistant task finished.', ref: 'x' });
  assert.deepEqual(requests, [{ action: 'toast', text: 'An assistant task finished.' }]);
  await assert.rejects(windowsToast(env(1))({ id: 'x:r1', text: 't', ref: 'x' }), /toast_failed/);
});

test('idle polls do not write notification_settings or grow WAL, while external notices and new events still deliver', () => withDir('notifier-idle-', async dir => {
  let now = 1_000;
  const dbPath = join(dir, 'notifications.sqlite');
  const store = new TaskStore(join(dir, 'tasks.sqlite'), PROFILE);
  const center = createNotificationCenter({ databasePath: dbPath, operatorAuthority: operator, now: () => now });
  center.setConsent('local', true, operator);
  const sent: DeliveredNotification[] = [];
  const notifier = new TaskNotifier({ store, center, channel: 'local', transport: note => { sent.push(note); } });
  const raw = new DatabaseSync(dbPath);
  try {
    await notifier.poll();
    const initial = raw.prepare("SELECT value, changed FROM notification_settings WHERE name = 'cursor:tasks:local'").get() as { value: string; changed: number } | undefined;
    assert.deepEqual(initial && { ...initial }, { value: '0', changed: 1_000 });
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const walPath = `${dbPath}-wal`;
    const walBefore = statSync(walPath, { throwIfNoEntry: false })?.size ?? 0;
    for (let i = 0; i < 10; i++) {
      now += 2_000;
      await notifier.poll();
    }
    const afterIdle = raw.prepare("SELECT value, changed FROM notification_settings WHERE name = 'cursor:tasks:local'").get() as { value: string; changed: number } | undefined;
    assert.deepEqual(afterIdle && { ...afterIdle }, { value: '0', changed: 1_000 }, 'idle polls must not update notification_settings');
    const walAfter = statSync(walPath, { throwIfNoEntry: false })?.size ?? 0;
    assert.equal(walAfter - walBefore, 0, 'idle polls must not grow the WAL');

    now += 2_000;
    center.notify({ id: 'briefing-1', channel: 'local', category: 'briefing_ready', ref: 'briefing-1' });
    await notifier.poll();
    assert.deepEqual(sent.map(n => n.id), ['briefing-1']);
    const afterExternal = raw.prepare("SELECT value, changed FROM notification_settings WHERE name = 'cursor:tasks:local'").get() as { value: string; changed: number } | undefined;
    assert.deepEqual(afterExternal && { ...afterExternal }, { value: '0', changed: 1_000 }, 'delivering external notices with no task events must not rewrite the task cursor');

    now += 2_000;
    suggest(store, 'task-after-idle', 'After idle');
    await notifier.poll();
    assert.deepEqual(sent.map(n => n.id), ['briefing-1', 'task-after-idle:r1']);
    const afterEvent = raw.prepare("SELECT value, changed FROM notification_settings WHERE name = 'cursor:tasks:local'").get() as { value: string; changed: number } | undefined;
    assert.equal(afterEvent?.value, '1');
    assert.equal(afterEvent?.changed, now);
  } finally { raw.close(); center.close(); store.close(); }
}));
