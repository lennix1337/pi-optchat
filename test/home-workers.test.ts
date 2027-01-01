import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activeHomeAgents,
  agentHomeStep,
  HOME_WORKER_DEBOUNCE_MS,
  homeWorkers,
  homeWorkersFingerprint,
  watchHomeWorkers,
  type HomeWorkerChildren,
} from '../src/home-workers.ts';
import { createRemoteSupervision } from '../src/remote-supervision.ts';
import type { RunInfo, RunState } from '../src/runs.ts';
import { ShellJobs } from '../src/shells.ts';

const NOW = Date.parse('2026-12-22T23:00:00Z');

function makeRun(id: string, state: RunState, over: Partial<RunInfo> = {}): RunInfo {
  return {
    id,
    task: `Task for ${id}`,
    cwd: '/home/u/projetos/pi-optchat',
    model: 'openai-codex/gpt-5',
    thinking: 'medium',
    parentSession: 'sess-1',
    started: NOW - 60_000,
    depth: 1,
    state,
    guidance: [],
    ...over,
  };
}

class FakeChildren implements HomeWorkerChildren {
  private readonly listeners = new Set<() => void>();
  runList: RunInfo[] = [];
  liveMap = new Map<string, { info: RunInfo; lastTool?: { name: string; args: unknown } }>();

  runs() { return this.runList; }
  info(id: string) { return this.runList.find(r => r.id === id); }
  live(id: string) { return this.liveMap.get(id); }
  descendants() { return []; }
  messages() { return []; }
  async stop() {}
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  get listenerCount() { return this.listeners.size; }
  emit() { for (const l of this.listeners) l(); }
}

function fakeTimers() {
  let nextId = 1;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  return {
    pending,
    setTimer(fn: () => void, ms: number) {
      const id = nextId++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimer(handle: unknown) {
      pending.delete(handle as number);
    },
    flush() {
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, { fn }] of entries) fn();
    },
  };
}

test('activeHomeAgents and homeWorkers match agentes across running, waiting, paused, stopping, and quota-parked runs', () => {
  const children = new FakeChildren();
  const shells = new ShellJobs();

  const running = makeRun('run11111-aaaa', 'running', { task: 'Implement feature' });
  const waiting = makeRun('wait2222-bbbb', 'waiting', { task: 'Wait on child agents' });
  const paused = makeRun('paus3333-cccc', 'paused', { task: 'Review migration plan' });
  const stopping = makeRun('stop4444-dddd', 'stopping', { task: 'Clean up build' });
  const parked = makeRun('park5555-eeee', 'interrupted', {
    task: 'Resume after quota resets',
    parked: { until: NOW + 600_000, reason: 'quota', provider: 'anthropic', attempts: 1 },
  });
  const completed = makeRun('done6666-ffff', 'completed', { ended: NOW - 5_000 });
  const failed = makeRun('fail7777-0000', 'failed', { ended: NOW - 4_000 });
  const stopped = makeRun('halt8888-1111', 'stopped', { ended: NOW - 3_000 });
  const interrupted = makeRun('cut99999-2222', 'interrupted', { ended: NOW - 2_000 });

  children.runList = [running, waiting, paused, stopping, parked, completed, failed, stopped, interrupted];
  children.liveMap.set(running.id, { info: running, lastTool: { name: 'read', args: { path: 'src/index.ts' } } });
  children.liveMap.set(waiting.id, { info: waiting, lastTool: { name: 'bash', args: { command: 'npm test' } } });
  children.liveMap.set(paused.id, { info: paused });
  children.liveMap.set(stopping.id, { info: stopping, lastTool: { name: 'edit', args: { path: 'src/home-workers.ts' } } });

  shells.begin('sh111111-aaaa', 'npm run watch', '/home/u/projetos/pi-optchat', 'background', 'main', { label: 'watch tests', started: NOW - 30_000 });
  shells.start('sleep 60', '/home/u/projetos/site', async signal => {
    await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    return { output: '', failed: false };
  }, { id: 'sh222222-bbbb', label: 'deploy check', started: NOW - 20_000 });
  shells.stop('sh222222-bbbb');
  shells.begin('sh333333-cccc', 'ls -la', '/home/u/projetos/site', 'foreground', 'main', { started: NOW - 10_000 });
  shells.begin('sh444444-dddd', 'echo done', '/home/u/projetos/site', 'background', 'main', { started: NOW - 5_000 });
  shells.end('sh444444-dddd', 'done', false);

  const agents = activeHomeAgents(children);
  assert.deepEqual(agents.map(a => a.info.id), [running.id, waiting.id, paused.id, stopping.id, parked.id]);
  assert.equal(agents[0]!.tool?.name, 'read');
  assert.equal(agents[1]!.tool?.name, 'bash');
  assert.equal(agents[4]!.tool, undefined);

  const supervision = createRemoteSupervision({ children: () => children, shells: () => shells, now: () => NOW });
  const listed = supervision.listAgents();
  assert.match(listed, /\*Subagentes ativos \(5\):\*/);
  for (const run of [running, waiting, paused, stopping, parked]) {
    assert.ok(listed.includes(run.id.slice(0, 8)), `agentes should include ${run.id}`);
  }

  const workers = homeWorkers(children, shells);
  assert.deepEqual(
    workers.map(w => ({ id: w.id, shell: Boolean(w.shell), step: w.step })),
    [
      { id: running.id, shell: false, step: agentHomeStep(running, { name: 'read', args: { path: 'src/index.ts' } }) },
      { id: waiting.id, shell: false, step: `Aguardando · ${agentHomeStep(running, { name: 'bash', args: { command: 'npm test' } })}` },
      { id: paused.id, shell: false, step: 'Pausado' },
      { id: stopping.id, shell: false, step: `Parando · ${agentHomeStep(running, { name: 'edit', args: { path: 'src/home-workers.ts' } })}` },
      { id: parked.id, shell: false, step: 'Aguardando cota' },
      { id: 'sh222222-bbbb', shell: true, step: 'Parando' },
      { id: 'sh111111-aaaa', shell: true, step: undefined },
    ],
  );
  assert.ok(!workers.some(w => [completed.id, failed.id, stopped.id, interrupted.id, 'sh333333-cccc', 'sh444444-dddd'].includes(w.id)));
});

