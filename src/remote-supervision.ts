import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { clipWords, repoOf } from './home-items.ts';
import { plainStep } from './orders.ts';
import { isActiveRun, isRunning, type RunInfo } from './runs.ts';
import { scrubSecrets } from './secret-scrub.ts';
import { plainText, shellTitle, type ShellJob, type ShellJobs } from './shells.ts';
import { textContent } from './transcript.ts';

/** Zero-cost remote supervision operations shared across Slack DM, Slack slash commands, Slack App Home, and WhatsApp. */
export interface RemoteSupervision {
  listAgents(): string;
  agentInfo(id: string): string;
  agentLog(id: string, options?: { limit?: number; tools?: boolean }): string;
  stopAgent(id: string): Promise<string>;
  listShells(): string;
  shellLog(id: string, options?: { lines?: number }): string;
  stopShell(id: string): string;
  stopTarget(id: string): Promise<string>;
}

/** Minimal `Children` surface needed for remote subagent supervision. */
export interface SupervisionChildren {
  runs(): RunInfo[];
  info(id: string): RunInfo | undefined;
  live(id: string): { info: RunInfo; lastTool?: { name: string; args: unknown }; toolCalls?: number } | undefined;
  descendants(id: string): RunInfo[];
  messages(id: string): AgentMessage[];
  stop(id: string, cause?: 'user'): Promise<void>;
}

/** Minimal `ShellJobs` surface needed for remote shell supervision. */
export type SupervisionShells = Pick<ShellJobs, 'list' | 'stop'>;

const MAX_ACTIVE_LIST = 15;
const MAX_RECENT_LIST = 5;
const MAX_DISAMBIGUATE = 8;
const MAX_LOG_CHARS = 2_800;
const DEFAULT_AGENT_LOG_LIMIT = 8;
const MAX_AGENT_LOG_LIMIT = 30;
const DEFAULT_SHELL_LOG_LINES = 25;
const MAX_SHELL_LOG_LINES = 80;

const shortId = (id: string) => id.slice(0, 8);
const sanitizeLine = (text: string, max: number) => clipWords(scrubSecrets(plainText(text)).replace(/\s+/g, ' ').trim(), max);
const sanitizeBlock = (text: string) => scrubSecrets(plainText(text)).replace(/\r\n?/g, '\n');

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function isStoppableAgent(run: RunInfo, live: boolean): boolean {
  return live || isActiveRun(run) || Boolean(run.parked);
}

function isStoppableShell(job: ShellJob): boolean {
  return job.mode === 'background' && job.state === 'running';
}

type MatchResult<T> = { kind: 'ok'; item: T } | { kind: 'none' } | { kind: 'ambiguous'; items: T[] };

function matchByPrefix<T extends { id: string }>(
  items: readonly T[],
  query: string,
  prefer?: (item: T) => boolean,
): MatchResult<T> {
  const q = query.trim().toLowerCase();
  if (!q) return { kind: 'none' };
  const exact = items.find(item => item.id.toLowerCase() === q);
  if (exact) return { kind: 'ok', item: exact };
  const hits = items.filter(item => item.id.toLowerCase().startsWith(q));
  if (!hits.length) return { kind: 'none' };
  if (hits.length === 1) return { kind: 'ok', item: hits[0]! };
  if (prefer) {
    const preferred = hits.filter(prefer);
    if (preferred.length === 1) return { kind: 'ok', item: preferred[0]! };
    if (preferred.length > 1) return { kind: 'ambiguous', items: preferred };
  }
  return { kind: 'ambiguous', items: hits };
}

function formatAgentCandidate(run: RunInfo): string {
  const repo = repoOf(run.cwd);
  const task = sanitizeLine(run.task, 70);
  return `• \`${shortId(run.id)}\` (${run.state}${repo ? ` · ${repo}` : ''}) — ${task || '(sem tarefa)'}`;
}

function formatShellCandidate(job: ShellJob): string {
  const repo = repoOf(job.cwd);
  const title = sanitizeLine(shellTitle(job), 70);
  return `• \`${shortId(job.id)}\` (${job.state}${repo ? ` · ${repo}` : ''}) — ${title || '(sem comando)'}`;
}

