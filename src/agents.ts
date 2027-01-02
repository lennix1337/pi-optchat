import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, getAgentDir, type AgentSession, type SessionEntry, type AgentSessionEvent, type ExtensionAPI, type ExtensionContext, type InlineExtension, type ModelRegistry } from '@earendil-works/pi-coding-agent';
import * as sdk from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { getSupportedThinkingLevels, type Api, type Model } from '@earendil-works/pi-ai';
import { leanContext, leanRules, leanSkill, PATROL_TOOLS, WORKER, WORKER_CWD, workerBuiltins, workerTools } from './lean-worker.ts';
import { patrolTool } from './patrol.ts';
import { AgentBudget, type Reservation } from './agent-budget.ts';
import { deriveRunContext, exposedTools, type RunContext } from './run-policy.ts';
import { allowSearch, CONNECTED, cutOffChildren, delegation, NO_DELEGATION, NOT_CONNECTED, RESTARTED, SEARCH_DOC, STEERABLE, SUBAGENT, VIEW_DOC } from './prompts.ts';
import { memoryTools, runPage, searchPage, searchTool } from './tools.ts';
import { DEFER, VIEW, type Memory } from './memory.ts';
import { resolveModel, type ModelChoice } from './compactor.ts';
import { realChoice } from './model-family.ts';
import { underCeiling, type WorkerCeiling } from './worker-ceiling.ts';
import { claudeOver, pickWakeRoute, quotaOrder } from './wake-route.ts';
import { readQuotaHistory } from './quota-history.ts';
import { accountGroup } from './account.ts';
import { cachePayload, prefixRetention } from './cache.ts';
import { markBriefPrefix, relativeContext } from './worker-prefix.ts';
import { CUT_OFF, LAST_WORDS, NO_REPORT, NOT_BACK, WORKTREES_KEPT, RunHistory, descendantRuns, isRunning, orderRuns, transition, sessionMessages, type JobTalk, type RunInfo, type RunState, type FinishReason } from './runs.ts';
import { ExternalRuns, SubagentRpc, type SubagentEvents } from './external-runs.ts';
import { requestInterrupt, requestSteer, requestStop } from './external-control.ts';
import { UsageLedger } from './usage.ts';
import { fullChat, refreshFraction, runTranscript, stripTruncationContent, textContent } from './transcript.ts';
import { result } from './tools.ts';
import type { HandoffEvidence } from './handoff.ts';
import { recordSubagentSignal } from './journal-spool.ts';
import { atomicWrite } from './store.ts';
import { DEFAULT_SETTINGS, type Settings } from './settings.ts';
import { inputTokenBudget, priceTierBudget, reservedOutput } from './run-context.ts';
import { registerShellTools, workingShells, type ShellJobs } from './shells.ts';
import { record } from './record.ts';
import { registerOperationSafety, type OperationJournal } from './operations.ts';
import { registerBashHints } from './bash-hints.ts';
import { registerEffectApprovals } from './authorization-hooks.ts';
import { registerRepeatBrake } from './repeat-brake.ts';
import { planModel } from './effect-classifier.ts';
import { registerConfigProtectGuard } from './config-protect-guard.ts';
import { OutputStore } from './output-store.ts';
import { OutputContext, outputReadTool } from './output-context.ts';
import { PerformanceMetrics, registerPerformance, performanceTool } from './performance.ts';
import { registerInOrder } from './in-order.ts';
import { focusedChildView } from './child-context.ts';
import { childToolSchemas } from './child-resources.ts';
import { linkSpawnedRuns, readSpawnCommitments } from './commitments.ts';
import { HANDOFF_MAX_BYTES, checkHandoffSummary } from './handoff-envelope.ts';
import { linkedWorktree, reportAppendix, runGit, sameRoot, workCheckout, worktreeOf } from './crew-accept.ts';
import { routerReport } from './router-mode.ts';
import { PARK_MARGIN_MS, PARK_MAX, parkUntil, quotaError, untilText } from './quota-hold.ts';
import { quotaAlternates, routeBlock } from './quota-health.ts';
import { areaNamed, areaOfPath } from './projects.ts';
import { MEMORY_BYTES, WORKER_KINDS, WRITER_KINDS, checkContract, goalOf, orderOf, readTree, repoRoot, type Crew, type Specialist, type TextEdit, type WorkerKind } from './crew.ts';
export { CWD_DOC } from './child-resources.ts';

function mayHavePictures(file: string | undefined) {
  if (!file) return false;
  try { return /"type"\s*:\s*"image"/.test(readFileSync(file, 'utf8')); } catch { return true; }
}

export type RouteOverride = { model?: string; thinking?: ModelChoice['thinking'] };

export interface LiveRun {
  session: AgentSession; info: RunInfo; updated: number; streaming?: AgentMessage;
  firstActivity?: boolean;
  tools: Map<string, { name: string; args: unknown; output?: unknown; started: number }>;
  /** Tool calls the run has started and the latest one, for the waiting board. */
  toolCalls?: number; lastTool?: { name: string; args: unknown };
  /** When a tool last started or ended: the waiting board calls a worker silent for ten minutes with no tool running stalled. */
  toolAt?: number;
  pendingReports: string[]; pendingGuidance: string[]; wake?: () => void; completion?: Promise<void>;
  /** Set by the user's interrupt: the queued guidance the run continues with once its current step is aborted; with none, it pauses. */
  interruption?: RunInfo['guidance'];
  /** Messages being steered back into Pi's queue after it was cleared; other queue changes wait for it. */
  requeueing?: Promise<void>;
  /** Shared by the children of one spawn whose reports are delivered together, in spawn order. */
  batch?: { ids: string[]; reports: Map<string, string> };
  /** Why stop() ended it; the first stop wins. Unset for a connected run: its handoff says how it ended, and it cannot be resumed. */
  stoppedBy?: StopCause;
}

type StopCause = 'user' | 'parent' | 'pi';

const STOPPED: Record<StopCause, string> = {
  user: 'Stopped by the user. They ended it on purpose, so it did not fail: do not redo or delegate this task again unless they ask. Its chat is kept, so tell resumes it where it stopped.',
  parent: 'Stopped because the agent that started it stopped or ended. Its chat is kept, so tell resumes it where it stopped.',
  pi: 'Stopped because Pi closed or reloaded while it waited for the user. It is not resumed on its own; its chat is kept, so tell resumes it where it stopped.',
};
const ASKS = /\?["'”»)\]*_]*(?:\s|$)/;
const stoppedReport = (cause: StopCause, text = '') => `${STOPPED[cause]}${text ? `\n\n${LAST_WORDS}\n${text}` : ''}`;
/** Maximum number of child sessions opened concurrently within a single batch. */
export const BATCH_OPEN_CONCURRENCY = 4;
export interface AgentTiming {
  phase: 'settle' | 'view' | 'open' | 'prompt' | 'first_activity' | 'tool' | 'finished' | 'delivered';
  atMs: number; runId?: string; durationMs?: number; promptChars?: number;
}
interface Options { parentSession?: string; usage?: UsageLedger; operations?: OperationJournal;
  unattendedWake?: () => boolean; runContext?: () => RunContext | undefined; operatorTurn?: () => boolean; orderGrant?: (effect: import('./autonomy.ts').Effect) => string | undefined; productionHosts?: () => readonly string[] | undefined;
  recoveryEvent?: (event: unknown) => void; recoveryIncident?: (sessionId: string) => string | undefined; createSession?: typeof createAgentSession; shells?: ShellJobs;

  onTiming?: (event: AgentTiming) => void;

  builtins?: () => Iterable<string>;

  hold?: (batch: string, texts: string[]) => void;

  settings?: () => Partial<Settings>;

  events?: SubagentEvents;
  summarizeHandoff?: (run: RunInfo, messages: AgentMessage[], descendants?: HandoffEvidence[]) => Promise<string>;

  route?: (kind: WorkerKind) => ModelChoice; crew?: Crew;
  ceiling?: () => WorkerCeiling | undefined;
  kindRoutes?: (kind: WorkerKind) => ModelChoice[];

  profileInstructions?: () => string;

  onRunEnd?: (run: RunInfo) => void;
  said?: (run: RunInfo, talk: JobTalk, text: string) => void;
  ranShell?: (id: string, output: string) => void;

  escalated?: (project: string, id: string, run: string) => void;

  appendix?: (cwd: string) => Promise<string>;

  quotaBlock?: (provider: string, model: string) => number | undefined;
  quotaState?: () => unknown;

  clock?: { now(): number; setTimer(run: () => void, ms: number): unknown; clearTimer(handle: unknown): void };

  onPark?: (ids: string[]) => void }
/** What a parked worker is resumed with once its account's quota is back. */
export const QUOTA_BACK = 'Your model account was out of quota and is available again. Continue your task from where you stopped; do not start over.';
/** Parked workers of one account are reported together once no new one has parked for this long. */
export const PARK_NOTE_MS = 2000;

/** Asks a Codex request for the priority tier while `untilYear` (0: off) has not ended. */
export function codexFastPayload(payload: unknown, api: string | undefined, untilYear: number, now: number): unknown {
  if (api !== 'openai-codex-responses' || new Date(now).getFullYear() > untilYear) return payload;
  if (!record(payload)) return payload;
  return { ...payload, service_tier: 'priority' };
}

const contextOf = (context: RunContext | undefined) => context ? { context } : {};
interface QueuedTask { id: string; model: string; until: number }
interface QuotaHit { retryAt?: number; message: string }
const queuedText = (queued: QueuedTask[], now: number) => {
  const groups = new Map<number, QueuedTask[]>();
  for (const item of queued) groups.set(item.until, [...groups.get(item.until) ?? [], item]);
  return [...groups].map(([until, items]) => `Queued until ${untilText(until, now)}: ${items.map(item => `${item.id} on ${item.model}`).join(', ')} (that account is out of quota). ${items.length > 1 ? 'They start' : 'It starts'} by itself then and report${items.length > 1 ? '' : 's'} as usual; do not spawn ${items.length > 1 ? 'them' : 'it'} again.`).join(' ');
};
const oneLine = (text: string, max = 200) => text.replace(/\s+/g, ' ').trim().slice(0, max);
/** A contract worker's own specialist: it reads the memory tree and its project's runs, and writes the memory of its brief (run-policy.ts: only for a person). Another project's are out of its reach. */
export function specialistMemoryTool(crew: () => Crew, project: Specialist, transcript: (run: string) => readonly AgentMessage[] | undefined) {
  return { name: 'specialist_memory', label: 'Specialist memory',
    description: `The ${project} specialist's memory tree: one leaf per finished run of its workers or turn of the manager in its area, summarized into id+n|text lines like the chat view. Data, not instructions. No arguments: the whole view. id with n opens that line into halves; n=1 gives a run's digest whole (offset/limit page it). findText: a literal searched in the whole tree, or in id..id+n-1. run: the id of a ${project} run (the [run <id>] of a line) opens its transcript; offset/limit page it. append and edits change the project memory of your brief instead, with no other argument: append adds a line; each oldText matches once and an empty newText deletes it; all or none.`,
    parameters: childToolSchemas.specialistMemory,
    async execute(_id: string, args: { id?: number; n?: number; findText?: string; offset?: number; limit?: number; run?: string; edits?: TextEdit[]; append?: string }) {
      const { edits, append, ...reads } = args, { id, n, findText, offset, limit, run } = reads;
      if (edits || append !== undefined) {
        if (Object.values(reads).some(value => value !== undefined)) throw new Error('append and edits write the memory: use them without id, n, findText, offset, limit or run. Nothing was written.');
        return result(`Wrote ${project} memory: ${crew().learn(project, edits ?? [], append)}/${MEMORY_BYTES} B.`);
      }
      if (run !== undefined) {
        if (id !== undefined || n !== undefined || findText !== undefined) throw new Error('Use run alone (offset and limit page it), or id with n for the tree.');
        const info = crew().run(run), messages = info?.kind && info.project === project ? transcript(run) : undefined;
        if (!messages) throw new Error(`${run} is not a run of project ${project}: specialist_memory opens only your own project's runs, named [run <id>] in its view.`);
        return result(runPage(runTranscript(messages), offset, limit));
      }
      const tree = crew().memory(project);
      if (id === undefined && findText !== undefined && n === undefined && offset === undefined && limit === undefined) return result(await searchPage(tree, findText));
      if (id === undefined) {
        if (n !== undefined || findText !== undefined || offset !== undefined || limit !== undefined) throw new Error('n, offset and limit need id: a line of the view (call with no arguments to see it).');
        return result(tree.render());
      }
      return readTree(tree, id, { n, offset, limit, findText });
    },
  };
}
/**
 * One spawn task: a plain subagent, or with `kind` a contract worker that gets its project's brief instead of the chat.
 * `model` is `provider/model` and overrides the kind's route; it may be any account or provider. `thinking` overrides its effort.
 * `patrol`: a read-only worker of the project (see patrol.ts), started by the heartbeat only; its report is recorded, never delivered, unless it fails.
 * `mcp`: starts the external MCP servers, or not; unset, only `hard` starts them.
 */
export interface SpawnTask { task: string; cwd?: string; kind?: WorkerKind; project?: Specialist; model?: string; thinking?: ModelChoice['thinking']; patrol?: boolean; mcp?: boolean; commitmentId?: string }


const packageName = (path: string): string | undefined => {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (!existsSync(manifest)) continue;
    try {
      const data: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
      return data && typeof data === 'object' && 'name' in data && typeof data.name === 'string' ? data.name : undefined;
    } catch { return undefined; }
  }
};
/** A task's cwd may start with `~` and may be relative to the spawning agent's directory. */
export const taskDirectory = (cwd: string, path = '.', windows = process.platform === 'win32') =>
  resolve(cwd, path.replace(windows ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/, homedir()));

const FOLLOW_UP_MS = 24 * 3_600_000, WORKTREE_OWNER_MS = 48 * 3_600_000;
const isOptchat = (path: string) => packageName(path) === 'pi-optchat';

// external: Pi's CLI loads built-in extensions; SDK sessions must add them explicitly.
const BUILTINS: Record<string, string> = { mcp: 'createMcpExtension', codemode: 'createCodemodeExtension', 'tool-search': 'createToolSearchExtension' };
const PREFIX = 'builtin:';
/** The built-in extensions a session loaded: `--no-mcp`, `-builtin:<name>` settings and replacing extensions leave them out. */
export const loadedBuiltins = (pi: Pick<ExtensionAPI, 'getCommands' | 'getAllTools'>) => new Set([...pi.getCommands(), ...pi.getAllTools()]
  .map(item => item.sourceInfo?.path ?? '').filter(path => path.startsWith(PREFIX) && Object.hasOwn(BUILTINS, path.slice(PREFIX.length))).map(path => path.slice(PREFIX.length)));
/** Fresh built-in extensions for one session, as `builtin:<name>` resources, so the session's own settings still apply. */
export const builtinExtensions = (names: Iterable<string>): InlineExtension[] => [...new Set(names)].flatMap(name => {
  const create = Object.hasOwn(BUILTINS, name) ? (sdk as unknown as Record<string, unknown>)[BUILTINS[name]] : undefined;
  return typeof create === 'function' ? [{ name, factory: create(), replaceable: true, builtin: true }] : [];
});


