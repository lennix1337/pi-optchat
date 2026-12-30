import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { processInfo } from '../src/ops/service.ts';
import { noService } from './service-host.ts';
import { privateDir } from './vault-support.ts';
import { alive, api, createTaskBody, freePort, killRecordedService, runScript, serviceHome } from './ops-support.ts';

test('stop drains the service: admission closes, the database closes, no forced kill', { skip: noService, timeout: 60_000 }, () => privateDir('ops-drain-', async root => {
  const svc = serviceHome(root, await freePort());
  try {
    assert.equal(runScript('start', ['--config', svc.config]).json.result, 'started');
    assert.equal((await api(svc.endpoint, '/v1/tasks', createTaskBody('task-1', 'drain me'))).status, 200);
    const stopped = runScript('stop', ['--config', svc.config]);
    assert.deepEqual([stopped.json.result, stopped.json.mode], ['stopped', 'graceful']);
    assert.match(readFileSync(join(svc.home, 'assistant-service.log'), 'utf8'), /Assistant stopped: admission closed, requests drained, database closed\./);
    await assert.rejects(api(svc.endpoint, '/v1/tasks'));
    assert.equal(runScript('start', ['--config', svc.config]).json.result, 'started');
    const task = await (await api(svc.endpoint, '/v1/tasks/task-1')).json() as { title: string };
    assert.equal(task.title, 'drain me', 'state survives the restart');
    assert.equal(runScript('stop', ['--config', svc.config]).json.result, 'stopped');
  } finally { killRecordedService(svc.home); }
}));

test('a pid that has exited is reported as gone, not as an inspection failure', { timeout: 30_000 }, async () => {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  await new Promise(resolve => child.once('exit', resolve));
  assert.equal(processInfo(child.pid!), null);
});

test('stop and health never kill or trust a process this tool did not start', { skip: noService, timeout: 60_000 }, () => privateDir('ops-ownership-', async root => {
  const svc = serviceHome(root, await freePort());

  const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const info = processInfo(foreign.pid!);
    assert.ok(info, 'the foreign process is observable');
    const record = join(svc.home, 'assistant-service.json');
    writeFileSync(record, JSON.stringify({ version: 1, pid: foreign.pid, processStartTime: `${info.startTime}-earlier`, endpoint: svc.endpoint, configPath: svc.config }));
    const health = runScript('health', ['--config', svc.config]);
    assert.equal(health.status, 1); assert.equal(health.json.state, 'stale_record');
    const stopped = runScript('stop', ['--config', svc.config]);
    assert.equal(stopped.status, 0); assert.equal(stopped.json.result, 'stale_record_removed');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(alive(foreign.pid!), true, 'the foreign process is untouched');
    const started = runScript('start', ['--config', svc.config]);
    assert.equal(started.json.result, 'started', 'a stale record does not block a fresh start');
    assert.notEqual(started.json.pid, foreign.pid);
    assert.equal(runScript('stop', ['--config', svc.config]).json.result, 'stopped');
    assert.equal(alive(foreign.pid!), true);
  } finally { foreign.kill(); killRecordedService(svc.home); }
}));
