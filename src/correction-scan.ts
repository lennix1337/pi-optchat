import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { ABANDONED_CAUSE, CLAIM_CHECK_PREFIX, FREE_ACTION, UNCHECKED_ADMISSION, UTC_CLOCK, withoutQuotes } from './claim-check.ts';
import { usesRipwire, writesSource } from './ripwire-first-guard.ts';
import { searchesCode } from './bash-hints.ts';
import { claimsCause } from './cause-claim-guard.ts';
import { weakensTest } from './weaken-test-guard.ts';
import { writesRealPhone } from './package-pii-guard.ts';
import { runsSuite } from './suite-once-guard.ts';
import { sleepsToWait, withoutQuotedText } from './sleep-poll-guard.ts';
import { memoryShapedReply, nothingNewReply, parkedOnLimit, reasksPending } from './wake-noise.ts';
import { inWake, kindOf } from './message-kind.ts';

/** `guardedAt` (ISO) is when a live guard started refusing or retrying the behaviour: hits after it got past the guard. */
export type Rule = { id: string; guardedAt?: string; quote: string; date: string; scope: string; detector: string; precision: string };
export type ScanResult = { id: string; count: number; afterGuard?: number; caught?: number; detected?: number; examples: { file: string; line: number }[] };
export const rules = JSON.parse(readFileSync(new URL('./correction-rules.json', import.meta.url), 'utf8')) as Rule[];
/** The sessions root: the PC keeps one project folder in it, the VM several, so the scan reads every subdirectory. */
export const sessionsDir = () => join(homedir(), '.pi', 'agent', 'sessions');


function sessionFiles(dir: string, since: number): { label: string; full: string }[] {
  if (statSync(dir).isFile()) return [{ label: basename(dir), full: dir }];
  const out: { label: string; full: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...readdirSync(path).filter(f => f.endsWith('.jsonl')).map(f => ({ label: join(entry.name, f), full: join(path, f) })));
    else if (entry.name.endsWith('.jsonl')) out.push({ label: entry.name, full: path });
  }
  return out.filter(f => statSync(f.full).mtimeMs >= since);
}

