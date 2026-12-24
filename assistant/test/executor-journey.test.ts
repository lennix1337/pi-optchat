import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateDirectory } from '../src/store/private-directory.ts';
import { freePort, launchService } from './ops-support.ts';
import { fakeProvider, fixtureAgentDir, serviceClient } from './executor-support.ts';


test('service executor: operator task -> question -> persisted answer -> draft, kept across crash without a second generation', { timeout: 150000 }, async () => {
  const dir = join(tmpdir(), 'executor-journey-' + randomUUID()); createPrivateDirectory(dir);
  const provider = await fakeProvider();
  const agentDir = fixtureAgentDir(dir, provider.url);
  const service = { profileId: 'executor-owner', databasePath: join(dir, 'tasks.sqlite'), endpoint: `http://127.0.0.1:${await freePort()}`, token: randomUUID() };
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ version: 1, ...service, executor: { provider: 'fixture', model: 'draft', agentDir, channels: ['Rascunhos'] } }));
  let running: ReturnType<typeof launchService> | undefined;
  try {
    running = launchService(config); await running.ready;
    const api = serviceClient(service);
    const created = api.create('Escrever aviso da reunião');
    const waiting = await api.until(created, 'needs_input', 20000);
    assert.match((await api.notes(created)).at(-1)!, /Qual é o tom/);
    assert.equal((await api.respond(waiting, 'Formal e curto')).status, 200);
    await api.until(created, 'ready_for_review', 20000);
    assert.equal(provider.requests.length, 2);
    assert.match(provider.requests[1], /Formal e curto/, 'the second generation consumed the persisted answer');
    assert.match((await api.notes(created)).at(-1)!, /não enviado:\nOlá equipe/);

    const stuck = api.create('travar geração');
    await api.until(stuck, 'working', 10000);
    const deadline = Date.now() + 10000;
    while (provider.requests.length < 3) { if (Date.now() > deadline) throw new Error('stuck generation never reached the provider'); await new Promise(r => setTimeout(r, 100)); }
    // external: SIGTERM on Windows terminates a process without draining.
    await running.stop();

    running = launchService(config); await running.ready;
    await api.until(stuck, 'failed', 70000);
    assert.match((await api.notes(stuck)).at(-1)!, /não houve repetição automática/);
    assert.equal((await api.task(created)).status, 'ready_for_review');
    await new Promise(r => setTimeout(r, 2500));
    assert.equal(provider.requests.length, 3, 'restart and recovery made no new provider request');
  } finally { await running?.stop(); await provider.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('service quick answers: the question\'s options answer it once; the other option then expires', { timeout: 60000 }, async () => {
  const dir = join(tmpdir(), 'executor-quick-' + randomUUID()); createPrivateDirectory(dir);
  const provider = await fakeProvider({ quickAnswers: ['Formal', 'Descontra\u00eddo'] });
  const service = { profileId: 'executor-owner', databasePath: join(dir, 'tasks.sqlite'), endpoint: `http://127.0.0.1:${await freePort()}`, token: randomUUID() };
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ version: 1, ...service, executor: { provider: 'fixture', model: 'draft', agentDir: fixtureAgentDir(dir, provider.url), channels: ['Rascunhos'] } }));
  let running: ReturnType<typeof launchService> | undefined;
  try {
    running = launchService(config); await running.ready;
    const api = serviceClient(service);
    const created = api.create('Escrever aviso da reuni\u00e3o');
    const waiting = await api.until(created, 'needs_input', 20000);
    assert.match((await api.notes(created)).at(-1)!, /Qual \u00e9 o tom da mensagem\?\nOp\u00e7\u00f5es: Formal \| Descontra\u00eddo$/);
    assert.equal((await api.respond(waiting, 'Formal')).status, 200);
    assert.equal((await api.respond(waiting, 'Descontra\u00eddo')).status, 409, 'the other option of the answered question is refused');
    await api.until(created, 'ready_for_review', 20000);
    assert.equal(provider.requests.length, 2);
    assert.match(provider.requests[1], /\\"response\\":\\"Formal\\"/, 'the generation consumed the picked option, not the expired one');
  } finally { await running?.stop(); await provider.close(); rmSync(dir, { recursive: true, force: true }); }
});
