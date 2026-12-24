import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../src/store/db.ts';
import { createBackup, restoreBackup } from '../src/ops/backup.ts';
import { createPrivateDirectory } from '../src/store/private-directory.ts';
import { ExecutorDesk } from '../src/ops/executor-desk.ts';
import { serviceClient } from './executor-support.ts';
import { freePort, launchService } from './ops-support.ts';
import { queuedTask, storeEvent } from './task-fixtures.ts';
import { memoryProtector } from './vault-support.ts';

test('the restored service requeues no held task revision and the operator desk lists them', { timeout: 60000 }, async () => {
  const root = join(tmpdir(), 'executor-restore-service-' + randomUUID()); createPrivateDirectory(root);
  const data = join(root, 'data'), restored = join(root, 'restored'), out = join(root, 'snapshot.backup'); mkdirSync(data, { mode: 0o700 }); mkdirSync(restored, { mode: 0o700 });
  const profileId = 'restore-service', { protector } = memoryProtector();
  const store = new TaskStore(join(data, 'tasks.sqlite'), profileId);
  const event = (taskId: string, sourceEventId = randomUUID()) => storeEvent(profileId, taskId, store.nextSequence(), { eventId: randomUUID(), sourceEventId, correlationId: randomUUID(), actorId: 'operator', sourceKind: 'trusted-local-human', reference: 'test' });
  try {
    for (const id of ['waiting', 'inflight']) store.create(queuedTask(profileId, id, `Tarefa ${id}`, `source-${id}`), event(id, `source-${id}`));
    store.transition('inflight', 1, 'working', event('inflight'));
    await createBackup({ databasePath: join(data, 'tasks.sqlite'), profileId, out, protector });
  } finally { store.close(); }
  await restoreBackup({ backup: out, into: restored, profileId, protector });
  const service = { version: 1 as const, profileId, token: randomUUID(), endpoint: `http://127.0.0.1:${await freePort()}`, databasePath: join(restored, 'tasks.sqlite') }, config = join(restored, 'config.json');
  writeFileSync(config, JSON.stringify(service));
  let running: ReturnType<typeof launchService> | undefined;
  try {
    running = launchService(config); await running.ready;
    const desk = new ExecutorDesk(service);
    try { assert.deepEqual(desk.restored(), [{ taskId: 'inflight', revision: 2, title: 'Tarefa inflight', status: 'working' }, { taskId: 'waiting', revision: 1, title: 'Tarefa waiting', status: 'queued' }]); } finally { desk.close(); }
    assert.deepEqual((await serviceClient(service).tasks()).map(t => [t.taskId, t.status, t.revision]).sort(), [['inflight', 'working', 2], ['waiting', 'queued', 1]]);
  } finally { await running?.stop(); rmSync(root, { recursive: true, force: true }); }
});
