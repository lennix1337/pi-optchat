import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listenFailure } from '../src/ops/service.ts';
import { noService } from './service-host.ts';
import { privateDir } from './vault-support.ts';
import { runScript, serviceHome } from './ops-support.ts';

const assistant = fileURLToPath(new URL('../', import.meta.url));

test('the start script reads the listen verdict only from what this start appended to the log', () => privateDir('port-log-', async root => {
  const log = join(root, 'service.log');
  assert.equal(listenFailure(log, 0), undefined, 'no log yet');
  writeFileSync(log, 'Listen failed: EACCES on 127.0.0.1:49761.\n');
  const earlier = readFileSync(log).length;
  assert.equal(listenFailure(log, 0), 'port_reserved');
  assert.equal(listenFailure(log, earlier), undefined, 'an old failure is not this start\'s');
  writeFileSync(log, 'Listen failed: EACCES on 127.0.0.1:49761.\nListen failed: EADDRINUSE on 127.0.0.1:49761 (address in use).\n');
  assert.equal(listenFailure(log, earlier), 'port_in_use');
  assert.equal(listenFailure(log, 0), 'port_reserved');
}));

test('a port the service may not open is named as reserved, and nothing stays running', { skip: noService || process.getuid?.() === 0, timeout: 60_000 }, () => privateDir('port-reserved-', async root => {
  const svc = serviceHome(root, 81);
  const started = runScript('start', ['--config', svc.config]);
  assert.deepEqual([started.status, started.json], [1, { result: 'error', code: 'port_reserved', port: 81 }], started.stderr);
  assert.match(started.stderr, /Listen failed: EACCES on 127\.0\.0\.1:81/);
  assert.equal(runScript('health', ['--config', svc.config]).json.state, 'stopped');
  assert.equal(existsSync(join(svc.home, 'assistant-service.json')), false);
}));

test('every endpoint port the documentation shows is below the Windows dynamic range', () => {
  const ports = [...readFileSync(join(assistant, 'README.md'), 'utf8').matchAll(/http:\/\/127\.0\.0\.1:(\d+)/g)].map(m => Number(m[1]));
  assert.ok(ports.length >= 2, 'the README shows the server and client endpoints');
  for (const port of ports) assert.ok(port < 49152, `README example port ${port} is inside 49152-65535`);
});
