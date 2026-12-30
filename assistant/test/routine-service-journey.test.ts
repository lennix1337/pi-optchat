import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateDirectory } from '../src/store/private-directory.ts';
import { freePort, launchService, runScript } from './ops-support.ts';
import { fakeProvider, fixtureAgentDir, serviceClient } from './executor-support.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('service routine: paused creates nothing; the operator activates it; its slot becomes one task the executor drafts; pause and restart repeat nothing', { timeout: 150000 }, async () => {
  const dir = join(tmpdir(), 'routine-service-' + randomUUID()); createPrivateDirectory(dir);
  const provider = await fakeProvider({ draftsOnly: true });
  const service = { profileId: 'routine-owner', databasePath: join(dir, 'tasks.sqlite'), endpoint: `http://127.0.0.1:${await freePort()}`, token: randomUUID() };
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ version: 1, ...service, routines: true,
    executor: { provider: 'fixture', model: 'draft', agentDir: fixtureAgentDir(dir, provider.url), channels: ['Rascunhos'] } }));
  const routine = (...args: string[]) => runScript('routine', [args[0], '--config', config, ...args.slice(1)]);

  let running: ReturnType<typeof launchService> | undefined;
  try {
    running = launchService(config); await running.ready;
    const api = serviceClient(service);
    const firstSlot = Date.now() + 6_000;
    for (const id of ['resumo', 'parado']) {
      const created = routine('create', '--id', id, '--title', 'Resumo do dia', '--channel', 'Rascunhos',
        '--schedule', JSON.stringify({ kind: 'interval', minutes: 1, anchor: firstSlot - 60_000 }));
      assert.equal(created.status, 0, created.stderr);
      assert.equal((created.json.routine as { state: string }).state, 'paused');
    }

    const activated = routine('resume', '--id', 'resumo', '--by', 'operador');
    assert.equal(activated.status, 0, activated.stderr);
    assert.equal((activated.json.routine as { nextRunAt: number }).nextRunAt, firstSlot);

    const deadline = firstSlot + 30_000;
    let tasks = await api.tasks();
    while (!tasks.length) { if (Date.now() > deadline) throw new Error('the activated routine never created its task'); await sleep(500); tasks = await api.tasks(); }
    assert.equal(tasks.length, 1, 'the paused routine with the same slot creates no task');
    assert.equal(tasks[0].title, 'Resumo do dia');
    const [origin] = await api.events(tasks[0].taskId);
    assert.equal(origin.channelId, 'Rascunhos');
    assert.equal(origin.source.actorId, 'routine:resumo');
    await api.until(tasks[0].taskId, 'ready_for_review', 30000);
    assert.match((await api.notes(tasks[0].taskId)).at(-1)!, /não enviado:\nOlá equipe/);
    assert.equal(provider.requests.length, 1);

    const paused = routine('pause', '--id', 'resumo');
    assert.equal((paused.json.routine as { state: string; nextRunAt: number | null }).state, 'paused');
    const history = routine('history', '--id', 'resumo');
    assert.deepEqual((history.json.runs as { status: string }[]).map(run => run.status), ['done']);
    assert.ok((routine('list').json.routines as { id: string }[]).some(r => r.id === 'resumo'));

    await running.stop();
    running = launchService(config); await running.ready;
    await sleep(3000);
    assert.equal((await api.tasks()).length, 1, 'restart repeats no slot, and the paused routine still ran nothing');
    assert.deepEqual(routine('history', '--id', 'parado').json.runs, []);
    assert.equal(provider.requests.length, 1, 'restart makes no new generation');
  } finally { await running?.stop(); await provider.close(); rmSync(dir, { recursive: true, force: true }); }
});
