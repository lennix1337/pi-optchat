import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { atomicWrite } from '../store.ts';

/** `limit`: the kernel, for a cgroup at its MemoryMax, such as the agent's own space. `kernel`: the kernel, for the whole machine. `earlyoom`: that service, before it came to that. */
export interface MemoryKill { pid: number; name: string; mb: number; by: 'limit' | 'kernel' | 'earlyoom' }

/** The process a journal message says was ended for memory, if it says so. */
export function memoryKill(message: string): MemoryKill | undefined {
  const kernel = /(Memory cgroup out|Out) of memory: Killed process (\d+) \((.*?)\).*?anon-rss:(\d+)kB/.exec(message);
  if (kernel) return { pid: Number(kernel[2]), name: kernel[3]!, mb: Number(kernel[4]) / 1024, by: kernel[1] === 'Out' ? 'kernel' : 'limit' };
  const early = /^sending SIG(?:TERM|KILL) to process (\d+) uid \d+ "(.*)": .*VmRSS (\d+) MiB/.exec(message);
  return early ? { pid: Number(early[1]), name: early[2]!, mb: Number(early[3]), by: 'earlyoom' } : undefined;
}

const WHY = { limit: 'A memory limit was reached', kernel: 'The machine ran out of memory', earlyoom: 'The machine was about to run out of memory' };
/** The notice for the agent. `owner` is what the last sample knew of the process: which shell, worker or service it was. */
export const killNotice = ({ name, mb, by }: MemoryKill, owner?: string) =>
  `[machine] ${WHY[by]}, so ${by === 'earlyoom' ? 'earlyoom' : 'the kernel'} ended ${name} (${(mb / 1024).toFixed(1)} GB${owner ? `, ${owner}` : ''}). `
  + 'The rest kept running, but the work of that process is lost. Before you start it again, give it less memory or another machine.';

const STATE_FILE = 'memory-kills.json', LOOK_BACK = '-10min';

/** Follows the systemd journal and tells of each process ended for memory, once: also one of the last minutes, when it was this Pi that ended. */
export class MemoryKills {
  private child?: ChildProcess;
  private told = new Set<number>();
  constructor(private readonly options: { dir: string; onKill: (kill: MemoryKill) => void; failed: (error: Error) => void }) {}
  start() {
    const file = join(this.options.dir, STATE_FILE);
    let last = 0;
    try { last = Number((JSON.parse(readFileSync(file, 'utf8')) as { at?: unknown }).at) || 0; } catch { last = 0; }
    const child = this.child = spawn('journalctl', ['--follow', '--quiet', '--output=json', '--output-fields=MESSAGE', `--since=${LOOK_BACK}`, '_TRANSPORT=kernel', '+', '_SYSTEMD_UNIT=earlyoom.service'], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.on('error', this.options.failed);
    child.on('exit', code => { if (this.child === child) this.options.failed(new Error(`journalctl ended with code ${code}: processes ended for memory are not reported until the next reload.`)); });
    child.unref();
    createInterface({ input: child.stdout }).on('line', line => {
      const entry = JSON.parse(line) as { MESSAGE?: unknown; __REALTIME_TIMESTAMP: string }, at = Number(entry.__REALTIME_TIMESTAMP);
      const kill = typeof entry.MESSAGE === 'string' && at > last ? memoryKill(entry.MESSAGE) : undefined;
      if (!kill || this.told.has(kill.pid)) return;
      this.told.add(kill.pid);
      atomicWrite(file, JSON.stringify({ at }));
      this.options.onKill(kill);
    });
  }
  stop() { const child = this.child; this.child = undefined; child?.kill(); }
}
