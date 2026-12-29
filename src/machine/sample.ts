/** One process of a sample. `start` is its creation time (Unix ms): with the pid it names one process for good, since pids are reused. */
export interface ProcRow {
  pid: number; ppid: number; start: number; name: string;
  /** CPU time used so far, kernel + user. */
  cpuMs: number;
  workingSetKb: number;
  /** Windows priority class (0x40 idle, 0x4000 below normal, 0x20 normal, 0x8000 above normal, 0x80 high, 0x100 realtime); 0 when unreadable. */
  prio: number;
  /** The command line, only on the first sample of a process in the sampler's tree, cut to 200 characters. */
  cmd?: string;
}
export interface Sample {
  t: number;
  /** Machine CPU busy over the interval since the previous sample, 0-100; null on the first sample. */
  cpu: number | null;
  memUsedMb: number; memTotalMb: number;
  /** Seconds since the operator's last keyboard or mouse input; null when unreadable. */
  idleS: number | null;
  helperPid: number;
  procs: ProcRow[];
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
/** One helper line as a Sample, or undefined for anything that is not a well-formed sample (a torn line, a banner). */
export function parseSampleLine(line: string): Sample | undefined {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return undefined; }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { t, cpu, mem, idle, pid, p } = raw as Record<string, unknown>;
  if (!finite(t) || !Array.isArray(mem) || !finite(mem[0]) || !finite(mem[1]) || !finite(pid) || !Array.isArray(p)) return undefined;
  const procs: ProcRow[] = [];
  for (const row of p) {
    if (!Array.isArray(row) || !finite(row[0]) || !finite(row[1]) || !finite(row[2]) || typeof row[3] !== 'string' || !finite(row[4]) || !finite(row[5]) || !finite(row[6])) continue;
    procs.push({ pid: row[0], ppid: row[1], start: row[2], name: row[3], cpuMs: row[4], workingSetKb: row[5], prio: row[6], ...typeof row[7] === 'string' ? { cmd: row[7] } : {} });
  }
  return { t, cpu: finite(cpu) ? cpu : null, memUsedMb: mem[0], memTotalMb: mem[1], idleS: finite(idle) ? idle : null, helperPid: pid, procs };
}

export interface SamplerStatus { state: 'starting' | 'running' | 'unsupported' | 'failed' | 'stopped'; detail?: string }
export interface SamplerOptions {
  /** Where the Windows helper is compiled (`<dir>/bin`). */
  dir: string; rootPid: number; intervalMs: number;
  onSample(sample: Sample): void;
  onStatus?(status: SamplerStatus): void;
}
/** What samples the process table of one platform. */
export interface Sampler { start(): Promise<void>; stop(): void }
