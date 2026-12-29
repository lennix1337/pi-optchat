import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { constants as osConstants, setPriority } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { HELPER_SOURCE } from './windows-helper.ts';
import { parseSampleLine, type Sampler, type SamplerOptions, type SamplerStatus } from './sample.ts';

const csc = () => [join(process.env.windir ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), join(process.env.windir ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')].find(existsSync);

/** The compiled helper, built once from HELPER_SOURCE by the .NET Framework compiler every Windows has, and named by the source's hash so an update rebuilds it. */
export function ensureHelper(dir: string, signal?: AbortSignal): Promise<string> {
  const bin = join(dir, 'bin'), name = `sampler-${createHash('sha256').update(HELPER_SOURCE).digest('hex').slice(0, 10)}`, exe = join(bin, `${name}.exe`);
  if (existsSync(exe)) return Promise.resolve(exe);
  if (signal?.aborted) return Promise.reject(new Error('aborted'));
  const compiler = csc();
  if (!compiler) return Promise.reject(new Error('the .NET Framework compiler (csc.exe) was not found'));
  mkdirSync(bin, { recursive: true });
  const source = join(bin, `${name}.cs`), tmp = join(bin, `${name}.${process.pid}.tmp.exe`);
  writeFileSync(source, HELPER_SOURCE);
  return new Promise((resolve, reject) => execFile(compiler, ['-nologo', '-optimize', '-platform:x64', `-out:${tmp}`, source], { windowsHide: true, timeout: 60_000, signal }, (error, stdout) => {
    if (error || signal?.aborted) {
      try { rmSync(tmp, { force: true }); } catch {   }
      return reject(signal?.aborted ? new Error('aborted') : new Error(`the helper did not compile: ${(stdout || error!.message).trim().split('\n')[0]}`));
    }
    try { renameSync(tmp, exe); } catch (renameError) {
      try { rmSync(tmp, { force: true }); } catch {   }
      if (!existsSync(exe)) return reject(renameError instanceof Error ? renameError : new Error(String(renameError)));
    }
    resolve(exe);
  }));
}

/**
 * The long-lived helper and its stdout lines. It runs at the lowest priority, ends when this process does (its stdin
 * closes) and is restarted a few times if it dies.
 */
export class WindowsSampler implements Sampler {
  private child?: ChildProcess;
  private compileAbort?: AbortController;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private restarts = 0;
  status: SamplerStatus = { state: 'starting' };
  constructor(private options: SamplerOptions) {}
  private set(status: SamplerStatus) { this.status = status; this.options.onStatus?.(status); }
  async start() {
    if (this.stopped) return;
    const abort = this.compileAbort = new AbortController();
    try { this.launch(await ensureHelper(this.options.dir, abort.signal)); }
    catch (error) { if (!this.stopped) this.set({ state: 'failed', detail: error instanceof Error ? error.message : String(error) }); }
    finally { if (this.compileAbort === abort) this.compileAbort = undefined; }
  }
  private launch(exe: string) {
    if (this.stopped) return;
    const child = spawn(exe, [String(this.options.rootPid), String(this.options.intervalMs)], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.child = child;
    child.stdin?.on('error', () => {}); child.stdout?.on('error', () => {});
    if (child.pid) { try { setPriority(child.pid, osConstants.priority.PRIORITY_LOW); } catch {   } }
    createInterface({ input: child.stdout! }).on('line', line => {
      const sample = parseSampleLine(line);
      if (!sample) return;
      if (this.status.state !== 'running') { this.restarts = 0; this.set({ state: 'running' }); }
      try { this.options.onSample(sample); } catch (error) { this.set({ state: 'running', detail: `a sample was not processed: ${error instanceof Error ? error.message : String(error)}` }); }
    });
    child.once('error', error => { if (!this.stopped) this.set({ state: 'failed', detail: error.message }); });
    child.once('exit', code => {
      if (this.child === child) this.child = undefined;
      if (this.stopped) return;
      if (this.restarts >= 3) return this.set({ state: 'failed', detail: `the helper exited (code ${code}) ${this.restarts + 1} times in a row` });
      this.restarts++;
      this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.launch(exe); }, 2_000 * this.restarts); this.retryTimer.unref?.();
    });
  }
  stop() {
    this.stopped = true;
    this.compileAbort?.abort(); this.compileAbort = undefined;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
    const child = this.child; this.child = undefined;
    if (child) { try { child.stdin?.end(); child.stdout?.destroy(); child.kill(); child.unref(); } catch {   } }
    this.set({ state: 'stopped' });
  }
}
