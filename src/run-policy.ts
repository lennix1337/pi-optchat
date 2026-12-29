import { resolve, sep } from 'node:path';
import type { BudgetLimits } from './agent-budget.ts';
import { patrolBashRefusal } from './patrol.ts';

/**
 * Who a run acts for, and the one table that says what its tools may do. The context comes from what the runtime
 * observed (an input event, the Slack bridge's own record, the wake flag, a worker's parent), never from message text,
 * so words that look like "[Slack]" or "operator order" change nothing. The same table runs when tools are exposed and
 * again when one is called; a tool that is not in it is not assumed to be read-only.
 *
 * | tool class                                   | person | routine/read | routine/act | unattended |
 * | read (files, memory, evidence, status)       |   yes  |     yes      |     yes     |     yes    |
 * | specialist_memory with append or edits       |   yes  |      no      |     no      |     no     |
 * | pass (tell_parent, bot_handoff, hand_off)    |   yes  |     yes      |     yes     |     yes    |
 * | bash                                         |   yes  |  reads only  |  reads only |  reads only|
 * | internal write (commitments, state, memory)  |   yes  |      no      |  in scope   |     no     |
 * | write/edit                                   |   yes  |      no      | in a path   |     no     |
 * | delegate (spawn, tell, crew, retarget)      |   yes  |      no      |     no      |     no     |
 * | external (slack_send, shell_start)           |   yes  |      no      |     no      |     no     |
 * | self_reload (the wake fence arbitrates it)   |   yes  |  fence only  | fence only  | fence only |
 * | any other tool                               |   yes  |      no      |     no      |     no     |
 *
 * A person keeps the existing fence (approvals for production, third parties and money), which this table never lifts.
 */
export type RunKind = 'person' | 'routine' | 'unattended';
/** Session entry that keeps the context of the last run, so a reload or reopen resumes it instead of guessing. */
export const RUN_CONTEXT = 'optchat.run-context';
export interface RunContext {
  teamId: string;
  agentId: string;
  /** Who answers for what this run does. */
  accountableOwner: string;
  /** What a routine may write: `commitments`, `state`, `memory` or `path:<directory>`. A person holds `*`. */
  scopes: readonly string[];
  budget: BudgetLimits;
  kind: RunKind;
  /** Where the authority came from, e.g. `terminal`, `slack:<channel>:<ts>`, `wake`, `handoff:<id>>worker`. */
  sourceRef: string;
  routineAccess?: 'read' | 'act';
}
export interface Identity { teamId: string; agentId: string; accountableOwner: string; budget: BudgetLimits }

/** Facts the runtime observed. There is no text field on purpose. */
export type Observed =
  | { source: 'terminal' }
  | { source: 'slack'; delivered: boolean; channel: string | null; ref: string; botChannels?: readonly string[] }
  | { source: 'handoff'; delivered: boolean; ref: string; routineAccess?: 'read' | 'act'; scopes?: readonly string[] }
  | { source: 'wake' }
  /** A notice or report that started or continued a turn (gitwatch, a worker's end, a reload): it keeps the context before it, a wake's included (the wake fence still applies), and is unattended with none. */
  | { source: 'notice'; previous?: RunContext }
  | { source: 'worker'; parent: RunContext; scopes?: readonly string[]; patrol?: boolean; unattended?: boolean };

/**
 * Whether nobody is there to answer for the current run. A wake stays open while a worker it started still works, so its
 * flag alone would fence a conversation the operator starts meanwhile: once a run has a context, only that says so.
 * A report or notice that reaches his run while the wake is open turns the rest of that run into the wake's (index.ts, message_end).
 */
export const isUnattended = (context: RunContext | undefined, waking: boolean): boolean => context ? context.sourceRef === 'wake' : waking;

const NO_BUDGET: BudgetLimits = { runs: 0 };
const ANY = '*';
const unattended = (identity: Identity, sourceRef: string): RunContext => ({ ...identity, scopes: [], budget: NO_BUDGET, kind: 'unattended', sourceRef });
const untrusted = (identity: Identity, what: string) => unattended(identity, `untrusted:${what}`);
const narrow = (parent: readonly string[], asked: readonly string[] | undefined): string[] =>
  asked === undefined ? [...parent] : parent.includes(ANY) ? [...asked] : asked.filter(scope => parent.includes(scope));