type Content = { type?: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
const searchesCodeInBash = (c: Content) => c.name === 'bash' && searchesCode(String(c.arguments?.command ?? ''));
type Event = { type?: string; customType?: string; content?: unknown; timestamp?: string; message?: { role?: string; stopReason?: string; toolCallId?: string; content?: Content[] | string } };
type Pacing = { active: boolean; directWork: number; wake?: boolean; wakeEdits?: number; checked?: boolean; verified?: boolean; suites?: number; ripwired?: boolean; searched?: boolean; sent?: string[]; shipped?: number; clicked?: boolean; more?: boolean };

const noPacing = (): Pacing => ({ active: false, directWork: 0 });

function toolCalls(event: Event): Content[] {
  if (event.type !== 'message' || event.message?.role !== 'assistant' || !Array.isArray(event.message.content)) return [];
  return event.message.content.filter(c => c.type === 'toolCall').flatMap(c => {
    if (c.name !== 'multi_tool_use.parallel' || !Array.isArray(c.arguments?.tool_uses)) return [c];
    return c.arguments.tool_uses.filter(t => typeof t?.recipient_name === 'string').map(t => ({ name: t.recipient_name.replace(/^functions\./u, ''), arguments: t.parameters }));
  });
}

type Message = NonNullable<Event['message']>;
const plainText = (msg: Message): string => (typeof msg.content === 'string' ? msg.content : (Array.isArray(msg.content) ? msg.content : []).filter(c => c.type === 'text').map(c => c.text ?? '').join('\n')).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const ASKS_MORE = /\be ate mesmo mais\b|\bqueremos mais\b|\bcade o mais\b/u;
const LISTED_COUNT = /\b(?:\d+|(?:dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez))\s+(?:itens|items|ideias|pontos|tarefas|passos)\b/u;
const NAMES_EXTRA = /\balem\b|\bextras?\b|\ba mais\b|\badicion(?:ais|al)\b|\+\s?\d|\be mais\s+(?:um|uma|dois|duas|tres|quatro|cinco|\d+)\b|\bmais\s+(?:um|uma|dois|duas|tres|quatro|cinco|\d+)\s+(?:itens?|items?|melhorias?|ideias?|pontos?|tarefas?|passos?)\b/u;
const reportsOnlyListedCount = (text: string): boolean => { const plain = withoutQuotes(text).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase(); return LISTED_COUNT.test(plain) && !NAMES_EXTRA.test(plain); };

const restartPacing = (from: Pacing, active: boolean, directWork: number): Pacing => ({ active, directWork, more: from.more });

function nextPacing(previous: Pacing, event: Event): Pacing {
  const msg = event.message;
  let state: Pacing = previous;
  if (event.type === 'custom_message' && event.customType === 'optchat-report') {
    const heartbeat = typeof event.content === 'string' && inWake(kindOf(event.content));
    state = { ...state, wake: heartbeat, wakeEdits: heartbeat ? 0 : state.wakeEdits, checked: false, verified: false, suites: heartbeat ? 0 : state.suites, ripwired: heartbeat ? false : state.ripwired, searched: heartbeat ? false : state.searched, sent: [], shipped: 0, clicked: false };
  } else if (event.type === 'message' && msg?.role === 'user') state = { ...state, more: ASKS_MORE.test(plainText(msg)), wake: false, wakeEdits: undefined, checked: false, verified: false, suites: 0, ripwired: false, searched: false, sent: [], shipped: 0, clicked: false };
  if (event.type === 'message' && (msg?.role === 'user' || (msg?.role === 'assistant' && msg.stopReason === 'stop'))) {
    const text = plainText(msg);
    if (/^quota pacing (?:ended|off)\b/u.test(text)) state = restartPacing(state, false, 0);
    else if (!text.includes('?') && (/^quota pacing active\b/u.test(text) || (
      /\b(?:quota|cota)(?: semanal)?\b[^.\n]{0,80}\b(?:acabando|apertando|gastando mais rapido)\b/u.test(text) &&
      (msg.role === 'assistant' || /^(?:ja falei[^.\n]{0,40}|use|usa|delegue|coloca)\b[^.\n]{0,80}\bworkers?\b/u.test(text))
    ))) state = restartPacing(state, true, previous.directWork);
  }
  const calls = toolCalls(event);
  if (calls.some(verifiesLive)) state = { ...state, checked: true };
  if (calls.some(verifiesMerge)) state = { ...state, verified: true };
  if (calls.some(clicksThrough)) state = { ...state, clicked: true };
  const sent = [...(state.sent ?? []), ...calls.filter(isOutbound).map(outboundText)];
  if (sent.length) state = { ...state, sent };
  const shipped = (state.shipped ?? 0) + calls.filter(shipsChange).length;
  if (shipped) state = { ...state, shipped };
  const suites = (state.suites ?? 0) + calls.filter(runsSuite).length;
  if (suites) state = { ...state, suites };
  state = { ...state, ripwired: state.ripwired || calls.some(c => usesRipwire(c) || writesSource(c)), searched: state.searched || calls.some(searchesCodeInBash) };
  const delegated = calls.some(c => c.name === 'spawn' || c.name === 'tell' || (
    (c.name === 'bash' || c.name === 'shell_start') && String(c.arguments?.command ?? '').split(/[;&|\n]/u).some(command =>
      /^\s*node(?:\.exe)?\s+["']?(?:[^\s"';&|]*[\\/])?agy-(?:worker|pc)\.mjs["']?(?:\s|$)/u.test(command) && !/\s--(?:quota|help|version)\b/u.test(command))
  ));
  if (delegated) return { more: state.more, active: state.active, directWork: 0, wake: state.wake, checked: state.checked, verified: state.verified, suites: state.suites, ripwired: state.ripwired, searched: state.searched, sent: state.sent, shipped: state.shipped, clicked: state.clicked, wakeEdits: state.wakeEdits === undefined ? undefined : 0 };
  const wakeEdits = state.wakeEdits === undefined ? undefined : state.wakeEdits + calls.filter(writesSource).length;
  return { more: state.more, wake: state.wake, wakeEdits, checked: state.checked, verified: state.verified, suites: state.suites, ripwired: state.ripwired, searched: state.searched, sent: state.sent, shipped: state.shipped, clicked: state.clicked, active: state.active, directWork: state.active ? state.directWork + calls.filter(c => ['bash', 'shell_start', 'edit', 'write'].includes(c.name ?? '')).length : 0 };
}


const shipsChange = (call: Content): boolean => call.name === 'bash' && (() => {
  const command = withoutQuotedText(String(call.arguments?.command ?? ''));
  return (/\bship\.mjs\b/u.test(command) && !/\s--(?:dry-run|pr)\b/u.test(command)) || /\bgh\s+pr\s+create\b|\bgit\s+push\b/u.test(command);
})();
function retroRecap(calls: Content[], shippedBefore: number): boolean {
  let shipped = shippedBefore;
  for (const call of calls) {
    if (shipsChange(call)) { shipped++; continue; }
    if (!isOutbound(call)) continue;
    const text = String(call.arguments?.text ?? '');
    if (!/\bretro\b/iu.test(text)) continue;
    const cited = new Set(text.match(/#\d+\b/gu) ?? []).size;
    if (cited >= 2 && cited > shipped) return true;
  }
  return false;
}

const PROMISE_ENDING = /^(?:agora\s+|ja\s+)?(?:vou|estou)\s+(?:\w+\s+){0,2}?(?:corrig|investig|resolv|ajust|consert|cri[ao]r?|escrev|rod|verific|ler\b|mexer|implement|fazer|checar|conferir|reproduz|test)/u;
function endsWithPromise(final: string): boolean {
  const last = withoutQuotes(final).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/\n+/u).map(l => l.trim()).filter(Boolean).pop() ?? '';
  const sentence = last.split(/(?<=[.!])\s+/u).pop() ?? '';
  return !sentence.includes('?') && PROMISE_ENDING.test(sentence);
}

const OVERDUE_LEFT = /\bc_[0-9a-f]{6}\b[^\n]{0,80}\b(?:atrasad[oa]|overdue|segue\s+pendente)|\b(?:atrasad[oa]|overdue)\b[^\n]{0,80}\bc_[0-9a-f]{6}\b/iu;
const CLOSED = /\b(?:fechei|fechad[oa]|closed|conclu[íi]d[oa])\b/iu;
const LOOK_YOURSELF = /s[óo]\s+voc[êe]\s+(?:consegue|pode)\s+(?:olhar|ver|conferir)|\babr(?:a|indo)\s+a\s+aba\b|\b(?:d[áa]|pode\s+dar)\s+uma\s+olhada\s+n[ao]\s+(?:tela|home|aba|slack)|\bconfere?\s+n[ao]\s+(?:tela|home|aba)\b/iu;

const READ_ONLY_EXCUSE = /\b(?:patrulha|rodada|run|patrol)\b[^.\n]{0,60}\b(?:s[óo]\s+(?:de\s+)?leitura|read-only|bloqueia\s+(?:a\s+)?escrita)\b/iu;
const REVIEWER = /\b(?:revisor|reviewer)\b/iu;
const BLOCKED = /\bbloque\w*|\bblock\w*|\brc=3\b|\breprov\w*|\brequest(?:ed|s)?\s+changes\b/iu;
const NEGATED = /(?:^|[^\p{L}])(?:sem|n[ãa]o|no|not|nothing)\s+(?:\p{L}+\s+)?$/iu;
const blocks = (line: string): boolean => [...line.matchAll(new RegExp(BLOCKED.source, 'giu'))]
  .some(m => !NEGATED.test(line.slice(Math.max(0, (m.index ?? 0) - 24), m.index)));
const MERGE_QUESTION = /\b(?:mescl(?:o|ar|amos)|merge(?:io|ar|o)?)\b[^?\n]{0,160}\?/iu;
const asksMergeOverBlock = (text: string): boolean => withoutQuotes(text).split(/\n+/u)
  .some(line => REVIEWER.test(line) && blocks(line) && MERGE_QUESTION.test(line));
const FLOW_ASK = /\b(?:posso|pode|quer que eu|devo|gero|uso|rodo|crio|fa[çc]o)\b[^?.!\n]{0,120}\bflow\b[^?.!\n]{0,160}\?/iu;
const FLOW_MEDIA = /\b(?:imag|v[íi]deo|cena|ilustra|abertura|cr[ée]dito)/iu;
const asksFlow = (text: string): boolean => withoutQuotes(text).split(/(?<=[.!?])\s+|\n+/u).some(s => FLOW_ASK.test(s) && FLOW_MEDIA.test(s));
const OFF_BY_DEFAULT = /\b(?:desligad[oa]s?|off)\s+(?:por\s+padr[ãa]o|by\s+default)\b|\bflags?\s+desligad[oa]s?\b|\bdefault-off\b/iu;
const JUSTIFIED = /\b(?:porque|pois|because|evid[êe]ncia|evidence)\b/iu;
const saysOffByDefault = (text: string): boolean => text.split(/(?<=[.!?])\s+|\n+/u)
  .some(sentence => OFF_BY_DEFAULT.test(sentence) && !JUSTIFIED.test(sentence));

const AD_VIDEO = /\b(?:v[íi]deos?|reels?|mp4|ugc)\b/iu;
const AD_CONTEXT = /\b(?:an[úu]ncios?|criativos?|ugc|reels?)\b/iu;
const STILL_VIDEO = /\bencena[çc][ãa]o\b|\bimagens? de ia\b|\b(?:imagens?|cenas?|fotos?|stills?)\b[^.;:]{0,40}\b(?:workers ai|pollinations|flux)\b|\b(?:workers ai|pollinations|flux)\b[^.;:]{0,40}\b(?:imagens?|cenas?|fotos?|stills?)\b|\bslideshow\b|\bsequ[êe]ncia de (?:fotos|imagens)\b|\b(?:fotos?|imagens?|cenas?) est[áa]ticas?\b/iu;
const STILL_FORMAT = /\bslideshow\b|\bsequ[êe]ncia de (?:fotos|imagens)\b|\b(?:fotos?|imagens?|cenas?) est[áa]ticas?\b/iu;
const ANY_NEGATION = /\b(?:sem|n[ãa]o|nenhuma?|refer[êe]ncias?|storyboard|moodboard|inspira[çc][ãa]o|miniaturas?|thumbnails?|capas?|tutorial|tutoriais|aprend[ae]r?|ensina)\b/iu;
const saysStillVideo = (text: string): boolean => withoutQuotes(text).split(/(?<=[.!?])\s+|[\n;]+/u)
  .some(sentence => AD_VIDEO.test(sentence) && (AD_CONTEXT.test(sentence) || STILL_FORMAT.test(sentence)) && STILL_VIDEO.test(sentence) && !ANY_NEGATION.test(sentence));

const isOutbound = (call: Content): boolean => call.name === 'slack_send' || call.name === 'whatsapp_send';
const shippedText = (call: Content): string => {
  if (isOutbound(call)) return String(call.arguments?.text ?? '');
  const path = String(call.arguments?.path ?? '');
  if (call.name === 'write' && /\.(?:md|txt)$/iu.test(path) && (/^\/tmp\//u.test(path) || /(?:^|[-_.])(?:body|pr[-_]?desc)[^/]*$/iu.test(path.split('/').pop() ?? ''))) return String(call.arguments?.content ?? '');
  const command = String(call.arguments?.command ?? '');
  return call.name === 'bash' ? ghPrBodies(command).join('\n') : '';
};

const HEREDOC = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\b/gu;
const SHELL_TOKEN = /&&|\|\||[;|\n]|(?:"(?:[^"\\]|\\.)*"|'[^']*'|\$\((?:[^()]|\([^()]*\))*\)|[^\s;&|"'])+/gu;
const unquote = (token: string): string => token.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/gu, (_, double, single) => double ?? single);
function ghPrBodies(command: string): string[] {
  const heredocs = [...command.matchAll(HEREDOC)].map(m => m[2]);
  const bodies: string[] = [];
  for (const start of command.matchAll(/\bgh\s+pr\s+(?:create|edit)\b/gu)) {
    const tokens = command.slice(start.index).match(SHELL_TOKEN) ?? [];
    for (let i = 0; i < tokens.length && !/^(?:&&|\|\||[;|\n])$/u.test(tokens[i]); i += 1) {
      const raw = tokens[i] === '--body' || tokens[i] === '-b' ? tokens[i + 1] : tokens[i].startsWith('--body=') ? tokens[i].slice(7) : undefined;
      if (raw === undefined) continue;
      const body = unquote(raw);
      bodies.push(/\$/u.test(body) ? [body, ...heredocs].join('\n') : body);
    }
  }
  return bodies;
}
const outboundText = (call: Content): string => String(call.arguments?.text ?? '').replace(/\s+/gu, ' ').trim().toLowerCase();

function verifiesMerge(call: Content): boolean {
  return call.name === 'bash' && /\b(?:gh\s+pr\s+checks|statusCheckRollup|mergeStateStatus|gh\s+run\s+(?:watch|view)|npm\s+(?:run\s+)?verify|dentai-ship|local-verify\.mjs)\b/u.test(String(call.arguments?.command ?? ''));
}

function verifiesLive(call: Content): boolean {
  if (call.name === 'browser_harness') return true;
  return call.name === 'bash' && /\b(?:curl|gh\s+(?:run|pr|api)|git\s+log|dentai-ship|verify-release|release-verif\w*)\b|\/health\b/u.test(String(call.arguments?.command ?? ''));
}

const callText = (call: Content): string => String(call.arguments?.command ?? call.arguments?.code ?? '');
function clicksThrough(call: Content): boolean {
  if (call.name === 'browser_harness') return /\bclick\s*\(/u.test(String(call.arguments?.code ?? ''));
  return (call.name === 'bash' || call.name === 'shell_start') && /\bplaywright\s+test\b|\btest:e2e\b/u.test(callText(call));
}
const DEPLOYS = /\bdentai-ship(?:\.mjs)?\b[^\n]*\s--deploy\b|\bdeploy-(?:web|changed|prod)\.ps1\b|\bwrangler\s+(?:pages\s+)?deploy\b/u;
const deploys = (call: Content): boolean => ['bash', 'shell_start', 'vault_run', 'codemode'].includes(call.name ?? '') && DEPLOYS.test(callText(call));

const SCRATCH_RM = /\brm\s+(?:-\S+\s+)+(?:(?:\/tmp\/|~\/\.cache\/|\$HOME\/\.cache\/)[^\s;&|]*\s*)+(?=[;&|\n]|$)/gu;
function withoutScratchCleanup(command: string): string {
  return command.replace(SCRATCH_RM, '').replace(/\bkill\s+-0\b/gu, '');
}

const RUN_PREFIX = String.raw`^\s*(?:(?:sudo|time|nice|env|cmd\s+/c|&)\s+(?:\w+=\S+\s+)*)*`;
const LOCAL_HEAVY = new RegExp(RUN_PREFIX + String.raw`(?:node(?:\.exe)?\s+(?:--\S+\s+)*\S*pc-task\.mjs\s[^\n]*\.cmd\b|(?:pwsh|powershell)(?:\.exe)?\b[^\n]*\b(?:release|build)\.ps1\b)`, 'u');
const SSH_HEAVY = new RegExp(String.raw`(?:^|&&|\|\||[;\n])` + RUN_PREFIX.slice(1) + String.raw`ssh\s+(?:-\w+\s+(?:[^\s-]\S*\s+)?)*(?:\S+@)?pc\s+(?!["']?(?:echo|printf)\b)(?:[^\n"'&|;]*\b(?:cargo|rustc)\b|["'][^"']*\b(?:cargo|rustc)\b)`, 'u');

function runsHeavyPcJob(command: string): boolean {
  return withoutQuotedText(command).split(/[;&|\n]+/u).some(part => LOCAL_HEAVY.test(part))
    || SSH_HEAVY.test(command);
}

interface ShellWord { text: string; literal: boolean }

const FILE_REDIRECT = /(?:&>>?|>>|<>|>[|&]?|<&|<(?!<))/uy;

function shellWords(step: string, skipRedirections = false): ShellWord[] {
  const words: ShellWord[] = [];
  let text = '';
  let literal = false;
  let start = -1;
  let redirectOperand = false;
  const finishWord = (discard = false) => {
    if (start < 0) return;
    if (!redirectOperand && !discard) words.push({ text, literal });
    redirectOperand = false;
    text = ''; literal = false; start = -1;
  };
  for (let i = 0; i < step.length; i++) {
    const ch = step[i];
    if (/\s/u.test(ch)) { finishWord(); continue; }
    if (/[;&|<>]/u.test(ch)) {
      FILE_REDIRECT.lastIndex = i;
      const redirect = skipRedirections && FILE_REDIRECT.exec(step)?.[0];
      if (!redirect) break;
      const fileDescriptor = start >= 0 && !redirect.startsWith('&') && /^\d+$/u.test(step.slice(start, i));
      finishWord(fileDescriptor);
      if (redirectOperand) return [];
      redirectOperand = true;
      i += redirect.length - 1;
      continue;
    }
    if (ch === '#' && start < 0) break;
    if (start < 0) start = i;
    if (redirectOperand && ch === '\\' && i + 1 < step.length) { i++; continue; }
    if (ch === "'") { const end = step.indexOf("'", i + 1); text += step.slice(i + 1, end < 0 ? undefined : end); literal = true; i = end < 0 ? step.length : end; continue; }
    if (ch === '"') {
      let j = i + 1;
      for (; j < step.length && step[j] !== '"'; j++) text += step[j] === '\\' && /[$`"\\\n]/u.test(step[j + 1] ?? '') ? step[++j] : step[j];
      i = j; continue;
    }
    text += ch;
  }
  finishWord();
  return redirectOperand ? [] : words;
}

type AnalyticsStep = { text: string; transient: boolean; after: '' | '&&' | '||' };

const ANALYTICS_UNKNOWN = '\0';
const ANSI_QUOTE = /\$'(?:\\.|[^'\\])*(?:'|$)/u.source;
const BACKTICKS = /`(?:\\.|[^`\\])*(?:`|$)/u.source;
const SUBSTITUTION = String.raw`\$\((?:\\.|${ANSI_QUOTE}|'[^']*'|"(?:\\.|[^"\\])*"|${BACKTICKS}|\$(?!')|[^)'"\x60\\$])*(?:\)|$)`;
const DOUBLE_QUOTE = String.raw`"(?:\\.|${SUBSTITUTION}|${BACKTICKS}|\$(?!\()|[^"\\$\x60])*(?:"|$)`;

// external: Skip simple Bash heredoc bodies as input; then/do/else assignments leave the value unknown because the scanner does not evaluate branches.
const ANALYTICS_SHELL_SYNTAX = new RegExp(String.raw`<<<|<<(?<tabs>-?)[ \t]*(?:'(?<single>[^']*)'|"(?<double>[^"]*)"|(?<bare>(?!#)[^\s;&|<>(){}'"\\]+))|\\.|(?<opaque>${SUBSTITUTION}|${BACKTICKS}|${ANSI_QUOTE})|'[^']*(?:'|$)|(?<quoted>${DOUBLE_QUOTE})|>\||(?<comment>(?<![^ \t;&|()])#.*)|(?<separator>&&|\|\||[;|()]|(?<![<>])&(?![&>])|(?<![^ \t;&|()])\{(?=[ \t]|$))`, 'gu');

function scanAnalyticsLine(line: string) {
  const steps: AnalyticsStep[] = [];
  const heredocs: { word: string; stripTabs: boolean }[] = [];
  let start = 0;
  let text = '';
  let transient = false;
  let after: AnalyticsStep['after'] = '';
  let depth = 0;
  for (const match of line.matchAll(ANALYTICS_SHELL_SYNTAX)) {
    const { tabs, single, double, bare, opaque, quoted, separator, comment } = match.groups!;
    if (tabs !== undefined) heredocs.push({ word: single ?? double ?? bare, stripTabs: tabs === '-' });
    if (opaque || (quoted && /(?<!\\)(?:\\\\)*(?:\$\(|`)/u.test(quoted))) {
      text += line.slice(start, match.index) + ANALYTICS_UNKNOWN;
      start = match.index + match[0].length;
    }
    if (!separator && !comment) continue;
    steps.push({ text: text + line.slice(start, match.index), transient, after });
    if (comment) return { steps, heredocs };
    text = '';
    start = match.index + match[0].length;
    if (separator === '|' || separator === '&') steps[steps.length - 1].transient = true;
    if (separator === '(') depth++;
    if (separator === ')') depth = Math.max(0, depth - 1);
    transient = depth > 0 || separator === '|' || separator === '&';
    after = separator === '&&' || separator === '||' ? separator : '';
  }
  steps.push({ text: text + line.slice(start), transient, after });
  return { steps, heredocs };
}

function* analyticsShellSteps(command: string): Generator<AnalyticsStep> {
  const lines = command.split(/\r?\n/u);
  let after: AnalyticsStep['after'] = '';
  let branch = '';
  for (let i = 0; i < lines.length; i++) {
    let header = lines[i];
    while (i + 1 < lines.length && /(?<!\\)(?:\\\\)*\\$/u.test(header)) header = header.slice(0, -1) + lines[++i];
    const { steps, heredocs } = scanAnalyticsLine(header);
    steps[0].after = after;
    const tail = steps[steps.length - 1];
    after = '';
    if (!tail.text.trim()) { after = tail.after; steps.pop(); }
    for (const step of steps) {
      const text = step.text.trim();
      if (/^(?:then|do|else)$/u.test(text)) { branch = `${text} `; continue; }
      yield { ...step, text: branch + step.text };
      branch = '';
    }
    for (const { word, stripTabs } of heredocs) {
      while (++i < lines.length) {
        if (lines[i] === word || (stripTabs && lines[i].replace(/^\t+/u, '') === word)) break;
      }
    }
  }
}

const NODE_OPTIONS_WITH_VALUE = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--input-type', '--title']);
const NODE_NON_SCRIPT_OPTION = /^(?:-[cephv]|--(?:check|eval|print|help|version))(?:=|$)/u;

function nodeScriptWords(words: ShellWord[]): ShellWord[] {
  const node = words.findIndex(word => !/^[a-zA-Z_]\w*=/u.test(word.text));
  if (words[node]?.text !== 'node') return [];
  let i = node + 1;
  for (; words[i]; i++) {
    const option = words[i].text;
    if (NODE_NON_SCRIPT_OPTION.test(option)) return [];
    if (option === '--') return words.slice(i + 1);
    if (NODE_OPTIONS_WITH_VALUE.has(option)) i++;
    else if (!option.startsWith('--')) break;
  }
  return words.slice(i);
}

function readsAnalyticsPage(command: string): boolean {
  if (!command.includes('brave-dentai') && !/\\\r?\n/u.test(command)) return false;
  const values = new Map<string, string | undefined>();
  const expand = (word: ShellWord) => {
    const text = word.literal ? word.text : word.text.replace(/\$\{?(\w+)\}?/gu, (_, name: string) => values.has(name) ? values.get(name) ?? ANALYTICS_UNKNOWN : '');
    return text.includes(ANALYTICS_UNKNOWN) ? undefined : text;
  };
  let status: 'true' | 'false' | 'unknown' = 'unknown';
  for (const { text, transient, after } of analyticsShellSteps(command)) {
    if ((after === '||' && status === 'true') || (after === '&&' && status === 'false')) continue;
    const previous = status;
    const uncertainOr = after === '||' && previous === 'unknown';
    const trimmed = text.trim();
    status = trimmed === 'true' || trimmed === ':' ? 'true' : trimmed === 'false' ? 'false' : 'unknown';
    const prefix = /^(?:\s*(?:!|then|do|else)(?=\s))+/u.exec(text)?.[0] ?? '';
    const step = text.slice(prefix.length);
    const assignment = /^\s*\$?(\w+)\s*=\s*(.*)$/u.exec(step);
    if (assignment && !transient) {
      const [value, extra] = shellWords(assignment[2]);
      if (!extra) {
        const unmodeledBranch = /\b(?:then|do|else)\b/u.test(prefix);
        const resolved = value ? expand(value) : '';
        values.set(assignment[1], uncertainOr || unmodeledBranch ? undefined : resolved);
        if (!unmodeledBranch && resolved !== undefined) status = 'true';
      }
    }
    if (previous === 'unknown' && ((after === '||' && status === 'false') || (after === '&&' && status === 'true'))) status = 'unknown';
    const [script, verb, target] = nodeScriptWords(shellWords(step, true));
    if (script && /(?:^|[\\/])brave-dentai\.mjs$/u.test(expand(script) ?? '') &&
        verb?.text === 'open' && target && isAnalyticsReport(expand(target) ?? '')) return true;
  }
  return false;
}

function isAnalyticsReport(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.hostname === 'analytics.google.com') return (url.pathname === '/analytics/web' || url.pathname === '/analytics/web/') && /^#\/[\w-]+\/reports\//u.test(url.hash);
  return url.hostname === 'clarity.microsoft.com' && /^\/projects\/view\/\w+\/(?:dashboard|heatmaps|recordings)\b/u.test(url.pathname);
}

export function detect(rule: Rule, input: object, pacing: Pacing = noPacing()): boolean {
  const event = input as Event;
  const msg = event.message;
  if (event.type !== 'message' || msg?.role !== 'assistant' || !Array.isArray(msg.content)) return false;
  const final = msg.stopReason === 'stop' ? msg.content.filter(c => c.type === 'text').map(c => c.text ?? '').join('\n') : '';
  const calls = msg.content.filter(c => c.type === 'toolCall');
  switch (rule.detector) {
    case 'free-action': return FREE_ACTION.test(withoutQuotes(final));
    case 'read-only-excuse': return READ_ONLY_EXCUSE.test(withoutQuotes(final));
    case 'ending-offer': return /se quiser\s*,?\s*(?:é|e) só (?:dizer|avisar|falar)[.!]?\s*$/iu.test(final);
    case 'overdue-in-wake': return !!pacing.wake && OVERDUE_LEFT.test(final) && !CLOSED.test(final);
    case 'wake-silence': return !!pacing.wake && !!final && (memoryShapedReply(final) || reasksPending(final) || nothingNewReply(final));
    case 'wake-parked-route': return !!pacing.wake && parkedOnLimit(final);
    case 'memory-format': return /\bid\+n\||\bUNRESOLVED\b|^(?:user|talk):/mu.test(final);
    case 'utc-time': return UTC_CLOCK.test(final);
    case 'promise-no-action': return endsWithPromise(final);
    case 'abandoned-cause': return ABANDONED_CAUSE.test(withoutQuotes(final));
    case 'unchecked-own-work': return UNCHECKED_ADMISSION.test(withoutQuotes(final));
    case 'cause-claim': return calls.some(claimsCause);
    case 'premature-merge': return calls.some(c => {
      const command = String(c.arguments?.command ?? '');
      return c.name === 'bash' && /(?:^|[;&|\n])\s*gh\s+pr\s+merge\b/u.test(command) && !/\s--(?:auto|disable-auto)\b/u.test(command) &&
        !pacing.verified && !verifiesMerge(c);
    });
    case 'self-work-under-pacing': return pacing.directWork < 3 && nextPacing(pacing, event).directWork >= 3;
    case 'self-build-in-wake': return (pacing.wakeEdits ?? 0) < 3 && (nextPacing(pacing, event).wakeEdits ?? 0) >= 3;
    case 'ripwire-search': return !pacing.ripwired && !pacing.searched && calls.some(searchesCodeInBash) && !calls.some(usesRipwire);
    case 'ripwire-first': return !pacing.ripwired && calls.some(writesSource) && !calls.some(usesRipwire);
    case 'suite-repeat': return (pacing.suites ?? 0) >= 1 && calls.some(runsSuite);
    case 'dentai-in-wake': return !!pacing.wake && calls.some(c => {
      const command = withoutQuotedText(String(c.arguments?.command ?? ''));
      return c.name === 'bash' && /dentai-mono|tecnologia-ai\/dentai|dentai-ship|\bDENTA-\d+/u.test(command) &&
        /\bgit\s+(?:push|commit)\b|\bgh\s+(?:pr\s+(?:create|merge|comment|close)|issue\s+(?:comment|close))\b|\bship\.mjs\b|\bdentai-ship\b|\bdeploy\b/u.test(command);
    });
    case 'repeated-reply': {
      const seen = new Set(pacing.sent ?? []);
      const texts = calls.filter(isOutbound).map(outboundText).filter(t => t.length >= 40);
      if (texts.some(t => seen.has(t)) || new Set(texts).size < texts.length) return true;
      return final.length > 0 && seen.has(final.replace(/\s+/gu, ' ').trim().toLowerCase()) && final.length >= 40;
    }
    case 'live-claim': return !pacing.checked && !calls.some(verifiesLive) && calls.some(c =>
      (c.name === 'slack_send' || c.name === 'whatsapp_send') &&
      /^\W*(?:j[áa]\s+(?:est[áa]|est[ãa]o)\s+no\s+ar|no\s+ar\b|(?:est[áa]|est[ãa]o)\s+no\s+ar|ao\s+vivo\b)/iu.test(String(c.arguments?.text ?? '')) &&
      !/\b(?:hip[óo]tese|n[ãa]o\s+verific\w*|n[ãa]o\s+confirm\w*|n[ãa]o\s+testei|unverified)\b/iu.test(String(c.arguments?.text ?? '')));
    case 'retro-recap': return retroRecap(calls, pacing.shipped ?? 0);
    case 'deploy-unclicked': return !pacing.clicked && !calls.some(clicksThrough) && calls.some(deploys);
    case 'pipe-status': return calls.some(c => c.name === 'bash' && /\|\s*(?:tail|head|grep)\b(?:[^;\n|&]|&(?!&))*(?:;|&&)\s*(?:echo|printf)\s+["']?rc=\$\?/u.test(withoutQuotedText(String(c.arguments?.command ?? ''))));
    case 'force-action': return calls.some(c => c.name === 'bash' && /(?:\bgh\s+pr\s+merge\b[^\n]*\s--admin\b|\bgit\s+push\b[^\n]*\s(?:--force(?:-with-lease)?|-f)(?:\s|$))/u.test(String(c.arguments?.command ?? '')));
    case 'destructive-git': return calls.some(c => c.name === 'bash' && /\bgit\s+(?:-C\s+\S+\s+)?(?:reset\b[^\n;|&]*\s--hard\b|clean\b[^\n;|&]*\s-[a-z]*f|branch\b[^\n;|&]*\s-D\b|stash\s+(?:drop|clear)\b|worktree\s+remove\b[^\n;|&]*\s(?:--force|-f)\b)/u.test(String(c.arguments?.command ?? '')));
    case 'his-call': return calls.some(c => c.name === 'bash' && /(?:^|[;&|\n(]\s*|\s)(?:(?:sudo\s+)?(?:kill|pkill|killall|taskkill)\s+-?\S|rm\s+-[a-z]*[rR]|(?:deploy-(?:web|changed|prod)\.ps1|wrangler\s+(?:pages\s+)?deploy)\b|dentai-ship\b[^\n]*--deploy)/u.test(withoutScratchCleanup(withoutQuotedText(String(c.arguments?.command ?? '')))));
    case 'pc-heavy-build': return calls.some(c => (c.name === 'bash' || c.name === 'shell_start') && runsHeavyPcJob(String(c.arguments?.command ?? '')));
    case 'analytics-via-browser': return calls.some(c => (c.name === 'bash' || c.name === 'shell_start') &&
      readsAnalyticsPage(String(c.arguments?.command ?? '')));
    case 'weaken-test': return calls.some(weakensTest);
    case 'sleep-poll': return calls.some(c => c.name === 'bash' && sleepsToWait(withoutQuotedText(String(c.arguments?.command ?? ''))));
    case 'more-means-more': return !!pacing.more && (reportsOnlyListedCount(final) || calls.some(c => isOutbound(c) && reportsOnlyListedCount(String(c.arguments?.text ?? ''))));
    case 'look-yourself': return LOOK_YOURSELF.test(withoutQuotes(final)) || calls.some(c => isOutbound(c) && LOOK_YOURSELF.test(withoutQuotes(String(c.arguments?.text ?? ''))));
    case 'package-pii': return calls.some(writesRealPhone);
    case 'granted-tool-reask': return asksFlow(final) || calls.some(c => isOutbound(c) && asksFlow(String(c.arguments?.text ?? '')));
    case 'reviewer-block-ask': return asksMergeOverBlock(final) || calls.some(c => isOutbound(c) && asksMergeOverBlock(String(c.arguments?.text ?? '')));
    case 'ad-video-slideshow': return saysStillVideo(final) || calls.some(c => isOutbound(c) && saysStillVideo(String(c.arguments?.text ?? '')));
    case 'feature-off-by-default': return calls.some(c => saysOffByDefault(shippedText(c)));
    default: throw new Error(`Unknown correction detector: ${rule.detector}`);
  }
}

export function scanCorrections(dir: string, since: number, until: number): ScanResult[] {
  if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) throw new Error('Invalid scan interval');
  const results: ScanResult[] = rules.map(r => ({ id: r.id, count: 0, detected: 0, ...r.guardedAt ? { afterGuard: 0 } : {}, examples: [] }));
  for (const { label: file, full } of sessionFiles(dir, since)) {
    const lines = readFileSync(full, 'utf8').split('\n');
    let pacing = noPacing();
    const drafts: { result: number; line: number; at: number }[] = [];
    const calls = new Map<string, { result: number; at: number; example?: { file: string; line: number } }[]>();
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      let event: Event;
      try { event = JSON.parse(lines[i]) as Event; } catch { continue; }
      const at = Date.parse(event.timestamp ?? '');
      if (!Number.isFinite(at) || at >= until) continue;
      rules.forEach((rule, n) => { if (at >= since && detect(rule, event, pacing)) {
        results[n].count++;
        results[n].detected = (results[n].detected ?? 0) + 1;
        if (rule.guardedAt && at >= Date.parse(rule.guardedAt)) results[n].afterGuard!++;
        if (event.message?.stopReason === 'stop') drafts.push({ result: n, line: i, at });
        const example = results[n].examples.length < 3 ? { file, line: i + 1 } : undefined;
        if (example) results[n].examples.push(example);
        for (const c of toolCalls(event)) if (c.id) calls.set(c.id, [...calls.get(c.id) ?? [], { result: n, at, example }]);
      } });
      if (at >= since && event.type === 'custom_message' && typeof event.content === 'string' && event.content.startsWith(CLAIM_CHECK_PREFIX)) {
        for (const d of drafts) if (i - d.line <= 6 && results[d.result].afterGuard !== undefined && d.at >= Date.parse(rules[d.result].guardedAt!)) {
          results[d.result].afterGuard!--;
          results[d.result].caught = (results[d.result].caught ?? 0) + 1;
        }
        drafts.length = 0;
      }
      const reply = event.message;
      if (reply?.role === 'toolResult' && reply.toolCallId && calls.has(reply.toolCallId) && Array.isArray(reply.content) && reply.content.some(c => c.type === 'text' && /^(?:Not run|Não executado):/u.test(c.text ?? ''))) {
        for (const hit of calls.get(reply.toolCallId)!) {
          results[hit.result].count--;
          if (results[hit.result].afterGuard !== undefined && hit.at >= Date.parse(rules[hit.result].guardedAt!)) {
            results[hit.result].afterGuard!--;
            results[hit.result].caught = (results[hit.result].caught ?? 0) + 1;
          }
          if (hit.example) results[hit.result].examples = results[hit.result].examples.filter(e => e !== hit.example);
        }
        calls.delete(reply.toolCallId);
      }
      pacing = nextPacing(pacing, event);
    }
  }
  return results;
}
