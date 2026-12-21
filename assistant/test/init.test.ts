import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateToken, initAssistant, pickFreePort } from '../src/ops/init.ts';
import { loadConfig } from '../src/ops/service.ts';
import { checkConfigPrivacy } from '../src/store/privacy.ts';
import { memoryProtector } from './vault-support.ts';

const initScript = fileURLToPath(new URL('../scripts/init.mjs', import.meta.url));

test('generateToken produces printable ASCII without whitespace and pickFreePort returns a valid loopback port', async () => {
  const token = generateToken();
  assert.ok(token.length >= 32);
  assert.match(token, /^[\x21-\x7e]+$/);
  const port = await pickFreePort();
  assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535);
});

test('initAssistant creates owner-only server config and client assistant.json that pass privacy and loadConfig checks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-init-'));
  try {
    const storageDir = join(root, 'private-data');
    const clientDir = join(root, 'profile');
    const projectsFile = join(root, 'projects.json');
    const result = await initAssistant({
      profileId: 'operator-1',
      storageDir,
      clientDir,
      notifications: true,
      executor: { agentDir: join(root, 'agent'), channels: ['Pessoal', 'Voz'] },
      projects: {
        filePath: projectsFile,
        workspaceRoots: ['/home/operator/code'],
        rules: [{ project: 'webapp', repos: ['^web-'] }],
      },
    });

    assert.equal(result.verified, true);
    assert.equal(result.profileId, 'operator-1');
    assert.equal('token' in result, false, 'token must never be returned in summary output');
    assert.equal(existsSync(result.configPath), true);
    assert.equal(existsSync(result.clientConfigPath!), true);
    assert.equal(existsSync(result.projectsConfigPath!), true);

    checkConfigPrivacy(result.configPath);
    const loaded = loadConfig(result.configPath);
    assert.equal(loaded.profileId, 'operator-1');
    assert.equal(loaded.endpoint, result.endpoint);
    assert.deepEqual(loaded.notifications, { local: true });
    assert.deepEqual(loaded.executor?.channels, ['Pessoal', 'Voz']);

    const clientJson = JSON.parse(readFileSync(result.clientConfigPath!, 'utf8'));
    assert.deepEqual(clientJson, {
      version: 1,
      profileId: 'operator-1',
      endpoint: result.endpoint,
      token: loaded.token,
    });

    if (process.platform !== 'win32') {
      assert.equal(statSync(storageDir).mode & 0o777, 0o700);
      assert.equal(statSync(result.configPath).mode & 0o777, 0o600);
      assert.equal(statSync(result.clientConfigPath!).mode & 0o777, 0o600);
    }

    const registry = JSON.parse(readFileSync(projectsFile, 'utf8'));
    assert.deepEqual(registry, {
      version: 1,
      workspaceRoots: ['/home/operator/code'],
      projects: [{ project: 'webapp', repos: ['^web-'] }],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('initAssistant refuses to overwrite an existing config unless backup or overwrite is confirmed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-init-overwrite-'));
  try {
    const storageDir = join(root, 'private-data');
    const first = await initAssistant({ profileId: 'p1', storageDir });
    const firstRaw = readFileSync(first.configPath, 'utf8');

    await assert.rejects(
      () => initAssistant({ profileId: 'p1', storageDir }),
      /config_exists/,
    );
    assert.equal(readFileSync(first.configPath, 'utf8'), firstRaw, 'existing config must remain untouched');

    const second = await initAssistant({ profileId: 'p1', storageDir, backup: true });
    assert.ok(second.backupPath && existsSync(second.backupPath), 'backup file should be created');
    assert.equal(readFileSync(second.backupPath!, 'utf8'), firstRaw);
    const reloaded = loadConfig(second.configPath);
    assert.notEqual(reloaded.token, JSON.parse(firstRaw).token);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('initAssistant can import Google Desktop client JSON through GoogleLocal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-init-google-'));
  try {
    const { protector } = memoryProtector();
    const clientJson = JSON.stringify({
      installed: {
        client_id: '123456-init.apps.googleusercontent.com',
        client_secret: 'GOCSPX-init-secret-value',
      },
    });
    const result = await initAssistant({
      profileId: 'google-op',
      storageDir: join(root, 'data'),
      google: { clientJson, connections: ['pessoal'], timeZone: 'UTC', dailyAt: '09:00' },
      protector,
    });
    assert.equal(result.googleClientId, '123456-init.apps.googleusercontent.com');
    const loaded = loadConfig(result.configPath);
    assert.deepEqual(loaded.google, { connections: ['pessoal'], timeZone: 'UTC', dailyAt: '09:00' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('init.mjs CLI creates a verified config in non-interactive mode and never prints the bearer token', () => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-init-cli-'));
  try {
    const storageDir = join(root, 'data');
    const clientDir = join(root, 'profile');
    const run = spawnSync(
      process.execPath,
      [initScript, '--non-interactive', '--profile', 'cli-user', '--dir', storageDir, '--client-dir', clientDir, '--notifications'],
      { encoding: 'utf8', timeout: 15000 },
    );
    assert.equal(run.status, 0, run.stderr);
    const output = JSON.parse(run.stdout.trim());
    assert.equal(output.result, 'initialized');
    assert.equal(output.verified, true);
    const loaded = loadConfig(output.configPath);
    assert.equal(run.stdout.includes(loaded.token), false, 'token must never appear in stdout');
    assert.equal(run.stderr.includes(loaded.token), false, 'token must never appear in stderr');
    assert.deepEqual(loaded.notifications, { local: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
