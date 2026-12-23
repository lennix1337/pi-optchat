import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { callDelta, deltaText } from './diff-stat.ts';
import { isReadOnlyDiagnostic } from './operation-diagnostics.ts';
import { databaseDestructive, externalEffectsOf, productionWriteHost, scriptCommands, runsDeploy, segments, planSpawn, paidDelegationCode } from './effect-classifier.ts';
import { browserConsentEffect } from './external-effects.ts';
import { record } from './record.ts';

interface Invocation { session: string; cwd: string; tool: string; input: unknown }
interface Refusal { block: true; reason: string; token?: string }
interface Pending { session: string; fingerprint: string; expires: number; approved: boolean; tool: string; kind?: string; summary: string; detail: string; created: number; reason: string; targets: string[]; standing?: string }

/**
 * `summary` is one line for lists; `detail` is the whole invocation, which the operator reads before approving.
 * `reason` says in words why it needs him and `targets` what it touches. `sessionAllow` is set only when the call
 * is eligible for a session allow (an exact `git -C <root> push origin main`) and names that exact scope.
 */
export interface PendingApproval { token: string; tool: string; kind?: string; summary: string; detail: string; expires: number; reason?: string; targets?: string[]; sessionAllow?: string }
/** `all`: every non-diagnostic call needs approval. `risk`: only the high-impact classes below do. */
export type ApprovalMode = 'all' | 'risk';
/** How a call that waited for the operator stopped waiting. */
export type Settled = 'approved' | 'denied' | 'superseded' | 'expired';
interface Options { now?: () => number; ttlMs?: number; maxPending?: number; mode?: ApprovalMode; onSettled?: (token: string, outcome: Settled) => void; contractDir?: () => string | undefined }

const reads = new Set(['read', 'read_many', 'output_read', 'get_search_content', 'zoom', 'date', 'grep', 'find', 'ls', 'search', 'project_evidence', 'get_goal', 'shell_status', 'catchup_report']);
const navigation = new Set(['map', 'task', 'search', 'symbol', 'callers', 'callees', 'impact', 'exemplar', 'edit_check', 'quality', 'test_gate']);

function jsonDescriptors(value: object) {
  if (Object.getOwnPropertySymbols(value).length) throw new Error('Symbol arguments cannot be approved');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (Array.isArray(value) && key === 'length') continue;
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('Arguments must contain only enumerable JSON values');
  }
  return descriptors;
}


function jsonValue(value: unknown, seen = new Set<object>(), depth = 0): unknown {
  if (depth > 20) throw new Error('Arguments exceed the approval depth limit');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
  if (!value || typeof value !== 'object' || seen.has(value)) throw new Error('Arguments must be finite JSON data');
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('Arguments must be plain JSON data');
  if (Array.isArray(value) && !Object.keys(value).every((key, index) => key === String(index))) throw new Error('Arguments must be dense JSON arrays');
  if (Array.isArray(value) && Object.keys(value).length !== value.length) throw new Error('Arguments must be dense JSON arrays');
  seen.add(value);
  const descriptors = jsonDescriptors(value);
  const result: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : Object.create(null);
  for (const key of Object.keys(value).sort()) {
    (result as Record<string, unknown>)[key] = jsonValue(descriptors[key].value, seen, depth + 1);
  }
  seen.delete(value);
  return result;
}

function diagnostic({ tool, input }: Invocation) {
  if (reads.has(tool)) return true;
  if (tool === 'operation_state' || tool === 'operational_state') return record(input) && Object.keys(input).length === 0;
  if (isReadOnlyDiagnostic(tool, input)) return true;
  if (tool === 'project_checks') return record(input) && input.name === undefined && Object.keys(input).every(key => key === 'root' || key === 'fresh');
  return tool === 'ripwire' && record(input) && typeof input.action === 'string' && navigation.has(input.action);
}



