import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { ProcRow, Sample, Sampler, SamplerOptions } from './sample.ts';

const CMD_MAX = 200;
interface Seen { start: number; name: string }

/** The fields of a /proc/<pid>/stat line that follow the program name, which may itself hold spaces and parentheses; the first one is the state. */
export const statFields = (stat: string): string[] => stat.slice(stat.lastIndexOf(')') + 2).split(' ');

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

  read(now = Date.now()): Sample {
    const text = (file: string) => readFileSync(`${this.root}/${file}`, 'utf8');
    const stat = text('stat'), memory = text('meminfo');
    const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(memory)?.[1] ?? 0);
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
    const total = kb('MemTotal');
    return { t: now, cpu: this.cpu(stat), memUsedMb: (total - kb('MemAvailable')) / 1024, memTotalMb: total / 1024, idleS: null, helperPid: 0, procs };
  }

  private process(pid: number, boot: number, text: (file: string) => string): ProcRow | undefined {
    try {
      const stat = text(`${pid}/stat`), field = statFields(stat), start = boot + Number(field[19]) * this.tickMs, known = this.seen.get(pid);
      const row = { pid, ppid: Number(field[1]), start, cpuMs: (Number(field[11]) + Number(field[12])) * this.tickMs, workingSetKb: Number(field[21]) * this.pageKb, prio: 0 };
      if (known?.start === start) return { ...row, name: known.name };
      const words = text(`${pid}/cmdline`).split('\0').filter(Boolean);
      // external: Chromium and others rewrite their whole command line into the first word.
      const program = basename(words[0]?.split(' ')[0] ?? '').replace(/:$/, '');
      return { ...row, name: words.length ? program || stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')) : 'kernel', ...words.length ? { cmd: words.join(' ').slice(0, CMD_MAX) } : {} };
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
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly options: SamplerOptions) {}
  async start() {
    const table = new ProcTable();
    const tick = () => {
      try { this.options.onSample(table.read()); this.options.onStatus?.({ state: 'running' }); }
      catch (error) { this.options.onStatus?.({ state: 'failed', detail: error instanceof Error ? error.message : String(error) }); }
    };
    tick();
    this.timer = setInterval(tick, this.options.intervalMs); this.timer.unref();
  }
  stop() { clearInterval(this.timer); this.options.onStatus?.({ state: 'stopped' }); }
}