function formatAgentAmbiguous(query: string, items: readonly RunInfo[]): string {
  const lines = items.slice(0, MAX_DISAMBIGUATE).map(formatAgentCandidate);
  const more = items.length > MAX_DISAMBIGUATE ? `\n… e mais ${items.length - MAX_DISAMBIGUATE}.` : '';
  return `Prefixo "${query}" corresponde a ${items.length} subagentes:\n${lines.join('\n')}${more}\nUse um prefixo maior.`;
}

function formatShellAmbiguous(query: string, items: readonly ShellJob[]): string {
  const lines = items.slice(0, MAX_DISAMBIGUATE).map(formatShellCandidate);
  const more = items.length > MAX_DISAMBIGUATE ? `\n… e mais ${items.length - MAX_DISAMBIGUATE}.` : '';
  return `Prefixo "${query}" corresponde a ${items.length} shells:\n${lines.join('\n')}${more}\nUse um prefixo maior.`;
}

function formatTurnEntry(message: AgentMessage, includeTools: boolean): string | undefined {
  if (message.role === 'user') {
    const text = sanitizeBlock(textContent(message.content, false)).trim();
    return text ? `*Usuário:* ${clipWords(text.replace(/\s+/g, ' '), 320)}` : undefined;
  }
  if (message.role === 'assistant') {
    const parts: string[] = [];
    const text = sanitizeBlock(textContent(message.content, false)).trim();
    if (text) parts.push(clipWords(text.replace(/\s+/g, ' '), 400));
    const blocks = Array.isArray(message.content) ? message.content : [];
    const calls = blocks.filter(b => b.type === 'toolCall');
    if (calls.length) {
      if (includeTools) {
        const steps = calls.map(c => sanitizeLine(plainStep(c.name, c.arguments), 120));
        parts.push(`[tools: ${steps.join(' ; ')}]`);
      } else if (!text) {
        parts.push(`[tools: ${calls.map(c => c.name).join(', ')}]`);
      }
    }
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      const detail = message.errorMessage ? `: ${sanitizeLine(message.errorMessage, 140)}` : '';
      parts.push(`(${message.stopReason}${detail})`);
    }
    return parts.length ? `*Agente:* ${parts.join(' ')}` : undefined;
  }
  if (includeTools && message.role === 'toolResult') {
    const raw = sanitizeBlock(textContent(message.content, false)).trim();
    const snippet = raw ? clipWords(raw.replace(/\s+/g, ' '), 200) : '(sem saída)';
    const tag = message.isError ? 'erro' : 'ok';
    return `*Tool \`${message.toolName}\` (${tag}):* ${snippet}`;
  }
  return undefined;
}

function fitTailLines(lines: readonly string[], maxChars: number): { text: string; truncated: boolean } {
  if (!lines.length) return { text: '', truncated: false };
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const extra = line.length + (kept.length ? 1 : 0);
    if (used + extra > maxChars) {
      if (!kept.length) kept.push(`…${line.slice(-(Math.max(1, maxChars - 1)))}`);
      return { text: kept.join('\n'), truncated: true };
    }
    kept.unshift(line);
    used += extra;
  }
  return { text: kept.join('\n'), truncated: false };
}

