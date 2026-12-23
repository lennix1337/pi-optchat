import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkpoint, packingRun } from '../src/checkpoint.ts';
import { removeDir } from './support.ts';

const tracked = (dir: string) => execFileSync('git', ['-C', dir, 'ls-files'], { encoding: 'utf8' }).trim().split('\n');

test('a checkpoint writes the ignore file whenever it is missing, and never replaces one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-checkpoint-'));
  try {
    execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
    mkdirSync(join(dir, 'main'));
    writeFileSync(join(dir, 'main', 'a.jsonl'), '{}\n'); writeFileSync(join(dir, 'usage.jsonl'), '{}\n'); writeFileSync(join(dir, 'memory.html'), '<p>');
    writeFileSync(join(dir, 'usage.db'), 'index');
    await checkpoint(dir);
    assert.deepEqual(tracked(dir), ['.gitignore', 'main/a.jsonl']);
    writeFileSync(join(dir, '.gitignore'), '/mine/\n');
    writeFileSync(join(dir, 'compactor-diagnostics.jsonl'), '{}\n');
    writeFileSync(join(dir, 'compactor-diagnostics.jsonl.1'), '{}\n');
    writeFileSync(join(dir, 'recovery-diagnostics.jsonl'), '{}\n');
    writeFileSync(join(dir, 'recovery-diagnostics.jsonl.1'), '{}\n');
    writeFileSync(join(dir, 'cache-diagnostics.jsonl'), '{}\n');
    writeFileSync(join(dir, 'cache-diagnostics.jsonl.1'), '{}\n');
    writeFileSync(join(dir, 'cache-entries.json'), '{}');
    for (const suffix of ['', '-wal', '-shm', '-journal']) writeFileSync(join(dir, `usage.db${suffix}`), 'index');
    mkdirSync(join(dir, 'load-index')); writeFileSync(join(dir, 'load-index', '2020-01-01.jsonl.json'), '{}');
    await checkpoint(dir);
    assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), '/mine/\n');
    assert.ok(!tracked(dir).some(file => file.startsWith('load-index/')), 'the disposable log load index stays untracked');
    assert.ok(!tracked(dir).some(file => /^(compactor|recovery|cache)-diagnostics/.test(file)), 'diagnostics stay untracked even with an older/custom ignore file');
    assert.ok(!tracked(dir).includes('cache-entries.json'), 'the prompt-cache entries, rewritten every request, stay untracked');
    assert.ok(!tracked(dir).some(file => file.startsWith('usage.db')), 'the disposable usage index stays untracked even with an older/custom ignore file');
  } finally { removeDir(dir); }
});

test('a day of checkpoints keeps .git near the size of the log, not one copy of it per turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-checkpoint-'));
  try {
    mkdirSync(join(dir, 'main'));
    const log = join(dir, 'main', 'a.jsonl');
    writeFileSync(log, `${JSON.stringify(randomBytes(3_000_000).toString('base64'))}\n`);
    for (let turn = 0; turn < 12; turn++) { appendFileSync(log, `{"turn":${turn}}\n`); await checkpoint(dir); }
    const counts = execFileSync('git', ['-C', dir, 'count-objects', '-v'], { encoding: 'utf8' });
    const kib = (key: string) => Number(new RegExp(`^${key}: (\\d+)$`, 'm').exec(counts)![1]);
    assert.equal(execFileSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '12');
    assert.ok(kib('size') + kib('size-pack') < 24 * 1024, `.git holds ${kib('size')} KiB loose and ${kib('size-pack')} KiB packed for a 4 MB log`);
  } finally { removeDir(dir); }
});

test('a checkpoint whose commit lands resolves even when git cannot pack afterwards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-checkpoint-'));
  try {
    execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', dir, 'config', 'pack.indexVersion', '9']);
    writeFileSync(join(dir, 'big.bin'), randomBytes(17_000_000));
    await checkpoint(dir);
    assert.equal(execFileSync('git', ['-C', dir, 'log', '--format=%s'], { encoding: 'utf8' }).trim(), 'Save OptChat memory');
    assert.match(execFileSync('git', ['-C', dir, 'count-objects', '-v'], { encoding: 'utf8' }), /^packs: 0$/m);
  } finally { removeDir(dir); }
});

test('a turn checkpoint returns once the commit lands and leaves the pack to finish in the background', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-checkpoint-'));
  try {
    execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
    writeFileSync(join(dir, 'big.bin'), randomBytes(17_000_000));
    await checkpoint(dir, { background: true });
    const run = packingRun(dir);
    assert.ok(run, 'the pack is still running when the turn checkpoint resolves');
    await run;
    assert.equal(packingRun(dir), undefined);
    writeFileSync(join(dir, 'big2.bin'), randomBytes(17_000_000));
    await checkpoint(dir);
    assert.equal(packingRun(dir), undefined, 'the shutdown checkpoint waits for the pack');
  } finally { removeDir(dir); }
});

test('an incremental checkpoint spawns only add and commit, and a no-op checkpoint makes no empty commit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-checkpoint-fast-'));
  try {
    writeFileSync(join(dir, 'note.txt'), 'first\n');
    await checkpoint(dir);
    writeFileSync(join(dir, 'note.txt'), 'second\n');
    let gitSpawns = 0;
    const proto = ChildProcess.prototype as unknown as { spawn(options?: { file?: string }): unknown };
    const origSpawn = proto.spawn;
    t.mock.method(proto, 'spawn', function (this: ChildProcess, options?: { file?: string }) {
      if (String(options?.file ?? '').toLowerCase().includes('git')) gitSpawns++;
      return origSpawn.call(this, options);
    });
    await checkpoint(dir, { background: true });
    assert.ok(gitSpawns <= 2, `incremental checkpoint spawned ${gitSpawns} git processes (expected <= 2)`);
    assert.equal(execFileSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '2');
    gitSpawns = 0;
    await checkpoint(dir, { background: true });
    assert.ok(gitSpawns <= 2, `no-op checkpoint spawned ${gitSpawns} git processes (expected <= 2)`);
    assert.equal(execFileSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '2', 'no-op checkpoint creates no extra commit');
  } finally { removeDir(dir); }
});