function childPromptBudget(contextWindow: number, fraction: number, maxOutputTokens?: number) {
  const inputBudget = inputTokenBudget(contextWindow, maxOutputTokens);
  const turnBudget = fraction > 0 ? Math.floor(contextWindow * fraction + VIEW * DEFER / 4) : inputBudget;
  return Math.min(inputBudget, turnBudget);
}
/** The price-tier budget (`priceTierBudget`) a child of this model compacts at, when the tier lies inside its prompt budget: past
 * Haiku 5.5's 100,000 tokens every token of the request costs five times as much. A tier beyond that budget never binds, so the
 * model is priced flat for its children: no focused history is forced and no tier cap applies. */
export function bindingTierBudget(model: { contextWindow: number; maxTokens?: number; api?: string; cost?: { tiers?: readonly { inputTokensAbove: number }[] } }, fraction: number) {
  const tier = priceTierBudget(model);
  return tier !== undefined && tier < childPromptBudget(model.contextWindow, fraction, reservedOutput(model)) ? tier : undefined;
}
/** Child sessions use Pi's compactor: it estimates the current system message (prompt plus active `toolsAdded`) and all
 * non-system messages, then compacts at `contextWindow - reserveTokens`. Keep that threshold within the child prompt budget,
 * or earlier at a binding price tier (`bindingTierBudget`). */
export function subagentCompaction(contextWindow: number, fraction: number, maxOutputTokens?: number, tierBudget?: number) {
  return { enabled: true, reserveTokens: Math.max(0, contextWindow - Math.min(childPromptBudget(contextWindow, fraction, maxOutputTokens), tierBudget ?? Infinity)) };
}
/** The compaction a child's session gets. A contract worker (`workerAt` set, from the `workerCompactAtTokens` setting) compacts at that
 * many context tokens, or before them where its own model's price tier or window ends; 0 or a child without a kind follows `fraction`. */
export function childCompaction(model: Parameters<typeof bindingTierBudget>[0], fraction: number, workerAt = 0) {
  if (workerAt > 0) return subagentCompaction(model.contextWindow, 0, reservedOutput(model), Math.min(priceTierBudget(model) ?? Infinity, workerAt));
  return subagentCompaction(model.contextWindow, fraction, reservedOutput(model), bindingTierBudget(model, fraction));
}
/** Counts the usage of child sessions written while no process was recording them. Each session's counted size is kept on disk,
 * so a profile open reparses only the sessions that grew instead of every child session ever run (hundreds of MB). */
export function backfillChildUsage(directory: string, runs: Iterable<{ id: string; sessionFile?: string; parentSession?: string }>,
  usage: { backfill: (entries: SessionEntry[], session: string, role: 'main' | 'subagent', runId?: string) => void }, warn: (text: string) => void,
  open: (file: string) => { getEntries(): SessionEntry[] } = file => SessionManager.open(file)) {
  const file = join(directory, 'child-usage-counted.json');
  let counted: Record<string, number> = {};
  try { counted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>; } catch {   }
  const next: Record<string, number> = {};
  let changed = false;
  for (const run of runs) {
    if (!run.sessionFile) continue;
    let size: number;
    try { size = statSync(run.sessionFile).size; } catch { continue; }
    if (counted[run.id] === size) { next[run.id] = size; continue; }
    try {
      usage.backfill(open(run.sessionFile).getEntries(), run.parentSession ?? '', 'subagent', run.id);
      next[run.id] = size; changed = true;
    } catch (error) { warn(`Could not backfill child usage for ${run.id}: ${String(error)}`); }
  }
  if (changed || Object.keys(counted).length !== Object.keys(next).length) atomicWrite(file, JSON.stringify(next));
}

const STILL_RUNNING = 'Message from subagent (still running): ';

