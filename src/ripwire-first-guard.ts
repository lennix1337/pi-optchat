export type ToolUse = { name?: string; arguments?: Record<string, unknown> };

export function usesRipwire(call: ToolUse): boolean {
  return call.name === 'ripwire' || (call.name === 'bash' && /(?:^|[;&|\n(]\s*)(?:\S*[\\/])?ripwire(?:\.exe)?\s/u.test(String(call.arguments?.command ?? '')));
}

const PARENT_COMPONENT = /(?:^|\/)\.\.(?:\/|$)/u;
const SOURCE_EXTENSION = /[^\s&|;<>]\.(?:ts|tsx|js|mjs|json|md|py|cs|ps1|ya?ml)\b/u;
const SIMPLE_PREFIX = /^(?:[^'"`\\<#()\r\n]|'[^']*'|"(?:[^"\\`$]|\\.)*"|\\.)*(?:&&|;)/u;
const SCRATCH_HEREDOC = /^[ \t]*(?:cat[ \t]*>>?[ \t]*|tee(?:[ \t]+-a)?[ \t]+)(\/tmp\/[^\s<>|;&'"$`()\\*?\[\]{}]+)[ \t]*<<-?[ \t]*(?:'([^'\r\n]*)'|"([^"\\\r\n]*)"|([^\s<>|;&'"$`()\\]+))[ \t]*\r?$/u;
const SHELL_TOKENS = /#[^\n]*|(?<word>(?:[^\s<>;&|()'"\\]+|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S])+)|(?<redirect>&>>?|>>|>\||>&|>)|[^ \t\r]/gu;

function* redirectTargets(command: string) {
  let wantsTarget = false;
  for (const { groups } of command.matchAll(SHELL_TOKENS)) {
    if (wantsTarget && groups?.word) {
      yield groups.word.replace(/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/gu,
        (_, single: string | undefined, double: string | undefined, escaped: string | undefined) =>
          single ?? double?.replace(/\\(["\\$`\n])/gu, (_, char: string) => char === '\n' ? '' : char) ?? (escaped === '\n' ? '' : escaped ?? ''));
    }
    wantsTarget = !!groups?.redirect && groups.redirect !== '>&';
  }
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

function withoutScratchHeredocs(command: string): string {
  const lines = command.split('\n');
  const lastCommandLine = lines.findLastIndex(line => !/^[ \t]*(?:#.*)?\r?$/u.test(line));
  let delimiter: string | undefined;
  let openerIndex = 0;
  for (let i = 0; i <= lastCommandLine; i++) {
    const line = lines[i];
    if (delimiter !== undefined) {
      if (line.trim() !== delimiter) continue;
      if (i === lastCommandLine) return lines.slice(0, openerIndex + 1).join('\n');
      delimiter = undefined;
    } else if (line.includes('<<')) {
      const opener = SCRATCH_HEREDOC.exec(line.replace(SIMPLE_PREFIX, ''));
      if (!opener || PARENT_COMPONENT.test(opener[1])) continue;
      delimiter = opener[2] ?? opener[3] ?? opener[4];
      openerIndex = i;
    }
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
