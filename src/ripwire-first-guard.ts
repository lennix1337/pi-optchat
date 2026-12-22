import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { inWake, kindOf } from './message-kind.ts';
export type ToolUse = { name?: string; arguments?: Record<string, unknown> };

export function usesRipwire(call: ToolUse): boolean {
  return call.name === 'ripwire' || (call.name === 'bash' && /(?:^|[;&|\n(]\s*)(?:\S*[\\/])?ripwire(?:\.exe)?\s/u.test(String(call.arguments?.command ?? '')));
}

const PARENT_COMPONENT = /(?:^|\/)\.\.(?:\/|$)/u;
const SOURCE_EXTENSION = /[^\s&|;<>]\.(?:ts|tsx|js|mjs|json|md|py|cs|ps1|ya?ml)\b/u;
const SIMPLE_PREFIX = /^(?:[^'"`\\<#()\r\n]|'[^']*'|"(?:[^"\\`$]|\\.)*"|\\.)*(?:&&|;)/u;
const SCRATCH_HEREDOC = /^[ \t]*(?:cat[ \t]*>>?[ \t]*|tee(?:[ \t]+-a)?[ \t]+)(\/tmp\/[^\s<>|;&'"$`()\\*?\[\]{}]+)[ \t]*<<(-)?[ \t]*(?:'([^'\r\n]*)'|"([^"\\\r\n]*)"|([^\s<>|;&'"$`()\\]+))[ \t]*\r?$/u;
const SHELL_TOKENS = /#[^\n]*|(?<word>(?:[^\s<>;&|()'"\\]+|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S])+)|(?<redirect>&>>?|>>|>\||>&|>)|[^ \t\r]/gu;

const SUBSTITUTION = '\0';

type ShellQuote = '' | "'" | '"';
type ShellLayer = { end?: ')' | '}' | '`'; inspect: boolean; text: string; quote: ShellQuote; parens: number; wordStart: boolean };
const WORD_BREAK = /[ \t\r\n;&|<>()]/u;

function expansionAt(command: string, i: number, quote: ShellQuote, arithmetic: boolean) {
  if (quote === "'") return;
  if (command[i] === '`') return { end: '`', inspect: true, length: 1 } as const;
  const pair = command.slice(i, i + 2);
  if (pair === '$(') return { end: ')', inspect: command[i + 2] !== '(', length: 2 } as const;
  if (pair === '${') return { end: '}', inspect: false, length: 2 } as const;
  if (!quote && !arithmetic && (pair === '<(' || pair === '>(')) return { end: ')', inspect: true, length: 2 } as const;
}

function* shellLayers(command: string): Generator<string> {
  const layer = (end?: ShellLayer['end'], inspect = true): ShellLayer => ({ end, inspect, text: '', quote: '', parens: 0, wordStart: true });
  const stack = [layer()];
  for (let i = 0; i < command.length; i++) {
    const frame = stack[stack.length - 1];
    const c = command[i];
    if (c === '\\' && frame.quote !== "'") {
      frame.text += c + (command[++i] ?? '');
      if (command[i] !== '\n') frame.wordStart = false;
      continue;
    }
    if (frame.inspect && !frame.quote && c === '#' && frame.wordStart) {
      const newline = command.indexOf('\n', i);
      if (newline < 0) break;
      frame.text += '\n';
      i = newline;
      continue;
    }
    if (c === frame.end && (c === '`' || (!frame.quote && frame.parens === 0))) {
      stack.pop();
      if (frame.inspect) yield frame.text;
      continue;
    }
    const expansion = expansionAt(command, i, frame.quote, !frame.inspect && frame.end === ')');
    if (expansion) {
      stack.push(layer(expansion.end, expansion.inspect));
      i += expansion.length - 1;
      frame.text += SUBSTITUTION;
      frame.wordStart = false;
      continue;
    }
    if (!frame.quote && frame.end === ')') {
      if (c === '(') frame.parens++;
      if (c === ')') frame.parens--;
    }
    frame.quote = advanceQuote(frame.quote, c);
    frame.text += c;
    frame.wordStart = !frame.quote && WORD_BREAK.test(c);
  }
  for (const frame of stack) if (frame.inspect) yield frame.text;
}

function* layerRedirectTargets(command: string) {
  let wantsTarget = false;
  for (const { groups } of command.matchAll(SHELL_TOKENS)) {
    if (wantsTarget && groups?.word && !groups.word.includes(SUBSTITUTION)) {
      yield groups.word.replace(/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/gu,
        (_, single: string | undefined, double: string | undefined, escaped: string | undefined) =>
          single ?? double?.replace(/\\(["\\$`\n])/gu, (_, char: string) => char === '\n' ? '' : char) ?? (escaped === '\n' ? '' : escaped ?? ''));
    }
    wantsTarget = !!groups?.redirect && groups.redirect !== '>&';
  }
}

function* redirectTargets(command: string) {
  for (const layer of shellLayers(command)) yield* layerRedirectTargets(layer);
}

const OPTCHAT_STATE = String.raw`(?:~|\$HOME|/home/[^/\s]+|/Users/[^/\s]+)/\.optchat(?:/(?!\S*\.\.)\S*)?`;
const OPTCHAT_STATE_TARGET = new RegExp(`^${OPTCHAT_STATE}$`, 'u');
const OPTCHAT_STATE_CD = new RegExp(`^\\s*cd\\s+${OPTCHAT_STATE}\\s*(?:&&|;|\\n)`, 'u');
const NOTES = /\.(?:md|txt)$/u;

export function writesSource(call: ToolUse): boolean {
  if (call.name === 'edit' || call.name === 'write') {
    const path = String(call.arguments?.path ?? '');
    return PARENT_COMPONENT.test(path) || !(path.startsWith('/tmp/') || OPTCHAT_STATE_TARGET.test(path) || NOTES.test(path));
  }
  if (call.name !== 'bash') return false;
  const command = withoutScratchHeredocs(String(call.arguments?.command ?? ''));
  const inTmp = /^\s*cd\s+\/tmp(?:\/\S*)?\s*(?:&&|;|\n)/u.test(command);
  const inState = OPTCHAT_STATE_CD.test(command);
  const writesTarget = (target: string) => (!(inTmp || inState) || /^[/~]/u.test(target) || PARENT_COMPONENT.test(target))
    && (!target.startsWith('/tmp/') || PARENT_COMPONENT.test(target)) && !NOTES.test(target) && !OPTCHAT_STATE_TARGET.test(target) && SOURCE_EXTENSION.test(target);
  for (const target of redirectTargets(command)) {
    if (writesTarget(target)) return true;
  }
  for (const [, operands] of command.matchAll(/(?:^|\n|&&|;)[ \t]*tee(?:[ \t]+-a)?[ \t]+([^\s&|;<>]+(?:[ \t]+[^\s&|;<>]+)*)[ \t]*<<(?!<)/gu)) {
    if (operands.split(/[ \t]+/u).some(writesTarget)) return true;
  }
  return /\bgit\s+(?:apply|commit)\b|\bship\.mjs\b[^\n]*\s-m\s|open\(\s*(?!['"]\/tmp\/)[^)]*,\s*['"]w/u.test(command) || sedInPlaceOutsideTmp(command, inTmp && !/\bcd\b/u.test(command.replace(/^\s*cd\b/u, '')));
}

const INERT_TAIL = /^(?:[ \t]*(?:(?:echo|cat|head|tail|wc|ls|pwd)|printf[ \t]+(?:'%s(?:\\n)?'|"%s(?:\\n)?"))(?=[ \t;\r]|$)(?:[ \t]+(?:[^\s'"`$\\<>|;&()]|'[^']*'|"(?:[^"\\`$]|\\[^\r\n])*")+)*[ \t]*(?:;|(?=\r?$)))*[ \t]*(?:#.*)?\r?$/u;

function scratchBody(lines: string[], start: number, delimiter: string, stripTabs: boolean, expands: boolean) {
  let hasSubstitution = false;
  for (let end = start; end < lines.length; end++) {
    const line = stripTabs ? lines[end].replace(/^\t+/u, '') : lines[end];
    if (line === delimiter) return { end, hasSubstitution };
    if (expands && /\$\(|`/u.test(lines[end])) hasSubstitution = true;
  }
}

function advanceQuote(quote: ShellQuote, c: string): ShellQuote {
  if (c === quote) return '';
  return !quote && (c === "'" || c === '"') ? c : quote;
}

function quoteAfterLine(line: string, quote: ShellQuote): ShellQuote {
  let wordStart = !quote;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (!quote && wordStart && c === '#') break;
    if (quote !== "'" && c === '\\') {
      i++;
      wordStart = false;
      continue;
    }
    quote = advanceQuote(quote, c);
    wordStart = !quote && WORD_BREAK.test(c);
  }
  return quote;
}

function withoutScratchHeredocs(command: string): string {
  if (!command.includes('<<')) return command;
  const lines = command.split('\n');
  const lastUnsafeLine = lines.findLastIndex(line => !INERT_TAIL.test(line));
  let quote: ShellQuote = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const opener = quote ? null : SCRATCH_HEREDOC.exec(line.replace(SIMPLE_PREFIX, ''));
    if (!opener || PARENT_COMPONENT.test(opener[1])) {
      quote = quoteAfterLine(line, quote);
      continue;
    }
    const [, , stripTabs, single, double, bare] = opener;
    const closedBody = scratchBody(lines, i + 1, single ?? double ?? bare, stripTabs === '-', bare !== undefined);
    if (!closedBody) return command;
    if (closedBody.end >= lastUnsafeLine && !closedBody.hasSubstitution) {
      return [...lines.slice(0, i + 1), ...lines.slice(closedBody.end + 1)].join('\n');
    }
    i = closedBody.end;
  }
  return command;
}

function sedInPlaceOutsideTmp(command: string, cwdTmp: boolean): boolean {
  return [...command.matchAll(/(?<!["'])\bsed\s+-i\b((?:'[^']*'|"[^"]*"|[^\n;&|'"])*)/gu)].some(([, rest]) => {
    const files = rest.replace(/'[^']*'|"[^"]*"/gu, ' ').trim().split(/\s+/u).filter(arg => arg && !arg.startsWith('-') && /[\\/.]/u.test(arg));
    return !files.length || files.some(file => !/^\/(?:tmp|etc)\//u.test(file) && !NOTES.test(file) && !(cwdTmp && /^[\w.-]+(?:\/[\w.-]+)*$/u.test(file) && !PARENT_COMPONENT.test(file)));
  });
}

const REFUSAL = 'Não executado: rode o ripwire (ferramenta `ripwire` ou CLI) para localizar o código e avaliar o impacto antes da primeira escrita de código desta rodada; depois repita a chamada.';

function literalPathKey(path: unknown, cwd: string | undefined) {
  if (typeof path === 'string' && /^~(?:[\\/]|$)/u.test(path)) path = homedir() + path.slice(1);
  if (typeof path !== 'string' || !path || /^[@~]|^file:\/\/|[\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(path)) return;
  if (process.platform === 'win32' && /^\/(?:mnt\/|cygdrive\/)?[a-z](?:\/|$)/iu.test(path)) return;
  return resolve(cwd || process.cwd(), path);
}

/** Refuse once per run unless Ripwire ran or a successful read covered this exact path. */
export function ripwireFirstGuard() {
  let seen = false;
  const pendingReads = new Set<string>();
  const readFiles = new Set<string>();
  return {
    reset() { seen = false; pendingReads.clear(); readFiles.clear(); },
    startRead(id: string) { pendingReads.add(id); },
    endRead(id: string, isError: boolean, path: unknown, cwd?: string) {
      if (!pendingReads.delete(id) || isError !== false) return;
      const key = literalPathKey(path, cwd);
      if (key && existsSync(key)) readFiles.add(key);
    },
    check(call: ToolUse, cwd?: string): string | undefined {
      if (seen) return undefined;
      if (usesRipwire(call)) { seen = true; return undefined; }
      if (!writesSource(call)) return undefined;
      if (call.name === 'edit' || call.name === 'write') {
        const key = literalPathKey(call.arguments?.path, cwd);
        if (key && readFiles.has(key)) return undefined;
      }
      seen = true;
      return REFUSAL;
    },
  };
}

type Hooks = { on(event: string, handler: (event: any, ctx: any) => unknown): unknown };

export function registerRipwireFirst(pi: Hooks, opts: { perInput?: boolean } = {}) {
  if (process.env.OPTCHAT_RIPWIRE_FIRST === 'off') return;
  const guard = ripwireFirstGuard();
  if (opts.perInput) {
    pi.on('input', () => { guard.reset(); });
    pi.on('before_agent_start', (event: { messageType: string; message?: { customType?: string; content?: unknown } }) => {
      if (event.messageType === 'custom' && event.message?.customType === 'optchat-report' && typeof event.message.content === 'string' && inWake(kindOf(event.message.content))) guard.reset();
    });
  }
  pi.on('session_start', () => { guard.reset(); });
  pi.on('tool_call', (event: { toolName: string; toolCallId: string; input: Record<string, unknown> }, ctx) => {
    if (event.toolName === 'read') guard.startRead(event.toolCallId);
    const reason = guard.check({ name: event.toolName, arguments: event.input }, ctx?.cwd);
    return reason ? { block: true, reason } : undefined;
  });
  pi.on('tool_result', (event: { toolName: string; toolCallId: string; isError: boolean; input: Record<string, unknown> }, ctx) => {
    if (event.toolName === 'read') guard.endRead(event.toolCallId, event.isError, event.input.path, ctx?.cwd);
  });
}