export function deriveRunContext(identity: Identity, seen: Observed): RunContext {
  switch (seen.source) {
    case 'terminal': return { ...identity, scopes: [ANY], kind: 'person', sourceRef: 'terminal' };
    case 'slack': {
      if (!seen.delivered) return untrusted(identity, 'slack');
      if (seen.botChannels && !(seen.channel !== null && seen.botChannels.includes(seen.channel))) return untrusted(identity, 'slack-channel');
      return { ...identity, scopes: [ANY], kind: 'person', sourceRef: `slack:${seen.ref}` };
    }
    case 'handoff':
      if (!seen.delivered) return untrusted(identity, 'handoff');
      return { ...identity, scopes: [...(seen.scopes ?? [])], budget: NO_BUDGET, kind: 'routine', routineAccess: seen.routineAccess ?? 'read', sourceRef: `handoff:${seen.ref}` };
    /** The wake turn itself is the owner's standing order, so it holds a person's context, and so do the workers it starts; the wake fence (authorization-hooks.ts) still blocks deploy, spending and messages without a grant. */
    case 'wake': return { ...identity, scopes: [ANY], kind: 'person', sourceRef: 'wake' };
    /** A gitwatch notice or reload continuation after a wake carries the wake's standing order (merge on green, fix red CI), so it keeps the wake context and its fence. */
    case 'notice': return seen.previous ?? unattended(identity, 'notice');
    case 'worker': {
      const { parent } = seen, sourceRef = `${parent.sourceRef}>${identity.agentId}`;
      const own = { teamId: parent.teamId, agentId: identity.agentId, accountableOwner: parent.accountableOwner, sourceRef };
      if (parent.kind === 'unattended' || parent.kind === 'person' && seen.unattended) return { ...own, scopes: [], budget: NO_BUDGET, kind: 'unattended' };
      if (parent.kind === 'routine') return { ...own, scopes: narrow(parent.scopes, seen.scopes), budget: NO_BUDGET, kind: 'routine', routineAccess: parent.routineAccess };
      if (seen.patrol) return { ...own, scopes: narrow(parent.scopes, ['commitments']), budget: NO_BUDGET, kind: 'routine', routineAccess: 'act' };
      return { ...own, scopes: narrow(parent.scopes, seen.scopes), budget: parent.budget, kind: 'person' };
    }
  }
}

type ToolClass = 'read' | 'pass' | 'bash' | 'delegate' | 'external' | 'internal-write' | 'path-write';
const CLASSES: Record<ToolClass, readonly string[]> = {
  read: ['read', 'grep', 'find', 'ls', 'read_many', 'output_read', 'zoom', 'search', 'specialist_memory', 'project_evidence', 'context_metrics', 'heap_report', 'catchup_report', 'shell_status', 'tool_inventory', 'ripwire', 'date', 'skills_on_disk', 'lsp',
    'web_search', 'source_check', 'fetch_content', 'get_search_content', 'slack_read', 'slack_channels', 'slack_download'],
  pass: ['tell_parent', 'bot_handoff', 'hand_off', 'pass', 'self_reload'],
  bash: ['bash'],
  delegate: ['spawn', 'tell', 'crew', 'retarget'],
  external: ['slack_send', 'slack_action', 'shell_start', 'shell_stop', 'project_checks', 'machine', 'web_enable'],
  'internal-write': ['commitments', 'operational_state', 'operation_state', 'memory_write_page'],
  'path-write': ['write', 'edit'],
};
const CLASS_OF = new Map(Object.entries(CLASSES).flatMap(([name, tools]) => tools.map(tool => [tool, name as ToolClass] as const)));
const SCOPE_OF: Record<string, string> = { commitments: 'commitments', operational_state: 'state', operation_state: 'state', memory_write_page: 'memory' };

export type Verdict = { allow: true } | { allow: false; reason: string };
const deny = (ctx: RunContext, why: string): Verdict => ({ allow: false, reason: `Run policy (${ctx.kind}${ctx.routineAccess ? `/${ctx.routineAccess}` : ''}, from ${ctx.sourceRef}): ${why}` });
const OK: Verdict = { allow: true };