test('watchHomeWorkers debounces lifecycle transitions and triggers zero refreshes for 50 stdout-only shell updates', () => {
  const children = new FakeChildren();
  const shells = new ShellJobs();
  const timers = fakeTimers();
  let refreshes = 0;

  const unwatch = watchHomeWorkers({
    children,
    shells,
    refreshHome: () => { refreshes++; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  shells.begin('sh111111-aaaa', 'npm run dev', '/home/u/projetos/pi-optchat', 'background', 'main', { label: 'dev server' });
  assert.equal(timers.pending.size, 1);
  assert.equal([...timers.pending.values()][0]!.ms, HOME_WORKER_DEBOUNCE_MS);
  timers.flush();
  assert.equal(refreshes, 1, 'shell start should trigger one debounced refresh');

  for (let i = 0; i < 50; i++) {
    shells.update('sh111111-aaaa', `stdout chunk ${i}\n`);
  }
  assert.equal(timers.pending.size, 0, 'stdout-only updates must not schedule a refresh');
  assert.equal(refreshes, 1, '50 stdout updates must produce zero refreshes');

  const run = makeRun('run11111-aaaa', 'running');
  children.runList = [run];
  children.liveMap.set(run.id, { info: run });
  children.emit();
  run.state = 'waiting';
  children.emit();
  run.state = 'paused';
  children.emit();
  assert.equal(timers.pending.size, 1, 'rapid transitions coalesce into one trailing timer');
  timers.flush();
  assert.equal(refreshes, 2);

  run.state = 'interrupted';
  run.parked = { until: NOW + 300_000, reason: 'quota', provider: 'anthropic', attempts: 1 };
  children.liveMap.delete(run.id);
  children.emit();
  timers.flush();
  assert.equal(refreshes, 3, 'quota park triggers refresh');

  delete run.parked;
  run.state = 'completed';
  children.emit();
  timers.flush();
  assert.equal(refreshes, 4, 'subagent exit triggers refresh');

  shells.end('sh111111-aaaa', 'exited', false);
  timers.flush();
  assert.equal(refreshes, 5, 'shell exit triggers refresh');

  unwatch();
});

test('watchHomeWorkers unregisters subscriptions and cancels pending debounce timer on close', () => {
  const children = new FakeChildren();
  const shells = new ShellJobs();
  const timers = fakeTimers();
  let refreshes = 0;

  const unwatch = watchHomeWorkers({
    children,
    shells,
    refreshHome: () => { refreshes++; },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  assert.equal(children.listenerCount, 1);

  const run = makeRun('run11111-aaaa', 'running');
  children.runList = [run];
  children.liveMap.set(run.id, { info: run });
  children.emit();
  assert.equal(timers.pending.size, 1);

  unwatch();
  assert.equal(timers.pending.size, 0, 'pending debounce timer must be cancelled on close');
  assert.equal(children.listenerCount, 0, 'children subscription must be removed on close');

  run.state = 'completed';
  children.emit();
  shells.begin('sh111111-aaaa', 'echo hi', '/home/u/projetos/pi-optchat', 'background', 'main');
  assert.equal(timers.pending.size, 0, 'post-close events must not schedule refreshes');
  assert.equal(refreshes, 0);
});

test('homeWorkersFingerprint ignores shell stdout and foreground shells while tracking state and step changes', () => {
  const children = new FakeChildren();
  const shells = new ShellJobs();

  shells.begin('sh111111-aaaa', 'npm test', '/home/u/projetos/pi-optchat', 'background', 'main');
  const before = homeWorkersFingerprint(children, shells);
  shells.update('sh111111-aaaa', 'line 1\nline 2\n');
  shells.begin('fg222222-bbbb', 'git status', '/home/u/projetos/pi-optchat', 'foreground', 'main');
  assert.equal(homeWorkersFingerprint(children, shells), before);

  const run = makeRun('run11111-aaaa', 'running');
  children.runList = [run];
  children.liveMap.set(run.id, { info: run, lastTool: { name: 'read', args: { path: 'a.ts' } } });
  const withRead = homeWorkersFingerprint(children, shells);
  assert.notEqual(withRead, before);

  children.liveMap.set(run.id, { info: run, lastTool: { name: 'edit', args: { path: 'a.ts' } } });
  const withEdit = homeWorkersFingerprint(children, shells);
  assert.notEqual(withEdit, withRead);
});
