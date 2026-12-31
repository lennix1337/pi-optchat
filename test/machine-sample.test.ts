import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { LinuxSampler, ProcTable } from '../src/machine/linux-sampler.ts';
import { parseSampleLine, type Sample } from '../src/machine/sample.ts';
import { ensureHelper, WindowsSampler } from '../src/machine/windows-sampler.ts';
import { tempDir } from './support.ts';


const recorded = readFileSync(new URL('./fixtures/machine-helper.jsonl', import.meta.url), 'utf8').trim().split('\n');

test('a recorded helper line parses into machine numbers and process rows', () => {
  const sample = parseSampleLine(recorded[0])!;
  assert.equal(sample.cpu, 32.2);
  assert.equal(sample.t, 1794355672984);
  assert.deepEqual([sample.memUsedMb, sample.memTotalMb, sample.idleS, sample.helperPid], [15529, 31653, 44.6, 23108]);
  assert.equal(sample.procs.length, 8);
  assert.deepEqual(sample.procs[5], { pid: 9572, ppid: 21116, start: 1794355075886, name: 'node.exe', cpuMs: 87390, workingSetKb: 828264, prio: 32 });
  assert.equal(sample.procs[7].prio, 0x4000, 'a below-normal process shows its class');
});

test('a recorded command line survives with its quotes and backslashes', () => {
  const sample = parseSampleLine(recorded[1])!;
  const bash = sample.procs.find(p => p.pid === 4321)!;
  assert.equal(bash.cmd, 'C:\\Program Files\\Git\\bin\\bash.exe -c "node -e \\"x\\""');
  assert.equal(sample.procs.find(p => p.pid === 9572)!.cmd, undefined);
});

test('a null CPU or idle time is kept as null, not as zero', () => {
  const sample = parseSampleLine('{"t":1,"cpu":null,"mem":[1,2],"idle":null,"pid":3,"p":[]}')!;
  assert.equal(sample.cpu, null);
  assert.equal(sample.idleS, null);
});

test('torn lines, banners and malformed rows are skipped instead of throwing', () => {
  assert.equal(parseSampleLine(''), undefined);
  assert.equal(parseSampleLine('{"t":1,"cpu":5,"mem":[1,2],"pid":3,"p":[[1,2,3,"a.exe",4'), undefined);
  assert.equal(parseSampleLine('Unhandled Exception: System.Exception'), undefined);
  assert.equal(parseSampleLine('{"t":"now","cpu":5,"mem":[1,2],"pid":3,"p":[]}'), undefined);
  const sample = parseSampleLine('{"t":1,"cpu":5,"mem":[1,2],"idle":0,"pid":3,"p":[[1,2,3,"a.exe",4,5,6],[7,8],["x"],[9,9,9,9,9,9,9]]}')!;
  assert.deepEqual(sample.procs.map(p => p.pid), [1]);
});

test('on Linux the sampler reads /proc: memory, this process and a child with its command line, given once', { skip: process.platform !== 'linux' }, async t => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000) /* machine-probe */'], { stdio: 'ignore' }), samples: Sample[] = [];
  t.after(() => { child.kill(); sampler.stop(); });
  const sampler = new LinuxSampler({ dir: '/nonexistent', rootPid: process.pid, intervalMs: 50, onSample: sample => samples.push(sample) });
  await sampler.start();
  while (samples.length < 3) await new Promise(done => setTimeout(done, 20));
  const [first, second] = samples, row = first!.procs.find(p => p.pid === child.pid)!;
  assert.equal(row.ppid, process.pid);
  assert.match(row.cmd ?? '', /machine-probe/);
  assert.ok(Math.abs(row.start - Date.now()) < 60_000, 'the start is a wall-clock time');
  assert.equal(second!.procs.find(p => p.pid === child.pid)!.cmd, undefined);
  assert.equal(second!.procs.find(p => p.pid === child.pid)!.start, row.start);
  assert.ok(first!.memTotalMb > first!.memUsedMb && first!.memUsedMb > 0 && first!.cpu === null && typeof samples[2]!.cpu === 'number');
});

