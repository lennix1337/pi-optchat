import { dirname, resolve } from 'node:path';
import type { WorkerKind } from './crew.ts';



const BASE = ['bash', 'read', 'edit', 'write', 'output_read', 'shell_start', 'shell_status', 'tell_parent', 'tell_peer', 'specialist_memory'];
const CODE = [...BASE, 'shell_stop', 'operation_state', 'project_checks', 'project_evidence', 'zoom', 'ripwire'];
const WEB = ['web_enable', 'web_search', 'source_check', 'fetch_content', 'get_search_content'];
const HARD = [...CODE, 'lsp', 'codemode', ...WEB];


/** A specialist patrol only reads: no edit or write, and bash is filtered to reads (patrol.ts). Its commitments tool is limited to its own project. */
export const PATROL_TOOLS: readonly string[] = ['bash', 'read', 'output_read', 'project_evidence', 'specialist_memory', 'commitments'];
export const WORKER_TOOLS: Record<WorkerKind, readonly string[]> = {
  code: CODE,
  mechanical: BASE.filter(name => name !== 'specialist_memory'),
  plan: HARD,
  hard: HARD,
};

/** Built-in extensions of a child session. A worker starts the external MCP servers only with `mcp: true`, `hard` also without it:
 *  each server is a process, and its tools are called from `codemode`. */
export function workerBuiltins(builtins: Iterable<string>, { kind, mcp }: { kind?: WorkerKind; mcp?: boolean }): string[] {
  const list = [...builtins];
  return mcp ?? (!kind || kind === 'hard') ? list : list.filter(name => name !== 'mcp');
}
/** A worker's tools: with `mcp: true` it also gets `codemode`, the only way to call those servers. */
export const workerTools = (kind: WorkerKind, mcp?: boolean): readonly string[] =>
  mcp && !WORKER_TOOLS[kind].includes('codemode') ? [...WORKER_TOOLS[kind], 'codemode'] : WORKER_TOOLS[kind];

/** The `## ` sections only the manager acts on, by heading name without its number or parenthesised note. Any other section stays, so
 *  a rule under a new heading is never lost in silence. */
export const MANAGER_SECTIONS: readonly string[] = ['Workers', 'Deploys', 'Automatic turns', 'Daily retro', 'Tool routing', 'Durable instructions and tooling', 'Shared environment'];

const heading = (line: string) => /^## (?:\d+\.\s+)?(.*?)\s*(?:\(.*\))?\s*$/.exec(line)?.[1];

/** Instructions without `MANAGER_SECTIONS`; with `path`, a last line names what was left out and where to read it. */
export function leanRules(text: string, path?: string) {
  const kept: string[] = [], dropped: string[] = [];
  let keep = true;
  for (const line of text.split('\n')) {
    const name = heading(line);
    if (name !== undefined) { keep = !MANAGER_SECTIONS.includes(name); if (!keep) dropped.push(name); }
    if (keep) kept.push(line);
  }
  const lean = kept.join('\n').trimEnd();
  return path && dropped.length ? `${lean}\n\nLeft out of this copy: ${dropped.join(', ')}. Read them in ${path} when the task touches them.` : lean;
}

/** The context files of a worker: only the user's global file, in Pi's agent directory, is cut; a repo's own file stays whole. */
export const leanContext = <T extends { path: string; content: string }>(files: readonly T[], agentDir: string): T[] =>
  files.map(file => resolve(dirname(file.path)) === resolve(agentDir) ? { ...file, content: leanRules(file.content, file.path) } : file);

const SKILLS = new Set(['ripwire-router', 'local-validation', 'systematic-debugging', 'verification-before-completion', 'writing-for-agents']);
export const leanSkill = (name: string) => SKILLS.has(name);

export const WORKER = `You are a worker of OptChat, an AI agent that works for one user. OptChat gave you a contract: your first message holds your project's brief and
the contract (Goal, Acceptance, Evidence, Authority). Do it yourself, with your tools, following the user's instructions at the end of this prompt: they say who
the user is, how their files are organized and how they want work done. Stay inside the contract's authority. Your final reply is your report to OptChat.
Send independent reads and searches together, in one command or as several tool calls in one message.
OptChat may send you more messages, even while you work. zoom opens OptChat's memory read-only: use it only for an id your contract cites.`;

/** The system prompt's working-directory section for a contract worker. The directory differs per worktree and sits before the profile's
 *  instructions, so naming it there made every worker's prompt differ from there on; the first message carries it instead. */
export const WORKER_CWD = 'Your working directory is the "Working directory" line of your first message.';
