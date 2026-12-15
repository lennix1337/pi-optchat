export type ToolUse = { name?: string; arguments?: Record<string, unknown> };

export function usesRipwire(call: ToolUse): boolean {
  return call.name === 'ripwire' || (call.name === 'bash' && /(?:^|[;&|\n(]\s*)(?:\S*[\\/])?ripwire(?:\.exe)?\s/u.test(String(call.arguments?.command ?? '')));
}

const PARENT_COMPONENT = /(?:^|\/)\.\.(?:\/|$)/u;
const SOURCE_EXTENSION = /[^\s&|;<>]\.(?:ts|tsx|js|mjs|json|md|py|cs|ps1|ya?ml)\b/u;
const SIMPLE_PREFIX = /^(?:[^'"`\\<#()\r\n]|'[^']*'|"(?:[^"\\`$]|\\.)*"|\\.)*(?:&&|;)/u;
const SCRATCH_HEREDOC = /^[ \t]*(?:cat[ \t]*>>?[ \t]*|tee(?:[ \t]+-a)?[ \t]+)(\/tmp\/[^\s<>|;&'"$`()\\*?\[\]{}]+)[ \t]*<<-?[ \t]*(?:'([^'\r\n]*)'|"([^"\\\r\n]*)"|([^\s<>|;&'"$`()\\]+))[ \t]*\r?$/u;
const SHELL_TOKENS = /#[^\n]*|(?<word>(?:[^\s<>;&|()'"\\]+|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S])+)|(?<redirect>&>>?|>>|>\||>&|>)|[^ \t\r]/gu;

const SUBSTITUTION = '\0';

type ShellLayer = { end?: ')' | '`'; text: string; quote: '' | "'" | '"'; parens: number; wordStart: boolean };

function* shellLayers(command: string): Generator<string> {
  const layer = (end?: ShellLayer['end']): ShellLayer => ({ end, text: '', quote: '', parens: 0, wordStart: true });
  const stack = [layer()];
  for (let i = 0; i < command.length; i++) {
    const frame = stack[stack.length - 1];
    const c = command[i];
    if (c === '\\' && frame.quote !== "'") {
      frame.text += c + (command[++i] ?? '');
      if (command[i] !== '\n') frame.wordStart = false;
      continue;
    }
    if (!frame.quote && c === '#' && frame.wordStart) {
      const newline = command.indexOf('\n', i);
      if (newline < 0) break;
      frame.text += '\n';
      i = newline;
      continue;
    }
    if (c === frame.quote) {
      frame.quote = '';
    } else if (!frame.quote && (c === "'" || c === '"')) {
      frame.quote = c;
    } else if ((c === '`' && frame.end === '`') || (!frame.quote && c === ')' && frame.end === ')' && frame.parens === 0)) {
      yield stack.pop()!.text;
      continue;
    } else if (frame.quote !== "'" && (c === '`' || (c === '$' && command[i + 1] === '('))) {
      stack.push(layer(c === '`' ? '`' : ')'));
      if (c === '$') i++;
      frame.text += SUBSTITUTION;
      frame.wordStart = false;
      continue;
    } else if (!frame.quote && frame.end === ')') {
      if (c === '(') frame.parens++;
      if (c === ')') frame.parens--;
    }
    frame.text += c;
    frame.wordStart = !frame.quote && /[ \t\r\n;&|<>()]/u.test(c);
  }
  for (const frame of stack) yield frame.text;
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

export function writesSource(call: ToolUse): boolean {
  if (call.name === 'edit' || call.name === 'write') return !/^(?:\/tmp\/|.*[\\/]\.optchat[\\/])|\.(?:md|txt)$/u.test(String(call.arguments?.path ?? ''));
  if (call.name !== 'bash') return false;
  const command = withoutScratchHeredocs(String(call.arguments?.command ?? ''));
  const inTmp = /^\s*cd\s+\/tmp(?:\/\S*)?\s*(?:&&|;|\n)/u.test(command);
  const writesTarget = (target: string) => (!inTmp || /^[/~]/u.test(target))
    && (!target.startsWith('/tmp/') || PARENT_COMPONENT.test(target)) && SOURCE_EXTENSION.test(target);
  for (const target of redirectTargets(command)) {
    if (writesTarget(target)) return true;
  }
  for (const [, operands] of command.matchAll(/(?:^|\n|&&|;)[ \t]*tee(?:[ \t]+-a)?[ \t]+([^\s&|;<>]+(?:[ \t]+[^\s&|;<>]+)*)[ \t]*<<(?!<)/gu)) {
    if (operands.split(/[ \t]+/u).some(writesTarget)) return true;
  }
  return /\bgit\s+(?:apply|commit)\b|\bship\.mjs\b[^\n]*\s-m\s|open\(\s*(?!['"]\/tmp\/)[^)]*,\s*['"]w/u.test(command) || sedInPlaceOutsideTmp(command);
}

const INERT_TAIL = /^(?:[ \t]*(?:(?:echo|cat|head|tail|wc|ls|pwd)|printf[ \t]+(?:'%[^']*'|"%(?:[^"\\`$]|\\[^\r\n])*"))(?=[ \t;\r]|$)(?:[ \t]+(?:[^\s'"`$\\<>|;&()]|'[^']*'|"(?:[^"\\`$]|\\[^\r\n])*")+)*[ \t]*(?:;|(?=\r?$)))*[ \t]*(?:#.*)?\r?$/u;

function scratchBody(lines: string[], start: number, delimiter: string, expands: boolean) {
  let hasSubstitution = false;
  for (let end = start; end < lines.length; end++) {
    if (lines[end].trim() === delimiter) return { end, hasSubstitution };
    if (expands && /\$\(|`/u.test(lines[end])) hasSubstitution = true;
  }
}

function withoutScratchHeredocs(command: string): string {
  if (!command.includes('<<')) return command;
  const lines = command.split('\n');
  const lastUnsafeLine = lines.findLastIndex(line => !INERT_TAIL.test(line));
  for (let i = 0; i < lines.length; i++) {
    const opener = SCRATCH_HEREDOC.exec(lines[i].replace(SIMPLE_PREFIX, ''));
    if (!opener || PARENT_COMPONENT.test(opener[1])) continue;
    const body = scratchBody(lines, i + 1, opener[2] ?? opener[3] ?? opener[4], opener[4] !== undefined);
    if (!body) break;
    if (body.end >= lastUnsafeLine && !body.hasSubstitution) {
      return [...lines.slice(0, i + 1), ...lines.slice(body.end + 1)].join('\n');
    }
    i = body.end;
  }
  return command;
}

function sedInPlaceOutsideTmp(command: string): boolean {
  return [...command.matchAll(/\bsed\s+-i\b((?:'[^']*'|"[^"]*"|[^\n;&|'"])*)/gu)].some(([, rest]) => {
    const files = rest.replace(/'[^']*'|"[^"]*"/gu, ' ').trim().split(/\s+/u).filter(arg => arg && !arg.startsWith('-') && /[\\/.]/u.test(arg));
    return !files.length || files.some(file => !/^\/(?:tmp|etc)\//u.test(file));
  });
}

const REFUSAL = 'Não executado: rode o ripwire (ferramenta `ripwire` ou CLI) para localizar o código e avaliar o impacto antes da primeira escrita de código desta rodada; depois repita a chamada.';

/** One refusal per run: the first source write with no ripwire call before it. Calls after the refusal pass. */
export function ripwireFirstGuard() {
  let seen = false;
  return {
    reset() { seen = false; },
    check(call: ToolUse): string | undefined {
      if (seen) return undefined;
      if (usesRipwire(call)) { seen = true; return undefined; }
      if (!writesSource(call)) return undefined;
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
      if (event.messageType === 'custom' && event.message?.customType === 'optchat-report' && typeof event.message.content === 'string' && event.message.content.startsWith('[OptChat heartbeat]')) guard.reset();
    });
  }
  pi.on('session_start', () => { guard.reset(); });
  pi.on('tool_call', (event: { toolName: string; input: Record<string, unknown> }) => {
    const reason = guard.check({ name: event.toolName, arguments: event.input });
    return reason ? { block: true, reason } : undefined;
  });
}
