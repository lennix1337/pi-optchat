import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'assistant-artifact-mutants-'));
const tests = ['artifact-flow.test.ts'];

const variants = [
  ['managed-root-traversal', 'src/artifacts/registry.ts', "if (!inside(this.root, path) || (existsSync(path) && !inside(this.root, realpathSync(path)))) fail('artifact_location_invalid');", '', /expected: \/artifact_location_invalid\//],
  ['source-root', 'src/artifacts/registry.ts', "if (!this.sourceRoots.some(root => inside(root, real))) fail('artifact_source_outside_roots');", '', /expected: \/artifact_source_outside_roots\//],
  ['integrity-hash', 'src/artifacts/registry.ts', "if (sha256(bytes) !== record.hash) fail('artifact_changed');", '', /expected: \/artifact_changed\//],
];
try {
  for (const [name, file, before, after, expected] of variants) {
    const dir = join(root, name); mkdirSync(join(dir, 'test'), { recursive: true });
    cpSync(join(sourceRoot, 'src'), join(dir, 'src'), { recursive: true });
    cpSync(join(sourceRoot, 'package.json'), join(dir, 'package.json'));
    cpSync(join(sourceRoot, 'test', 'fixtures'), join(dir, 'test', 'fixtures'), { recursive: true });
    for (const test of [...tests, 'artifact-support.ts']) cpSync(join(sourceRoot, 'test', test), join(dir, 'test', test));
    const target = join(dir, file);
    const source = readFileSync(target, 'utf8'); assert.equal(source.split(before).length, 2, `nonunique mutant ${name}`);
    writeFileSync(target, source.replace(before, after));
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', ...tests.map(test => join(dir, 'test', test))], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 1, `${name}: ${result.error ?? result.stderr}`);
    assert.match(result.stdout, /AssertionError/, name); assert.match(result.stdout, expected, name);
    console.log(`killed ${name}`);
  }
  console.log(JSON.stringify({ mutants: variants.length, killed: variants.length, survivors: 0 }));
} finally { rmSync(root, { recursive: true, force: true }); }
