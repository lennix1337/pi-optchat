import { clipWords, repoOf, type HomeWorker } from './home-items.ts';
import { plainStep } from './orders.ts';
import { isActiveRun, type RunInfo } from './runs.ts';
import { scrubSecrets } from './secret-scrub.ts';
import { runningShells, shellTitle, type ShellJobs } from './shells.ts';

/** Minimal `Children` surface needed to project active App Home subagents and watch lifecycle changes. */
export interface HomeWorkerChildren {
  runs(): readonly RunInfo[];
  live(id: string): { info: RunInfo; lastTool?: { name: string; args: unknown } } | undefined;
  subscribe(listener: () => void): () => void;
}

/** Minimal `ShellJobs` surface needed to project active App Home shells and watch lifecycle changes. */
export type HomeWorkerShells = Pick<ShellJobs, 'list' | 'subscribe'>;

/** Trailing debounce window before publishing App Home after a worker roster or state change. */
export const HOME_WORKER_DEBOUNCE_MS = 1_500;

/** Whether a subagent run is active or quota-parked and should appear on App Home (matching `agentes`). */
export const isHomeActiveRun = (run: RunInfo): boolean => isActiveRun(run) || Boolean(run.parked);

/** Active and quota-parked subagents with their live tool call when in memory. */
export function activeHomeAgents(
  children: Pick<HomeWorkerChildren, 'runs' | 'live'>,
): { info: RunInfo; tool?: { name: string; args: unknown } | undefined }[] {
  return children.runs()
    .filter(isHomeActiveRun)
    .map(run => ({ info: run, tool: children.live(run.id)?.lastTool }));
}

function statePrefix(run: RunInfo): string | undefined {
  if (run.parked) return 'Aguardando cota';
  if (run.state === 'waiting') return 'Aguardando';
  if (run.state === 'paused') return 'Pausado';
  if (run.state === 'stopping') return 'Parando';
  return undefined;
}

/** Formats the optional App Home `step` line for a subagent, prefixing non-running states in plain Portuguese. */
export function agentHomeStep(run: RunInfo, tool?: { name: string; args: unknown }): string | undefined {
  const prefix = statePrefix(run);
  const current = tool ? plainStep(tool.name, tool.args) : undefined;
  if (prefix && current) return `${prefix} · ${current}`;
  return prefix ?? current;
}

/** Projects active/quota-parked subagents and running/stopping background shells into App Home worker rows. */
export function homeWorkers(
  children: Pick<HomeWorkerChildren, 'runs' | 'live'>,
  shells: Pick<ShellJobs, 'list'>,
): HomeWorker[] {
  const agents: HomeWorker[] = activeHomeAgents(children).map(({ info, tool }) => {
    const step = agentHomeStep(info, tool);
    return {
      id: info.id,
      started: info.started,
      repo: repoOf(info.cwd),
      label: clipWords(scrubSecrets(info.task).replace(/\s+/g, ' ').trim(), 120),
      ...(step ? { step } : {}),
    };
  });
  const activeShells: HomeWorker[] = runningShells(shells as ShellJobs).map(job => ({
    id: job.id,
    started: job.started,
    repo: repoOf(job.cwd),
    shell: true as const,
    label: clipWords(scrubSecrets(shellTitle(job)).replace(/\s+/g, ' ').trim(), 120),
    ...(job.state === 'stopping' ? { step: 'Parando' } : {}),
  }));
  return [...agents, ...activeShells];
}

/** Deterministic worker-roster fingerprint over IDs, kind, state, parked status, and step summary (ignoring shell stdout). */
export function homeWorkersFingerprint(
  children: Pick<HomeWorkerChildren, 'runs' | 'live'>,
  shells: Pick<ShellJobs, 'list'>,
): string {
  const agents = activeHomeAgents(children).map(({ info, tool }) => [
    'agent',
    info.id,
    info.state,
    info.parked ? 1 : 0,
    agentHomeStep(info, tool) ?? '',
  ]);
  const activeShells = runningShells(shells as ShellJobs).map(job => [
    'shell',
    job.id,
    job.state,
    0,
    job.state === 'stopping' ? 'Parando' : '',
  ]);
  return JSON.stringify([...agents, ...activeShells]);
}

/** Subscribes to subagent and shell updates and schedules a trailing debounced App Home refresh only when the worker fingerprint changes. */
export function watchHomeWorkers(deps: {
  children: HomeWorkerChildren;
  shells: HomeWorkerShells;
  refreshHome: () => void;
  debounceMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}): () => void {
  const debounceMs = deps.debounceMs ?? HOME_WORKER_DEBOUNCE_MS;
  const setTimer = deps.setTimer ?? ((fn, ms) => { const handle = setTimeout(fn, ms); handle.unref?.(); return handle; });
  const clearTimer = deps.clearTimer ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let last = homeWorkersFingerprint(deps.children, deps.shells);
  let timer: unknown;
  let closed = false;

  const onChange = () => {
    if (closed) return;
    const next = homeWorkersFingerprint(deps.children, deps.shells);
    if (next === last) return;
    last = next;
    if (timer !== undefined) clearTimer(timer);
    timer = setTimer(() => {
      timer = undefined;
      if (!closed) deps.refreshHome();
    }, debounceMs);
  };

  const unsubChildren = deps.children.subscribe(onChange);
  const unsubShells = deps.shells.subscribe(onChange);

  return () => {
    if (closed) return;
    closed = true;
    if (timer !== undefined) { clearTimer(timer); timer = undefined; }
    unsubChildren();
    unsubShells();
  };
}
