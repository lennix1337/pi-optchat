import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { ShellJobs, longCommandMover } from '../src/shells.ts';
import { registerReapingBash } from '../src/shell-reaper.ts';
import { LONG_COMMAND_NOTE } from '../src/long-commands.ts';

const slow = `node -e "setTimeout(() => console.log('slow-ok'), 1500)"`;
const endless = `node -e "setTimeout(() => {}, 20000)"`;
const text = (result: { content: { text?: string }[] }) => result.content.map(part => part.text ?? '').join('\n');
const waitEnded = async (jobs: ShellJobs) => {
  const deadline = Date.now() + 15_000;
  while (jobs.list()[0]?.ended === undefined && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
};

function harness(options: { canMove?: () => boolean; graceMs: number; operatorMs?: number }) {
  const jobs = new ShellJobs(), tools = new Map<string, any>(), inputs: ((event: unknown) => void)[] = [], reports: string[] = [];
  const pi = { registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, handler: (event: unknown) => void) => { if (name === 'input') inputs.push(handler); } } as unknown as ExtensionAPI;
  jobs.setReporter({ finished: job => reports.push(`${job.state}: ${job.output.trim()}`), alerted() {} });
  registerReapingBash(pi, longCommandMover(pi, jobs, {}, options.canMove ?? (() => true), options.graceMs, options.operatorMs));
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => 'test-session', getSessionFile: () => undefined } };
  return { jobs, reports, bash: tools.get('bash'),
    call: (command: string, signal?: AbortSignal, id = 'call', timeout?: number) => tools.get('bash').execute(id, { command, timeout }, signal, undefined, ctx),
    write: (message: string, source: string) => { for (const handler of inputs) handler({ type: 'input', text: message, source, streamingBehavior: 'steer' }); } };
}

test('a command still running after the grace returns its background shell ID, and its end reaches the reporter', { timeout: 20_000 }, async () => {
  const h = harness({ graceMs: 200 });
  assert.ok(h.bash.description.includes(LONG_COMMAND_NOTE), 'the model reads that a long call returns a shell ID');
  const moved = await h.call(slow), job = h.jobs.list()[0];
  assert.equal(job.state, 'running', 'the call returned while the command was still running');
  assert.match(text(moved), new RegExp(`moved to background shell ${job.id}`));
  assert.equal(moved.details?.id, job.id, 'the result carries the shell ID as data');
  await waitEnded(h.jobs);
  assert.deepEqual(h.reports, ['completed: slow-ok']);
});

test('a timeout that ends before the move does not kill the command, whose later steps still run; a longer one, or one on a server, still does', { timeout: 40_000 }, async () => {
  const h = harness({ graceMs: 1_000 });
  assert.match(text(await h.call(`${slow}; echo tail-ok`, undefined, 'short', 0.5)), /moved to background shell/);
  await waitEnded(h.jobs);
  assert.deepEqual(h.reports, ['completed: slow-ok\ntail-ok']);
  await assert.rejects(h.call('tail -f /dev/null', undefined, 'forever', 0.5), /timed out after 0.5 seconds/);
  const longer = harness({ graceMs: 200 });
  await longer.call(endless, undefined, 'longer', 1);
  await waitEnded(longer.jobs);
  assert.equal(longer.jobs.list()[0].state, 'failed');
  assert.match(longer.reports[0], /timed out after 1 seconds/);
  const inPlace = harness({ graceMs: 1_000, canMove: () => false });
  await assert.rejects(inPlace.call(endless, undefined, 'in-place', 0.5), /timed out after 0.5 seconds/, 'nothing to move to: the limit is the only bound');
});

test('a command that ends within the grace returns its own result, and no shell or notice follows', { timeout: 20_000 }, async () => {
  const h = harness({ graceMs: 10_000 });
  assert.match(text(await h.call(`node -e "console.log('inline-ok')"`)), /inline-ok/);
  const failed = await h.call(`node -e "console.log('bad'); process.exit(3)"`);
  assert.equal(failed.isError, true);
  assert.match(text(failed), /bad[^]*exited with code 3/);
  assert.equal(h.jobs.list().length, 0);
  assert.deepEqual(h.reports, []);
});

test('an aborted turn stops the command it waits for, but not one that already left it', { timeout: 30_000 }, async () => {
  const waiting = harness({ graceMs: 10_000 }), turn = new AbortController();
  setTimeout(() => turn.abort(), 300);
  const started = Date.now();
  await Promise.resolve(waiting.call(endless, turn.signal)).catch(() => {});
  assert.ok(Date.now() - started < 8_000, 'the abort reached the command');
  const left = harness({ graceMs: 200 }), next = new AbortController();
  await left.call(endless, next.signal);
  next.abort();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(left.jobs.list()[0].state, 'running');
  left.jobs.stop(left.jobs.list()[0].id);
  await waitEnded(left.jobs);
  assert.equal(left.jobs.list()[0].state, 'stopped');
});

test('when the operator writes, a running command leaves the turn; an automatic message or a codemode script leaves it alone', { timeout: 30_000 }, async () => {
  const h = harness({ graceMs: 20_000, operatorMs: 100 });
  setTimeout(() => h.write('[gitwatch] checks passed', 'extension'), 100);
  assert.match(text(await h.call(slow)), /slow-ok/);
  setTimeout(() => h.write('[Slack] terminou?', 'extension'), 100);
  assert.match(text(await h.call(slow, undefined, 'call/1')), /slow-ok/, 'the script gets the output it asked for');
  assert.equal(h.jobs.list().length, 0);
  setTimeout(() => h.write('[Slack] terminou?', 'extension'), 100);
  const started = Date.now();
  assert.match(text(await h.call(endless)), /moved to background shell/);
  assert.ok(Date.now() - started < 5_000);
  h.jobs.stop(h.jobs.list()[0].id);
  await waitEnded(h.jobs);
});

test('without an OptChat profile (a subagent\'s plain Pi run), a long call runs in place', { timeout: 30_000 }, async () => {
  const h = harness({ graceMs: 200, canMove: () => false });
  assert.match(text(await h.call(slow)), /slow-ok/);
  assert.equal(h.jobs.list().length, 0, 'no managed shell without a profile to own it');
});
