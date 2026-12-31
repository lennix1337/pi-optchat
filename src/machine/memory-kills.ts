import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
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

/** Parsed journalctl JSON entry with microsecond timestamp and string message. */
export interface JournalEntry { at: number; message: string }

/** One journalctl JSON line as a timestamped message, or undefined for blank, malformed, or non-string entries. */
export function parseJournalLine(line: string): JournalEntry | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(trimmed); } catch { return undefined; }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const { MESSAGE, __REALTIME_TIMESTAMP } = raw as Record<string, unknown>;
  if (typeof MESSAGE !== 'string') return undefined;
  const at = typeof __REALTIME_TIMESTAMP === 'number' ? __REALTIME_TIMESTAMP
    : typeof __REALTIME_TIMESTAMP === 'string' && __REALTIME_TIMESTAMP.trim() !== '' ? Number(__REALTIME_TIMESTAMP)
    : Number.NaN;
  if (!Number.isFinite(at) || at <= 0) return undefined;
  return { at, message: MESSAGE };
}

/** Lifecycle state of the Linux OOM journal watcher. */
export type MemoryKillsState = 'starting' | 'running' | 'restarting' | 'unavailable' | 'failed' | 'stopped';

/** Current status of the Linux OOM journal watcher, with an optional concise reason. */
export interface MemoryKillsStatus { state: MemoryKillsState; detail?: string }

/** Options for the Linux OOM journal watcher. */
export interface MemoryKillsOptions {
  dir: string;
  onKill: (kill: MemoryKill) => void;
  failed: (error: Error) => void;
  onStatus?: (status: MemoryKillsStatus) => void;
  spawn?: typeof spawn;
  maxRestarts?: number;
  retryBaseMs?: number;
  healthyMs?: number;
  maxSeen?: number;
  seenWindowUs?: number;
}

const STATE_FILE = 'memory-kills.json', LOOK_BACK = '-10min';
const DEFAULT_MAX_RESTARTS = 3, DEFAULT_RETRY_BASE_MS = 2_000, DEFAULT_HEALTHY_MS = 30_000;
const DEFAULT_MAX_SEEN = 256, DEFAULT_SEEN_WINDOW_US = 10 * 60 * 1_000_000;
const STDERR_MAX = 1024, DETAIL_MAX = 160;
const PERMANENT_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'ENOTDIR']);
const PERMANENT_STDERR = /permission denied|insufficient permissions|not seeing messages from other users|failed to open system journal|access denied|no journal files were found|system has not been booted with systemd|journal.*not available|command not found/i;

const firstLine = (text: string) => text.trim().split(/\r?\n/).find(Boolean)?.trim().slice(0, DETAIL_MAX) ?? '';

/** Classifies a journalctl spawn error or process exit as permanently unavailable or transiently retryable. */
export function classifyJournalFailure(error?: NodeJS.ErrnoException, code?: number | null, signal?: NodeJS.Signals | null, stderr = ''): { permanent: boolean; detail: string } {
  if (error) {
    if (error.code === 'ENOENT') return { permanent: true, detail: 'journalctl not found' };
    if (error.code === 'EACCES' || error.code === 'EPERM') return { permanent: true, detail: `journalctl permission denied (${error.code})` };
    if (error.code && PERMANENT_ERROR_CODES.has(error.code)) return { permanent: true, detail: error.message.slice(0, DETAIL_MAX) };
    return { permanent: false, detail: error.message.slice(0, DETAIL_MAX) };
  }
  const summary = firstLine(stderr);
  if (summary && PERMANENT_STDERR.test(stderr)) return { permanent: true, detail: summary };
  if (code === 127) return { permanent: true, detail: summary || 'journalctl not found' };
  const reason = `journalctl exited (${code ?? signal ?? 'unknown'})`;
  return { permanent: false, detail: summary ? `${reason}: ${summary}` : reason };
}

/** Follows the systemd journal and tells of each process ended for memory, once: also one of the last minutes, when it was this Pi that ended. */
export class MemoryKills {
  private child?: ChildProcess;
  private rl?: Interface;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private healthyTimer?: ReturnType<typeof setTimeout>;
  private seen = new Map<string, number>();
  private stopped = false;
  private restarts = 0;
  private bootLast = 0;
  private last = 0;
  private file = '';
  status: MemoryKillsStatus = { state: 'starting' };
  private readonly spawnFn: typeof spawn;
  private readonly maxRestarts: number;
  private readonly retryBaseMs: number;
  private readonly healthyMs: number;
  private readonly maxSeen: number;
  private readonly seenWindowUs: number;

  constructor(private readonly options: MemoryKillsOptions) {
    this.spawnFn = options.spawn ?? spawn;
    this.maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    this.retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.healthyMs = options.healthyMs ?? DEFAULT_HEALTHY_MS;
    this.maxSeen = options.maxSeen ?? DEFAULT_MAX_SEEN;
    this.seenWindowUs = options.seenWindowUs ?? DEFAULT_SEEN_WINDOW_US;
  }

  private set(status: MemoryKillsStatus) {
    this.status = status;
    this.options.onStatus?.(status);
  }