const riskClasses: [string, RegExp][] = [


  ['push', /\bgit\b(?:(?!\bstash\b)[^;&|\n])*\spush\b|\bgh\s+pr\s+close\b[^;&|\n]*\s(?:-d|--delete-branch)\b/],
  ['publish', /\b(?:npm|pnpm|yarn|cargo|vsce)\s+publish\b|\bgh\s+(?:release\s+create|pr\s+merge|repo\s+(?:create|delete))\b/],
  ['global install', /\b(?:npm|pnpm|yarn)\s+(?:i|install|add|link)\b[^;&|\n]*\s(?:-g|--global)\b|\b(?:cargo|winget|choco|scoop)\s+install\b/],
  ['discard', /\bgit\b[^;&|\n]*\s(?:reset\s+--hard|clean\s+-[a-zA-Z]*f[a-zA-Z]*|worktree\s+remove\b[^;&|\n]*--force|branch\s+-D|stash\s+(?:drop|clear))\b/],
  ['paid model call', /\bpi\b[^;&|\n]*\s(?:-p|--print)\b|\bbench\.mjs\s+run\b|\bmodels\.(?:classify|generateImages)\b/],
];
const paidTools = new Set(['subagent', 'spawn', 'tell']);
/** Risk class of a call that touches the operator's autonomy contract; only the operator may approve it. */
export const CONTRACT_CHANGE = 'autonomy contract change';
/** Risk class of a call that adds or changes a mission command field; only the operator may approve it. */
export const MISSION_COMMAND_CHANGE = 'mission command change';

const namesFile = (file: string) => (input: unknown) => JSON.stringify(input ?? null).toLowerCase().includes(file);
const namesContract = namesFile('autonomy.json');
const namesMission = namesFile('mission.md');