/** Creates zero-cost remote supervision handlers backed by live `Children` and `ShellJobs`. */
export function createRemoteSupervision(deps: {
  children: () => SupervisionChildren | undefined;
  shells: () => SupervisionShells | undefined;
  now?: () => number;
}): RemoteSupervision {
  const now = deps.now ?? Date.now;

  const listAgents = (): string => {
    const children = deps.children();
    if (!children) return 'Nenhum perfil aberto nesta sessão.';
    const all = children.runs();
    if (!all.length) return 'Nenhum subagente nesta sessão.';
    const current = now();
    const active = all.filter(run => isActiveRun(run) || Boolean(run.parked));
    const recent = all.filter(run => !isActiveRun(run) && !run.parked).slice(0, MAX_RECENT_LIST);
    const formatRow = (run: RunInfo) => {
      const live = children.live(run.id);
      const repo = repoOf(run.cwd);
      const elapsed = run.durationUnknown ? '' : ` · ${formatDuration((run.ended ?? current) - run.started)}`;
      const step = live?.lastTool ? ` · _${sanitizeLine(plainStep(live.lastTool.name, live.lastTool.args), 70)}_` : '';
      const task = sanitizeLine(run.task, 80);
      return `• \`${shortId(run.id)}\` *${run.state}*${repo ? ` · ${repo}` : ''}${elapsed}${step}\n  ${task}`;
    };
    const sections: string[] = [];
    if (active.length) {
      const shown = active.slice(0, MAX_ACTIVE_LIST).map(formatRow);
      const more = active.length > MAX_ACTIVE_LIST ? [`… e mais ${active.length - MAX_ACTIVE_LIST} ativos.`] : [];
      sections.push([`*Subagentes ativos (${active.length}):*`, ...shown, ...more].join('\n'));
    } else {
      sections.push('Nenhum subagente ativo agora.');
    }
    if (recent.length) {
      sections.push([`*Recentes (${recent.length}):*`, ...recent.map(formatRow)].join('\n'));
    }
    sections.push('Use *agentes info ID*, *agentes log ID* ou *agentes parar ID*.');
    return sections.join('\n\n');
  };

  const agentInfo = (query: string): string => {
    const children = deps.children();
    if (!children) return 'Nenhum perfil aberto nesta sessão.';
    const match = matchByPrefix(children.runs(), query);
    if (match.kind === 'none') return `Nenhum subagente encontrado com "${query}". Mande *agentes* para ver a lista.`;
    if (match.kind === 'ambiguous') return formatAgentAmbiguous(query, match.items);
    const run = match.item;
    const live = children.live(run.id);
    const current = now();
    const repo = repoOf(run.cwd);
    const elapsed = run.durationUnknown ? 'desconhecida' : formatDuration((run.ended ?? current) - run.started);
    const descendants = children.descendants(run.id);
    const activeChildren = descendants.filter(isRunning).length;
    const lines = [
      `*Subagente \`${shortId(run.id)}\`* (${run.state})`,
      `• *ID:* \`${run.id}\``,
      `• *Modelo:* ${run.model}${run.thinking ? ` · thinking ${run.thinking}` : ''}`,
      `• *Tempo:* ${elapsed}${repo ? ` · *Repo:* ${repo}` : ''}`,
    ];
    if (run.parentId) lines.push(`• *Pai:* \`${shortId(run.parentId)}\``);
    if (descendants.length) lines.push(`• *Filhos:* ${descendants.length} (${activeChildren} ativos)`);
    if (live?.lastTool) lines.push(`• *Passo atual:* ${sanitizeLine(plainStep(live.lastTool.name, live.lastTool.args), 140)}`);
    if (typeof live?.toolCalls === 'number' && live.toolCalls > 0) lines.push(`• *Chamadas de tool:* ${live.toolCalls}`);
    lines.push(`• *Tarefa:* ${sanitizeLine(run.task, 240)}`);
    if (run.report) lines.push(`• *Último relato:* ${sanitizeLine(run.report, 360)}`);
    return lines.join('\n');
  };

  const agentLog = (query: string, options: { limit?: number; tools?: boolean } = {}): string => {
    const children = deps.children();
    if (!children) return 'Nenhum perfil aberto nesta sessão.';
    const match = matchByPrefix(children.runs(), query);
    if (match.kind === 'none') return `Nenhum subagente encontrado com "${query}". Mande *agentes* para ver a lista.`;
    if (match.kind === 'ambiguous') return formatAgentAmbiguous(query, match.items);
    const run = match.item;
    const limit = clampInt(options.limit, DEFAULT_AGENT_LOG_LIMIT, 1, MAX_AGENT_LOG_LIMIT);
    const includeTools = options.tools === true;
    const rawMessages = children.messages(run.id);
    const formatted = rawMessages
      .map(message => formatTurnEntry(message, includeTools))
      .filter((entry): entry is string => Boolean(entry));
    const header = `*Log do subagente \`${shortId(run.id)}\`* (${run.state}${includeTools ? ' · com tools' : ''})`;
    if (!formatted.length) return `${header}\n(sem mensagens registradas ainda)`;
    const sliced = formatted.slice(-limit);
    const omittedCount = formatted.length - sliced.length;
    const fitted = fitTailLines(sliced, MAX_LOG_CHARS - header.length - 64);
    const note = omittedCount > 0 || fitted.truncated ? `_(mostrando os trechos mais recentes de ${formatted.length} entradas)_` : undefined;
    return [header, ...(note ? [note] : []), fitted.text].join('\n');
  };

  const stopAgent = async (query: string): Promise<string> => {
    const children = deps.children();
    if (!children) return 'Nenhum perfil aberto nesta sessão.';
    const match = matchByPrefix(children.runs(), query, run => isStoppableAgent(run, Boolean(children.live(run.id))));
    if (match.kind === 'none') return `Nenhum subagente encontrado com "${query}". Mande *agentes* para ver a lista.`;
    if (match.kind === 'ambiguous') return formatAgentAmbiguous(query, match.items);
    const run = match.item;
    if (run.state === 'stopping') return `Subagente \`${shortId(run.id)}\` já está parando.`;
    if (!isStoppableAgent(run, Boolean(children.live(run.id)))) {
      return `Subagente \`${shortId(run.id)}\` já está *${run.state}*; nada para parar.`;
    }
    const activeDescendants = children.descendants(run.id).filter(isRunning).length;
    await children.stop(run.id, 'user');
    const extra = activeDescendants > 0 ? ` e ${activeDescendants} ${activeDescendants === 1 ? 'filho' : 'filhos'}` : '';
    return `⏹️ Parei o subagente \`${shortId(run.id)}\`${extra} (${sanitizeLine(run.task, 80)}). O histórico foi mantido.`;
  };

  const listShells = (): string => {
    const shells = deps.shells();
    if (!shells) return 'Shells indisponíveis nesta sessão.';
    const all = shells.list();
    if (!all.length) return 'Nenhum shell nesta sessão.';
    const current = now();
    const active = all.filter(job => job.state === 'running' || job.state === 'stopping');
    const recent = all.filter(job => job.state !== 'running' && job.state !== 'stopping').slice(0, MAX_RECENT_LIST);
    const formatRow = (job: ShellJob) => {
      const repo = repoOf(job.cwd);
      const elapsed = formatDuration((job.ended ?? current) - job.started);
      const exit = job.exitCode === undefined ? '' : ` · exit ${job.exitCode}`;
      return `• \`${shortId(job.id)}\` *${job.state}* (${job.mode}${repo ? ` · ${repo}` : ''} · ${elapsed}${exit})\n  ${sanitizeLine(shellTitle(job), 90)}`;
    };
    const sections: string[] = [];
    if (active.length) {
      const shown = active.slice(0, MAX_ACTIVE_LIST).map(formatRow);
      const more = active.length > MAX_ACTIVE_LIST ? [`… e mais ${active.length - MAX_ACTIVE_LIST} ativos.`] : [];
      sections.push([`*Shells ativos (${active.length}):*`, ...shown, ...more].join('\n'));
    } else {
      sections.push('Nenhum shell ativo agora.');
    }
    if (recent.length) {
      sections.push([`*Recentes (${recent.length}):*`, ...recent.map(formatRow)].join('\n'));
    }
    sections.push('Use *shells log ID* ou *shells parar ID*.');
    return sections.join('\n\n');
  };

  const shellLog = (query: string, options: { lines?: number } = {}): string => {
    const shells = deps.shells();
    if (!shells) return 'Shells indisponíveis nesta sessão.';
    const match = matchByPrefix(shells.list(), query);
    if (match.kind === 'none') return `Nenhum shell encontrado com "${query}". Mande *shells* para ver a lista.`;
    if (match.kind === 'ambiguous') return formatShellAmbiguous(query, match.items);
    const job = match.item;
    const lineLimit = clampInt(options.lines, DEFAULT_SHELL_LOG_LINES, 1, MAX_SHELL_LOG_LINES);
    const elapsed = formatDuration((job.ended ?? now()) - job.started);
    const exit = job.exitCode === undefined ? '' : ` · exit ${job.exitCode}`;
    const repo = repoOf(job.cwd);
    const header = [
      `*Shell \`${shortId(job.id)}\`* (${job.state} · ${job.mode}${repo ? ` · ${repo}` : ''} · ${elapsed}${exit})`,
      `• *Comando:* ${sanitizeLine(shellTitle(job), 140)}`,
    ].join('\n');
    const clean = sanitizeBlock(job.output).trimEnd();
    if (!clean) return `${header}\n(sem saída ainda)`;
    const allLines = clean.split('\n');
    const tail = allLines.slice(-lineLimit);
    const fitted = fitTailLines(tail, MAX_LOG_CHARS - header.length - 64);
    const omitted = allLines.length - tail.length;
    const note = omitted > 0 || fitted.truncated ? `_(mostrando o final de ${allLines.length} linhas)_` : undefined;
    return [header, ...(note ? [note] : []), '```', fitted.text, '```'].join('\n');
  };

  const stopShell = (query: string): string => {
    const shells = deps.shells();
    if (!shells) return 'Shells indisponíveis nesta sessão.';
    const match = matchByPrefix(shells.list(), query, isStoppableShell);
    if (match.kind === 'none') return `Nenhum shell encontrado com "${query}". Mande *shells* para ver a lista.`;
    if (match.kind === 'ambiguous') return formatShellAmbiguous(query, match.items);
    const job = match.item;
    if (job.state === 'stopping') return `Shell \`${shortId(job.id)}\` já está parando.`;
    if (job.state !== 'running') return `Shell \`${shortId(job.id)}\` já está *${job.state}*; nada para parar.`;
    if (job.mode !== 'background') return `Shell \`${shortId(job.id)}\` está em foreground; use *parar* sem ID para interromper o turno principal.`;
    const stopped = shells.stop(job.id);
    if (!stopped) return `Não consegui parar o shell \`${shortId(job.id)}\` (já encerrado ou não gerenciado).`;
    return `⏹️ Parei o shell \`${shortId(job.id)}\` (${sanitizeLine(shellTitle(job), 80)}).`;
  };

  const stopTarget = async (query: string): Promise<string> => {
    const children = deps.children();
    const shells = deps.shells();
    const agents = children ? children.runs() : [];
    const jobs = shells ? shells.list() : [];
    const agentMatch = matchByPrefix(agents, query, run => isStoppableAgent(run, Boolean(children?.live(run.id))));
    const shellMatch = matchByPrefix(jobs, query, isStoppableShell);

    const agentHits = agentMatch.kind === 'ok' ? [agentMatch.item] : agentMatch.kind === 'ambiguous' ? agentMatch.items : [];
    const shellHits = shellMatch.kind === 'ok' ? [shellMatch.item] : shellMatch.kind === 'ambiguous' ? shellMatch.items : [];

    if (!agentHits.length && !shellHits.length) {
      return `Nenhum subagente ou shell encontrado com "${query}". Mande *agentes* ou *shells* para ver a lista.`;
    }
    if (agentHits.length && shellHits.length) {
      const activeAgents = agentHits.filter(run => isStoppableAgent(run, Boolean(children?.live(run.id))));
      const activeShells = shellHits.filter(isStoppableShell);
      if (activeAgents.length === 1 && activeShells.length === 0) return stopAgent(activeAgents[0]!.id);
      if (activeShells.length === 1 && activeAgents.length === 0) return stopShell(activeShells[0]!.id);
      const candidates = [
        ...agentHits.slice(0, 4).map(run => `• [agente] \`${shortId(run.id)}\` (${run.state}) — ${sanitizeLine(run.task, 60)}`),
        ...shellHits.slice(0, 4).map(job => `• [shell] \`${shortId(job.id)}\` (${job.state}) — ${sanitizeLine(shellTitle(job), 60)}`),
      ];
      return `Prefixo "${query}" corresponde a mais de um item:\n${candidates.join('\n')}\nUse *agentes parar ID*, *shells parar ID* ou um prefixo maior.`;
    }
    if (agentHits.length) return stopAgent(query);
    return stopShell(query);
  };

  return { listAgents, agentInfo, agentLog, stopAgent, listShells, shellLog, stopShell, stopTarget };
}
