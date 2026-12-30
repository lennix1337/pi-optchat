import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { dirname, join } from 'node:path';
import { Type } from 'typebox';
import { FULL_OUTPUT_NOTE, FULL_OUTPUT_PARAM, NO_MATCH_TEXT, compactCommand, isEmptyGrepMiss, prepareRtkEnvironment } from './rtk.ts';
import { SettingsManager, createBashToolDefinition, createLocalBashOperations, getAgentDir, getShellConfig, type BashOperations, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { LONG_COMMAND_NOTE } from './long-commands.ts';
import { machineService } from './machine/service.ts';

/**
 * Git Bash pipelines outlive Pi's bash timeout on Windows. Each stage is forked and then exec'd, so its
 * Windows parent is a process that already exited, and `taskkill /T` (what Pi runs) never reaches it:
 * a timed-out `grep -r ... | head` kept reading disks for over half an hour on 2026-10-29. MSYS still
 * knows which shell the stages belong to, so the kill here asks both Windows and MSYS before it strikes.
 */

export interface MsysProcess { pid: number; ppid: number; pgid: number; winpid: number }

/**
 * The Windows pids to kill for the shell started as `root`: its Windows descendants, the MSYS processes
 * running in them, and everything MSYS lists under those (by parent, or by a process group one of them leads).
 * A group led by a process outside the tree is not ours, so it is never taken whole.
 */
export function ownedWindowsPids(root: number, windowsParents: Map<number, number>, msys: MsysProcess[], self = process.pid): Set<number> {
  const owned = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, parent] of windowsParents) if (owned.has(parent) && !owned.has(pid)) { owned.add(pid); grew = true; }
  }
  const mine = new Set(msys.filter(p => owned.has(p.winpid)).map(p => p.pid));
  const groups = new Set(msys.filter(p => mine.has(p.pid) && p.pgid === p.pid).map(p => p.pid));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of msys) if (!mine.has(p.pid) && (mine.has(p.ppid) || groups.has(p.pgid))) { mine.add(p.pid); grew = true; }
  }
  for (const p of msys) if (mine.has(p.pid)) owned.add(p.winpid);
  owned.delete(self);
  return owned;
}

const run = (file: string, args: string[]) => new Promise<string>(resolve =>
  execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (_error, stdout) => resolve(stdout ?? '')));

async function windowsParents(): Promise<Map<number, number>> {
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }']);
  const parents = new Map<number, number>();
  for (const m of out.matchAll(/^(\d+) (\d+)\s*$/gm)) parents.set(Number(m[1]), Number(m[2]));
  return parents;
}

const taskkill = () => join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
const killTrees = (pids: number[]) => run(taskkill(), ['/F', '/T', ...pids.flatMap(pid => ['/PID', String(pid)])]);

// external: `taskkill /T` prints one line per killed process, in the system's language, with its pid and then its parent's.
async function killedParents(root: number): Promise<Map<number, number>> {
  return new Map([...(await killTrees([root])).matchAll(/^[^\d\r\n]*(\d+)[^\d\r\n]+(\d+)/gm)].map(m => [Number(m[1]), Number(m[2])]));
}

// external: Git Bash locates MSYS ps in usr/bin alongside its bin/bash wrapper.
function msysPs(shell: string): string | undefined {
  return [join(dirname(shell), 'ps.exe'), join(dirname(shell), '..', 'usr', 'bin', 'ps.exe')].find(existsSync);
}

async function msysProcesses(shell: string): Promise<MsysProcess[]> {
  const ps = msysPs(shell);
  if (!ps) return [];

  return [...(await run(ps, [])).matchAll(/^\s*[A-Z]?\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s/gm)]
    .map(m => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), winpid: Number(m[4]) }));
}

/**
 * Kills the shell started as `root` with every process it left, then resolves. MSYS is read while the tree is whole, and the
 * first kill names the Windows tree itself, because the process listing can exceed its limit and come back empty. Only a shell
 * that had already exited needs the listing. The second MSYS look finds stages forked meanwhile, by process group.
 */
