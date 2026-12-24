import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateDirectory } from '../src/store/private-directory.ts';
import { freePort, launchService } from './ops-support.ts';
import { fakeProvider, fixtureAgentDir, serviceClient } from './executor-support.ts';

test('without executor.tools the service creates no tool gateway or computer and a model-proposed preview fails the task', { timeout: 60000 }, async () => {
  const dir = join(tmpdir(), 'executor-tools-off-' + randomUUID()); createPrivateDirectory(dir);
  const provider = await fakeProvider({ preview: 'não deve abrir' });
  const service = { profileId: 'tools-off', databasePath: join(dir, 'tasks.sqlite'), endpoint: `http://127.0.0.1:${await freePort()}`, token: randomUUID() }, config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ version: 1, ...service,
    executor: { provider: 'fixture', model: 'draft', agentDir: fixtureAgentDir(dir, provider.url), channels: ['Rascunhos'] } }));
  let running: ReturnType<typeof launchService> | undefined;
  try {
    running = launchService(config); await running.ready;
    const api = serviceClient(service);
    await api.until(api.create('Tentar prévia'), 'failed', 30000);
    assert.equal(provider.requests.length, 1);
    assert.deepEqual(['tool-gateway.sqlite', 'computer.sqlite'].map(name => existsSync(join(dir, name))), [false, false]);
  } finally { await running?.stop(); await provider.close(); rmSync(dir, { recursive: true, force: true }); }
});