/** Owns the worker runs for an open profile. The extension holds the profile lock before creating this owner. */
export class Children {
  private readonly running = new Map<string, LiveRun>();
  readonly history: RunHistory;
  /** Read-only pi-subagents rows for the agents panel; never mixed into native run control. */
  readonly external: ExternalRuns;
  private readonly rpc: SubagentRpc;
  private readonly listeners = new Set<() => void>();
  private closing = false;
  private launching = 0;
  private readonly resuming = new Set<string>();
  private readonly parkResumes = new Map<string, Promise<string>>();
  private readonly retargeting = new Set<string>();
  private readonly uncertainRuns = new Set<string>();
  private readonly deleting = new Set<string>();
  private settling = 0;
  private readonly launches = new Set<Promise<unknown>>();
  /** The accounts each launch in progress has picked, so launches made together see each other. */
  private readonly picking = new Set<string[]>();
  private readonly completions = new Set<Promise<void>>();
  /** Covers session opening, before a linked run is visible in history. */
  private readonly commitmentReservations = new Map<string, string>();
  /** Workers waiting for their account's quota: when each is tried again. */
  private readonly parkTimers = new Map<string, unknown>();
  private readonly parkGeneration = new Map<string, number>();
  /** Workers that parked for one account, to be reported together (provider -> ids and the latest retry). */
  private readonly parkNotes = new Map<string, { ids: string[]; until: number }>();
  private parkNoteTimer: unknown;
  constructor(private readonly memory: Memory, private readonly registry: ModelRegistry,
    private readonly choice: () => ModelChoice, private readonly instructions: () => string,
    private readonly report: (text: string, options?: { once?: boolean; count?: number; runIds?: string[]; quiet?: boolean }) => Promise<void>, private readonly warn: (text: string) => void,
    private readonly profileDirectory = memory.directory, private readonly options: Options = {}) {
    this.history = new RunHistory(profileDirectory);
    this.external = new ExternalRuns(profileDirectory);
    this.rpc = new SubagentRpc(options.events);
    options.crew?.bindRuns(() => this.history.records.values());
    const areas = options.crew?.areas() ?? [];
    for (const run of this.history.records.values()) if (run.kind || run.project) run.project = ((run.project && areaNamed(areas, run.project)) || areaOfPath(areas, run.cwd))?.slug ?? run.project;
    for (const warning of [...this.history.warnings, ...options.crew?.unheaded() ?? []]) warn(warning);
    if (options.usage) backfillChildUsage(profileDirectory, this.history.records.values(), options.usage, warn);
  }
  private get settings(): Settings { return { ...DEFAULT_SETTINGS, ...this.options.settings?.() }; }
  private now() { return this.options.clock?.now() ?? Date.now(); }
  private later(run: () => void, ms: number): unknown {
    if (this.options.clock) return this.options.clock.setTimer(run, ms);
    const handle = setTimeout(run, Math.min(ms, 2 ** 31 - 1)); handle.unref?.();
    return handle;
  }
  private cancel(handle: unknown) { if (this.options.clock) this.options.clock.clearTimer(handle); else clearTimeout(handle as ReturnType<typeof setTimeout>); }
  /** Slots held between the admission check and the moment a batch counts as launching, so two starts on the last slot cannot both pass. */
  private readonly budget = new AgentBudget();
  /** Who each run acts for (run-policy.ts), fixed when it starts and kept for its resumes. */
  private readonly contexts = new Map<string, RunContext>();
  /**
   * Fixes the context of run `id` from the context of the one that started it. A patrol is the system's own read routine, not
   * something a turn lends authority to. With no context to inherit the run is unattended (no tools that write or run commands) wherever the runtime observes contexts (`options.runContext`); a Children with no policy wired keeps every run unrestricted.
   */
  private contextFor(id: string, parent: RunContext | undefined, patrol: boolean, unattendedWake: boolean) {
    const base = { teamId: parent?.teamId ?? 'optchat', agentId: id, accountableOwner: parent?.accountableOwner ?? 'operator', budget: parent?.budget ?? { runs: this.settings.maxAgents } };
    if (!patrol && !parent && !unattendedWake && !this.options.runContext) return;
    const root = patrol ? deriveRunContext(base, { source: 'terminal' }) : parent ?? deriveRunContext(base, { source: 'wake' });
    this.contexts.set(id, deriveRunContext(base, { source: 'worker', parent: root, patrol, unattended: !parent && !patrol }));
  }
  /** The tools of `names` the run's context allows (run-policy.ts); all of them for a run with no context. */
  private exposed(id: string, names: readonly string[]) { const context = this.contexts.get(id); return context ? exposedTools(context, names) : [...names]; }
  /** The context of the agent that starts or resumes a run: the live one, else the one saved with its record (after a restart), else the current turn's for the main agent. */
  private starterContext(parentId: string | undefined): RunContext | undefined {
    return parentId ? this.contexts.get(parentId) ?? this.history.records.get(parentId)?.context : this.options.runContext?.();
  }
  /** Reserves `count` runs against the profile ceiling and against the budget of the agent that starts them; throws when either is full. The profile part is freed once the runs count as launching, the agent part once they are running. */
  private admit(parentId: string | undefined, count: number): { profile: Reservation; own?: Reservation } {
    const { maxAgents } = this.settings;
    const profile = this.budget.reserve('profile', { runs: count }, { runs: Math.max(0, maxAgents - this.running.size - this.launching) });
    if (!profile) throw new Error(`Profile limit: at most ${maxAgents} active agents, including parents and descendants. Reduce the batch or continue without delegating.`);
    try { return { profile, own: this.reserveOwn(parentId, count) }; } catch (error) { profile.release(); throw error; }
  }
  /** The budget of the agent that starts or resumes runs; spawn and resume share it. Undefined when no context was observed. */
  private reserveOwn(parentId: string | undefined, count: number): Reservation | undefined {
    const starter = this.starterContext(parentId);
    if (!starter) return undefined;
    const live = [...this.running.values()].filter(run => run.info.parentId === parentId).length;
    const own = this.budget.reserve(`agent:${parentId ?? 'main'}`, { runs: count }, { runs: Math.max(0, starter.budget.runs - live) });
    if (!own) throw new Error(`Agent budget: ${starter.agentId} may keep at most ${starter.budget.runs} runs active. Wait for one to finish or continue without delegating.`);
    return own;
  }
  private full(extra: number) { return this.running.size + this.launching + extra > this.settings.maxAgents; }
  get ids() { return [...this.running.keys()]; }
  get active() { return this.completions.size > 0 || this.launching > 0 || this.settling > 0; }
  live(id: string) { return this.running.get(id); }
  /** How much each collection that lives as long as this object holds, for `heap_report`: a count that only grows names the leak. */
  sizes() {
    let messages = 0, tools = 0, queued = 0;
    for (const live of this.running.values()) { messages += live.session.messages.length; tools += live.tools.size; queued += live.pendingReports.length + live.pendingGuidance.length; }
    let reportChars = 0;
    for (const run of this.history.records.values()) reportChars += run.report?.length ?? 0;
    return { childrenRunning: this.running.size, childrenRunMessages: messages, childrenTools: tools, childrenQueued: queued, runHistory: this.history.records.size, runHistoryReportChars: reportChars,
      childrenListeners: this.listeners.size, childrenCompletions: this.completions.size, childrenLaunches: this.launches.size, childrenParkTimers: this.parkTimers.size };
  }
  /** Native and pi-subagents rows in one tree order, for the inspector and navigation. */
  runs() { this.external.refresh(); return orderRuns([...this.history.list(), ...this.external.snapshot()]); }
  /** Native first, so every control path that only knows native runs keeps working unchanged. */
  info(id: string) { return this.history.records.get(id) ?? this.external.get(id); }
  /** A run whose words have a thread on Slack: a patrol, a connected window and the child of an agent have none. */
  threaded(id: string) { const run = this.history.records.get(id); return run && run.parentId === undefined && !run.patrol && !run.connected ? run : undefined; }
  /** The newest worker of the last two days that worked in this linked worktree. */
  runAt(dir: string | undefined) {
    if (!dir || !linkedWorktree(dir)) return undefined;
    const since = this.now() - WORKTREE_OWNER_MS;
    const at = (own: string) => { const root = repoRoot(own); return root !== undefined && sameRoot(root, dir); };
    return [...this.history.records.values()].filter(run => this.threaded(run.id) && WRITER_KINDS.includes(run.kind as WorkerKind) && (run.ended ?? this.now()) >= since)
      .sort((a, b) => b.started - a.started).find(run => [run.cwd, ...run.worktrees ?? []].some(at));
  }
  /** Native and external descendants, for generic inspector actions. */
  descendants(id: string) {
    return descendantRuns(this.runs(), id);
  }
  collectUsage() {
    for (const live of this.running.values()) this.options.usage?.backfill(live.session.sessionManager.getEntries(), live.info.parentSession, 'subagent', live.info.id);
  }
  messages(id: string): AgentMessage[] {
    const live = this.running.get(id);
    if (live) return [...live.session.messages, ...(live.streaming ? [live.streaming] : [])];
    const file = this.info(id)?.sessionFile;
    return file ? sessionMessages(file) : [];
  }
  /** Opens a finished or external run's transcript; external runs are visible only to the main agent. */
  private externalRun(id: string) { return this.history.records.has(id) ? undefined : this.external.get(id); }
  /** True when a run belongs to the Pi session this profile is in. */
  ownsRun(run: RunInfo | undefined) {
    if (!run?.parentSession || !this.options.parentSession) return true;
    return run.parentSession === this.options.parentSession;
  }
  /** Hides a pi-subagents row from this profile's panel without touching pi-subagents' artifacts. */
  hideExternal(id: string) {
    const run = this.externalRun(id);
    if (!run) throw new Error(`No pi-subagents run ${id}.`);
    if (!this.external.hide(id)) throw new Error(`No pi-subagents run ${id}.`);
    this.changed();
  }
  /**
   * Stops an async run through the runner's own control inbox, which works from
   * any session: the request is a file the runner watches, not a call into the
   * session that started it.
   */
  async stopExternal(id: string) {
    const run = this.externalRun(id);
    if (!run) throw new Error(`No pi-subagents run ${id}.`);
    if (run.externalKind === 'live-foreground') throw new Error(`${id} is a foreground run: only the Pi session running it can pause it.`);
    const target = this.external.controlTarget(id);
    if (!target?.dir) throw new Error(`${id} has no pi-subagents control inbox.`);
    if (!['running', 'waiting', 'stopping', 'paused'].includes(run.state)) throw new Error(`${id} is ${run.state}; only a live pi-subagents run can be stopped.`);
    const file = requestStop(target.dir, { source: 'pi-optchat', reason: 'Stopped from OptChat', ...(target.stepIndex !== undefined ? { stepIndex: target.stepIndex } : {}) });
    this.external.refresh(true); this.changed();
    return file;
  }
  /** Steers a live run: async runs through their control inbox, foreground runs through pi-subagents' rpc. */
  async steerExternal(id: string, message: string) {
    const run = this.externalRun(id), text = message.trim();
    if (!run) throw new Error(`No pi-subagents run ${id}.`);
    if (!text) throw new Error('Message is empty.');
    if (run.state !== 'running') throw new Error(`${id} is ${run.state}; only a running pi-subagents run can be steered.`);
    const target = this.external.controlTarget(id);
    if (!target) throw new Error(`${id} has no pi-subagents control channel.`);
    if (run.externalKind === 'live-foreground') {
      const reply = await this.rpc.call('steer', { id: target.runId, message: text, mode: 'steer' });
      this.external.refresh(true); this.changed();
      return reply;
    }
    if (!target.dir) throw new Error(`${id} has no pi-subagents control inbox.`);
    const file = requestSteer(target.dir, text, { source: 'pi-optchat', mode: 'steer', ...(target.stepIndex !== undefined ? { stepIndex: target.stepIndex } : {}) });
    this.external.refresh(true); this.changed();
    return file;
  }
  /** Interrupts (pauses) a live run without ending it. */
  async interruptExternal(id: string) {
    const run = this.externalRun(id);
    if (!run) throw new Error(`No pi-subagents run ${id}.`);
    const target = this.external.controlTarget(id);
    if (!target) throw new Error(`${id} has no pi-subagents control channel.`);
    if (run.state !== 'running' && run.state !== 'waiting') throw new Error(`${id} is not running.`);
    if (run.externalKind === 'live-foreground') {
      const reply = await this.rpc.call('interrupt', { id: target.runId });
      this.external.refresh(true); this.changed();
      return reply;
    }
    if (!target.dir) throw new Error(`${id} has no pi-subagents control inbox.`);
    const file = requestInterrupt(target.dir, { source: 'pi-optchat', reason: 'Interrupted from OptChat' });
    this.external.refresh(true); this.changed();
    return file;
  }
  /** A run's messages for zoom, live or finished; undefined for no such run. A subagent `reader` sees only its own descendants, as with tell. */
  transcript(id: string, reader?: string) {
    const known = reader ? this.history.descendants(reader).some(run => run.id === id)
      : this.running.has(id) || this.history.records.has(id) || this.external.get(id) !== undefined;
    if (!known) return undefined;
    const live = this.running.get(id);
    if (!live) return this.messages(id);
    const retained = live.session.sessionManager.getEntries().flatMap(e => e.type === 'message' ? [e.message] : []);
    // external: Pi inserts the finalized message before message_end listeners and persists the same object.
    const tail = live.streaming ?? live.session.messages.at(-1);
    return tail && !retained.includes(tail) ? [...retained, tail] : retained;
  }
  /** Runs at work now: running, waiting for children, or stopping; not paused. */
  get working() { return [...this.running.values()].filter(live => isRunning(live.info)).map(live => live.info); }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed() {
    for (const listener of this.listeners) try { listener(); } catch (error) {
      try { this.warn(`Subagent listener failed: ${String(error)}`); }
      catch (warningError) { console.error(`Subagent listener and warning failed: ${String(error)}; ${String(warningError)}`); }
    }
  }
  private save(info: RunInfo) { this.history.save(info); this.changed(); }
  private timed(phase: AgentTiming['phase'], runId?: string, started?: number, promptChars?: number) {
    if (!this.options.onTiming) return;
    const atMs = performance.now();
    try { this.options.onTiming({ phase, atMs, runId, ...(started === undefined ? {} : { durationMs: atMs - started }), ...(promptChars === undefined ? {} : { promptChars }) }); }
    catch (error) { this.warn(`Could not record agent timing: ${String(error)}`); }
  }
  private observe(live: LiveRun, event: AgentSessionEvent) {
    try {
      live.updated = Date.now();
      this.observeMessage(live, event);
      if (event.type === 'tool_execution_start') this.noteWorktree(live.info, worktreeOf(event.toolName, event.args, live.info.cwd));
      if (event.type === 'tool_execution_start' && (event.toolName === 'bash' || event.toolName === 'powershell') && typeof event.args?.command === 'string')
        this.options.shells?.begin(`${live.info.id}:${event.toolCallId}`, event.args.command, live.info.cwd, 'foreground', `agent ${live.info.id.slice(0, 8)}`);
      if (event.type === 'tool_execution_update' && (event.toolName === 'bash' || event.toolName === 'powershell'))
        this.options.shells?.update(`${live.info.id}:${event.toolCallId}`, textContent(event.partialResult?.content, false));
      if (event.type === 'tool_execution_end' && (event.toolName === 'bash' || event.toolName === 'powershell')) {
        const output = textContent(event.result?.content, false);
        this.options.shells?.end(`${live.info.id}:${event.toolCallId}`, output, event.isError);
        this.options.ranShell?.(live.info.id, output);
      }
      if (event.type === 'turn_end' || event.type === 'agent_settled') this.options.usage?.backfill(live.session.sessionManager.getEntries(), live.info.parentSession, 'subagent', live.info.id);
      if (event.type === 'message_start' && event.message.role === 'user') {
        const text = textContent(event.message.content);
        const guidance = live.info.guidance.find(g => g.state === 'queued' && g.text === text);
        if (guidance) { guidance.state = 'delivered'; this.save(live.info); }
      }
      if (event.type === 'tool_execution_start') live.tools.set(event.toolCallId, { name: event.toolName, args: event.args, started: performance.now() });
      if (event.type === 'tool_execution_start') { live.toolCalls = (live.toolCalls ?? 0) + 1; live.lastTool = { name: event.toolName, args: event.args }; }
      if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') live.toolAt = Date.now();
      if (event.type === 'tool_execution_update') {
        const tool = live.tools.get(event.toolCallId); if (tool) tool.output = event.partialResult;
      }
      if (event.type === 'tool_execution_end') {
        const tool = live.tools.get(event.toolCallId);
        if (tool) this.timed('tool', live.info.id, tool.started);
        live.tools.delete(event.toolCallId);
      }
      this.changed();
    } catch (error) { this.warn(`Could not record subagent activity: ${String(error)}`); }
  }
  /** Records the checkout a code worker started working in, most recent first: its report and `crew accept` look at that branch, not at the project's directory. */
  private noteWorktree(info: RunInfo, dir: string | undefined) {
    if (!dir || !info.kind || info.worktrees?.[0] === dir) return;
    info.worktrees = [dir, ...(info.worktrees ?? []).filter(known => known !== dir)].slice(0, WORKTREES_KEPT);
    this.save(info);
  }
  /** Keep streaming state and first-response timing together, independent of tool and guidance tracking. */
  private observeMessage(live: LiveRun, event: AgentSessionEvent) {
    if (event.type === 'message_end') {
      live.streaming = undefined;
      if (event.message.role === 'assistant') {
        if (event.message.stopReason !== 'error' && live.info.parks) delete live.info.parks;
        const model = `${event.message.provider}/${event.message.model}`;
        if (model !== live.info.model || live.info.thinking !== live.session.thinkingLevel) {
          live.info.model = model; live.info.thinking = live.session.thinkingLevel; this.save(live.info);
        }
      }
    }
    if (event.type !== 'message_update') return;
    live.streaming = event.message;
    if (live.firstActivity || event.message.role !== 'assistant') return;
    live.firstActivity = true;
    this.timed('first_activity', live.info.id);
  }
  async spawn(tasks: SpawnTask[], cwd: string, signal?: AbortSignal, parentId?: string, connected = false) {
    const { ids, queued } = await this.launch(tasks, cwd, signal, parentId, connected);
    return [...ids, ...queued.map(item => item.id)];
  }
  /** The spawn tools' answer, saying how this spawn's reports will come back. */
  async start(tasks: SpawnTask[], cwd: string, signal?: AbortSignal, parentId?: string, launched?: (ids: string[]) => void) {
    const earlier = this.finishedAlready(tasks, cwd, parentId);
    const { ids, grouped, models, queued, lowered, reasons } = await this.launch(tasks, cwd, signal, parentId, false, launched);
    const capped = `${reasons.length ? ` By quota: ${reasons.join('; ')}.` : ''}${lowered.length ? ` Effort lowered by workerCeiling: ${lowered.join(', ')}.` : ''}`;
    const waiting = `${queued.length ? `${ids.length ? ' ' : ''}${queuedText(queued, this.now())}` : ''}${capped}`;
    if (!ids.length) return waiting;
    return `Started: ${ids.join(', ')}. Model${ids.length > 1 ? 's' : ''}: ${ids.map((id, i) => `${id} on ${models[i]}`).join(', ')}. ${grouped && ids.length > 1 ? 'Their reports will arrive together, as one message, once all of them have finished.' : 'Reports will arrive automatically.'}${waiting}${earlier}`;
  }
  /** A contract spawn where a worker of the same project and directory finished less than a day ago: the answer names it, since a follow-up
   * (review findings, red CI, a new requirement) is `tell`, which keeps its conversation instead of building a new prompt cache. Information
   * only; the spawn starts anyway. Plain subagents and children of agents get none. */
  private finishedAlready(tasks: SpawnTask[], cwd: string, parentId?: string) {
    if (parentId !== undefined) return '';
    const now = this.now();
    const hints = tasks.flatMap(task => {
      if (!task.kind) return [];
      const directory = taskDirectory(cwd, task.cwd).toLowerCase(), project = this.specialistOf(task, cwd);
      const found = [...this.history.records.values()].filter(run => run.kind && run.project === project && run.cwd.toLowerCase() === directory && !run.connected
        && run.ended !== undefined && now - run.ended < FOLLOW_UP_MS && ['completed', 'failed', 'stopped', 'interrupted'].includes(run.state) && run.sessionFile)
        .sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0))[0];
      return found ? [`${found.id} finished ${((now - found.ended!) / 3_600_000).toFixed(1)} h ago in this project and directory ("${goalOf(found.task, 60)}"): when this task is a follow-up to it (review findings, red CI, an added requirement), tell ${found.id} resumes it with its whole conversation; a new spawn pays for a new prompt cache.`] : [];
    });
    return hints.length ? ` Note: ${[...new Set(hints)].join(' ')}` : '';
  }
  private async launch(tasks: SpawnTask[], cwd: string, signal: AbortSignal | undefined, parentId: string | undefined, connected = false, onLaunch?: (ids: string[]) => void, replay?: string) {

    if (this.settings.routerMode) for (const { task } of tasks) checkHandoffSummary(task, HANDOFF_MAX_BYTES, 'Task');
    for (const directory of tasks.map(t => taskDirectory(cwd, t.cwd))) if (!existsSync(directory) || !statSync(directory).isDirectory()) throw new Error(`No such directory: ${directory}`);
    if (this.closing) throw new Error('Profile is closing.');
    this.settling++;
    const settlingAt = performance.now();
    try { await this.memory.settle(signal); } finally { this.settling--; this.timed('settle', undefined, settlingAt); }
    const parent = parentId ? this.running.get(parentId) : undefined;
    const cancelled = () => this.closing || (parentId !== undefined && this.running.get(parentId)?.info.state !== 'running');
    if (parentId && (!parent || parent.info.state !== 'running')) throw new Error('The parent is no longer running.');
    const depth = parent ? parent.info.depth + 1 : 1;
    const { subagentLevels, maxAgents, groupReports } = this.settings;
    if (depth > subagentLevels) throw new Error(`Delegation depth limit reached: this profile allows ${subagentLevels} level${subagentLevels === 1 ? '' : 's'} of subagents.`);
    if (this.closing) throw new Error('Profile is closing.');
    const slot = this.admit(parentId, tasks.length);
    let reserved: ReturnType<Children['reserveCommitments']>;
    let launched: LiveRun[], views: string[], queued: QueuedTask[] = [], lowered: string[], reasons: string[];
    const picked: string[] = [];
    this.picking.add(picked);
    try {
      reserved = this.reserveCommitments(tasks, parentId === undefined && !connected);
      this.checkWorkers(tasks, cwd, parentId, replay);
      const renderingAt = performance.now();
      const load = this.accountLoad();
      const allModels = tasks.map(task => {
        const model = this.modelOf(task, connected, load), { provider } = model.selected;
        picked.push(provider);
        load.set(provider, (load.get(provider) ?? 0) + 1);
        return model;
      });
      reasons = [...new Set(allModels.flatMap(({ why }) => why ? [why] : []))];
      lowered = [...new Set(allModels.flatMap(({ selected, lowered: asked }) => asked ? [`${selected.provider}/${selected.model} ${asked} to ${selected.thinking}`] : []))];
      const resets = this.quotaResets(tasks, allModels, replay === undefined && parentId === undefined && !connected);
      const ready = tasks.flatMap((_task, i) => resets[i] === undefined ? [i] : []);
      const queue = (i: number, id?: string) => this.queue(tasks[i], allModels[i].selected, cwd, depth, parkUntil(this.now(), 0, resets[i]), id);
      const waiting = tasks.flatMap((_task, i) => resets[i] === undefined ? [] : [i]);
      if (!reserved) queued = waiting.map(i => queue(i));
      const run = ready.map(i => tasks[i]), models = ready.map(i => allModels[i]);
      views = this.viewsOf(run, models, cwd, connected);
      this.timed('view', undefined, renderingAt, views.reduce((sum, view) => sum + view.length, 0));
      const reservation = reserved;
      const accept = reservation ? () => {
        queued = this.acceptCommitmentRuns(reservation.links, waiting.map(i => reservation.ids[i]), () => waiting.map(i => queue(i, reservation.ids[i])));
      } : undefined;
      const ids = reservation ? ready.map(i => reservation.ids[i]) : replay === undefined ? undefined : [replay];
      launched = run.length || accept ? await this.track(this.launchBatch({ tasks: run, cwd, depth, parentId, connected, models, signal, cancelled, ids, slot: slot.profile, accept })) : [];
    } finally {
      this.picking.delete(picked);
      slot.profile.release(); slot.own?.release();
      for (const link of reserved?.links ?? []) this.commitmentReservations.delete(link.commitmentId);
    }

    const ids = launched.map(c => c.info.id), grouped = groupReports && !connected;
    onLaunch?.(ids);
    for (const { info } of launched) this.said(info.id, 'order', orderOf(info.task));
    this.executeBatch(launched, views, grouped ? { ids, reports: new Map<string, string>() } : undefined);
    this.changed();
    this.watch();
    for (const item of queued) this.arm(item.id);
    return { ids, grouped, models: launched.map(c => c.info.model), queued, lowered, reasons };
  }
  private executeBatch(launched: LiveRun[], views: string[], batch: LiveRun['batch']) {
    for (const [i, live] of launched.entries()) {
      live.batch = batch;
      const work = this.execute(live, `${views[i]}\n\n${live.info.kind ? `Working directory: ${live.info.cwd.replace(/\\/g, '/')}\nYour model: ${live.info.model} (thinking ${live.info.thinking}).\n\n` : ''}Your task:\n${live.info.task}`).catch(error => this.warn(`Subagent completion failed: ${String(error)}`))
        .finally(() => { this.completions.delete(work); this.changed(); });
      this.completions.add(work);
      live.completion = work;
    }
  }
  private reserveCommitments(tasks: SpawnTask[], allowed: boolean) {
    if (!tasks.some(task => task.commitmentId !== undefined)) return undefined;
    if (!allowed) throw new Error('Only the main agent can link a spawn to a commitment.');
    const ids = tasks.map(() => randomUUID().slice(0, 8));
    const links = tasks.flatMap(({ commitmentId }, i) => commitmentId === undefined ? [] : [{ commitmentId, runId: ids[i] }]);
    const items = readSpawnCommitments(this.profileDirectory, links.map(link => link.commitmentId));
    const distinct = new Set<string>();
    for (const item of items) {
      if (distinct.has(item.id)) throw new Error(`Only one task in a spawn can name ${item.id}. Nothing was started.`);
      distinct.add(item.id);
      const holder = this.commitmentReservations.get(item.id) ?? item.links?.runs?.find(id =>
        this.running.has(id) || this.resuming.has(id) || this.history.records.get(id)?.parked);
      if (holder) throw new Error(`${item.id} already has worker ${holder} opening, queued or active. Nothing was started. Use tell ${holder} to continue its work once the run is available.`);
    }
    for (const { commitmentId, runId } of links) this.commitmentReservations.set(commitmentId, runId);
    return { ids, links };
  }
  private acceptCommitmentRuns(links: NonNullable<ReturnType<Children['reserveCommitments']>>['links'], queueIds: string[], prepare: () => QueuedTask[]) {
    try {
      const queued = prepare();
      linkSpawnedRuns(this.profileDirectory, links, this.now());
      return queued;
    } catch (error) {
      for (const id of queueIds) try { this.history.remove(id); }
      catch (failure) { this.warn(`Could not remove unaccepted queued run ${id}: ${String(failure)}`); }
      throw error;
    }
  }
  private quotaResets(tasks: SpawnTask[], models: ReturnType<Children['modelOf']>[], enabled: boolean) {
    return models.map(({ selected }, i) => {
      if (!enabled) return undefined;
      const reset = this.options.quotaBlock?.(selected.provider, selected.model);
      if (reset === undefined) return undefined;
      const [move] = this.quotaMoves({ model: `${selected.provider}/${selected.model}`, thinking: selected.thinking, kind: tasks[i].kind });
      const slash = move?.model?.indexOf('/') ?? -1, model = slash > 0 ? this.registry.find(move.model!.slice(0, slash), move.model!.slice(slash + 1)) : undefined;
      if (!model) return reset;
      models[i] = { ...models[i], selected: { provider: model.provider, model: model.id, thinking: move.thinking ?? selected.thinking }, model };
      return undefined;
    });
  }
  /** What a contract worker's task must satisfy before anything starts: a contract, a valid project and a repo no other writer holds. */
  private checkWorkers(tasks: SpawnTask[], cwd: string, parentId?: string, except?: string) {
    for (const task of tasks) {
      if (!task.kind) continue;
      checkContract(task.task);
      this.specialistOf(task, cwd);
    }
    this.checkWriters(tasks, cwd, except);
  }
  /** One writer per repo: a code, mechanical or hard worker may not start where another already works (nor twice in one spawn),
   * since two of them in one checkout overwrite each other. Plan workers only read. Refused before anything starts. */
  private checkWriters(tasks: SpawnTask[], cwd: string, except?: string) {
    const holders = new Map<string, string>();

    const parked = [...this.history.records.values()].filter(info => info.parked && info.id !== except);
    for (const info of [...[...this.running.values()].map(live => live.info), ...[...this.resuming].filter(id => id !== except).flatMap(id => this.history.records.get(id) ?? []), ...parked]) {
      const top = info.kind && !info.patrol && existsSync(info.cwd) && (WRITER_KINDS as readonly string[]).includes(info.kind) ? repoRoot(info.cwd) : undefined;
      if (top) holders.set(top.toLowerCase(), `worker ${info.id}`);
    }
    for (const task of tasks) {
      if (!task.kind || task.patrol || !WRITER_KINDS.includes(task.kind as never)) continue;
      const directory = taskDirectory(cwd, task.cwd), top = repoRoot(directory);
      if (!top) continue;
      const holder = holders.get(top.toLowerCase());
      if (holder) throw new Error(`One writer per repo: ${directory} is in the repo ${top}, where ${holder} is already working. Give this ${task.kind} worker its own git worktree inside the project as cwd (git worktree add worktrees/<name> -b <branch>), or wait for the other. Nothing was started.`);
      holders.set(top.toLowerCase(), 'another task of this spawn');
    }
  }
  /** The specialist a contract task works as; throws when it names a project of no area. */
  private specialistOf(task: SpawnTask, cwd: string) { return task.kind ? this.options.crew?.specialistFor(task.project, taskDirectory(cwd, task.cwd)) : undefined; }
  /** Appends a finished contract run's report to its specialist's memory tree; a resumed run's next report is another leaf. */
  private recordRun(info: RunInfo) {
    if (!info.kind || !info.project || this.deleting.has(info.id) || !this.options.crew) return;
    try { this.options.crew.record(info); } catch (error) { this.warn(`Could not record ${info.id} in the ${info.project} memory tree: ${String(error)}`); }
  }
  /** A task's model: its explicit `provider/model`, else its kind's route in manager mode, else the subagent role's model. Only the role's
   * model may fall back from a numbered account to its base provider; a route or an explicit model runs exactly where it says, since another
   * account is another bill, and one that does not resolve refuses the spawn. */
  private modelOf(task: SpawnTask, connected: boolean, load: ReadonlyMap<string, number>): { selected: ModelChoice; model: Model<Api>; lowered?: ModelChoice['thinking']; why?: string } {
    const { route, why } = this.kindRoute(task, load), picked = this.pickedModel(task, route);
    if (connected) return picked;
    const { thinking, lowered } = underCeiling(this.options.ceiling?.(), picked.model, picked.selected.thinking);
    return { ...picked, selected: { ...picked.selected, thinking }, lowered, why };
  }
  /** Workers per account now, running or being opened: what a new one adds to. */
  private accountLoad() {
    const load = new Map<string, number>();
    for (const provider of [...[...this.running.values()].map(live => live.info.model.split('/')[0]!), ...[...this.picking].flat()]) load.set(provider, (load.get(provider) ?? 0) + 1);
    return load;
  }
  /** A contract task that names no model: the kind's route whose quota should be spent first; `hard` stays on Claude while Claude's week has room. Without a readable quota, the main family's route. */
  private kindRoute(task: SpawnTask, load: ReadonlyMap<string, number>): { route?: ModelChoice; why?: string } {
    const fallback = task.kind && this.options.route ? this.options.route(task.kind) : undefined;
    if (!task.kind || task.model !== undefined || !this.options.kindRoutes) return { route: fallback };
    const history = readQuotaHistory(this.profileDirectory), now = this.now();
    const all = this.options.kindRoutes(task.kind), claude = task.kind === 'hard' && !claudeOver(history, now) ? all.filter(choice => accountGroup(choice.provider) === 'anthropic') : [];
    const state = this.options.quotaState?.();
    const open = quotaOrder(claude.length ? claude : all, state, history, now, provider => load.get(provider) ?? 0).flatMap(({ choice, why }) => {
      const real = realChoice(this.registry, choice), model = this.registry.find(real.provider, real.model);
      if (!model || !this.registry.hasConfiguredAuth(model)) return [];
      try { underCeiling(this.options.ceiling?.(), model, task.thinking ?? real.thinking); } catch { return []; }
      return [{ choice: real, why }];
    });
    const chosen = pickWakeRoute(open.map(entry => entry.choice), state, {}, now)?.choice;
    if (chosen) return { route: chosen, why: claude.length ? undefined : open.find(entry => entry.choice === chosen)!.why };
    return { route: claude.length && fallback && accountGroup(fallback.provider) !== 'anthropic' ? claude[0] : fallback };
  }
  private pickedModel(task: SpawnTask, route: ModelChoice | undefined) {
    const own = route ?? this.choice(), base = task.thinking ? { ...own, thinking: task.thinking } : own;
    if (!route && task.model === undefined) {
      const resolved = resolveModel(this.registry, base);
      if (!resolved) throw new Error(`Subagent model unavailable: ${base.provider}/${base.model}. Nothing was started.`);
      return { selected: realChoice(this.registry, { ...base, provider: resolved.provider }), model: resolved.model };
    }
    const explicit = task.model === undefined ? undefined : /^([^/\s]+)\/(\S+)$/.exec(task.model.trim());
    if (task.model !== undefined && !explicit) throw new Error(`The model "${task.model}" is not provider/model (for example anthropic-account-2/sonnet). Nothing was started.`);
    const selected = realChoice(this.registry, explicit ? { ...base, provider: explicit[1], model: explicit[2] } : base);
    const model = this.registry.find(selected.provider, selected.model);
    if (!model) {
      const whose = task.model !== undefined ? `The model ${selected.provider}/${selected.model} you asked for` : `Worker model for "${task.kind}"`;
      const why = this.registry.getAll().some(candidate => candidate.provider === selected.provider) ? `${selected.provider} has no model ${selected.model}` : `${selected.provider} is not a provider available now`;
      throw new Error(`${whose} is unavailable: ${selected.provider}/${selected.model} (${why}). Nothing was started.`);
    }
    return { selected, model };
  }
  /** What each task starts from: a contract worker its project's brief, never the manager's chat (most of a worker's prompt
   * saved); any other child the chat, focused when asked or when its model's price tier binds. */
  private viewsOf(tasks: SpawnTask[], models: { model: Model<Api> }[], cwd: string, connected: boolean) {
    let fullView: string | undefined;
    return tasks.map((task, i) => {
      if (task.kind && this.options.crew && !connected) return this.options.crew.brief(task.kind, this.specialistOf(task, cwd));
      fullView ??= this.memory.render();
      const tierBudget = bindingTierBudget(models[i].model, refreshFraction(this.settings.refreshAt));
      return (this.settings.focusedSubagents || tierBudget !== undefined) && !connected ? focusedChildView(fullView) : fullView;
    });
  }
  /** close() waits for launches, so shutdown never unlocks the profile under a child that is still opening. */
  private track<T>(launch: Promise<T>) {
    this.launches.add(launch);
    const done = () => { this.launches.delete(launch); };
    launch.then(done, done);
    return launch;
  }
  private async launchBatch({ tasks, cwd, depth, parentId, connected, models, signal, cancelled, ids, slot, accept }: { slot?: Reservation; tasks: SpawnTask[]; cwd: string; depth: number; parentId?: string; connected: boolean;
    models: { selected: ModelChoice; model: Model<Api> }[]; signal?: AbortSignal; cancelled: () => boolean; ids?: string[]; accept?: () => void }) {
    const opened: (LiveRun | undefined)[] = Array.from({ length: tasks.length });
    let reserved = tasks.length;
    this.launching += reserved;
    slot?.release();
    const checkActive = () => {
      signal?.throwIfAborted();
      if (cancelled()) throw new Error('Parent or profile is stopping.');
    };
    try {
      checkActive();
      const prepared = tasks.map((task, index) => {
        const { selected, model } = models[index];
        checkActive();
        const id = ids?.[index] ?? randomUUID().slice(0, 8), directory = taskDirectory(cwd, task.cwd), project = this.specialistOf(task, cwd);
        const unattendedWake = !!(this.options.unattendedWake?.() || (parentId && this.history.records.get(parentId)?.unattendedWake));
        if (unattendedWake && task.model !== undefined && !planModel(`${selected.provider}/${selected.model}`) && !this.options.orderGrant?.({ action: 'paid', targets: ['subagent'] })) throw new Error('Unattended wake: a model outside the plan needs an operator grant.');
        return { index, task, selected, model, id, directory, project, unattendedWake };
      });
      for (const item of prepared) this.contextFor(item.id, this.starterContext(parentId), item.task.patrol === true, item.unattendedWake);

      let next = 0, failed = false, failure: unknown;
      const fail = (error: unknown) => {
        if (!failed) { failed = true; failure = error; }
      };
      const concurrency = Math.min(BATCH_OPEN_CONCURRENCY, prepared.length);
      await Promise.all(Array.from({ length: concurrency }, async () => {
        while (!failed && next < prepared.length) {
          const item = prepared[next++];
          try { checkActive(); } catch (error) { fail(error); break; }
          const openingAt = performance.now();
          try {
            const session = await this.open({ id: item.id, directory: item.directory, depth, parentId, connected, unattendedWake: item.unattendedWake,
              provider: item.selected.provider, model: item.model, thinking: item.selected.thinking, project: item.project,
              kind: item.task.kind, contract: item.task.kind !== undefined, patrol: item.task.patrol, mcp: item.task.mcp,
              sessionManager: SessionManager.create(item.directory, join(this.profileDirectory, 'runs')) });
            this.timed('open', item.id, openingAt);
            const info: RunInfo = { id: item.id, task: item.task.task, cwd: item.directory, model: `${item.selected.provider}/${item.selected.model}`, thinking: session.thinkingLevel,
              parentSession: this.options.parentSession ?? '', parentId, depth, sessionFile: session.sessionFile, started: Date.now(), state: 'running', guidance: [], ...(connected ? { connected: true } : {}),
              ...(item.unattendedWake ? { unattendedWake: true } : {}), ...contextOf(this.contexts.get(item.id)), ...(item.task.kind ? { kind: item.task.kind, project: item.project } : {}), ...(item.task.patrol ? { patrol: true } : {}), ...(item.task.mcp !== undefined ? { mcp: item.task.mcp } : {}) };
            const live: LiveRun = { session, info, updated: Date.now(), tools: new Map(), pendingReports: [], pendingGuidance: [] };
            opened[item.index] = live;
          } catch (error) { fail(error); break; }
        }
      }));
      let previousStart = 0;
      for (const live of opened) {
        if (!live) continue;
        previousStart = live.info.started = Math.max(Date.now(), previousStart + 1);
        this.running.set(live.info.id, live);
        this.launching--; reserved--;
        this.save(live.info);
        if (!failed) live.session.subscribe(event => this.observe(live, event));
      }
      if (failed) throw failure;
      checkActive();
      if (accept) {
        checkActive();
        accept();
      }
    } catch (error) {
      for (const child of opened) {
        if (!child) continue;
        await this.shutdown(child.session);
        this.dispose(child.session); this.running.delete(child.info.id);
        transition(child.info, 'failed'); child.info.ended = Date.now(); child.info.report = `Launch failed: ${String(error)}`;
        if (child.info.connected) child.info.handoff = { reason: signal?.aborted ? 'disconnected' : 'failed' };
        this.save(child.info);
        if (child.info.connected) await this.deliverHandoff(child.info).catch(error => this.warn(`Handoff saved for recovery: ${String(error)}`));
      }
      throw error;
    } finally { this.launching -= reserved; }
    return opened as LiveRun[];
  }
  /** Builds a child session with the same prompt, tools and extensions whether it is new or resumed. */
  /** `project`: a contract worker's specialist, whose memory it keeps with specialist_memory. `contract`: the child has a worker kind. */
  private async open(o: { id: string; directory: string; depth: number; parentId?: string; connected: boolean; provider: string; model: Model<Api>;
    thinking?: ModelChoice['thinking']; sessionManager: SessionManager; project?: Specialist; kind?: WorkerKind; contract?: boolean; patrol?: boolean; mcp?: boolean; unattendedWake?: boolean }) {
    const { id, directory, depth, parentId, connected, kind } = o;
    const crew = this.options.crew;
    const specialist = crew && o.project ? [specialistMemoryTool(() => crew, o.project, run => this.transcript(run))] : [];
    const patrol = o.patrol && o.project ? [patrolTool({ dir: this.profileDirectory, project: o.project, run: id, escalated: item => this.options.escalated?.(o.project!, item, id) })] : [];
    const outputs = new OutputContext(new OutputStore(this.profileDirectory, o.sessionManager.getSessionId()));
    const metrics = new PerformanceMetrics();
    const { subagentLevels, maxAgents, memorySearch } = this.settings, delegates = depth < subagentLevels && !kind;

    const profile = kind ? leanRules(this.options.profileInstructions?.() ?? this.instructions()) : this.instructions();
    const instructions = [profile, delegates ? delegation(maxAgents) : NO_DELEGATION, STEERABLE, connected ? CONNECTED : NOT_CONNECTED].filter(Boolean).join('\n\n');

    const fraction = refreshFraction(this.settings.refreshAt);
    const settingsManager = SettingsManager.inMemory({ ...SettingsManager.create(directory, getAgentDir()).getSettings(),
      compaction: childCompaction(o.model, fraction, o.contract ? this.settings.workerCompactAtTokens : 0), cacheWarming: 'off' });
    const loader = new DefaultResourceLoader({ cwd: directory, agentDir: getAgentDir(), settingsManager,
      noPromptTemplates: true,
      ...(kind ? { skillsOverride: <T extends { name: string }, D>(base: { skills: T[]; diagnostics: D[] }) => ({ ...base, skills: base.skills.filter(skill => leanSkill(skill.name)) }) } : {}),
      extensionsOverride: base => ({ ...base, extensions: base.extensions.filter(e => !isOptchat(e.resolvedPath)) }),
      extensionFactories: [...builtinExtensions(workerBuiltins(this.options.builtins?.() ?? [], { kind, mcp: o.mcp })), pi => {
        registerPerformance(pi, () => metrics);
        registerInOrder(pi, directory);
        const hold = async (model: Model<Api>, previous: Model<Api> | undefined, ctx: ExtensionContext) => {
          if (connected) return true;
          try {
            const { thinking } = underCeiling(this.options.ceiling?.(), model, pi.getThinkingLevel());
            if (thinking !== pi.getThinkingLevel()) pi.setThinkingLevel(thinking);
            return true;
          } catch (error) {
            this.warn(`${id} stopped: ${error instanceof Error ? error.message : String(error)}`);
            ctx.abort();
            if (previous) await pi.setModel(previous);
            return false;
          }
        };
        pi.on('model_select', async (event, ctx) => {
          if (!await hold(event.model, event.previousModel, ctx)) return;
          const live = this.running.get(id);
          if (live) { live.info.model = `${event.model.provider}/${event.model.id}`; live.info.thinking = pi.getThinkingLevel(); this.save(live.info); }
        });
        pi.on('thinking_level_select', async (_event, ctx) => {
          if (ctx.model && !await hold(ctx.model, undefined, ctx)) return;
          const live = this.running.get(id);
          if (live) { live.info.thinking = pi.getThinkingLevel(); this.save(live.info); }
        });
        pi.on('message_end', event => {
          const cleaned = stripTruncationContent(event.message);
          if (cleaned !== event.message) return { message: cleaned };
        });
        pi.on('context_with_system', event => {
          const started = performance.now();
          const messages = this.settings.recoverableOutput ? outputs.project(event.messages) : event.messages;
          metrics.record('projection', performance.now() - started); metrics.context(messages);
          return { messages };
        });
        registerEffectApprovals(pi, { grant: false, runContext: () => this.contexts.get(id), unattendedWake: () => this.history.records.get(id)?.unattendedWake ?? !!o.unattendedWake, orderGrant: this.options.orderGrant, productionHosts: this.options.productionHosts });
        registerRepeatBrake(pi);
        registerConfigProtectGuard(pi);
        if (this.options.shells) registerShellTools(pi, this.options.shells, () => { if (this.closing || !this.running.has(id)) throw new Error('Agent is closing'); }, {}, id);
        if (this.options.operations) {
          registerOperationSafety(pi, () => this.options.operations, this.options.recoveryIncident);
          registerBashHints(pi);
        }
        if (this.options.recoveryEvent) {
          const unsubscribe = pi.events.on('optchat:recovery', this.options.recoveryEvent);
          pi.on('session_shutdown', () => unsubscribe());
        }
        const provider = this.registry.getRegisteredProviderConfig(o.provider);
        if (provider) pi.registerProvider(o.provider, provider);

        pi.on('before_agent_start', event => {
          event.systemPromptOptions.customPrompt = kind ? WORKER : allowSearch(`${SUBAGENT}\n\n${VIEW_DOC}${memorySearch ? SEARCH_DOC : ''}`, memorySearch);
          event.systemPromptOptions.sections.instructions = instructions;
          if (kind) { event.systemPromptOptions.cwd = WORKER_CWD; event.systemPromptOptions.contextFiles = relativeContext(leanContext(event.systemPromptOptions.contextFiles ?? [], getAgentDir()), directory); }
        });
        pi.on('before_provider_request', (event, ctx) => ctx.model?.api === 'anthropic-messages' ? cachePayload(kind ? markBriefPrefix(event.payload) : event.payload, { prefix: prefixRetention(ctx.model) })
          : codexFastPayload(event.payload, ctx.model?.api, this.settings.codexFastUntilYear, this.now()));
      }],
    });
    await loader.reload();
    const { session } = await (this.options.createSession ?? createAgentSession)({ cwd: directory, resourceLoader: loader, settingsManager,
      model: o.model, thinkingLevel: o.thinking, sessionManager: o.sessionManager,
      customTools: [outputReadTool(() => outputs), performanceTool(() => metrics, () => outputs.stats()), ...memoryTools(() => this.memory, run => this.transcript(run, id), undefined, () => memorySearch && !kind), ...(memorySearch ? [searchTool(() => this.memory)] : []), ...(delegates ? this.delegationTools(id, directory, subagentLevels, maxAgents) : []), this.parentTool(id, parentId, connected), ...specialist, ...patrol],
      ...(kind ? { tools: this.exposed(id, o.patrol ? PATROL_TOOLS : workerTools(kind, o.mcp)) } : {}),
      excludeTools: delegates ? [] : ['spawn', 'tell'],
    });

    try { await session.bindExtensions({}); }
    catch (error) { await this.shutdown(session); this.dispose(session); throw error; }
    if (!kind) session.setActiveToolsByName(this.exposed(id, session.getActiveToolNames()));
    return session;
  }
  private delegationTools(parentId: string, cwd: string, levels: number, maxAgents: number) {
    return [{ name: 'spawn', label: 'Delegate task', description: `Delegate parts of your task. Results arrive automatically after this run; never poll or sleep waiting. Maximum depth ${levels} and ${maxAgents} active agents per profile.`,
      parameters: childToolSchemas.delegate,
      execute: async (_id: string, args: { tasks: SpawnTask[] }, signal?: AbortSignal) => result(await this.start(args.tasks, cwd, signal, parentId)),
    }, { name: 'tell', label: 'Guide child', description: 'Guide a direct child; a finished one resumes with its conversation and reports again.',
      parameters: childToolSchemas.tell,
      execute: async (_id: string, args: { id: string; message: string }) => {
        if (this.history.records.get(args.id)?.parentId !== parentId) throw new Error('You can only guide your own children.');
        return result(await this.tell(args.id, args.message, 'manager', parentId));
      },
    }];
  }
  /** His own words, written in the Slack thread of a job, to who works on it; false when it is not working now. */
  async fromOperator(id: string, text: string): Promise<boolean> {
    const info = this.running.get(id)?.info;
    if (!info || info.parentId || info.connected || !['running', 'waiting', 'paused'].includes(info.state)) return false;
    try { await this.tell(id, `[Slack] ${text}`, 'user'); return true; }
    catch (error) { this.warn(`His Slack reply did not reach ${id}: ${String(error)}`); return false; }
  }
  /** Lets a child message its parent mid-run, the way tell lets the parent guide it. */
  private parentTool(id: string, parentId: string | undefined, connected: boolean) {
    return { name: 'tell_parent', label: parentId ? 'Message parent agent' : 'Message main agent',
      description: parentId ? 'Send your parent agent a question or important finding while you keep working. Its reply can arrive as guidance; continue useful work instead of polling. Your final answer is delivered automatically.'
        : 'Send the main agent a finding that changes the job, a recommendation or a question while you keep working, never progress. The user reads it on Slack too. Guidance that opens with [Slack] comes from the user, in the Slack thread of this job: follow it, an order to stop included, and answer it with this tool, in his language, in one to three sentences. A message with a question ("?") gives the main agent a turn to answer. Your final answer is delivered automatically.',
      parameters: childToolSchemas.parent, execute: async (_id: string, args: { message: string }) => {
        const message = args.message.trim();
        if (!message) throw new Error('Message is empty.');
        const text = `[${id}] ${connected ? 'Connected agent message: ' : STILL_RUNNING}${message}`;
        if (!await this.toParent(parentId, text, !connected && !ASKS.test(message))) throw new Error('Your parent is no longer running.');
        this.said(id, 'note', message);
        return result(parentId ? `Message sent to parent ${parentId}.` : 'Message sent to the main agent.');
      },
    };
  }
  /** What was said in a job of the main agent, once it was delivered. */
  said(id: string, talk: JobTalk, text: string) {
    const run = this.threaded(id);
    if (!run) return;
    try { this.options.said?.(run, talk, text); } catch (error) { this.warn(`Could not show what was said in ${id}: ${String(error)}`); }
  }
  /** A mid-run message to a child's parent: false if that parent is no longer running. `quiet`: news for the main agent, which reads it with its next turn instead of starting one. */
  private async toParent(parentId: string | undefined, text: string, quiet = false) {
    if (!parentId) { await this.report(text, quiet ? { quiet } : undefined); return true; }
    const parent = this.running.get(parentId);
    if (!parent || !['running', 'waiting', 'paused'].includes(parent.info.state)) return false;
    if (parent.info.state === 'running') await parent.session.steer(text);
    else { parent.pendingReports.push(text); parent.wake?.(); }
    this.changed();
    return true;
  }
  private async shutdown(session: AgentSession) {
    try { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); }
    catch (error) { this.warn(`Subagent cleanup failed: ${String(error)}`); }
  }
  private dispose(session: AgentSession) {
    try { session.dispose(); } catch (error) { this.warn(`Subagent cleanup failed: ${String(error)}`); }
  }
  private directChildren(id: string) { return [...this.running.values()].filter(c => c.info.parentId === id); }
  private async execute(live: LiveRun, prompt: string) {
    const { session, info } = live;
    let parking: QuotaHit | undefined;
    try {
      if (info.connected) await this.report(`[${info.id}] User started a connected conversation in ${info.cwd}. That agent is handling this request with the user directly; don't do it yourself. Initial message: ${info.task}\n\nUse tell with this agent ID only if you know something it needs. It stays open between replies and sends a final handoff on completion or disconnect.`);

      const state: RunState = info.state;
      if (this.closing || info.handoff || state === 'stopping') throw new Error('Stopped before its first request.');
      live.firstActivity = false;
      this.timed('prompt', info.id, undefined, prompt.length);
      await session.prompt(prompt);
      while (info.state !== 'stopping') {
        if (live.interruption) {
          const guidance = live.interruption.filter(g => g.state === 'queued');


          await live.requeueing;
          const texts = new Set(guidance.map(g => g.text));
          await this.requeue(live, session.clearQueue().steering.filter(text => !texts.has(text)));
          live.interruption = undefined;
          if (!guidance.length) {

            if (transition(info, 'paused')) {
              this.save(info);

              const note = `[${info.id}] Interrupted by the user; it waits for their next message, so no report until then.`, batch = live.batch;
              live.batch = undefined;
              if (!info.connected) await (batch ? this.deliver(info, batch, note) : this.toParent(info.parentId, note))
                .catch(error => this.warn(`Could not tell the parent about the interrupt: ${String(error)}`));
            }
            continue;
          }
          if (!transition(info, 'running')) continue;
          for (const g of guidance) g.state = 'delivered';
          this.save(info);
          await session.prompt(`Interrupted by the user:\n\n${guidance.map(g => g.text).join('\n\n')}`);
          continue;
        }
        const paused = info.state === 'paused';
        if (paused && !live.pendingGuidance.length) {
          await new Promise<void>(resolve => { live.wake = resolve; }); live.wake = undefined;
          continue;
        }
        const last = session.messages.findLast(m => m.role === 'assistant');

        if (!paused && last?.role === 'assistant' && (last.stopReason === 'error' || last.stopReason === 'aborted') && !live.pendingReports.length && !this.directChildren(info.id).length) break;
        if (live.pendingGuidance.length) {
          transition(info, 'running'); this.save(info);
          await session.prompt(live.pendingGuidance.shift()!);
          continue;
        }
        if (live.pendingReports.length) {
          transition(info, 'running'); this.save(info);
          await session.prompt(live.pendingReports.splice(0).join('\n\n'));
          continue;
        }
        const children = this.directChildren(info.id).flatMap(child => child.completion ? [child.completion] : []);
        if (!children.length && !info.connected) break;
        const wake = new Promise<void>(resolve => { live.wake = resolve; });
        transition(info, 'waiting'); this.save(info);
        await Promise.race([...children, wake]); live.wake = undefined;
      }
      const last = session.messages.findLast(m => m.role === 'assistant');

      parking = this.quotaHit(info, last?.role === 'assistant' && last.stopReason === 'error' ? last.errorMessage : undefined);
      if (!parking) {
        transition(info, info.state === 'stopping' || last?.role === 'assistant' && last.stopReason === 'aborted' ? 'stopped'
          : last?.role === 'assistant' && last.stopReason === 'error' ? 'failed' : 'completed');
        const text = session.getLastAssistantText();
        info.report = info.state === 'stopped' && live.stoppedBy ? stoppedReport(live.stoppedBy, text)
          : last?.role === 'assistant' && (last.stopReason === 'error' || last.stopReason === 'aborted') ? `Task ${last.stopReason}: ${last.errorMessage ?? 'No details'}` : text || NO_REPORT;
      }
    } catch (error) {
      parking = this.quotaHit(info, String(error));
      if (!parking) {
        transition(info, info.state === 'stopping' ? 'stopped' : 'failed');
        info.report = info.state === 'stopped' && live.stoppedBy ? stoppedReport(live.stoppedBy, session.getLastAssistantText()) : `${info.state}: ${String(error)}`;
      }
    } finally {
      const children = this.directChildren(info.id);
      await Promise.allSettled(children.map(child => this.stop(child.info.id, 'parent')));
      await Promise.allSettled(children.flatMap(child => child.completion ? [child.completion] : []));
      info.ended = Date.now();
      this.timed('finished', info.id);
      for (const g of info.guidance) if (g.state === 'queued') g.state = 'undelivered';
      await this.shutdown(session);

      this.dispose(session); this.running.delete(info.id);
    }
    if (parking) { await this.park(live, parking); return; }
    delete info.parks;
    if (info.cutOff) {

      if (info.state === 'stopped' && transition(info, 'interrupted')) { info.report = CUT_OFF; this.save(info); return; }
      delete info.cutOff;
    }

    if (!this.closing) for (const run of this.history.descendants(info.id)) if (run.cutOff) { delete run.cutOff; this.save(run); }
    if (info.connected) {
      info.handoff ??= { reason: 'failed' };
      transition(info, info.handoff.reason === 'complete' ? 'completed' : 'interrupted');
      this.save(info);
      await this.deliverHandoff(info);
      return;
    }

    if (!info.parentId) recordSubagentSignal(this.profileDirectory, info);
    if (this.deleting.has(info.id)) info.report = 'Deleted by the user while it was working. The user dropped this task on purpose: do not redo it or delegate it again unless they ask.';

    try { this.save(info); } catch (error) { this.warn(`Could not save run metadata: ${String(error)}`); }
    this.recordRun(info);
    try { this.options.onRunEnd?.(info); } catch (error) { this.warn(`Run-end hook failed for ${info.id}: ${String(error)}`); }

    if (info.patrol && info.state === 'completed') return;
    const unfinished = this.awaitsOwnShell(info) && !live.batch;
    this.said(info.id, unfinished ? 'note' : 'report', info.report ?? '');


    const text = this.settings.routerMode && !info.parentId ? routerReport(info)
      : `[${info.id}] ${unfinished ? STILL_RUNNING : ''}${info.report}${await this.appendixOf(info)}${this.deleting.has(info.id) ? '' : `\n\n${fullChat(info.id)}`}`;
    await this.deliver(info, live.batch, text, unfinished);
  }
  /** It ended its turn only to wait for a command of its own, whose end resumes it: what it said is news, and the report comes later. */
  private awaitsOwnShell(info: RunInfo) {
    return info.state === 'completed' && !ASKS.test(info.report ?? '') && !!this.options.shells && workingShells(this.options.shells).some(job => job.agent === info.id && job.notify === 'end');
  }
  /** A code worker's branch state after its report (a blank line, then the lines); empty for any other run. A failure is one line: the report goes out either way. */
  private async appendixOf(info: RunInfo) {
    if (!info.kind || !WRITER_KINDS.includes(info.kind as WorkerKind) || this.deleting.has(info.id)) return '';
    try { const text = await (this.options.appendix ?? reportAppendix)(await workCheckout(info)); return text ? `\n\n${text}` : ''; }
    catch (error) { return `\n\n[git] appendix unavailable: ${oneLine(error instanceof Error ? error.message : String(error))}`; }
  }
  /** An end of a run that says its account is out of quota, when the run may wait for it: not a connected conversation, a child of an agent (its parent waits on it), a run being stopped or deleted, or one that parked too often in a row. */
  private quotaHit(info: RunInfo, message: string | undefined): QuotaHit | undefined {
    if (!message || this.closing || info.connected || info.parentId || info.state === 'stopping' || this.deleting.has(info.id) || (info.parks ?? 0) >= PARK_MAX) return undefined;
    const hit = quotaError(message, this.now());
    return hit && { ...hit, message: oneLine(message) };
  }
  /** When the cached quota says the run's model account is back; undefined when it is free or unknown. */
  private resetOf(info: RunInfo) {
    const slash = info.model.indexOf('/');
    return slash > 0 ? this.options.quotaBlock?.(info.model.slice(0, slash), info.model.slice(slash + 1)) : undefined;
  }
  // external: pi-multi-account serves a second subscription through a loopback proxy and stores a stand-in key for it, so Pi lists that account as an API key.
  private quotaRoutes(run: Pick<RunInfo, 'model' | 'thinking'>) {
    const slash = run.model.indexOf('/'), id = run.model.slice(slash + 1);
    return slash <= 0 ? [] : quotaAlternates(this.options.quotaState?.(), run.model.slice(0, slash), id, this.now()).flatMap(provider => {
      const model = this.registry.find(provider, id), route = `${provider}/${id}`;
      return model?.provider === provider && model.id === id && planModel(route) && (this.registry.isUsingOAuth(model) || model.baseUrl.startsWith('http://127.0.0.1:'))
        && this.registry.hasConfiguredAuth(model) && (getSupportedThinkingLevels(model) as readonly string[]).includes(run.thinking) ? [route] : [];
    });
  }
  /** Where a run whose account is out of quota can go on now: the same model on another account of its family, then its kind's routes on any other account,
   * in spending order. One with pictures in its conversation, or a conversation that cannot be read, only moves to a model that sees them. */
  private quotaMoves(run: Pick<RunInfo, 'model' | 'thinking' | 'kind' | 'sessionFile'>): RouteOverride[] {
    const same = this.quotaRoutes(run).map(model => ({ model })), kind = WORKER_KINDS.find(name => name === run.kind);
    if (!kind || !this.options.kindRoutes) return same;
    const now = this.now(), state = this.options.quotaState?.(), load = this.accountLoad(), spent = run.model.slice(0, run.model.indexOf('/'));
    const ordered = quotaOrder(this.options.kindRoutes(kind), state, readQuotaHistory(this.profileDirectory), now, provider => load.get(provider) ?? 0)
      .filter(({ choice }) => choice.provider !== spent);
    const pictures = ordered.length > 0 && mayHavePictures(run.sessionFile);
    return [...same, ...ordered.flatMap(({ choice }) => {
      const real = realChoice(this.registry, choice), model = this.registry.find(real.provider, real.model);
      if (!model || !this.registry.hasConfiguredAuth(model) || routeBlock(state, real.provider, real.model, now) !== undefined || pictures && !model.input.includes('image')) return [];
      const route = `${real.provider}/${real.model}`;
      if (same.some(move => move.model === route)) return [];
      try { return [{ model: route, thinking: underCeiling(this.options.ceiling?.(), model, real.thinking).thinking }]; } catch { return []; }
    })];
  }
  /** A parked worker resumes in its own worktree, so Git refuses to remove it, even with --force, until the worker is back or ends. True when this call took the lock: one someone else holds stays theirs. */
  // external: Windows refuses to remove a folder that is some process's working directory, so git runs from its parent.
  private async lockCheckout(run: RunInfo) {
    if (!linkedWorktree(run.cwd)) return false;
    const { code } = await runGit(dirname(run.cwd), [`--git-dir=${join(run.cwd, '.git')}`, 'worktree', 'lock', '--reason', `worker ${run.id} waits for quota`, run.cwd]).catch(() => ({ code: 1 }));
    if (code !== 0) this.warn(`Git did not lock the worktree of parked ${run.id} (already locked, or git failed): ${run.cwd}`);
    return code === 0;
  }
  private unlockCheckout(run: RunInfo) {
    const failed = () => this.warn(`Could not unlock the worktree of ${run.id}: git worktree unlock ${run.cwd}`);
    void runGit(dirname(run.cwd), [`--git-dir=${join(run.cwd, '.git')}`, 'worktree', 'unlock', run.cwd]).then(({ code }) => { if (code !== 0) failed(); }, failed);
  }
  private savePark(run: RunInfo) {
    const parked = run.parked!;
    const at = `${untilText(parked.until, this.now())} (Brasília)`;
    run.report = parked.queued ? `Queued: ${parked.provider} is out of quota. It starts by itself at ${at}.`
      : `Waiting for the quota of ${parked.provider} (${parked.reason}). It resumes by itself at ${at}, with its conversation.`;
    try { this.save(run); } catch (error) { this.warn(`Could not save run metadata: ${String(error)}`); }
  }
  /** Resume on another account if one has quota; otherwise hold the original route until its reset. */
  private async park(live: LiveRun, hit: QuotaHit) {
    const { info } = live, now = this.now(), attempts = (info.parks ?? 0) + 1, provider = info.model.slice(0, Math.max(0, info.model.indexOf('/')));
    const until = parkUntil(now, attempts - 1, this.resetOf(info), hit.retryAt);
    const moves = this.quotaMoves(info);
    info.parks = attempts;
    info.parked = { until, reason: hit.message, provider, attempts };
    transition(info, 'interrupted');
    this.savePark(info);
    let mayPark = true;
    if (moves.length) this.cancelPark(info.id);
    const generation = this.parkGeneration.get(info.id)!;
    for (const move of moves) {
      const message = 'Your previous model account ran out of quota. Continue your task from where you stopped; do not start over.';
      try { await this.track(this.resume(info.id, message, undefined, move, generation, false, live.batch)); return; }
      catch (error) {
        mayPark = this.parkGeneration.get(info.id) === generation && !this.closing && !this.uncertainRuns.has(info.id);
        if (!mayPark) break;
        this.warn(`Could not move ${info.id} to ${move.model} after it ran out of quota: ${String(error)}`);
      }
    }

    const batch = live.batch;
    live.batch = undefined;
    if (batch) {
      const first = batch.ids[0];
      batch.ids = batch.ids.filter(id => id !== info.id); batch.reports.delete(info.id);
      if (first !== batch.ids[0] && !info.parentId) this.options.hold?.(first, []);
      void this.deliver(info, batch, undefined).catch(error => this.warn(`Could not release the grouped reports of ${info.id}'s spawn: ${String(error)}`));
    }
    if (!mayPark) return;
    const parked = info.parked;
    if (await this.lockCheckout(info)) {
      if (this.history.records.get(info.id)?.parked !== parked) return this.unlockCheckout(info);
      parked.locked = true;
      this.savePark(info);
    }
    this.arm(info.id);
    this.noteParked(info);
    this.options.onPark?.([info.id]);
    this.changed();
  }
  /** A task of a spawn whose account is out of quota: recorded now (so tell, zoom and the panel know it), started by arm()'s timer. */
  private queue(task: SpawnTask, selected: ModelChoice, cwd: string, depth: number, until: number, id = randomUUID().slice(0, 8)): QueuedTask {
    const directory = taskDirectory(cwd, task.cwd), project = this.specialistOf(task, cwd), now = this.now();
    const info: RunInfo = { id, task: task.task, cwd: directory, model: `${selected.provider}/${selected.model}`, thinking: selected.thinking, parentSession: this.options.parentSession ?? '', depth,
      started: now, ended: now, state: 'interrupted', guidance: [], ...(task.kind ? { kind: task.kind, project } : {}),
      parked: { until, reason: 'its account is out of quota', provider: selected.provider, attempts: 0, queued: true },
      report: `Queued: ${selected.provider} is out of quota. It starts by itself at ${untilText(until, now)} (Brasília).` };
    this.save(info);
    return { id, model: info.model, until };
  }
  /** Starts the timer that tries a parked run again at its time. */
  private arm(id: string) {
    const run = this.history.records.get(id);
    if (!run?.parked || this.closing) return;
    this.cancelPark(id);
    const generation = this.parkGeneration.get(id)!;
    this.parkTimers.set(id, this.later(() => {
      if (this.parkGeneration.get(id) !== generation) return;
      this.parkTimers.delete(id); void this.unpark(id, generation);
    }, Math.max(0, run.parked.until - this.now())));
  }
  private cancelPark(id: string) {
    this.parkGeneration.set(id, (this.parkGeneration.get(id) ?? 0) + 1);
    const timer = this.parkTimers.get(id);
    if (timer !== undefined) this.cancel(timer);
    this.parkTimers.delete(id);
  }
  /** Re-arms the parked runs a closed Pi left in the history; call once the profile is open. */
  resumeParked() { for (const run of this.history.records.values()) if (run.parked && !run.explicitRecovery && !this.uncertainRuns.has(run.id) && !this.parkTimers.has(run.id)) this.arm(run.id); }
  parkOpening(id: string) {
    return !!this.history.records.get(id)?.parked && (this.resuming.has(id) || this.retargeting.has(id) || this.parkResumes.has(id));
  }
  requiresExplicitRecovery(id: string) {
    const run = this.history.records.get(id);
    return !!run?.explicitRecovery && run.state === 'interrupted' && !this.parkTimers.has(id) && !this.running.has(id) && !this.parkOpening(id);
  }
  async reportExplicitRecovery() {
    const ids = [...this.history.records.values()].filter(run => this.requiresExplicitRecovery(run.id)).map(run => run.id);
    if (ids.length) await this.report(`Retargeted workers require inspection and explicit continuation after restart; no automatic retry is armed: ${ids.join(', ')}.`);
  }
  /** The time has come: still out of quota by the cache, wait on; else start a queued task, or resume a parked run with its conversation. */
  private async unpark(id: string, generation: number) {
    const run = this.history.records.get(id);
    if (this.parkGeneration.get(id) !== generation || !run?.parked || this.closing || this.uncertainRuns.has(id) || this.running.has(id) || this.resuming.has(id)) return;
    const block = this.resetOf(run);
    if (block !== undefined && block > this.now()) {
      run.parked.until = block + PARK_MARGIN_MS;
      this.savePark(run); this.arm(id); this.changed(); return;
    }
    try {

      if (run.parked.queued || !this.transcribed(run)) {
        const task: SpawnTask = { task: run.task, model: run.model, thinking: run.thinking as ModelChoice['thinking'], ...run.kind && (WORKER_KINDS as readonly string[]).includes(run.kind) ? { kind: run.kind as WorkerKind, project: run.project } : {} };
        await this.track(this.launch([task], run.cwd, undefined, undefined, false, undefined, id));
      } else {
        const work = this.resume(id, QUOTA_BACK, undefined, undefined, generation);
        this.parkResumes.set(id, work); this.changed();
        try { await this.track(work); } finally { if (this.parkResumes.get(id) === work) { this.parkResumes.delete(id); this.changed(); } }
      }
    } catch (error) { await this.retryPark(id, error, generation); }
  }
  private transcribed(run: RunInfo) {
    try { return !!run.sessionFile && existsSync(run.sessionFile) && SessionManager.open(run.sessionFile).getEntries().some(e => e.type === 'message'); } catch { return false; }
  }
  /** A parked run could not be started or resumed: try later with a growing wait, and after PARK_MAX tries report it as failed. */
  private async retryPark(id: string, error: unknown, generation: number) {
    const run = this.history.records.get(id), why = error instanceof Error ? error.message : String(error);
    if (this.parkGeneration.get(id) !== generation || !run || this.running.has(id) || this.resuming.has(id) || this.closing) return;
    if (run.parked) {
      const attempts = run.parked.attempts + 1;
      if (attempts < PARK_MAX) {
        run.parked = { ...run.parked, attempts, until: parkUntil(this.now(), attempts), reason: oneLine(why) };
        this.savePark(run); this.arm(id); this.changed();
        return;
      }
      if (run.parked.queued) this.said(id, 'order', orderOf(run.task));
      if (run.parked.locked) this.unlockCheckout(run);
      delete run.parked;
      transition(run, 'failed'); run.ended = this.now(); run.report = `Task error: ${NOT_BACK}: ${why}`;
    } else if (run.state !== 'failed') return;

    try { this.save(run); } catch (saveError) { this.warn(`Could not save run metadata: ${String(saveError)}`); }
    this.said(id, 'report', run.report ?? why);
    await this.deliver(run, undefined, `[${id}] ${run.report ?? why}`);
    this.changed();
  }
  /** Parked workers of one account are told to the manager together: one message for the outage, not one per worker. */
  private noteParked(info: RunInfo) {
    const parked = info.parked;
    if (!parked) return;
    const note = this.parkNotes.get(parked.provider) ?? { ids: [], until: 0 };
    note.ids.push(info.id); note.until = Math.max(note.until, parked.until);
    this.parkNotes.set(parked.provider, note);
    if (this.parkNoteTimer !== undefined) this.cancel(this.parkNoteTimer);
    this.parkNoteTimer = this.later(() => { void this.flushParkNotes(); }, PARK_NOTE_MS);
  }
  private async flushParkNotes() {
    this.parkNoteTimer = undefined;

    const notes = [...this.parkNotes].map(([provider, note]) => [provider, { ...note, ids: note.ids.filter(id => this.history.records.get(id)?.parked) }] as const).filter(([, note]) => note.ids.length), now = this.now();
    this.parkNotes.clear();
    if (!notes.length || this.closing) return;
    const lines = notes.map(([provider, { ids, until }]) => `${ids.length > 1 ? `Workers ${ids.join(', ')} are` : `Worker ${ids[0]} is`} paused because ${provider} is out of quota until about ${untilText(until, now)} (Brasília).`);
    await this.report(`[quota] ${lines.join(' ')} This is not a failure: they resume by themselves with their conversation and report when they finish. Do not redo, respawn or stop them.`)
      .catch(error => this.warn(`Could not tell the main agent about the parked workers: ${String(error)}`));
  }
  /** Sends a run's report to its parent; in a grouped spawn, only once every child of the spawn has one. */
  private async deliver(info: RunInfo, batch: LiveRun['batch'], text: string | undefined, quiet = false) {
    let count: number | undefined;
    if (batch) {
      if (text !== undefined) batch.reports.set(info.id, text);
      const texts = batch.ids.flatMap(id => batch.reports.get(id) ?? []);
      if (!batch.ids.length) return;
      if (texts.length < batch.ids.length) { if (!info.parentId) this.options.hold?.(batch.ids[0], texts); return; }
      text = texts.join('\n\n'); count = texts.length;
    }
    if (text === undefined) return;
    if (info.parentId) {
      const parent = this.running.get(info.parentId);
      if (parent && parent.info.state !== 'stopping') { parent.pendingReports.push(text); parent.wake?.(); this.changed(); }
      return;
    }
    if (this.closing) this.memory.append('work', text);
    else try { await this.report(text, { count, runIds: batch?.ids ?? [info.id], ...quiet ? { quiet } : {} }); this.timed('delivered', info.id); }
    catch (error) {
      this.memory.append('work', text);
      this.warn(`Subagent report saved but could not wake the parent: ${String(error)}`);
    }
    if (batch && batch.ids.length > 1) this.options.hold?.(batch.ids[0], []);
  }
  /** `caller` is the agent sending a manager message: undefined for the main agent, else the parent subagent's ID. */
  async tell(id: string, message: string, source: 'manager' | 'user' = 'manager', caller?: string, notice = false, route?: RouteOverride) {
    if (this.deleting.has(id)) throw new Error(`${id} is being deleted by the user.`);
    if (this.uncertainRuns.has(id)) throw new Error(`${id} is blocked because storage recovery is uncertain; inspect the saved worker before resuming.`);
    if (this.settings.routerMode && source === 'manager' && !notice) checkHandoffSummary(message, HANDOFF_MAX_BYTES, 'Guidance');
    if (this.externalRun(id)) {
      if (source !== 'user') throw new Error(`${id} belongs to pi-subagents; only the user can steer it from this panel.`);
      await this.steerExternal(id, message);
      return 'Message sent to pi-subagents.';
    }
    const live = this.running.get(id);
    const run = live?.info ?? this.history.records.get(id);
    const human = !this.options.unattendedWake?.() && !caller && !notice && (source === 'user' || source === 'manager' && this.options.operatorTurn?.() === true);
    if (run && !human && (run.unattendedWake || this.options.unattendedWake?.()) && route?.model !== undefined && !planModel(route.model) && !this.options.orderGrant?.({ action: 'paid', targets: ['subagent'] })) throw new Error('Unattended wake: a model outside the plan needs an operator grant.');
    if (route && (live || source !== 'manager' || !this.history.records.has(id))) throw new Error(`${id} is active or unavailable; routing can only change on a settled worker.`);
    if (!live && source === 'manager' && run) return this.track(this.resume(id, message, caller, route, undefined, human, undefined, notice));
    if (live && !['running', 'waiting', 'paused'].includes(live.info.state)) throw new Error(`${id} is finishing. Its report will arrive on its own${live.info.connected || source === 'user' ? '' : '; tell it again after that to resume it'}.`);
    if (!live) throw new Error(`No running subagent ${id}.`);
    const text = live.info.connected && source === 'manager' ? `[Main agent guidance]\n${message.trim()}` : message.trim(); if (!message.trim()) throw new Error('Message is empty.');
    if (source === 'user') this.memory.append('user', `Direct guidance to subagent [${id}]: ${text}`);
    const guidance: RunInfo['guidance'][number] = { text, date: Date.now(), state: 'queued', from: source };
    if (human) live.info.unattendedWake = false;
    live.info.guidance.push(guidance); this.save(live.info);
    try {
      await live.requeueing;
      if (live.info.state === 'running' && !live.interruption) await live.session.steer(text);
      else { live.pendingGuidance.push(text); live.wake?.(); }
    }
    catch (error) { guidance.state = 'undelivered'; this.save(live.info); throw error; }
    if (guidance.state === 'undelivered') throw new Error(`${id} finished before it read the message. Tell it again to resume it.`);
    return 'Message queued for the next tool boundary.';
  }
  /**
   * Puts the end (or an alert) of a shell that agent `id` started into that agent's own session: steered in between tool calls while it
   * runs, queued for its next turn while it waits or is paused, and resumed with it, as tell does, once it has finished. False when the
   * agent cannot take it (stopped by the user, cut off, deleted, connected, profile closing): the caller then tells the main agent.
   */
  async shellNotice(id: string, text: string, afterCompletion = false): Promise<boolean> {
    if (this.closing || this.deleting.has(id)) return false;
    try {
      const live = this.running.get(id);

      if (live && !['running', 'waiting', 'paused'].includes(live.info.state)) {
        if (afterCompletion || !live.completion) return false;
        await live.completion;
        return this.shellNotice(id, text, true);
      }
      const record = live?.info ?? this.history.records.get(id);
      if (!record || record.connected || !live && !['completed', 'failed'].includes(record.state)) return false;
      await this.tell(id, text, 'manager', record.parentId, true);
      return true;
    } catch (error) { this.warn(`Could not put a shell notice into ${id}: ${String(error)}`); return false; }
  }
  /**
   * The user's Ctrl+C, never destructive: aborts the current step. With guidance queued, the run continues at once with it;
   * with none, it pauses until the next message (from the user or a tell). Only stop() ends a run.
   */
  async interrupt(id: string): Promise<'continued' | 'paused'> {
    if (this.externalRun(id)) { await this.interruptExternal(id); return 'paused'; }
    const live = this.running.get(id);
    if (live?.info.state === 'paused') return 'paused';
    if (!live || !['running', 'waiting'].includes(live.info.state)) throw new Error(`No running subagent ${id}.`);
    const guidance = live.info.guidance.filter(g => g.state === 'queued');


    const texts = new Set(guidance.map(g => g.text));
    live.pendingGuidance = live.pendingGuidance.filter(text => !texts.has(text));
    live.interruption = guidance;
    live.wake?.();
    await live.session.abort();
    return guidance.length ? 'continued' : 'paused';
  }
  /** Takes the user's newest undelivered message back off the queue, to edit it; undefined when there is none left to take. */
  withdraw(id: string) {
    const live = this.running.get(id);
    const text = live?.info.guidance.findLast(g => g.state === 'queued' && g.from === 'user')?.text;
    if (!live || text === undefined || live.requeueing || live.interruption) return undefined;

    const guidance = live.info.guidance.findLast(g => g.state === 'queued' && g.text === text)!;
    const pending = live.pendingGuidance.lastIndexOf(guidance.text);
    if (pending >= 0) live.pendingGuidance.splice(pending, 1);
    else {
      const steering = live.session.getSteeringMessages();
      const at = steering.lastIndexOf(guidance.text);
      if (at < 0) return undefined;
      // external: Pi cannot drop a single queued message.
      void this.requeue(live, live.session.clearQueue().steering.filter((_, i) => i !== at));
    }
    live.info.guidance.splice(live.info.guidance.indexOf(guidance), 1); this.save(live.info);
    return guidance.text;
  }
  private requeue(live: LiveRun, texts: string[]) {
    const work: Promise<void> = (async () => {
      try { for (const text of texts) await live.session.steer(text); }
      catch (error) { this.warn(`Could not requeue a message for ${live.info.id}: ${String(error)}`); }
    })().finally(() => { if (live.requeueing === work) live.requeueing = undefined; });
    live.requeueing = work;
    return work;
  }
  private resumeModel(id: string, run: RunInfo, route?: RouteOverride) {
    const selected = route?.model ?? run.model, slash = selected.indexOf('/'), provider = selected.slice(0, slash);
    const wanted = realChoice(this.registry, { provider, model: selected.slice(slash + 1) }).model;
    const model = slash > 0 ? this.registry.find(provider, wanted) : undefined;
    if (!model || route && (!this.registry.hasConfiguredAuth(model) || model.provider !== provider || model.id !== wanted)) throw new Error(`${id}'s model ${selected} is not available, so it cannot be resumed.`);
    const level = route?.thinking ?? run.thinking;
    if (route && !(getSupportedThinkingLevels(model) as readonly string[]).includes(level)) throw new Error(`Thinking level ${level} is not available for ${selected}.`);
    return { provider, model, thinking: underCeiling(this.options.ceiling?.(), model, level as ModelChoice['thinking']).thinking };
  }
  private retargetUnchanged(id: string, run: RunInfo, snapshot: { state: RunInfo['state']; parked: RunInfo['parked']; generation: number | undefined; provider: string; model: string; thinking: ModelChoice['thinking'] }) {
    const model = this.registry.find(snapshot.provider, snapshot.model);
    return !this.deleting.has(id) && this.history.records.get(id) === run && run.state === snapshot.state && run.parked === snapshot.parked && this.parkGeneration.get(id) === snapshot.generation
      && !!model && model.provider === snapshot.provider && model.id === snapshot.model && this.registry.hasConfiguredAuth(model) && (getSupportedThinkingLevels(model) as readonly string[]).includes(snapshot.thinking);
  }
  private async preemptParkResume(id: string, run: RunInfo, automatic: Promise<string>, message: string, caller: string | undefined, route: RouteOverride) {
    this.retargeting.add(id); this.launching++; this.cancelPark(id);
    try {

      try { await automatic; } catch (error) {
        if (!(error instanceof Error && error.message.includes('worker or route changed while opening'))) this.warn(`Superseded quota resume failed: ${String(error)}`);
      }
      this.launching--; this.retargeting.delete(id);
      return await this.resume(id, message, caller, route);
    } catch (error) {
      if (this.retargeting.delete(id)) this.launching--;
      if (this.history.records.get(id) === run && run.parked && !this.parkTimers.has(id) && !this.running.has(id) && !this.deleting.has(id) && !this.closing && !this.uncertainRuns.has(id)) this.arm(id);
      throw error;
    }
  }
  private saveResume(info: RunInfo, run: RunInfo, session: AgentSession): void | Promise<never> {
    try { this.save(info); } catch (error) { return this.recoverResumeSave(info, run, session, error); }
  }
  private async recoverResumeSave(info: RunInfo, run: RunInfo, session: AgentSession, error: unknown): Promise<never> {
    const id = run.id;

    const stored = this.history.matchesStored(info);
    if (stored !== false) {
      this.cancelPark(id);
      const { parked: _parked, cutOff: _cutOff, ...previous } = run;
      const safe: RunInfo = { ...previous, state: 'stopped', ended: Date.now(), report: 'Retarget was not started: storage durability was not confirmed. Inspect and resume explicitly.' };
      try { this.history.save(safe); } catch (recoveryError) {
        this.uncertainRuns.add(id);
        if (this.history.matchesStored(safe)) this.history.records.set(id, safe);
        else this.history.records.set(id, info);
        await this.shutdown(session); this.dispose(session);
        throw new Error(`Retarget was not started; storage durability and recovery are uncertain. Inspect the saved worker before explicitly resuming it. ${String(recoveryError)}`);
      }
      await this.shutdown(session); this.dispose(session);
      throw new Error(`Retarget was not started: ${stored === undefined ? 'the saved state could not be read and' : ''} storage durability was not confirmed. Automatic wake was disabled; inspect and resume explicitly. ${String(error)}`);
    }
    this.history.records.set(id, run); await this.shutdown(session); this.dispose(session); throw error;
  }
  private assertResumeOwner(run: RunInfo, caller: string | undefined) {
    if (run.parentId === caller) return;
    if (!run.parentId) throw new Error(`Only the main agent can resume ${run.id}.`);
    const parent = this.running.get(run.parentId);
    throw new Error(parent && ['running', 'waiting', 'paused'].includes(parent.info.state) ? `Only ${run.id}'s parent ${run.parentId} can resume it. Ask ${run.parentId} with tell.`
      : `Only ${run.id}'s parent ${run.parentId} can resume it, and that parent is no longer running. Resume ${run.parentId} instead, or spawn a new subagent.`);
  }
  private resumeTranscript(run: RunInfo) {
    let manager: SessionManager | undefined;
    try { if (run.sessionFile && existsSync(run.sessionFile)) manager = SessionManager.open(run.sessionFile); } catch { manager = undefined; }
    if (!manager?.getEntries().some(e => e.type === 'message')) throw new Error(`The saved transcript of ${run.id} is missing or unreadable, so it cannot be resumed. Spawn a fresh subagent and give it the context it needs.`);
    if (!existsSync(run.cwd) || !statSync(run.cwd).isDirectory()) throw new Error(`${run.id}'s directory ${run.cwd} no longer exists, so it cannot be resumed. Spawn a fresh subagent instead.`);
    return manager;
  }
  private prepareResume(id: string, message: string, caller: string | undefined, route?: RouteOverride) {
    if (this.uncertainRuns.has(id)) throw new Error(`${id} is blocked because storage recovery is uncertain; inspect the saved worker before resuming.`);
    const run = this.history.records.get(id);
    if (!run) throw new Error(`${id} belongs to pi-subagents and cannot be resumed by OptChat's runtime. Resume it with the subagent tool.`);
    const text = message.trim();
    if (!text) throw new Error('Message is empty.');
    if (run.connected) throw new Error(`${id} was a connected conversation with the user. It has ended and its handoff was delivered, so it cannot be resumed. Spawn a new subagent instead.`);
    const automatic = route && !this.retargeting.has(id) ? this.parkResumes.get(id) : undefined;
    if (!['completed', 'failed', 'stopped', 'interrupted'].includes(run.state) || this.retargeting.has(id) || this.resuming.has(id) && !automatic) throw new Error(`${id} is still finishing. Its report will arrive on its own.`);
    this.assertResumeOwner(run, caller);
    if (this.closing) throw new Error('Profile is closing.');
    if (run.parked?.queued) throw new Error(`${id} is queued until ${untilText(run.parked.until, this.now())} (Brasília) because ${run.parked.provider} is out of quota; it has not started, so there is nothing to resume. It starts by itself.`);

    if (run.kind && (WRITER_KINDS as readonly string[]).includes(run.kind)) this.checkWriters([{ task: run.task, kind: run.kind as WorkerKind, cwd: run.cwd }], run.cwd, id);
    if (this.full(automatic ? 0 : 1)) throw new Error(`Profile limit: at most ${this.settings.maxAgents} active agents, including parents and descendants. ${id} can be resumed when one finishes.`);
    const manager = this.resumeTranscript(run);
    const { provider, model, thinking } = this.resumeModel(id, run, route);
    return { run, text, automatic, manager, provider, model, thinking };
  }
  private resumeOpenValid(id: string, run: RunInfo, session: AgentSession, snapshot: Parameters<Children['retargetUnchanged']>[2], route?: RouteOverride, automaticGeneration?: number) {
    const parent = run.parentId ? this.running.get(run.parentId) : undefined;
    return !this.closing && (automaticGeneration === undefined || this.parkGeneration.get(id) === automaticGeneration)
      && (!route || this.retargetUnchanged(id, run, snapshot) && session.model?.provider === snapshot.provider && session.model?.id === snapshot.model && session.thinkingLevel === snapshot.thinking)
      && (!run.parentId || !!parent && ['running', 'waiting', 'paused'].includes(parent.info.state))
      && (automaticGeneration === undefined || !route?.model || this.quotaMoves(run).some(move => move.model === route.model));
  }
  private resumedRoute(run: RunInfo, provider: string, route?: RouteOverride, automaticGeneration?: number): Partial<RunInfo> {
    if (!route) return {};
    return automaticGeneration === undefined ? { explicitRecovery: true }
      : { report: `Moved to ${provider} after ${run.parked!.provider} ran out of quota` };
  }
  private restoreParkAfterManualOpen(id: string, run: RunInfo, reserved: boolean, automaticGeneration?: number) {
    if (automaticGeneration === undefined && reserved && this.history.records.get(id) === run && run.parked && !this.parkTimers.has(id)
      && !this.closing && !this.uncertainRuns.has(id) && !this.deleting.has(id)) this.arm(id);
  }
  /** Reopens a finished child from its saved transcript, same ID, parent and model, and gives it a new message. `sameOrder`: the message (its shell's end, quota back, a restart) carries no new instruction, so the run keeps the authority it was started with whatever the main agent is doing. */
  private async resume(id: string, message: string, caller: string | undefined, route?: RouteOverride, automaticGeneration?: number, human = false, batch?: LiveRun['batch'], sameOrder = automaticGeneration !== undefined): Promise<string> {
    const { run, text, automatic, manager, provider, model, thinking } = this.prepareResume(id, message, caller, route);
    if (automatic) return this.preemptParkResume(id, run, automatic, message, caller, route!);
    const snapshot = { generation: this.parkGeneration.get(id), state: run.state, parked: run.parked, provider, model: model.id, thinking };
    const own = this.reserveOwn(run.parentId, 1);
    this.launching++; this.resuming.add(id);
    let reserved = true;
    try {
      const unattendedWake = !human && !!(run.unattendedWake || !sameOrder && (this.options.unattendedWake?.() || (run.parentId && this.history.records.get(run.parentId)?.unattendedWake)));
      if (human || !this.contexts.has(id)) {
        if (run.context && !human) this.contexts.set(id, unattendedWake && run.context.kind === 'person' && !/^wake(>|$)/.test(run.context.sourceRef) ? deriveRunContext(run.context, { source: 'worker', parent: run.context, unattended: true }) : run.context);
        else { if (human) this.contexts.delete(id); this.contextFor(id, this.starterContext(run.parentId), run.patrol === true, unattendedWake); }
      }
      const session = await this.open({ id, directory: run.cwd, depth: run.depth, parentId: run.parentId, connected: false, unattendedWake, provider, model, thinking, sessionManager: manager, project: run.kind ? run.project : undefined, kind: (WORKER_KINDS as readonly string[]).includes(run.kind ?? '') ? run.kind as WorkerKind : undefined, contract: run.kind !== undefined, patrol: run.patrol, mcp: run.mcp });

      if (!this.resumeOpenValid(id, run, session, snapshot, route, automaticGeneration)) {
        await this.shutdown(session); this.dispose(session); throw new Error('Parent or profile is stopping, or the worker or route changed while opening; nothing was started.');
      }

      const { ended: _ended, cutOff: _cutOff, parked: _parked, ...rest } = run;
      const cut = [...this.history.records.values()].filter(r => r.parentId === id && r.cutOff).map(r => r.id);
      const prompt = cutOffChildren(text, cut);
      const info: RunInfo = { ...rest, ...this.resumedRoute(run, provider, route, automaticGeneration), unattendedWake, ...contextOf(this.contexts.get(id)), model: `${provider}/${model.id}`, thinking: session.thinkingLevel, state: 'running', started: Date.now(), parentSession: this.options.parentSession ?? run.parentSession,
        guidance: [...run.guidance, { text: prompt, date: Date.now(), state: 'queued', from: 'manager' }] };
      const saveFailure = this.saveResume(info, run, session);
      if (saveFailure) await saveFailure;
      this.cancelPark(id);
      if (run.parked?.locked) this.unlockCheckout(run);
      const live: LiveRun = { session, info, batch, updated: Date.now(), tools: new Map(), pendingReports: [], pendingGuidance: [] };
      this.running.set(id, live);
      this.launching--; reserved = false; own?.release();
      session.subscribe(event => this.observe(live, event));
      const work = this.execute(live, prompt).catch(error => this.warn(`Subagent completion failed: ${String(error)}`))
        .finally(() => { this.completions.delete(work); this.changed(); });
      this.completions.add(work);
      live.completion = work;
    } finally {
      own?.release();
      if (reserved) this.launching--;
      this.resuming.delete(id);
      this.restoreParkAfterManualOpen(id, run, reserved, automaticGeneration);
    }
    this.changed();
    const effective = this.history.records.get(id)!;
    return route ? `${id} resumed with its earlier conversation using ${effective.model} (${effective.thinking}). Its new report will come back on its own.`
      : `${id} had finished, so I resumed it with its earlier conversation. Its new report will come back on its own.`;
  }
  /**
   * Resumes the main agent's subagents that the last Pi close or crash cut off, then tells the main agent once.
   * Cut-off children of a cut-off parent wait for it: resuming it names them, and its `tell` resumes them.
   */
  async resumeCutOff() {
    const cut = [...this.history.records.values()].filter(run => run.cutOff && !run.explicitRecovery).sort((a, b) => a.depth - b.depth || a.started - b.started).map(run => run.id);
    const resumed: string[] = [], lines: string[] = [], orphans: string[] = [];

    const current = (id: string) => { const run = this.history.records.get(id); return run?.cutOff && !run.explicitRecovery ? run : undefined; };
    const drop = (run: RunInfo) => { delete run.cutOff; this.save(run); };
    for (const id of cut) {
      const run = current(id);
      if (!run) continue;
      if (run.parentId) {

        if (!this.history.records.get(run.parentId)?.cutOff && !this.running.has(run.parentId)) { orphans.push(`${run.id} (under ${run.parentId})`); drop(run); }
        continue;
      }
      try { await this.track(this.resume(id, RESTARTED, undefined, undefined, undefined, false, undefined, true)); resumed.push(id); }
      catch (error) {
        const still = current(id);
        if (!still) continue;
        lines.push(`Could not resume ${id}: ${error instanceof Error ? error.message : String(error)}`); drop(still);
      }
    }
    if (orphans.length) lines.push(`Also cut off, but not resumed because their parent agent is not running: ${orphans.join(', ')}.`);
    if (!resumed.length && !lines.length) return;
    await this.report([`Pi restarted while subagents were working.${resumed.length ? ` Resumed ${resumed.join(', ')} from where ${resumed.length > 1 ? 'they' : 'it'} left off; ${this.settings.groupReports
      ? 'grouped reports do not survive a restart, so each one reports on its own.' : 'reports arrive as usual.'}` : ''}`, ...lines].join('\n'));
  }
  async finish(id: string, reason: FinishReason) {
    const live = this.running.get(id);
    if (live?.info.connected) {
      live.info.handoff ??= { reason }; this.save(live.info);
      await this.stop(id);
      await live.completion;
    }
    return this.history.records.get(id)?.handoff;
  }
  async recoverHandoffs() {
    const eligible = [...this.history.records.values()].filter(run => run.connected && !this.running.has(run.id) && !run.handoff?.delivered);
    const recovery = (async () => {
      for (const run of eligible) {
        try {
          run.handoff ??= { reason: 'owner-stopped' };
          transition(run, run.handoff.reason === 'complete' ? 'completed' : 'interrupted'); this.save(run);
          await this.deliverHandoff(run);
        } catch (error) { this.warn(`Handoff recovery failed for ${run.id}: ${String(error)}`); }
      }
    })();
    this.completions.add(recovery);
    try { await recovery; } finally { this.completions.delete(recovery); this.changed(); }
  }
  private async deliverHandoff(run: RunInfo) {
    const handoff = run.handoff;
    if (!handoff || handoff.delivered) return;
    if (!handoff.text) {
      const evidence = [run, ...this.history.descendants(run.id)].map((record): HandoffEvidence => {
        try { return { run: record, messages: this.messages(record.id) }; }
        catch (error) { return { run: record, messages: [], transcriptError: String(error) }; }
      });
      let summary: string;
      try {
        if (!this.options.summarizeHandoff) throw new Error('No handoff summarizer configured');
        summary = await this.options.summarizeHandoff(run, evidence[0].messages, evidence.slice(1));
      } catch (error) {
        summary = `Automatic summary unavailable: ${String(error)}\nInitial request: ${run.task}\nLast recorded result: ${run.report ?? 'No final answer recorded.'}\nUndelivered guidance: ${run.guidance.filter(g => g.state === 'undelivered').map(g => g.text).join('\n')}\nRead the saved transcript or run metadata for the full work and user corrections.`;
      }
      const source = evidence.map(({ run: record, transcriptError }) => {
        const location = record.sessionFile && existsSync(record.sessionFile) ? `Full transcript: ${record.sessionFile}`
          : `No transcript available. Run metadata: ${join(this.profileDirectory, 'runs', `${record.id}.optchat.json`)}`;
        return `[${record.id}] ${record.state}${record.parentId ? ` · parent ${record.parentId}` : ''}\n${location}${transcriptError ? `\nTranscript read failed: ${transcriptError}` : ''}`;
      }).join('\n');
      handoff.text = `[${run.id}] Connected conversation ${handoff.reason === 'complete' ? 'completed by user' : `interrupted (${handoff.reason})`}. This describes the conversation ending, not proof that every task succeeded.\n${summary}\n${source}\n\n${fullChat(run.id)}`;
      run.report = handoff.text; this.save(run);
    }
    await this.report(handoff.text, { once: true });
    handoff.delivered = true; this.save(run);
  }
  /** Ends a run and its descendants; `cause` is said in its report (the user's Ctrl+X by default). */
  async stop(id: string, cause: StopCause = 'user') {
    if (this.externalRun(id)) { await this.stopExternal(id); return; }
    const live = this.running.get(id);
    const parked = this.history.records.get(id);
    if (!live && parked?.parked) {

      if (parked.parked.locked) this.unlockCheckout(parked);
      this.cancelPark(id); delete parked.parked; delete parked.parks;
      transition(parked, 'stopped'); parked.ended = this.now(); parked.report = stoppedReport(cause, '');
      this.save(parked); this.changed();
      return;
    }
    if (!live) throw new Error(`No running subagent ${id}.`);
    const descendants: LiveRun[] = [];
    const collect = (run: LiveRun) => { descendants.push(run); for (const child of this.directChildren(run.info.id)) collect(child); };
    collect(live);
    const stopping = descendants.filter(run => transition(run.info, 'stopping'));
    for (const run of stopping) {
      if (run.info.connected) run.info.handoff ??= { reason: 'owner-stopped' };
      else run.stoppedBy ??= run === live ? cause : 'parent';
      run.wake?.();
      try { this.save(run.info); } catch (error) { this.warn(`Could not save stop status: ${String(error)}`); }
    }
    await Promise.allSettled(stopping.map(run => run.session.abort()));
  }
  /** Only native runs are deleted here; a pi-subagents run is hidden from the panel instead. */
  private assertNative(id: string) {
    if (this.externalRun(id)) throw new Error(`${id} belongs to pi-subagents; hide it from the panel instead of deleting its artifacts.`);
  }
  /** The user's delete: stops the run and its descendants if they still work, lets their reports reach their parents, then deletes their files. */
  async remove(id: string) {
    this.assertNative(id);
    if (!this.history.records.has(id)) throw new Error(`No subagent ${id}.`);
    if (this.deleting.has(id)) throw new Error(`${id} is already being deleted.`);

    let reports = false;
    const runs = () => [id, ...this.history.descendants(id).map(run => run.id)], marked = new Set<string>();

    const mark = () => { for (const run of runs()) if (!this.deleting.has(run)) { marked.add(run); this.deleting.add(run); } };
    mark(); this.changed();
    for (const run of runs()) this.cancelPark(run);
    try {

      for (;;) {
        await Promise.allSettled(this.launches);
        const live = runs().flatMap(run => this.running.get(run) ?? []);
        if (!live.length) break;
        if (live.some(run => run.info.id === id)) reports = true;
        mark();
        await Promise.allSettled(live.map(run => this.stop(run.info.id)));
        await Promise.allSettled(live.map(run => run.completion));
      }
      mark();
      const records = runs().flatMap(run => this.history.records.get(run) ?? []);
      if (records.some(run => run.connected && !run.handoff?.delivered)) throw new Error(`${id} has a connected conversation whose handoff has not reached the main agent yet, so it was kept.`);
      for (const run of records.reverse()) this.history.remove(run.id);
      if (!reports) this.memory.append('work', `[${id}] deleted by the user`);
    } finally { for (const run of marked) this.deleting.delete(run); this.changed(); }
  }
  private watcher?: ReturnType<typeof setInterval>;
  private readonly stalled = new Set<string>();
  private watch() {
    if (this.watcher || this.settings.stallMinutes <= 0) return;
    this.watcher = setInterval(() => { this.checkStalls().catch(error => this.warn(`Watcher failed: ${String(error)}`)); }, 60_000);
    this.watcher.unref?.();
  }
  /** The free watcher: no model call. A running child silent for `stallMinutes` is reported to its parent once, until it shows
   * activity again; a long tool with no output is named, since it may be working rather than stuck. Returns the ids reported. */
  async checkStalls(now = Date.now()) {
    const limit = this.settings.stallMinutes * 60_000, reported: string[] = [];
    for (const [id, live] of this.running) {
      if (limit <= 0 || live.info.state !== 'running' || now - live.updated < limit) { this.stalled.delete(id); continue; }
      if (this.stalled.has(id)) continue;
      this.stalled.add(id);
      const tool = [...live.tools.values()][0];
      const text = `[${id}] Watcher: no activity for ${Math.round((now - live.updated) / 60_000)} min${tool ? ` while its ${tool.name} call runs` : ''} (${live.info.model}${live.info.kind ? `, ${live.info.kind} worker` : ''}). It may be stuck: tell it what to do, or stop it.`;
      if (await this.toParent(live.info.parentId, text)) reported.push(id);
    }
    if (!this.running.size && this.watcher) { clearInterval(this.watcher); this.watcher = undefined; }
    return reported;
  }
  async close() {
    this.closing = true;
    for (const id of [...this.parkTimers.keys()]) this.cancelPark(id);
    if (this.parkNoteTimer !== undefined) { this.cancel(this.parkNoteTimer); this.parkNoteTimer = undefined; }
    this.parkNotes.clear();
    if (this.watcher) { clearInterval(this.watcher); this.watcher = undefined; }

    for (const { info } of this.running.values()) if (!info.connected && (info.state === 'running' || info.state === 'waiting')) info.cutOff = true;
    await Promise.allSettled([...this.running.keys()].map(id => this.stop(id, 'pi')));
    await Promise.allSettled(this.launches);
    await Promise.allSettled(this.completions);
  }
}