export async function reapShellTree(root: number, shell: string): Promise<void> {
  const msys = await msysProcesses(shell);
  const killed = await killedParents(root);
  const owned = ownedWindowsPids(root, killed.size ? killed : await windowsParents(), msys);
  const groups = new Set(msys.filter(p => owned.has(p.winpid) && p.pgid === p.pid).map(p => p.pid));
  const late = (await msysProcesses(shell)).filter(p => groups.has(p.pgid)).map(p => p.winpid);
  // external: Windows reuses a pid as soon as its process ends.
  const left = new Set([...[...owned].filter(pid => !killed.has(pid)), ...late]);
  if (left.size) await killTrees([...left]);
}

const EXIT_STDIO_GRACE_MS = 100;
// external: Pi resolves shell execution after exit and quiet pipes.
function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let code: number | null = null, done = false, gone = false, grace: NodeJS.Timeout | undefined;
    const finish = (value: number | null) => {
      if (done) return;
      done = true; clearTimeout(grace);
      child.stdout?.destroy(); child.stderr?.destroy();
      resolve(value);
    };
    const quiet = () => { clearTimeout(grace); grace = setTimeout(() => finish(code), EXIT_STDIO_GRACE_MS); };
    child.stdout?.on('data', () => { if (gone) quiet(); });
    child.stderr?.on('data', () => { if (gone) quiet(); });
    child.once('error', error => { if (!done) { done = true; clearTimeout(grace); reject(error); } });
    child.once('exit', value => { gone = true; code = value; quiet(); });
    child.once('close', value => finish(value));
  });
}

// external: Pi bash timeouts are positive finite seconds bounded by a Node timer.
function timeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Invalid timeout: must be a finite number of seconds');
  if (timeout * 1000 > 2_147_483_647) throw new Error('Invalid timeout: maximum is 2147483.647 seconds');
  return timeout * 1000;
}