function writeSyntheticProc(root: string, count: number, cpuTotal = 1000) {
  writeFileSync(join(root, 'stat'), `cpu  ${cpuTotal} 0 500 9000 100 0 0 0 0 0\nbtime 1700000000\n`);
  writeFileSync(join(root, 'meminfo'), 'MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\n');
  for (let i = 1; i <= count; i++) {
    const pid = 1000 + i;
    const procDir = join(root, String(pid));
    mkdirSync(procDir, { recursive: true });
    writeFileSync(join(procDir, 'stat'), `${pid} (node (worker)) S 1 1 1 0 -1 4194304 0 0 0 0 ${10 + i} 5 0 0 20 0 1 0 ${100 + i} 0 256 0 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0\n`);
    writeFileSync(join(procDir, 'cmdline'), i === 1 ? '' : `/usr/bin/node\0server.js\0${'x'.repeat(250)}`);
  }
}

test('ProcTable.create and readAsync match synchronous read across cold and warm scans', async () => {
  const { dir, close } = tempDir('optchat-proc-parity-');
  try {
    writeSyntheticProc(dir, 5, 1000);
    mkdirSync(join(dir, '9999'));
    const syncTable = new ProcTable(dir, name => name === 'CLK_TCK' ? 100 : 4096);
    const asyncTable = await ProcTable.create(dir, async name => name === 'CLK_TCK' ? 100 : 4096);
    const coldSync = syncTable.read(1700001000000);
    const coldAsync = await asyncTable.readAsync(1700001000000);
    assert.deepEqual(coldAsync, coldSync);
    assert.equal(coldAsync.procs.find(p => p.pid === 1001)?.name, 'kernel');
    assert.equal(coldAsync.procs.find(p => p.pid === 1001)?.cmd, undefined);
    assert.equal(coldAsync.procs.find(p => p.pid === 1002)?.cmd?.length, 200);

    writeSyntheticProc(dir, 5, 1500);
    rmSync(join(dir, '1005'), { recursive: true, force: true });
    const warmSync = syncTable.read(1700001015000);
    const warmAsync = await asyncTable.readAsync(1700001015000);
    assert.deepEqual(warmAsync, warmSync);
    assert.equal(warmAsync.procs.find(p => p.pid === 1002)?.cmd, undefined);
    assert.ok(warmAsync.cpu !== null && warmAsync.cpu > 0);
  } finally { close(); }
});

test('LinuxSampler.stop during startup or mid-scan cancels ticks and emits no post-stop sample or running status', async () => {
  let releaseCreate!: () => void;
  const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
  const startupSamples: Sample[] = [], startupStatuses: string[] = [];
  const startupSampler = new LinuxSampler(
    { dir: '/nonexistent', rootPid: process.pid, intervalMs: 20, onSample: s => startupSamples.push(s), onStatus: s => startupStatuses.push(s.state) },
    async () => { await createGate; return ProcTable.create(); },
  );
  const starting = startupSampler.start();
  startupSampler.stop();
  releaseCreate();
  await starting;
  await new Promise(done => setTimeout(done, 40));
  assert.deepEqual(startupSamples, []);
  assert.deepEqual(startupStatuses, ['stopped']);

  let releaseRead!: () => void;
  const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
  const midSamples: Sample[] = [], midStatuses: string[] = [];
  const fakeTable = {
    readAsync: async (): Promise<Sample> => {
      await readGate;
      return { t: Date.now(), cpu: null, memUsedMb: 1, memTotalMb: 2, idleS: null, helperPid: 0, procs: [] };
    },
  } as unknown as ProcTable;
  const midSampler = new LinuxSampler(
    { dir: '/nonexistent', rootPid: process.pid, intervalMs: 20, onSample: s => midSamples.push(s), onStatus: s => midStatuses.push(s.state) },
    async () => fakeTable,
  );
  const midStarting = midSampler.start();
  await new Promise(done => setTimeout(done, 10));
  midSampler.stop();
  releaseRead();
  await midStarting;
  await new Promise(done => setTimeout(done, 40));
  assert.deepEqual(midSamples, []);
  assert.deepEqual(midStatuses, ['stopped']);
});

test('ProcTable.readAsync keeps main-thread event-loop delay low on a 1,000-process synthetic /proc tree', { skip: process.platform !== 'linux' }, async () => {
  const { dir, close } = tempDir('optchat-proc-delay-');
  try {
    writeSyntheticProc(dir, 1000, 1000);
    const table = await ProcTable.create(dir, async name => name === 'CLK_TCK' ? 100 : 4096);
    await new Promise(done => setTimeout(done, 10));
    const histogram = monitorEventLoopDelay({ resolution: 1 });
    histogram.enable();
    await new Promise<void>((resolve, reject) => {
      setTimeout(async () => {
        try {
          const sample = await table.readAsync(1700001000000);
          assert.equal(sample.procs.length, 1000);
          resolve();
        } catch (error) { reject(error); }
      }, 5);
    });
    await new Promise(done => setTimeout(done, 5));
    histogram.disable();
    const p95DelayMs = histogram.percentile(95) / 1e6;
    assert.ok(p95DelayMs < 10, `expected async 1,000-proc scan p95 event-loop delay < 10ms, got ${p95DelayMs.toFixed(2)}ms (max ${(histogram.max / 1e6).toFixed(2)}ms)`);
  } finally { close(); }
});

