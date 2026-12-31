import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const WINDOWS_LOCKS = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_MS = 2_000;
let writeSeq = 0;

// external: Windows file sharing can transiently block rename with Defender or an indexer.
function renameRetryingWindowsLocks(temporary: string, file: string) {
  const started = Date.now();
  for (let wait = 10; ; wait = Math.min(wait * 2, 200)) {
    try { renameSync(temporary, file); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      const occupiedDir = code === 'EPERM' && (() => { try { return lstatSync(file).isDirectory(); } catch { return false; } })();
      if (occupiedDir || !WINDOWS_LOCKS.has(code) || Date.now() - started >= RENAME_RETRY_MS) {
        try { rmSync(temporary, { force: true }); } catch { }
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

export function atomicWrite(file: string, text: string | Uint8Array) {
  mkdirSync(resolve(file, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  // external: Windows cannot fsync read-only handles or open a directory for fsync.
  const fd = openSync(temporary, 'w+', 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  if (process.platform === 'win32') { renameRetryingWindowsLocks(temporary, file); return; }
  try { renameSync(temporary, file); } catch (error) { rmSync(temporary, { force: true }); throw error; }
  const parent = openSync(resolve(file, '..'), 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

// external: Windows file sharing can transiently block rename with Defender or an indexer.
async function renameRetryingWindowsLocksAsync(temporary: string, file: string): Promise<void> {
  const started = Date.now();
  for (let wait = 10; ; wait = Math.min(wait * 2, 200)) {
    try { await rename(temporary, file); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      const occupiedDir = code === 'EPERM' && await lstat(file).then(s => s.isDirectory(), () => false);
      if (occupiedDir || !WINDOWS_LOCKS.has(code) || Date.now() - started >= RENAME_RETRY_MS) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
      await delay(wait);
    }
  }
}

/** Atomically replaces a file with durable file and parent-directory syncs off the main event loop. */
export async function atomicWriteAsync(file: string, text: string | Uint8Array): Promise<void> {
  const dir = resolve(file, '..');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${++writeSeq}.tmp`;
  // external: Windows cannot fsync read-only handles or open a directory for fsync.
  const handle = await open(temporary, 'w+', 0o600);
  try {
    try { await handle.writeFile(text); await handle.sync(); }
    finally { await handle.close(); }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  if (process.platform === 'win32') { await renameRetryingWindowsLocksAsync(temporary, file); return; }
  try { await rename(temporary, file); }
  catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error; }
  const parent = await open(dir, 'r');
  try { await parent.sync(); } finally { await parent.close(); }
}

/** Atomically replaces an ephemeral file without fsyncing the file or parent directory. */
export async function atomicWriteEphemeral(file: string, text: string | Uint8Array): Promise<void> {
  await mkdir(resolve(file, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${++writeSeq}.tmp`;
  try { await writeFile(temporary, text, { mode: 0o600 }); }
  catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error; }
  if (process.platform === 'win32') { await renameRetryingWindowsLocksAsync(temporary, file); return; }
  try { await rename(temporary, file); }
  catch (error) { await rm(temporary, { force: true }).catch(() => {}); throw error; }
}