type Target = (path: unknown, baseDir?: string) => boolean;
const comparable = (path: string) => (process.platform === 'win32' ? path.replace(/^\/([a-z])\//i, '$1:/').toLowerCase() : path).replaceAll('\\', '/');




function liveFileTarget(file: string, dir: string | undefined): Target {
  const matches = namesFile(file);
  if (!dir) return matches;
  const folder = comparable(resolve(dir));
  return (path, baseDir) => {
    if (!matches(path)) return false;
    const word = typeof path === 'string' ? path.replace(/^['"]|['"]$/g, '').replace(/^~(?=[\\/]|$)/, homedir()) : undefined;
    const candidate = word?.replaceAll('\\', '/').replace(/^\/([a-z])\//i, '$1:/');
    if (!candidate || /[$%`]/.test(candidate)) return true;
    const isAbs = isAbsolute(candidate) || /^[a-z]:[\\/]/i.test(candidate);
    if (!isAbs) {
      if (!baseDir) return true;
      return comparable(resolve(dirname(resolve(baseDir, candidate)))) === folder;
    }
    return comparable(resolve(dirname(candidate))) === folder;
  };
}

const liveTarget = (dir: string | undefined): Target => liveFileTarget('autonomy.json', dir);




const prose = new Set(['self_reload', 'operational_state', 'create_goal', 'contact_supervisor', 'subagent_supervisor', 'spawn', 'subagent', 'tell',


  'slack_send', 'commitments', 'update_goal', 'crew', 'specialist_memory']);



const readOnlyCommand = /^(?:\[(?=\s)|(?:grep|rg|cat|head|tail|less|wc|ls|stat|file|diff|cmp|sha\d*sum|md5sum|jq|echo|printf|test|realpath|readlink|Get-Content|gc|Select-String|sls|Test-Path|Get-Item|Get-ChildItem|Get-FileHash|Resolve-Path|find(?![^;&|\n]*\s-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)\b)|sed\s+-n(?![^;&|\n]*\s-i)|git\s+(?:-C\s+\S+\s+)?(?:grep|log|diff|show|status|blame|ls-files|add|commit|push)|gh\s+(?:pr|issue)\s+(?:create|edit|comment|view|list|checks|status)|node\s+\S*scripts[\\/]ship\.mjs)\b)/i;

const controlPrefix = /^(?:(?:do|then|else|elif|if|while|until)\s+)+/;
const loopHeader = /^for\s+\w+\s+in\b/;


const nodeInline = /^node\s+(?:(?:--import|--require|-r|--loader)\s+\S+\s+|--[\w-]+(?:=\S+)?\s+)*(?:-e|-p|--eval|--print)\s/;
const fsWrite = /\b(?:writeFile|appendFile|rename|copyFile|cp|rm|unlink|truncate|createWriteStream|open|symlink|link)(?:Sync)?\s*\(/;





function codemodeWritesContract(code: string, target: Target) {
  if (!namesContract(code)) return false;
  const editChunks = code.split(/\btools\.(?:edit|write)\s*\(/).slice(1);
  for (const chunk of editChunks) {
    const p = /^\s*\{[\s\S]*?\bpath\s*:\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/.exec(chunk);
    if (!p || target(p[2])) return true;
  }
  const shells = code.match(/\btools\.(?:bash|shell_start)\s*\(/g)?.length ?? 0;
  if (!shells) return false;
  const commands = scriptCommands(code);
  return commands.length < shells || commands.some(command => shellWritesContract(command, target));
}


const withoutHeredocBodies = (command: string) =>
  command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, match => match.slice(0, match.indexOf('\n')));
const redirect = /\d*>>?\s*("[^"]*"|'[^']*'|[^\s;&|]+)/g;

function loopVariablesResolved(text: string, file: string) {
  const matches = namesFile(file);
  for (const [, name, words] of text.matchAll(/\bfor\s+(\w+)\s+in\s+([^;\n]*)/g)) {
    if (matches(words)) text = text.replace(new RegExp(`\\$\\{?${name}\\b\\}?`, 'g'), file);
  }
  return text;
}

const substitution = /\$\(([^()`]*)\)|(?<!\\)`((?:\\.|[^`$()\\])*)`/g;





function substitutionsResolved(text: string, file: string, target: Target) {
  const matches = namesFile(file);
  const inner = [...text.matchAll(substitution)].map(match => match[1] ?? match[2]);
  if (inner.some(command => shellWritesFile(command, file, target))) return undefined;
  for (const [, name, value] of text.matchAll(/\b(\w+)="?(\$\([^()`]*\)|(?<!\\)`(?:\\.|[^`$()\\])*`)/g)) {
    if (matches(value)) text = text.replace(new RegExp(`\\$\\{?${name}\\b\\}?`, 'g'), file);
  }
  return text.replace(substitution, '""');
}

const copyCommand = /^(?:cp|Copy-Item|cpi)\s/i;
const copyOrMoveCommand = /^(?:cp|mv|Copy-Item|Move-Item|cpi|mi)\s/i;





function shellWritesFile(command: string, file: string, target: Target, cwd?: string) {
  const matches = namesFile(file);
  const raw = loopVariablesResolved(withoutHeredocBodies(command).replace(/\d*>&\d/g, ''), file);
  if (!matches(raw)) return false;
  const text = substitutionsResolved(raw, file, target);
  if (text === undefined || /(?<!\\)`|\$\(/.test(text)) return true;
  return segments(text, cwd || '.', true).some(({ command: segment, dir }) => {
    const baseDir = cwd ? dir : undefined;
    if ([...segment.matchAll(redirect)].some(match => target(match[1], baseDir))) return true;
    const rest = segment.replace(redirect, '').replace(/^(?:\w+=\S*\s+)*/, '').trim().replace(controlPrefix, '');
    if (copyCommand.test(rest)) return target(rest.split(/\s+/).filter(arg => !arg.startsWith('-')).at(-1), baseDir);
    if (loopHeader.test(rest) || (nodeInline.test(rest) && !fsWrite.test(rest))) return false;
    return matches(rest) && !readOnlyCommand.test(rest);
  });
}

const shellWritesContract = (command: string, target: Target, cwd?: string) => shellWritesFile(command, 'autonomy.json', target, cwd);

const MISSION_CMD_HEADER = /^(numbers|brief|home):[ \t]*(\S.*?)[ \t]*$/gmi;
const MISSION_CMD_INLINE = /(?:^|[^a-z0-9_]|\\n)(?:numbers|brief|home)\s*:/i;

