import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { followDurable, launchDurable, pendingDurable } from '../src/durable-shells.ts';
import { ShellJobs, registerShellTools, resumeDurableShells } from '../src/shells.ts';
import { shellEnded, tempDir } from './support.ts';

const job = (id: string, command: string, cwd: string) => ({ id, command, cwd, started: Date.now(), notify: 'end' as const });
const untilReleased = 'for i in $(seq 300); do [ -e release ] && break; sleep 0.1; done';
const release = (cwd: string) => writeFileSync(join(cwd, 'release'), '');

test('a durable shell outlives the process that launched it and is followed again, once, by the next one', { timeout: 60_000 }, async () => {
  const temp = tempDir('durable-'), root = join(temp.dir, 'shells');
  try {

    const launcher = `import { launchDurable } from ${JSON.stringify(new URL('../src/durable-shells.ts', import.meta.url).href)};
launchDurable(${JSON.stringify(root)}, { id: 'crash', command: '${untilReleased}; echo fim; exit 3', cwd: ${JSON.stringify(temp.dir)}, started: Date.now(), notify: 'end' });`;
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', launcher], { stdio: 'ignore' });
    const [pending, ...rest] = pendingDurable(root);
    assert.equal(pending?.id, 'crash');
    assert.deepEqual(rest, []);
    const jobs = new ShellJobs();
    assert.deepEqual(resumeDurableShells(jobs, { durableDir: () => root }), ['crash']);
    assert.deepEqual(resumeDurableShells(jobs, { durableDir: () => root }), [], 'an already followed shell is not followed twice');
    release(temp.dir);
    const ended = await shellEnded(jobs, 'crash');
    assert.equal(ended?.exitCode, 3);
    assert.match(ended?.output ?? '', /fim/);
    assert.deepEqual(pendingDurable(root), [], 'its end is reported once');
  } finally { temp.close(); }
});

test('a durable shell a wake started is still known as the wake\'s by the process that follows it again', { timeout: 60_000 }, async () => {
  const temp = tempDir('durable-'), root = join(temp.dir, 'shells'), jobs = new ShellJobs(), reopened = new ShellJobs();
  try {
    let start!: (id: string, args: object, signal: undefined, update: undefined, ctx: { cwd: string }) => Promise<{ details: { id: string } }>;
    registerShellTools({ registerTool: (tool: { name: string; execute: typeof start }) => { if (tool.name === 'shell_start') start = tool.execute; } } as never, jobs, undefined, { durableDir: () => root, wake: () => true });
    const { details: { id } } = await start('call', { command: untilReleased, durable: true }, undefined, undefined, { cwd: temp.dir });
    assert.deepEqual(resumeDurableShells(reopened, { durableDir: () => root }), [id]);
    assert.deepEqual([jobs, reopened].map(known => known.find(id)?.wake), [true, true]);
    release(temp.dir);
    await Promise.all([jobs, reopened].map(known => shellEnded(known, id)));
  } finally { temp.close(); }
});

test('closing Pi leaves a durable shell and an open browser running, and the next open follows them; another shell stops', { timeout: 60_000 }, async () => {
  const temp = tempDir('durable-'), root = join(temp.dir, 'shells'), jobs = new ShellJobs(), reopened = new ShellJobs();
  try {
    let start!: (id: string, args: object, signal: undefined, update: undefined, ctx: { cwd: string }) => Promise<{ details: { id: string } }>;
    registerShellTools({ registerTool: (tool: { name: string; execute: typeof start }) => { if (tool.name === 'shell_start') start = tool.execute; } } as never, jobs, undefined, { durableDir: () => root });
    const run = async (args: object) => (await start('call', args, undefined, undefined, { cwd: temp.dir })).details.id;
    const work = await run({ command: `${untilReleased}; echo done`, durable: true }), browser = await run({ command: `${untilReleased}; echo closed --remote-debugging-port=9` }), plain = await run({ command: 'sleep 30' });
    await jobs.close();
    assert.equal(jobs.find(plain)?.state, 'stopped');
    assert.deepEqual(resumeDurableShells(reopened, { durableDir: () => root }).sort(), [work, browser].sort());
    release(temp.dir);
    await Promise.all([work, browser].map(id => shellEnded(reopened, id)));
    assert.deepEqual([work, browser].map(id => [reopened.find(id)?.state, reopened.find(id)?.output.trim()]), [['completed', 'done'], ['completed', 'closed --remote-debugging-port=9']]);
  } finally { temp.close(); }
});

test('a durable shell whose process vanished without an exit code is reported as lost, not as success', { timeout: 30_000 }, async () => {
  const temp = tempDir('durable-'), root = join(temp.dir, 'shells');
  try {
    const record = launchDurable(root, job('lost', 'sleep 30', temp.dir));
    const result = followDurable(root, { ...record, pid: 2 ** 22 + 7 }, new AbortController().signal, () => {}, { pollMs: 50 });
    const ended = await result;
    assert.equal(ended.failed, true);
    assert.match(ended.output, /without recording an exit code/);
    const stop = new AbortController();
    const following = followDurable(root, record, stop.signal, () => {}, { pollMs: 50 });
    stop.abort();
    await assert.rejects(following, /aborted/);
  } finally { temp.close(); }
});
