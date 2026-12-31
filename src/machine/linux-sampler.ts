import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import type { ProcRow, Sample, Sampler, SamplerOptions } from './sample.ts';

const execFileAsync = promisify(execFile);
const CMD_MAX = 200;
const PROC_CONCURRENCY = 24;
interface Seen { start: number; name: string }

/** The fields of a /proc/<pid>/stat line that follow the program name, which may itself hold spaces and parentheses; the first one is the state. */
export const statFields = (stat: string): string[] => stat.slice(stat.lastIndexOf(')') + 2).split(' ');

const parseKb = (memory: string, key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(memory)?.[1] ?? 0);

/**
 * Reads the process table from /proc: one small file per process, and the command line only the first time a process is
 * seen. Kernel threads, which have no command line, are one owner. A server has no keyboard, so `idleS` is unknown.
 */
export class ProcTable {
  private seen = new Map<number, Seen>();
  private busy?: { busy: number; total: number };
  private readonly tickMs: number;
  private readonly pageKb: number;
  constructor(private readonly root = '/proc', conf: (name: string) => number = name => Number(execFileSync('getconf', [name], { encoding: 'utf8' }))) {
    this.tickMs = 1000 / conf('CLK_TCK'); this.pageKb = conf('PAGESIZE') / 1024;
  }

  /** Resolves `CLK_TCK` and `PAGESIZE` asynchronously via `getconf` and constructs a `ProcTable`. */
  static async create(
    root = '/proc',
    conf: (name: string) => number | Promise<number> = async name => Number((await execFileAsync('getconf', [name], { encoding: 'utf8' })).stdout),
  ): Promise<ProcTable> {
    const [clkTck, pageSize] = await Promise.all([conf('CLK_TCK'), conf('PAGESIZE')]);
    return new ProcTable(root, name => name === 'CLK_TCK' ? clkTck : pageSize);
  }

  read(now = Date.now()): Sample {
    const text = (file: string) => readFileSync(`${this.root}/${file}`, 'utf8');
    const stat = text('stat'), memory = text('meminfo');
    const boot = Number(/^btime (\d+)$/m.exec(stat)?.[1]) * 1000;
    const procs: ProcRow[] = [], seen = new Map<number, Seen>();
    for (const entry of readdirSync(this.root)) {
      const pid = Number(entry);
      if (!Number.isInteger(pid)) continue;
      const row = this.process(pid, boot, text);
      if (!row) continue;
      procs.push(row); seen.set(pid, { start: row.start, name: row.name });
    }
    this.seen = seen;
    return this.buildSample(now, stat, memory, procs);
  }

  /** Reads `/proc` asynchronously with bounded per-PID concurrency so large process tables never stall the event loop or exhaust descriptors. */
  async readAsync(now = Date.now()): Promise<Sample> {
    const [stat, memory, entries] = await Promise.all([
      readFile(`${this.root}/stat`, 'utf8'),
      readFile(`${this.root}/meminfo`, 'utf8'),
      readdir(this.root),
    ]);
    const boot = Number(/^btime (\d+)$/m.exec(stat)?.[1]) * 1000;
    const pids: number[] = [];
    for (const entry of entries) {
      const pid = Number(entry);
      if (Number.isInteger(pid)) pids.push(pid);
    }
    const results = new Array<ProcRow | undefined>(pids.length);
    let next = 0;
    const worker = async () => {
      for (;;) {
        const index = next++;
        if (index >= pids.length) return;
        results[index] = await this.processAsync(pids[index]!, boot);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PROC_CONCURRENCY, pids.length) }, worker));
    const procs: ProcRow[] = [], seen = new Map<number, Seen>();
    for (const row of results) {
      if (!row) continue;
      procs.push(row); seen.set(row.pid, { start: row.start, name: row.name });
    }
    this.seen = seen;
    return this.buildSample(now, stat, memory, procs);
  }

  private buildSample(now: number, stat: string, memory: string, procs: ProcRow[]): Sample {
    const total = parseKb(memory, 'MemTotal');
    return { t: now, cpu: this.cpu(stat), memUsedMb: (total - parseKb(memory, 'MemAvailable')) / 1024, memTotalMb: total / 1024, idleS: null, helperPid: 0, procs };
  }

  private parseRow(pid: number, boot: number, stat: string) {
    const field = statFields(stat), start = boot + Number(field[19]) * this.tickMs, known = this.seen.get(pid);
    const row = { pid, ppid: Number(field[1]), start, cpuMs: (Number(field[11]) + Number(field[12])) * this.tickMs, workingSetKb: Number(field[21]) * this.pageKb, prio: 0 };
    return { row, known };
  }

  private withCmdline(stat: string, row: Omit<ProcRow, 'name' | 'cmd'>, cmdline: string): ProcRow {
    const words = cmdline.split('\0').filter(Boolean);
    // external: Chromium and others rewrite their whole command line into the first word.
    const program = basename(words[0]?.split(' ')[0] ?? '').replace(/:$/, '');
    return { ...row, name: words.length ? program || stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')) : 'kernel', ...words.length ? { cmd: words.join(' ').slice(0, CMD_MAX) } : {} };
  }

  private process(pid: number, boot: number, text: (file: string) => string): ProcRow | undefined {
    try {
      const stat = text(`${pid}/stat`);
      const { row, known } = this.parseRow(pid, boot, stat);
      if (known?.start === row.start) return { ...row, name: known.name };
      return this.withCmdline(stat, row, text(`${pid}/cmdline`));
    } catch { return undefined; }
  }

  private async processAsync(pid: number, boot: number): Promise<ProcRow | undefined> {
    try {
      const stat = await readFile(`${this.root}/${pid}/stat`, 'utf8');
      const { row, known } = this.parseRow(pid, boot, stat);
      if (known?.start === row.start) return { ...row, name: known.name };
      return this.withCmdline(stat, row, await readFile(`${this.root}/${pid}/cmdline`, 'utf8'));
    } catch { return undefined; }
  }

  private cpu(stat: string): number | null {
    const ticks = /^cpu +(.+)$/m.exec(stat)![1]!.split(' ').map(Number).slice(0, 8), total = ticks.reduce((sum, n) => sum + n, 0), busy = total - ticks[3]! - ticks[4]!;
    const before = this.busy;
    this.busy = { busy, total };
    return before && total > before.total ? (busy - before.busy) / (total - before.total) * 100 : null;
  }
}

/** Samples /proc inside this process on a timer: a helper of its own would hold more memory than this costs in CPU. */
export class LinuxSampler implements Sampler {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  constructor(private readonly options: SamplerOptions, private readonly createTable: () => Promise<ProcTable> = () => ProcTable.create()) {}
  async start() {
    if (this.stopped) return;
    let table: ProcTable;
    try { table = await this.createTable(); }
    catch (error) {
      if (!this.stopped) this.options.onStatus?.({ state: 'failed', detail: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (this.stopped) return;
    const tick = async () => {
      if (this.stopped) return;
      try {
        const sample = await table.readAsync();
        if (this.stopped) return;
        this.options.onSample(sample);
        if (this.stopped) return;
        this.options.onStatus?.({ state: 'running' });
      } catch (error) {
        if (this.stopped) return;
        this.options.onStatus?.({ state: 'failed', detail: error instanceof Error ? error.message : String(error) });
      } finally {
        if (!this.stopped) {
          this.timer = setTimeout(() => void tick(), this.options.intervalMs);
          this.timer.unref();
        }
      }
    };
    await tick();
  }
  stop() {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.options.onStatus?.({ state: 'stopped' });
  }
}
