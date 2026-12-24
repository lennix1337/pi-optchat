import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { spawnSync } from 'node:child_process';
import { openArtifactService } from '../src/artifacts/service.ts';
import { createPrivateDirectory } from '../src/store/private-directory.ts';
import { assistantPath } from './assistant-paths.ts';

test('source root junction resolving to filesystem root is refused before registry creation', () => {
  const dir = join(tmpdir(), `artifact-root-${randomUUID()}`);
  createPrivateDirectory(dir);
  try {
    const link = join(dir, 'root-link');
    symlinkSync(parse(dir).root, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => {
      const registry = openArtifactService({ databasePath: join(dir, 'tasks.sqlite'), profileId: 'owner', sourceRoots: [link] });
      registry.close();
    }, /invalid_options/);
    assert.equal(existsSync(join(dir, 'artifacts')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('trusted CLI registration survives registry reopen, isolated by profile', () => {
  const dir = join(tmpdir(), `artifact-service-${randomUUID()}`);
  createPrivateDirectory(dir);
  const sources = join(dir, 'sources'); mkdirSync(sources);
  const source = join(sources, 'page.html'); const bytes = Buffer.from('<p>exact bytes</p>\n'); writeFileSync(source, bytes);
  const config = join(dir, 'config.json'); const databasePath = join(dir, 'tasks.sqlite');
  const token = 'DISPOSABLE-TEST-TOKEN';
  writeFileSync(config, JSON.stringify({ version: 1, profileId: 'owner', databasePath, endpoint: 'http://127.0.0.1:12345', token }), { mode: 0o600 });
  const invoke = (...args: string[]) => spawnSync(process.execPath, [assistantPath('scripts/artifact.mjs'), ...args], { encoding: 'utf8' });
  let registry: ReturnType<typeof openArtifactService> | undefined;
  try {
    const help = invoke('--help'); assert.equal(help.status, 0); assert.match(help.stdout, /register/);
    const args = ['--config', config, '--source-root', sources];
    const result = invoke('register', ...args, '--source', source, '--type', 'page', '--owner', 'operator', '--producer', 'skill', '--provenance', 'fixture');
    assert.equal(result.status, 0, result.stderr + result.stdout); assert.doesNotMatch(result.stdout + result.stderr, new RegExp(token));
    const record = JSON.parse(result.stdout).artifact;
    const listed = invoke('list', ...args); assert.equal(listed.status, 0); assert.equal(JSON.parse(listed.stdout).artifacts[0].artifactId, record.artifactId);
    assert.throws(() => openArtifactService({ databasePath, profileId: 'owner', sourceRoots: [parse(dir).root] }), /invalid_options/);
    registry = openArtifactService({ databasePath, profileId: 'owner', sourceRoots: [sources] });
    const outside = join(dirname(sources), 'outside.html'); writeFileSync(outside, bytes);
    assert.throws(() => registry!.register({ sourcePath: outside, type: 'page', ownerId: 'o', producerId: 'p', provenance: 'x' }), /artifact_source_outside_roots/);
    registry.close(); registry = openArtifactService({ databasePath, profileId: 'owner', sourceRoots: [sources] });
    assert.deepEqual(registry.read(record.artifactId, 1).bytes, bytes); registry.close();
    registry = openArtifactService({ databasePath, profileId: 'foreign', sourceRoots: [sources] });
    assert.throws(() => registry!.read(record.artifactId, 1), /artifact_not_found/);
  } finally {
    registry?.close(); rmSync(dir, { recursive: true, force: true });
  }
});
