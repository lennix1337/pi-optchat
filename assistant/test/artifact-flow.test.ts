import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ArtifactRegistry } from '../src/artifacts/registry.ts';
import { sha256 } from '../src/hash.ts';
import { artifactFixture, profileId, samples } from './artifact-support.ts';

const register = (registry: ArtifactRegistry, sources: string, file: string, type: (typeof samples)[number]['type'], extra: { artifactId?: string } = {}) =>
  registry.register({ sourcePath: join(sources, file), type, ownerId: 'operator', producerId: 'skill:frontend-design', provenance: 'optchat://task/fixture/run/1', ...extra });

test('each supported sample registers, lists by type and reads back byte-exact', () => artifactFixture(f => {
  const { registry } = f;
  for (const sample of samples) {
    const bytes = readFileSync(join(f.paths.sources, sample.file));

    assert.doesNotMatch(bytes.toString('utf8').replaceAll('xmlns="http://www.w3.org/2000/svg"', ''), /https?:\/\/|@import|@font-face/, sample.file);
    const record = registry.register({ sourcePath: join(f.paths.sources, sample.file), type: sample.type, ownerId: 'operator', producerId: sample.producerId, provenance: `optchat://task/${sample.type}/run/1` });
    assert.deepEqual([record.profileId, record.type, record.artifactVersion, record.hash, record.review, record.fileName], [profileId, sample.type, 1, sha256(bytes), 'not_reviewed', sample.file]);
    assert.equal(record.location, `${record.artifactId}/v1/${sample.file}`);
  }
  const all = registry.list();
  assert.equal(all.artifacts.length, samples.length); assert.equal(all.more, false);
  for (const sample of samples) {
    const filtered = registry.list(sample.type).artifacts;
    assert.deepEqual(filtered.map(a => a.fileName), [sample.file]);
    assert.deepEqual(registry.read(filtered[0].artifactId, 1).bytes, readFileSync(join(f.paths.sources, sample.file)));
  }
  for (const type of ['presentation', 'constructor']) assert.throws(() => registry.list(type), /artifact_type_unsupported/);
}));

test('versions, review and reopen keep the same hashes, review and bytes', () => artifactFixture(f => {
  const first = register(f.registry, f.paths.sources, 'pagina-inicial.html', 'page');
  writeFileSync(join(f.paths.sources, 'pagina-inicial.html'), '<!doctype html><title>v2</title><p>Versão 2</p>');
  const second = register(f.registry, f.paths.sources, 'pagina-inicial.html', 'page', { artifactId: first.artifactId });
  assert.equal(second.artifactVersion, 2); assert.notEqual(second.hash, first.hash);
  assert.throws(() => register(f.registry, f.paths.sources, 'pagina-inicial.html', 'page', { artifactId: first.artifactId }), /artifact_no_change/);
  assert.throws(() => register(f.registry, f.paths.sources, 'apresentacao.html', 'slides', { artifactId: first.artifactId }), /artifact_identity_mismatch/);
  const reviewed = f.registry.review(first.artifactId, 1, 'approved', 'operator');
  assert.deepEqual([reviewed.review, reviewed.reviewedBy], ['approved', 'operator']);
  assert.throws(() => f.registry.review(first.artifactId, 1, 'rejected', 'operator'), /artifact_already_reviewed/);
  assert.throws(() => f.registry.review(first.artifactId, 2, 'maybe' as never, 'operator'), /artifact_invalid/);

  const reopened = f.reopen();
  assert.deepEqual(reopened.list('page').artifacts.map(a => [a.artifactVersion, a.hash]), [[2, second.hash]]);
  assert.deepEqual(reopened.versions(first.artifactId).map(v => [v.artifactVersion, v.review]), [[1, 'approved'], [2, 'not_reviewed']]);
  assert.equal(sha256(reopened.read(first.artifactId, 1).bytes), first.hash);
  assert.throws(() => reopened.read(first.artifactId, 3), /artifact_not_found/);
}));

