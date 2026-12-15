export type ToolUse = { name?: string; arguments?: Record<string, unknown> };

export function usesRipwire(call: ToolUse): boolean {
  return call.name === 'ripwire' || (call.name === 'bash' && /(?:^|[;&|\n(]\s*)(?:\S*[\\/])?ripwire(?:\.exe)?\s/u.test(String(call.arguments?.command ?? '')));
}

const PARENT_COMPONENT = /(?:^|\/)\.\.(?:\/|$)/u;
const SOURCE_EXTENSION = /[^\s&|;<>]\.(?:ts|tsx|js|mjs|json|md|py|cs|ps1|ya?ml)\b/u;
const SIMPLE_PREFIX = /^(?:[^'"`\\<#()\r\n]|'[^']*'|"(?:[^"\\`$]|\\.)*"|\\.)*(?:&&|;)/u;
const SCRATCH_HEREDOC = /^[ \t]*(?:cat[ \t]*>>?[ \t]*|tee(?:[ \t]+-a)?[ \t]+)(\/tmp\/[^\s<>|;&'"$`()\\*?\[\]{}]+)[ \t]*<<-?[ \t]*(['"]?)(\w+)\2[ \t]*\r?$/u;

export function writesSource(call: ToolUse): boolean {
  if (call.name === 'edit' || call.name === 'write') return !/^(?:\/tmp\/|.*[\\/]\.optchat[\\/])|\.(?:md|txt)$/u.test(String(call.arguments?.path ?? ''));
  if (call.name !== 'bash') return false;
  const command = withoutScratchHeredocs(String(call.arguments?.command ?? ''));
  const inTmp = /^\s*cd\s+\/tmp(?:\/\S*)?\s*(?:&&|;|\n)/u.test(command);
  const writesTarget = (target: string) => (!inTmp || /^[/~]/u.test(target))
    && (!target.startsWith('/tmp/') || PARENT_COMPONENT.test(target)) && SOURCE_EXTENSION.test(target);
  for (const [, target] of command.matchAll(/>>?\s*([^\s&|;<>]+)/gu)) {
    if (writesTarget(target)) return true;
  }
  for (const [, operands] of command.matchAll(/(?:^|\n|&&|;)[ \t]*tee(?:[ \t]+-a)?[ \t]+([^\s&|;<>]+(?:[ \t]+[^\s&|;<>]+)*)[ \t]*<<(?!<)/gu)) {
    if (operands.split(/[ \t]+/u).some(writesTarget)) return true;
  }
  return /\bgit\s+(?:apply|commit)\b|\bship\.mjs\b[^\n]*\s-m\s|open\(\s*(?!['"]\/tmp\/)[^)]*,\s*['"]w/u.test(command) || sedInPlaceOutsideTmp(command);
}

function withoutScratchHeredocs(command: string): string {
  const kept: string[] = [];
  let delimiter: string | undefined;
  let bodyStart = 0;
  for (const line of command.split('\n')) {
    if (delimiter !== undefined && line.trim() === delimiter) {
      kept.length = bodyStart;
      delimiter = undefined;
      continue;
    }
    kept.push(line);
    if (delimiter !== undefined || !line.includes('<<')) continue;
    const opener = SCRATCH_HEREDOC.exec(line.replace(SIMPLE_PREFIX, ''));
    if (!opener || PARENT_COMPONENT.test(opener[1])) continue;
    delimiter = opener[3];
    bodyStart = kept.length;
  }
  return kept.join('\n');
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
