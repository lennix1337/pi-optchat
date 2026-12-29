import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_MAX_OUTBOUND_FILE_BYTES,
  OutboundFileError,
  openedFileIsValidated,
  readValidatedOutboundFile,
  type OutboundFileRefusalCode,
} from '../src/outbound-file-guard.ts';

async function assertRefusal(fn: () => Promise<unknown>, expectedCode: OutboundFileRefusalCode): Promise<OutboundFileError> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof OutboundFileError, `expected OutboundFileError(${expectedCode}), got ${String(caught)}`);
  assert.equal(caught.code, expectedCode);
  return caught;
}

test('readValidatedOutboundFile accepts clean files, symlinks to allowed files, and returns verified bytes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-guard-ok-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const report = join(dir, 'report.md');
  writeFileSync(report, '# Summary\nAll checks passed.\n');
  const validated = await readValidatedOutboundFile(report, { allowedRoots: [dir], maxBytes: 1024 });
  assert.equal(validated.path, realpathSync.native(report));
  assert.equal(validated.name, 'report.md');
  assert.ok(Buffer.isBuffer(validated.bytes));
  assert.equal(validated.bytes.toString('utf8'), '# Summary\nAll checks passed.\n');

  const link = join(dir, 'latest.md');
  symlinkSync(report, link);
  const linked = await readValidatedOutboundFile(link, { allowedRoots: [dir] });
  assert.equal(linked.path, realpathSync.native(report));
  assert.equal(linked.name, 'latest.md');
  assert.deepEqual(linked.bytes, validated.bytes);
  assert.equal(DEFAULT_MAX_OUTBOUND_FILE_BYTES, 50 * 1024 * 1024);
});

test('readValidatedOutboundFile enforces path, folder, credential, regular-file, size, and secret checks', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'outbound-guard-refuse-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const allowedDir = join(root, 'allowed');
  const outsideDir = join(root, 'outside');
  const subDir = join(allowedDir, 'nested');
  const sshDir = join(allowedDir, '.ssh');
  mkdirSync(allowedDir);
  mkdirSync(outsideDir);
  mkdirSync(subDir);
  mkdirSync(sshDir);

  const outsideFile = join(outsideDir, 'note.txt');
  const envFile = join(allowedDir, '.env.production');
  const sshConfig = join(sshDir, 'config');
  const linkToSecret = join(allowedDir, 'innocent.txt');
  const emptyFile = join(allowedDir, 'empty.txt');
  const bigFile = join(allowedDir, 'big.txt');
  const secretText = join(allowedDir, 'leak.txt');

  writeFileSync(outsideFile, 'safe content outside allowed roots');
  writeFileSync(envFile, 'PORT=3000');
  writeFileSync(sshConfig, 'Host example');
  symlinkSync(sshConfig, linkToSecret);
  writeFileSync(emptyFile, '');
  writeFileSync(bigFile, 'x'.repeat(65));
  const token = 'ghp_' + 'a'.repeat(36);
  writeFileSync(secretText, `token: ${token}`);

  await assertRefusal(() => readValidatedOutboundFile('relative.txt', { allowedRoots: [allowedDir] }), 'file_path_not_absolute');
  await assertRefusal(() => readValidatedOutboundFile(join(allowedDir, 'missing.txt'), { allowedRoots: [allowedDir] }), 'file_not_found');
  await assertRefusal(() => readValidatedOutboundFile(outsideFile, { allowedRoots: [allowedDir] }), 'file_outside_generated_folders');
  await assertRefusal(() => readValidatedOutboundFile(envFile, { allowedRoots: [allowedDir] }), 'file_is_credential');
  await assertRefusal(() => readValidatedOutboundFile(sshConfig, { allowedRoots: [allowedDir] }), 'file_is_credential');
  await assertRefusal(() => readValidatedOutboundFile(linkToSecret, { allowedRoots: [allowedDir] }), 'file_is_credential');
  await assertRefusal(() => readValidatedOutboundFile(subDir, { allowedRoots: [allowedDir] }), 'file_not_regular');

  const emptyErr = await assertRefusal(() => readValidatedOutboundFile(emptyFile, { allowedRoots: [allowedDir], maxBytes: 64 }), 'file_size_not_allowed');
  assert.equal(emptyErr.size, 0);
  assert.equal(emptyErr.maxBytes, 64);

  const bigErr = await assertRefusal(() => readValidatedOutboundFile(bigFile, { allowedRoots: [allowedDir], maxBytes: 64 }), 'file_size_not_allowed');
  assert.equal(bigErr.size, 65);
  assert.equal(bigErr.maxBytes, 64);

  await assertRefusal(() => readValidatedOutboundFile(secretText, { allowedRoots: [allowedDir] }), 'file_has_secret');
});

test('readValidatedOutboundFile scans binaries with skipEntropy for null bytes while still catching named secrets', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-guard-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const highEntropy = 'Zq8XvB3kLmN0pR7tYw2HcJ5sDf9GaE4uQi6KoT1x';
  const cleanBin = join(dir, 'image.pdf');
  const cleanBytes = Buffer.concat([Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00]), Buffer.from(highEntropy)]);
  writeFileSync(cleanBin, cleanBytes);

  const ok = await readValidatedOutboundFile(cleanBin, { allowedRoots: [dir] });
  assert.deepEqual(ok.bytes, cleanBytes);

  const token = 'ghp_' + 'b'.repeat(36);
  const leakyBin = join(dir, 'leaky.pdf');
  writeFileSync(leakyBin, Buffer.concat([cleanBytes, Buffer.from(`\n${token}`)]));
  await assertRefusal(() => readValidatedOutboundFile(leakyBin, { allowedRoots: [dir] }), 'file_has_secret');
});

test('openedFileIsValidated detects when an opened descriptor does not match the validated path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-guard-toctou-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fileA = join(dir, 'a.txt');
  const fileB = join(dir, 'b.txt');
  writeFileSync(fileA, 'alpha');
  writeFileSync(fileB, 'beta');

  const realA = realpathSync.native(fileA);
  const realB = realpathSync.native(fileB);
  const handle = await open(realA, 'r');
  try {
    const info = await handle.stat();
    assert.equal(await openedFileIsValidated(handle.fd, realA, info), true);
    assert.equal(await openedFileIsValidated(handle.fd, realB, info), false);
  } finally {
    await handle.close();
  }

  const changedErr = new OutboundFileError('file_changed');
  assert.equal(changedErr.code, 'file_changed');
  assert.equal(changedErr.name, 'OutboundFileError');
});

test('readValidatedOutboundFile refuses a named pipe without waiting for a writer', { skip: process.platform === 'win32' }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'outbound-guard-fifo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pipe = join(root, 'pipe.txt');
  execFileSync('mkfifo', [pipe]);
  let waited = false;
  const release = setTimeout(() => { waited = true; closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK)); }, 2_000);
  await assertRefusal(() => readValidatedOutboundFile(pipe, { allowedRoots: [root] }), 'file_not_regular');
  clearTimeout(release);
  assert.equal(waited, false, 'the open waited for a writer');
});