test('registration refuses unsupported formats, outside sources, missing files and invalid identity', () => artifactFixture(f => {
  const { registry } = f;
  for (const file of ['report.pdf', 'deck.pptx', 'memo.docx']) {
    writeFileSync(join(f.paths.sources, file), 'binary placeholder');
    assert.throws(() => register(registry, f.paths.sources, file, 'document'), /artifact_format_unsupported/, file);
  }
  assert.throws(() => register(registry, f.paths.sources, 'tokens.json', 'page'), /artifact_format_unsupported/);
  assert.throws(() => registry.register({ sourcePath: join(f.paths.sources, 'tokens.json'), type: '__proto__' as never, ownerId: 'o', producerId: 'p', provenance: 'x' }), /artifact_type_unsupported/);
  mkdirSync(join(f.paths.dir, 'elsewhere'));
  copyFileSync(join(f.paths.sources, 'pagina-inicial.html'), join(f.paths.dir, 'elsewhere', 'pagina-inicial.html'));
  assert.throws(() => registry.register({ sourcePath: join(f.paths.dir, 'elsewhere', 'pagina-inicial.html'), type: 'page', ownerId: 'o', producerId: 'p', provenance: 'x' }), /artifact_source_outside_roots/);
  assert.throws(() => registry.register({ sourcePath: join(f.paths.sources, '..', 'elsewhere', 'pagina-inicial.html'), type: 'page', ownerId: 'o', producerId: 'p', provenance: 'x' }), /artifact_source_outside_roots/);
  assert.throws(() => register(registry, f.paths.sources, 'absent.html', 'page'), /artifact_source_missing/);
  assert.throws(() => registry.register({ sourcePath: join(f.paths.sources, 'pagina-inicial.html'), type: 'page', ownerId: ' ', producerId: 'p', provenance: 'x' }), /artifact_invalid/);
  assert.throws(() => register(registry, f.paths.sources, 'pagina-inicial.html', 'page', { artifactId: 'unknown' }), /artifact_not_found/);
  assert.deepEqual(registry.list().artifacts, []);
}));

test('unicode file names register and other profiles see nothing', () => artifactFixture(f => {
  copyFileSync(join(f.paths.sources, 'apresentacao.html'), join(f.paths.sources, 'apresentação final.html'));
  const record = register(f.registry, f.paths.sources, 'apresentação final.html', 'slides');
  assert.equal(f.registry.read(record.artifactId, 1).record.fileName, 'apresentação final.html');
  const foreign = new ArtifactRegistry({ databasePath: f.paths.database, profileId: 'other-profile', root: f.paths.root, sourceRoots: [f.paths.sources] });
  try {
    assert.deepEqual(foreign.list().artifacts, []);
    assert.equal(foreign.get(record.artifactId, 1), null);
    assert.throws(() => foreign.read(record.artifactId, 1), /artifact_not_found/);
  } finally { foreign.close(); }
}));

test('a changed managed file is refused instead of served', () => artifactFixture(f => {
  const record = register(f.registry, f.paths.sources, 'pagina-inicial.html', 'page');
  writeFileSync(join(f.paths.root, record.location), '<p>tampered</p>');
  assert.throws(() => f.registry.read(record.artifactId, 1), /artifact_changed/);
}));

test('a stored location that escapes the managed root is refused even when the bytes match', () => artifactFixture(f => {
  const record = register(f.registry, f.paths.sources, 'pagina-inicial.html', 'page');

  copyFileSync(join(f.paths.sources, 'pagina-inicial.html'), join(f.paths.dir, 'outside.html'));
  const db = new DatabaseSync(f.paths.database);
  try {
    for (const location of ['../outside.html', join(f.paths.dir, 'outside.html')]) {
      const row = db.prepare('SELECT artifact FROM artifacts WHERE artifact_id = ?').get(record.artifactId)!;
      db.prepare('UPDATE artifacts SET artifact = ? WHERE artifact_id = ?').run(JSON.stringify({ ...JSON.parse(String(row.artifact)), location }), record.artifactId);
      assert.throws(() => f.registry.read(record.artifactId, 1), /artifact_location_invalid/, location);
    }
  } finally { db.close(); }
}));