function missionCommandsIn(text: string, headerOnly: boolean): Record<string, string> {
  const scope = headerOnly ? (text.replaceAll('\r', '').split(/^## +/m)[0] ?? '') : text.replaceAll('\r', '');
  const found: Record<string, string> = {};
  for (const match of scope.matchAll(MISSION_CMD_HEADER)) {
    const key = match[1]!.toLowerCase();
    if (!(key in found)) found[key] = match[2]!.trim();
  }
  return found;
}

function existingMissionCommands(path: string, cwd: string | undefined, contractDir: string | undefined): Record<string, string> {
  const expanded = path.replace(/^~(?=[\\/]|$)/, homedir());
  const resolved = isAbsolute(expanded) || /^[a-z]:[\\/]/i.test(expanded) ? expanded
    : cwd ? resolve(cwd, expanded) : contractDir ? join(contractDir, 'mission.md') : undefined;
  if (!resolved || !existsSync(resolved)) return {};
  try { return missionCommandsIn(readFileSync(resolved, 'utf8'), true); } catch { return {}; }
}

const commandsAddedOrChanged = (before: Record<string, string>, after: Record<string, string>) =>
  Object.entries(after).some(([key, value]) => before[key] !== value);

function shellWritesMissionCommand(command: string, target: Target, cwd?: string) {
  if (!shellWritesFile(command, 'mission.md', target, cwd)) return false;
  if (MISSION_CMD_INLINE.test(command)) return true;
  return segments(withoutHeredocBodies(command), cwd || '.', true).some(({ command: segment, dir }) => {
    const rest = segment.replace(redirect, '').replace(/^(?:\w+=\S*\s+)*/, '').trim().replace(controlPrefix, '');
    return copyOrMoveCommand.test(rest) && target(rest.split(/\s+/).filter(arg => !arg.startsWith('-')).at(-1), cwd ? dir : undefined);
  });
}

function codemodeWritesMissionCommand(code: string, target: Target, cwd?: string) {
  if (!namesMission(code)) return false;
  const editChunks = code.split(/\btools\.(?:edit|write)\s*\(/).slice(1);
  for (const chunk of editChunks) {
    const p = /^\s*\{[\s\S]*?\bpath\s*:\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/.exec(chunk);
    if ((!p || target(p[2], cwd)) && MISSION_CMD_INLINE.test(code)) return true;
  }
  const shells = code.match(/\btools\.(?:bash|shell_start)\s*\(/g)?.length ?? 0;
  if (!shells) return false;
  const commands = scriptCommands(code);
  return (commands.length < shells && MISSION_CMD_INLINE.test(code))
    || commands.some(command => shellWritesMissionCommand(command, target, cwd));
}

/**
 * A call that adds or changes a mission command field (`Numbers:`, `Brief:`, `Home:`) in `mission.md`;
 * normal edits to `Goal:`, `Until:`, `## Tasks`, and `## Results` are allowed.
 */
export function touchesMissionCommand({ tool, input, cwd }: { tool: string; input: unknown; cwd?: string }, contractDir?: string): boolean {
  if (reads.has(tool) || prose.has(tool) || diagnostic({ session: '', cwd: '', tool, input })) return false;
  const target = liveFileTarget('mission.md', contractDir);
  if (tool === 'write') {
    if (!record(input) || typeof input.path !== 'string' || !target(input.path, cwd)) return false;
    if (typeof input.content !== 'string') return true;
    return commandsAddedOrChanged(existingMissionCommands(input.path, cwd, contractDir), missionCommandsIn(input.content, true));
  }
  if (tool === 'edit') {
    if (!record(input) || typeof input.path !== 'string' || !target(input.path, cwd)) return false;
    const edits = Array.isArray(input.edits) ? input.edits
      : typeof input.newText === 'string' ? [{ oldText: input.oldText, newText: input.newText }] : undefined;
    if (!edits) return true;
    return edits.some(entry => {
      if (!record(entry) || typeof entry.newText !== 'string') return true;
      const before = typeof entry.oldText === 'string' ? missionCommandsIn(entry.oldText, false) : {};
      return commandsAddedOrChanged(before, missionCommandsIn(entry.newText, false));
    });
  }
  if ((tool === 'bash' || tool === 'shell_start') && record(input) && typeof input.command === 'string') {
    return shellWritesMissionCommand(input.command, target, cwd);
  }
  if (tool === 'codemode' && record(input) && typeof input.code === 'string') {
    return codemodeWritesMissionCommand(input.code, target, cwd);
  }
  return false;
}

/**
 * A call that can change the contract: an edit or write of the file, a shell command naming it that is not read-only,
 * or any other tool (codemode, subagents) naming it. Searches, reads and prose such as a reload checkpoint never are.
 */
export function touchesContract({ tool, input, cwd }: { tool: string; input: unknown; cwd?: string }, contractDir?: string) {
  const target = liveTarget(contractDir);
  if (reads.has(tool) || prose.has(tool) || diagnostic({ session: '', cwd: '', tool, input })) return false;
  if (tool === 'edit' || tool === 'write') return record(input) && typeof input.path === 'string' && target(input.path, cwd);
  if ((tool === 'bash' || tool === 'shell_start') && record(input) && typeof input.command === 'string') return shellWritesContract(input.command, target, cwd);
  if (tool === 'codemode' && record(input) && typeof input.code === 'string') return codemodeWritesContract(input.code, target);
  return namesContract(input);
}
const subagentInspection = new Set(['list', 'models', 'guide', 'status', 'validate']);
const tempPath = /^(?:[a-zA-Z]:[\\/](?:tmp|temp)[\\/]|\/tmp\/|\/c\/tmp\/|\$\{?(?:TMP|TEMP|TMPDIR)\b|%TEMP%)/i;


function recursiveDelete(command: string) {
  for (const segment of command.split(/[;&|\n]+/)) {
    const words = segment.trim().split(/\s+/).map(word => word.replace(/^['"]|['"]$/g, ''));
    const at = words.findIndex(word => /^(?:rm|Remove-Item|ri|rmdir|rd)$/i.test(word));
    if (at < 0) continue;
    const args = words.slice(at + 1);
    const flags = args.filter(arg => /^[-/]/.test(arg) && !tempPath.test(arg));
    if (!flags.some(flag => /^-[a-zA-Z]*[rR]|^--recursive$|^-Recurse$|^\/s$/i.test(flag))) continue;
    const targets = args.filter(arg => !flags.includes(arg));
    if (!targets.length || !targets.every(target => tempPath.test(target))) return true;
  }
  return false;
}


function riskClass({ tool, input, cwd }: Invocation, contractDir?: string) {

  if (touchesContract({ tool, input, cwd }, contractDir)) return CONTRACT_CHANGE;
  if (touchesMissionCommand({ tool, input, cwd }, contractDir)) return MISSION_COMMAND_CHANGE;
  if (tool === 'spawn' && planSpawn(input)) return undefined;
  if (tool === 'tell' && record(input) && typeof input.id === 'string' && typeof input.message === 'string') return undefined;
  if (tool === 'codemode' && record(input) && typeof input.code === 'string' && paidDelegationCode(input.code)) return 'paid model call';
  if (paidTools.has(tool)) return record(input) && typeof input.action === 'string' && subagentInspection.has(input.action) ? undefined : 'paid model call';
  if (tool === 'browser_harness') return browserConsentEffect(input) ? 'consent click' : undefined;
  const text = record(input) && typeof input.command === 'string' && (tool === 'bash' || tool === 'shell_start') ? input.command
    : record(input) && typeof input.code === 'string' && tool === 'codemode' ? input.code : undefined;
  return text === undefined ? undefined : shellRisk(text, tool === 'codemode');
}


function shellRisk(text: string, script: boolean) {
  if (recursiveDelete(text)) return 'recursive delete';
  if (productionWriteHost(text)) return 'production write';
  if ((script ? scriptCommands(text) : [text]).some(databaseDestructive)) return 'database destructive';
  const external = (script ? scriptCommands(text) : [text]).flatMap(externalEffectsOf);
  if (external.some(e => e.action === 'message')) return 'third-party message';
  if (external.length) return 'production write';
  if (/\bgh\s+pr\s+merge\b[^;&|\n]*\s--admin\b/.test(text)) return 'merge bypassing CI';
  if (runsDeploy(text)) return 'deploy';
  return riskClasses.find(([, pattern]) => pattern.test(text))?.[0];
}


function fileChange(tool: string, input: unknown): string | undefined {
  if ((tool !== 'edit' && tool !== 'write') || !record(input) || typeof input.path !== 'string') return undefined;
  const delta = callDelta(tool, input);
  return `${tool} ${input.path.split(/[\\/]/).pop()}${delta ? ` (${deltaText(delta)})` : ''}`;
}

function summarize({ tool, input, cwd }: Invocation) {
  const where = cwd ? ` (in ${cwd.replaceAll('\\', '/').split('/').filter(Boolean).at(-1)})` : '';
  const text = record(input) && typeof input.command === 'string' ? input.command
    : fileChange(tool, input) ?? (record(input) && typeof input.code === 'string' ? `${tool} script`
      : record(input) ? [tool, input.action, input.agent, input.name].filter(part => typeof part === 'string').join(' ') : tool);
  const line = text.replace(/\s+/g, ' ').trim();
  return (line.length > 120 ? `${line.slice(0, 119)}…` : line) + where;
}

/** The exact invocation, untruncated: a command or script verbatim, other arguments as JSON, plus its directory. */
export function describeInvocation({ tool, input, cwd }: Invocation) {
  const body = record(input) && typeof input.command === 'string' ? input.command
    : record(input) && typeof input.code === 'string' ? input.code
      : JSON.stringify(input, null, 2) ?? String(input);
  return `${tool}${cwd ? ` (em ${cwd.replaceAll('\\', '/')})` : ''}:\n${body}`;
}

const REASONS: Record<string, string> = {
  push: 'publica commits no remoto', publish: 'publica um pacote ou mescla um PR', 'global install': 'instala algo na máquina inteira', discard: 'descarta trabalho que não volta',
  'paid model call': 'gasta cota ou dinheiro com modelos', 'recursive delete': 'apaga uma árvore de arquivos', 'production write': 'escreve em produção', 'database destructive': 'altera ou apaga dados de um banco',
  'third-party message': 'manda mensagem para outra pessoa', 'merge bypassing CI': 'mescla sem esperar o CI', deploy: 'faz deploy em produção', 'consent click': 'dá consentimento em uma página', [CONTRACT_CHANGE]: 'muda o contrato de autonomia', [MISSION_COMMAND_CHANGE]: 'muda um comando em mission.md',
};
const reasonOf = (tool: string, kind?: string) => (kind && REASONS[kind]) || `a chamada de ${tool} exige aprovação`;

function targetsOf({ tool, input }: Invocation): string[] {
  if (!record(input)) return [];
  if ((tool === 'edit' || tool === 'write') && typeof input.path === 'string') return [input.path.replaceAll('\\', '/')];
  const root = typeof input.command === 'string' ? /\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)/.exec(input.command)?.[1]?.replace(/^['"]|['"]$/g, '') : undefined;
  return root ? [root.replaceAll('\\', '/')] : [];
}

const pushMain = /^git -C (\S+) push origin main$/;


function pushRoot(path: string) {
  const root = path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
  return /^[a-z]:(\/[a-z0-9_-][a-z0-9._-]*)+$/.test(root) && !root.split('/').some(part => part === '.' || part === '..') ? root : undefined;
}


function standingPushRoot({ tool, input }: Invocation) {
  if (tool !== 'bash' || !record(input) || typeof input.command !== 'string') return;
  if (!Object.keys(input).every(key => key === 'command' || (key === 'timeout' && typeof input.timeout === 'number'))) return;
  const match = pushMain.exec(input.command);
  return match ? pushRoot(match[1]) : undefined;
}


function standingKey(call: Invocation) {
  if (call.tool === 'subagent') return 'paid-subagents';
  const root = standingPushRoot(call);
  return root && `push:${root}`;
}


function sessionAllowKey(call: Invocation) {
  const root = standingPushRoot(call);
  return root && `push:${root}`;
}

function standingKeys(text: string) {
  if (text === 'approve-standing paid-subagents') return ['paid-subagents'];
  const match = /^approve-standing push-main((?: \S+)+)$/.exec(text);
  const roots = match?.[1].trim().split(' ').map(pushRoot) ?? [];
  return roots.length > 0 && roots.length <= 16 && roots.every(Boolean) ? roots.map(root => `push:${root}`) : undefined;
}

/** One-shot tool approval, not a shell sandbox or an authorization inferred from conversation. */
export class EffectApprovals {
  private readonly pending = new Map<string, Pending>();
  private readonly standing = new Map<string, Set<string>>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxPending: number;
  private readonly mode: ApprovalMode;
  private readonly onSettled: (token: string, outcome: Settled) => void;
  private readonly contractDir: () => string | undefined;

  constructor({ now = Date.now, ttlMs = 30 * 60_000, maxPending = 32, mode = 'all', onSettled = () => {}, contractDir = () => undefined }: Options = {}) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 256) throw new Error('Invalid approval bounds');
    this.now = now; this.ttlMs = ttlMs; this.maxPending = maxPending; this.mode = mode; this.onSettled = onSettled; this.contractDir = contractDir;
  }
  /** Drops a call; one still waiting for the operator reports how it stopped waiting. */
  private drop(token: string, outcome: Exclude<Settled, 'approved'>) {
    const entry = this.pending.get(token);
    this.pending.delete(token);
    if (entry && !entry.approved) this.onSettled(token, outcome);
  }
  /** Session lifecycle reset: one-shot approvals and standing grants end together. */
  clear() { [...this.pending.keys()].forEach(token => this.drop(token, 'expired')); this.standing.clear(); }
  private expire() {
    [...this.pending].forEach(([token, entry]) => { if (this.now() >= entry.expires) this.drop(token, 'expired'); });
  }
  admit(call: Invocation): Refusal | undefined {
    this.expire();
    let serialized: string;
    try {
      serialized = JSON.stringify(jsonValue(call));
      if (serialized.length > 128 * 1024) throw new Error('Arguments exceed approval size limit');
    } catch {
      return { block: true, reason: 'Not executed: effect approval requires bounded, finite plain JSON arguments.' };
    }
    if (diagnostic(call)) return;
    const kind = this.mode === 'risk' ? riskClass(call, this.contractDir()) : undefined;
    if (this.mode === 'risk' && !kind) return;
    const key = standingKey(call);
    if (key && this.standing.get(call.session)?.has(key)) return;
    const fingerprint = createHash('sha256').update(serialized).digest('hex');
    for (const [token, entry] of this.pending) {
      if (entry.fingerprint !== fingerprint) continue;
      if (entry.approved) { this.pending.delete(token); return; }
      return this.refusal(call.tool, token, kind);
    }
    if (this.pending.size >= this.maxPending) return { block: true, reason: 'Not executed: effect approval capacity reached. Wait for expiry or session reset; do not dispatch a substitute action.' };
    const token = randomBytes(12).toString('hex');
    const now = this.now();
    this.pending.set(token, { session: call.session, fingerprint, expires: now + this.ttlMs, approved: false, tool: call.tool, kind, summary: summarize(call), detail: describeInvocation(call), created: now, reason: reasonOf(call.tool, kind), targets: targetsOf(call), ...(kind === 'push' ? { standing: sessionAllowKey(call) } : {}) });
    return this.refusal(call.tool, token, kind);
  }
  private refusal(tool: string, token: string, kind?: string): Refusal {
    return { block: true, token, reason: `Not executed: ${tool}${kind ? ` is a ${kind} effect and` : ''} requires approval of this exact invocation. Inspect its arguments in the tool transcript. No nested calls, retries or changed arguments are authorized. The operator approves it once by typing /approve (or exactly: approve-effect ${token}), or drops it with /deny. If another route reaches the goal without approval, take it instead; this request stays pending until the operator decides or it expires. Otherwise tell them in one line what this call does and wait.` };
  }
  /** Calls of this session still waiting on the operator, newest first. */
  pendingFor(session: string): PendingApproval[] {
    this.expire();
    return [...this.pending].filter(([, entry]) => entry.session === session && !entry.approved)
      .sort(([, a], [, b]) => b.created - a.created)
      .map(([token, { tool, kind, summary, detail, expires, reason, targets, standing }]) => ({ token, tool, kind, summary, detail, expires, reason, ...(targets.length ? { targets } : {}), ...(standing ? { sessionAllow: `git -C ${standing.slice('push:'.length)} push origin main` } : {}) }));
  }
  /** Approves one call and drops the older calls it superseded: the model was told to wait, so they were abandoned. */
  private grant(token: string) {
    const entry = this.pending.get(token)!;
    entry.approved = true;
    this.onSettled(token, 'approved');
    [...this.pending].forEach(([key, other]) => { if (other.session === entry.session && !other.approved && other.created <= entry.created && key !== token) this.drop(key, 'superseded'); });
  }
  /** The contract's approval of one pending call; unlike the operator's, it leaves the other pending calls waiting. */
  approveByContract(session: string, token: string) {
    const entry = this.pending.get(token);
    if (!entry || entry.session !== session || entry.approved) return false;
    entry.approved = true;
    this.onSettled(token, 'approved');
    return true;
  }
  /** Operator `/approve`: approves the newest pending call of this session once. */
  approveLatest(session: string, source: string): PendingApproval | undefined {
    if (source !== 'interactive') return;
    const latest = this.pendingFor(session)[0];
    if (latest) this.grant(latest.token);
    return latest;
  }
  /**
   * The operator's Slack reply to one approval post: approves (like `/approve`) or drops that exact pending call.
   * Only the Slack bridge calls it, for a human reply from the configured operator in that post's DM thread.
   */
  decideFromPhone(session: string, token: string, approve: boolean): boolean {
    this.expire();
    const entry = this.pending.get(token);
    if (!entry || entry.session !== session || entry.approved) return false;
    if (approve) this.grant(token); else this.drop(token, 'denied');
    return true;
  }
  /**
   * The operator's phone tap on "Aprovar nesta sessão": approves this call and allows that exact push command for the
   * rest of the session. Refused (nothing approved, nothing allowed) for any call that is not an exact push to main.
   */
  allowSessionFromPhone(session: string, token: string): boolean {
    this.expire();
    const entry = this.pending.get(token);
    if (!entry || entry.session !== session || entry.approved || !entry.standing) return false;
    this.standing.set(session, new Set([...(this.standing.get(session) ?? []), entry.standing]));
    this.grant(token);
    return true;
  }
  /** Operator `/deny`: drops every pending call of this session. */
  deny(session: string, source: string): PendingApproval[] {
    if (source !== 'interactive') return [];
    const dropped = this.pendingFor(session);
    for (const { token } of dropped) this.drop(token, 'denied');
    return dropped;
  }
  /** `embedded`: a token inside other text, never an approval (it may be pasted transcript). */
  approve(session: string, source: string, text: string): 'approved' | 'standing' | 'invalid' | 'ignored' | 'embedded' {
    if (source !== 'interactive') return 'ignored';
    if (text.trim().startsWith('approve-standing ')) {
      const keys = standingKeys(text.trim());
      if (!keys) return 'invalid';
      this.standing.set(session, new Set([...(this.standing.get(session) ?? []), ...keys]));
      return 'standing';
    }
    const match = /^approve-effect ([a-f0-9]{24})$/.exec(text.trim());
    if (!match) return /\bapprove-effect [a-f0-9]{24}\b/.test(text) ? 'embedded' : 'ignored';
    this.expire();
    const entry = this.pending.get(match[1]);
    if (!entry || entry.session !== session || entry.approved) return 'invalid';
    this.grant(match[1]);
    return 'approved';
  }
}