test('the real helper compiles, samples this process and sees a child of the root with its command line', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  const { dir, close } = tempDir('optchat-machine-');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000) /* machine-probe */'], { stdio: 'ignore', windowsHide: true });
  const samples: Sample[] = [];
  let done: () => void; const enough = new Promise<void>(resolve => { done = resolve; });
  const sampler = new WindowsSampler({ dir, rootPid: process.pid, intervalMs: 500, onSample: s => { samples.push(s); if (samples.length >= 3) done(); } });
  try {
    await sampler.start();
    await enough;
    const last = samples.at(-1)!;
    assert.equal(samples[0].cpu, null, 'the first sample has no interval to measure');
    assert.ok(last.cpu !== null && last.cpu >= 0 && last.cpu <= 100);
    assert.ok(last.memTotalMb > 1000 && last.memUsedMb > 0 && last.memUsedMb <= last.memTotalMb);
    assert.ok(last.procs.some(p => p.pid === process.pid && p.name.toLowerCase() === 'node.exe' && p.cpuMs > 0 && p.workingSetKb > 0));
    const mine = samples.flatMap(s => s.procs).find(p => p.pid === child.pid);
    assert.ok(mine?.cmd?.includes('machine-probe'), 'the first sample of a process in the root tree carries its command line');
    assert.notEqual(last.helperPid, process.pid);
    assert.equal(last.procs.find(p => p.pid === last.helperPid)?.prio, 0x40, 'the helper itself runs at idle priority');
  } finally { sampler.stop(); child.kill(); close(); }
});

test('the real helper gives the command line of a fresh process whose parent is already gone', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  const { dir, close } = tempDir('optchat-machine-');
  const samples: Sample[] = [];

  const sampler = new WindowsSampler({ dir, rootPid: 99_999_999, intervalMs: 500, onSample: s => samples.push(s) });
  let orphan: number | undefined;
  try {
    await sampler.start();
    const launcher = spawn(process.execPath, ['-e', `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000) /* orphan-probe */'], { detached: true, stdio: 'ignore', windowsHide: true }); console.log(c.pid); c.unref();`], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    orphan = await new Promise<number>(resolve => launcher.stdout!.once('data', d => resolve(Number(String(d).trim()))));
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !samples.flatMap(s => s.procs).some(p => p.pid === orphan && p.cmd)) await new Promise(r => setTimeout(r, 250));
    const mine = samples.flatMap(s => s.procs).find(p => p.pid === orphan && p.cmd);
    assert.ok(mine?.cmd?.includes('orphan-probe'), 'an orphan carries its command line on its first sample');
    assert.ok(!samples.at(-1)!.procs.some(p => p.pid === launcher.pid), 'the launcher is gone, as in the incident');
  } finally { sampler.stop(); if (orphan) try { process.kill(orphan); } catch {   } close(); }
});

test('stopping a sampler during helper compilation aborts the build and leaves no status flip or temp exe', async () => {
  const { dir, close } = tempDir('optchat-machine-abort-');
  try {
    await assert.rejects((ensureHelper as (dir: string, signal?: AbortSignal) => Promise<string>)(dir, AbortSignal.abort()), /abort/i);
    if (process.platform === 'win32') {
      const statuses: string[] = [];
      const sampler = new WindowsSampler({ dir, rootPid: process.pid, intervalMs: 500, onSample: () => {}, onStatus: s => statuses.push(s.state) });
      const starting = sampler.start();
      sampler.stop();
      await starting;
      assert.equal(sampler.status.state, 'stopped');
      assert.equal(statuses.at(-1), 'stopped', `statuses after stop: ${JSON.stringify(statuses)}`);
      const bin = join(dir, 'bin');
      const temps = existsSync(bin) ? readdirSync(bin).filter(f => f.endsWith('.tmp.exe')) : [];
      assert.deepEqual(temps, [], 'aborted compilation leaves no temporary exe');
    }
  } finally { close(); }
});
