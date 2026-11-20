// Offline SessionManager retention probe. No session content is printed or modified.
// node --expose-gc scripts/bench-session-rss.mjs <session.jsonl> <pi-coding-agent package dir> [cycles]
// Uses a temporary copy: the Pi version must be supplied explicitly. This measures the session manager,
// not the full extension or the live Pi process; RSS may remain high after V8 has released objects.
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [file, packageDir, countArg = '3'] = process.argv.slice(2);
const cycles = Number(countArg);
if (!file || !packageDir || !Number.isSafeInteger(cycles) || cycles < 1 || !globalThis.gc) {
  throw new Error('Usage: node --expose-gc scripts/bench-session-rss.mjs <session.jsonl> <pi-coding-agent package dir> [positive cycles]');
}
const pkg = resolve(packageDir);
const { version } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
const { SessionManager } = await import(pathToFileURL(join(pkg, 'dist', 'core', 'session-manager.js')).href);
const dir = mkdtempSync(join(tmpdir(), 'pi-session-rss-'));
const mb = n => Math.round(n / 104857.6) / 10;
function memory() {
  globalThis.gc(); globalThis.gc();
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rssMiB: mb(rss), heapMiB: mb(heapUsed), externalMiB: mb(external), arrayBuffersMiB: mb(arrayBuffers) };
}
try {
  const copy = join(dir, 'session.jsonl');
  copyFileSync(file, copy);
  console.log(JSON.stringify({ piVersion: version, node: process.version, sessionBytes: statSync(copy).size, cycles, baseline: memory() }));
  for (let cycle = 1; cycle <= cycles; cycle++) {
    let manager = SessionManager.open(copy);
    const entries = manager.getEntryCount();
    const loaded = memory();
    let context = manager.buildSessionContext();
    const messages = context.messages.length;
    const projected = memory();
    context = null; manager = null;
    await new Promise(resolve => setImmediate(resolve));
    const released = memory();
    console.log(JSON.stringify({ cycle, entries, messages, loaded, projected, released }));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