  start() {
    if (this.stopped || this.child) return;
    this.file = join(this.options.dir, STATE_FILE);
    try { this.bootLast = Number((JSON.parse(readFileSync(this.file, 'utf8')) as { at?: unknown }).at) || 0; } catch { this.bootLast = 0; }
    this.last = this.bootLast;
    this.set({ state: 'starting' });
    this.launch();
  }

  private launch() {
    if (this.stopped) return;
    const since = this.last >= 1_000_000 ? `@${Math.floor(this.last / 1_000_000)}` : LOOK_BACK;
    let child: ChildProcess;
    try {
      child = this.spawnFn('journalctl', ['--follow', '--quiet', '--output=json', '--output-fields=MESSAGE', `--since=${since}`, '_TRANSPORT=kernel', '+', '_SYSTEMD_UNIT=earlyoom.service'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.onFailure(classifyJournalFailure(err as NodeJS.ErrnoException), err);
      return;
    }
    this.child = child;
    let stderr = '', handled = false;
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string | Buffer) => {
      if (stderr.length < STDERR_MAX) stderr += String(chunk).slice(0, STDERR_MAX - stderr.length);
    });
    child.once('spawn', () => {
      if (this.stopped || this.child !== child) return;
      if (this.restarts === 0 && this.status.state !== 'running') this.set({ state: 'running' });
    });
    this.clearHealthyTimer();
    this.healthyTimer = setTimeout(() => {
      this.healthyTimer = undefined;
      if (this.stopped || this.child !== child) return;
      this.restarts = 0;
      if (this.status.state !== 'running') this.set({ state: 'running' });
    }, this.healthyMs);
    this.healthyTimer.unref?.();
    if (child.stdout) {
      const rl = this.rl = createInterface({ input: child.stdout });
      rl.on('line', line => this.onLine(line));
    }
    child.once('error', error => {
      if (handled || this.stopped || this.child !== child) return;
      handled = true;
      this.detachChild(child);
      this.onFailure(classifyJournalFailure(error as NodeJS.ErrnoException), error);
    });
    child.once('close', (code, signal) => {
      if (handled || this.stopped || this.child !== child) return;
      handled = true;
      this.detachChild(child);
      const classification = classifyJournalFailure(undefined, code, signal, stderr);
      const err = Object.assign(new Error(classification.detail), {
        ...(typeof code === 'number' ? { code } : {}),
        ...(stderr.trim() ? { stderr: stderr.trim() } : {}),
      });
      this.onFailure(classification, err);
    });
    child.unref?.();
  }

  private onLine(line: string) {
    const entry = parseJournalLine(line);
    if (!entry) return;
    if (this.restarts === 0 && this.status.state === 'starting') this.set({ state: 'running' });
    if (entry.at <= this.bootLast || entry.at < this.last) return;
    const kill = memoryKill(entry.message);
    if (!kill) return;
    const key = `${entry.at}:${kill.pid}`;
    if (this.seen.has(key)) return;
    this.recordSeen(key, entry.at);
    if (entry.at > this.last) {
      this.last = entry.at;
      try { atomicWrite(this.file, JSON.stringify({ at: this.last })); } catch (error) { this.options.failed(error instanceof Error ? error : new Error(String(error))); }
    }
    try { this.options.onKill(kill); } catch (error) { this.options.failed(error instanceof Error ? error : new Error(String(error))); }
  }

  private recordSeen(key: string, at: number) {
    const cutoff = at - this.seenWindowUs;
    for (const [seenKey, seenAt] of this.seen) {
      if (seenAt < cutoff) this.seen.delete(seenKey);
    }
    this.seen.set(key, at);
    while (this.seen.size > this.maxSeen) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  private onFailure(classification: { permanent: boolean; detail: string }, error: Error) {
    this.options.failed(error);
    if (classification.permanent) {
      this.set({ state: 'unavailable', detail: classification.detail });
      return;
    }
    if (this.restarts >= this.maxRestarts) {
      this.set({ state: 'failed', detail: `${classification.detail} (${this.restarts + 1} times in a row)` });
      return;
    }
    this.restarts++;
    const delayMs = this.retryBaseMs * this.restarts;
    this.set({ state: 'restarting', detail: `${classification.detail}; retry ${this.restarts}/${this.maxRestarts}` });
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.launch(); }, delayMs);
    this.retryTimer.unref?.();
  }

  private clearHealthyTimer() {
    if (this.healthyTimer) { clearTimeout(this.healthyTimer); this.healthyTimer = undefined; }
  }

  private detachChild(child: ChildProcess) {
    this.clearHealthyTimer();
    if (this.child === child) {
      this.rl?.close(); this.rl = undefined;
      this.child = undefined;
    }
  }

  /** Number of deduplication entries currently retained. */
  get seenCount() { return this.seen.size; }

  stop() {
    this.stopped = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
    this.clearHealthyTimer();
    this.rl?.close(); this.rl = undefined;
    const child = this.child; this.child = undefined;
    if (child) { try { child.stdout?.destroy(); child.stderr?.destroy(); child.kill(); child.unref?.(); } catch {   } }
    this.set({ state: 'stopped' });
  }
}