const pathOf = (input: unknown) => input && typeof input === 'object' && 'path' in input && typeof input.path === 'string' ? input.path : undefined;
const writesMemory = (input: unknown) => !!input && typeof input === 'object' && ('append' in input || 'edits' in input);
const underScope = (path: string, scopes: readonly string[]) => scopes.some(scope => {
  if (!scope.startsWith('path:')) return false;
  const root = resolve(scope.slice(5)), target = resolve(path);
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
});

/**
 * Whether `ctx` may use `tool`. Without `input` the question is exposure: a tool that depends on its arguments (bash,
 * write, edit) is shown when some call of it could pass, and checked again at execution with its input. `agentAllows`
 * carries the agent's own powers (a bot's allow and deny lists), which a person's run must also satisfy.
 */
export function toolVerdict(ctx: RunContext, tool: string, input?: unknown, agentAllows?: (tool: string) => boolean): Verdict {
  if (ctx.kind === 'person') return agentAllows && !agentAllows(tool) ? deny(ctx, `${tool} is not among this agent's tools.`) : OK;
  const cls = CLASS_OF.get(tool);
  if (!cls) return deny(ctx, `${tool} is not in the policy table, so it is not assumed to be read-only.`);
  if (tool === 'specialist_memory' && writesMemory(input)) return deny(ctx, 'only a run that acts for a person writes the memory; here you read it. Put what the next job should know in your report.');
  if (cls === 'read' || cls === 'pass') return OK;
  if (cls === 'bash') {
    const command = input && typeof input === 'object' && 'command' in input && typeof input.command === 'string' ? input.command : undefined;
    const refusal = command === undefined ? undefined : patrolBashRefusal(command);
    return refusal ? deny(ctx, `bash may only read here. ${refusal}`) : OK;
  }
  if (cls === 'internal-write' || cls === 'path-write') {
    if (ctx.routineAccess !== 'act') return deny(ctx, `${tool} writes, and this run only reads.`);
    if (cls === 'internal-write') return ctx.scopes.includes(SCOPE_OF[tool]!) ? OK : deny(ctx, `${tool} is outside this run's scope.`);
    const path = pathOf(input);
    return (path === undefined ? ctx.scopes.some(scope => scope.startsWith('path:')) : underScope(path, ctx.scopes)) ? OK : deny(ctx, `${tool} is outside this run's scope.`);
  }
  return deny(ctx, `${tool} ${cls === 'delegate' ? 'delegates' : 'acts outside the run'}, which this run may not do.`);
}

/** The tools of `names` that `ctx` may see: the same table as `toolVerdict`, asked without an input. */
export const exposedTools = (ctx: RunContext, names: readonly string[], agentAllows?: (tool: string) => boolean): string[] => names.filter(name => toolVerdict(ctx, name, undefined, agentAllows).allow);

/**
 * The session's active tools under `ctx`: tools it may not use are taken out and remembered, and tools taken out earlier
 * that it may use again (a person speaks after a wake) come back, if still registered. Pure.
 */
export function policyToolSet(active: readonly string[], hidden: readonly string[], ctx: RunContext, registered: readonly string[], agentAllows?: (tool: string) => boolean): { active: string[]; hidden: string[] } {
  const may = (tool: string) => toolVerdict(ctx, tool, undefined, agentAllows).allow;
  const taken = active.filter(tool => !may(tool)), known = new Set(registered), present = new Set(active);
  const back = hidden.filter(tool => known.has(tool) && !present.has(tool) && may(tool));
  return { active: [...active.filter(tool => may(tool)), ...back], hidden: [...new Set([...hidden.filter(tool => !back.includes(tool)), ...taken])] };
}

/** The context the runtime itself saved last in this branch; a notice with no context of its own continues it. */
export function savedRunContext(branch: readonly { type: string; customType?: string; data?: unknown }[]): RunContext | undefined {
  const saved = branch.findLast(entry => entry.type === 'custom' && entry.customType === RUN_CONTEXT)?.data as RunContext | undefined;
  return saved && ['person', 'routine', 'unattended'].includes(saved.kind) && Array.isArray(saved.scopes) ? saved : undefined;
}