const SHARED = Symbol.for('pi-optchat.shell-reaper.v1');
const live = ((globalThis as Record<symbol, Set<number> | undefined>)[SHARED] ??= (() => {
  const pids = new Set<number>();
  process.once('exit', () => {
    for (const pid of pids) {
      try { spawn(taskkill(), ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', detached: true, windowsHide: true }).once('error', () => {}); } catch {   }
    }
  });
  return pids;
})());

interface WindowsShellJob {
  shellJobHelper: string;
  startWindowsShellJob(options: { signal?: AbortSignal; timeoutMs?: number; timeout?: number; spawnShell: (name: string) => ChildProcess }): Promise<{ child: ChildProcess; control: unknown; elapsedMs: number }>;
  waitForShellJob(child: ChildProcess, control: unknown, wait: (shell: ChildProcess) => Promise<number | null>, onShellExit: () => void): Promise<number | null>;
}
const windowsShellJob = () => (globalThis as Record<symbol, WindowsShellJob | undefined>)[Symbol.for('pi.windows-shell-job.v1')];

/**
 * Pi's local bash backend with a kill that reaches Git Bash pipeline stages: a kill-on-close Job Object when
 * the running Pi carries the operator's shell job patch, so whatever the shell started dies with its command, also at a
 * normal end; else the process listing above, which reaps only on a timeout or a cancellation. Outside Windows it is Pi's own, which already
 * kills the POSIX process group.
 */
export function reapingBashOperations(shellPath?: string): BashOperations {
  if (process.platform !== 'win32') return createLocalBashOperations({ shellPath });
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      const ms = timeoutMs(timeout);
      if (signal?.aborted) throw new Error('aborted');
      const config = getShellConfig(shellPath);
      try { await access(cwd, constants.F_OK); } catch { throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`); }
      if (signal?.aborted) throw new Error('aborted');
      const stdin = config.commandTransport === 'stdin';
      const args = stdin ? config.args : [...config.args, command];
      const start = (file: string, argv: string[]) => spawn(file, argv, {
        cwd, env: env ?? process.env, stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      const jobs = windowsShellJob();
      const job = await jobs?.startWindowsShellJob({ signal, timeoutMs: ms, timeout, spawnShell: name => start(jobs.shellJobHelper, [name, config.shell, ...args]) });
      const child = job?.child ?? start(config.shell, args);
      if (stdin) { child.stdin?.on('error', () => {}); child.stdin?.end(command); }
      const pid = child.pid;
      if (pid) { live.add(pid); machineService()?.sense.spawned(pid, command, Date.now()); }
      let reaping: Promise<void> | undefined, timedOut = false;
      const kill = () => { if (job) child.kill(); else if (pid && !reaping) reaping = reapShellTree(pid, config.shell); };
      const timer = ms === undefined ? undefined : setTimeout(() => { timedOut = true; kill(); }, Math.max(0, ms - (job?.elapsedMs ?? 0)));
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      if (signal?.aborted) kill(); else signal?.addEventListener('abort', kill, { once: true });
      try {
        const code = await (job && jobs ? jobs.waitForShellJob(child, job.control, exited, () => {}) : exited(child))
          .catch((error: unknown) => { if (timedOut || signal?.aborted) return null; throw error; });
        await reaping;
        if (signal?.aborted) throw new Error('aborted');
        if (timedOut) throw new Error(`timeout:${timeout}`);
        const killedBy = child.signalCode;
        return { exitCode: code ?? (killedBy ? 128 + (osConstants.signals[killedBy] ?? 0) : 1) };
      } finally {
        if (pid) live.delete(pid);
        clearTimeout(timer);
        signal?.removeEventListener('abort', kill);
      }
    },
  };
}


function shellSettings(cwd: string) {
  const settings = SettingsManager.create(cwd, getAgentDir());
  return { commandPrefix: settings.getShellCommandPrefix(), shellPath: settings.getShellPath() };
}
const reapingBash = (cwd: string) => {
  const { commandPrefix, shellPath } = shellSettings(cwd);
  return createBashToolDefinition(cwd, { commandPrefix, shellPath, operations: reapingBashOperations(shellPath) });
};

export type BashResult = Awaited<ReturnType<ReturnType<typeof reapingBash>['execute']>>;
type BashUpdate = (partial: BashResult) => void;
/** Runs one bash call (`untimed` drops its timeout); the mover (shells.ts) may let the turn go on while it still runs. */
export type BashMover = (run: (signal?: AbortSignal, onUpdate?: BashUpdate, untimed?: boolean) => Promise<BashResult>, call: { id: string; command: string; cwd: string; timeout?: number },
  signal?: AbortSignal, onUpdate?: BashUpdate) => Promise<BashResult>;

/**
 * On Windows, Pi's bash tool and the user's `!` commands run with the reaping kill; elsewhere Pi's own already reaches the
 * whole group. With `move`, the bash tool is registered on every platform so a long command can leave the turn.
 */
export function registerReapingBash(pi: ExtensionAPI, move?: BashMover) {
  if (process.platform !== 'win32' && !move) return;
  const definition = reapingBash(process.cwd());
  prepareRtkEnvironment();
  const parameters = Type.Object({ ...definition.parameters.properties,
    [FULL_OUTPUT_PARAM]: Type.Optional(Type.Unsafe<boolean | 'null'>({
      enum: [true, false, 'null'],
      description: 'Set true to run the command exactly as written, without compacting the output. The string "null" is equivalent to omitting this option.',
    })) });
  const description = [definition.description, move ? LONG_COMMAND_NOTE : '', FULL_OUTPUT_NOTE].filter(Boolean).join(' ');
  pi.registerTool({ ...definition, parameters, description,
    execute: async (id, input, signal, onUpdate, ctx) => {
      const { [FULL_OUTPUT_PARAM]: full, ...rest } = input;
      const params = { ...rest, command: await compactCommand(rest.command, full === true) };
      const run = async (stop?: AbortSignal, update?: BashUpdate, untimed = false): Promise<BashResult> => {
        const result = await reapingBash(ctx.cwd).execute(id, untimed ? { ...params, timeout: undefined } : params, stop, update, ctx);
        const structured = result.structuredContent as { exit_code?: unknown; output?: unknown } | undefined;
        return result.isError && isEmptyGrepMiss(params.command, structured?.exit_code, structured?.output)
          ? { ...result, isError: false, content: [{ type: 'text' as const, text: NO_MATCH_TEXT }] } : result;
      };
      return move ? move(run, { id, command: params.command, cwd: ctx.cwd, timeout: params.timeout }, signal, onUpdate) : run(signal, onUpdate);
    } });
  if (process.platform === 'win32') pi.on('user_bash', (_event, ctx) => ({ operations: reapingBashOperations(shellSettings(ctx.cwd).shellPath) }));
}
