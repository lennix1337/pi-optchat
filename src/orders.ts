import { join } from 'node:path';
import { kindOf, workerWords } from './message-kind.ts';
import { scrubSecrets } from './secret-scrub.ts';
import { slackSafe, shellOutcome } from './shell-digest.ts';
import { atomicWrite, readJsonOr } from './store.ts';
import { withoutFullChat } from './transcript.ts';
import { phaseOf } from './waiting-board.ts';

/** The profile file with what he is still owed: the jobs his Slack orders started, the cards still open and the order a self reload interrupted. */
export const ORDERS = 'orders.json';
/** A job's end is still his order's this long after the job started. */
export const KEEP_MS = 48 * 60 * 60_000;

/** Where he wrote an order, and its first words. */
export interface Order { thread: string | null; channel: string | null; id?: string; ts?: string; threaded?: boolean; about?: string }
/** A shell or subagent an order started. `ended`: he was told; `quiet`: a shell asked not to report every end. */
export interface OrderJob { order: Order; at: number; label?: string; quiet?: true; ended?: number }
/** A card on Slack that is not closed for good, by its order's `ts`. `waiting`: the run ended, jobs of the order did not; `end`: its last text, until Slack takes it. */
export interface SavedCard { channel: string; ts: string; order: Order; since: number; waiting?: true; end?: string }
/** The order the chat works on, as one post that changes in place. `live`: its run has begun; `ended`: and is over; `extra`: what he wrote meanwhile; `at`: where the post is, once Slack took it. */
export interface LiveCard { order: Order; since: number; live: boolean; ended?: true; extra: string[]; shown: string; at?: Pick<SavedCard, 'channel' | 'ts'> }
export interface Orders { jobs: Record<string, OrderJob>; cards: Record<string, SavedCard>; reload?: { order: Order; at: number; card?: SavedCard } }

/** The saved orders of a profile. */
export function readOrders(dir: string): Orders {
  const { jobs = {}, cards = {}, reload } = readJsonOr<Partial<Orders>>(join(dir, ORDERS), {});
  return { jobs, cards, reload };
}
export const saveOrders = (dir: string, orders: Orders): void => atomicWrite(join(dir, ORDERS), JSON.stringify(orders));

/** The reports of one message, apart: the producer's IDs, in order, say where each begins. An alert folded with its shell's end leaves the end. */
export function splitReports(text: string, ids: readonly string[]): { id?: string; text: string }[] {
  const starts: { id: string; at: number }[] = [];
  for (const id of ids) {
    const head = new RegExp(`(?:^|\\n\\n)\\[(?:shell )?${id}\\]`, 'g');
    head.lastIndex = starts.at(-1)?.at ?? 0;
    const found = head.exec(text);
    if (found) starts.push({ id, at: found.index + (found[0].startsWith('\n') ? 2 : 0) });
  }
  if (!starts.length) return [{ text }];
  return starts.map(({ id, at }, i) => {
    const part = text.slice(at, starts[i + 1] ? starts[i + 1]!.at - 2 : undefined), end = part.lastIndexOf(`\n\n[shell ${id}] `);
    return { id, text: end < 0 ? part : part.slice(end + 2) };
  });
}

const spoken = (ran: string) => ran.replace(/(\d+)m/, '$1 min').replace(/(\d+)(?:\.\d+)?s/, '$1 s');
const oneLine = (text: string, max: number) => { const flat = text.replace(/\s+/g, ' ').trim(); return slackSafe(flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat); };
const titled = (label: string | undefined) => label ? `*${oneLine(scrubSecrets(label), 80)}*` : 'o que rodava em segundo plano';
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** The order a line is about, quoted at its end. */
export const quoted = (order: Order) => order.about ? ` (pedido: “${order.about}”)` : '';

/** A background job's end as one line for the phone, never its command; undefined for news that is not an end (an alert, a worker's note). */
export function endLine(text: string, label?: string): string | undefined {
  if (kindOf(text) !== 'shell') return workerWords(text).note ? undefined : '🤖 *O agente* terminou';
  const shell = shellOutcome(text), what = titled(shell.label ?? label), ran = shell.ran ? ` ${shell.state === 'stopped' ? 'depois de' : 'em'} ${spoken(shell.ran)}` : '';
  if (shell.alert !== undefined) return undefined;
  if (shell.state === 'stopped') return `⏹️ ${capital(what)} foi parado${ran}`;
  if (shell.state === 'ok') return `✅ ${capital(what)} terminou${ran}`;
  const last = shell.output.findLast(line => line.trim());
  return `❌ ${capital(what)} falhou${ran}${last ? `: ${oneLine(scrubSecrets(last), 160)}` : ''}`;
}
/** What he reads for a shell the restart killed: nobody else will report its end. */
export const lostLine = (job: OrderJob) => `⏹️ ${capital(titled(job.label))} parou no meio: o Pi reiniciou. Manda de novo se ainda precisar${quoted(job.order)}`;

const REPORT_CHARS = 3000;
/** A worker's report as he reads it: one line that says what it is and how it ended, then its own words. */
export function workerPost(text: string): string {
  const { note, body: words } = workerWords(withoutFullChat(text)), body = words.trim();
  const head = note ? 'Recado do agente' : /^Task error:/.test(body) ? 'O agente parou com erro' : 'O agente terminou';
  return `🤖 *${head}:* ${body.length > REPORT_CHARS ? `${body.slice(0, REPORT_CHARS)}\n… (cortado)` : body}`;
}

const PUBLISHING = /\bship\.mjs\b|\bgit\s+push\b|\bgh\s+pr\s+(?:create|merge)\b/, REMOTE_CHECKS = /\bgh\s+(?:run\s+(?:watch|view)|pr\s+checks)\b/;
const READING = /^\s*(?:(?:cd|set)\s[^&;\n]+(?:&&|[;\n])\s*)*(?:cat\s+[^>\s]|(?:grep|rg|sed\s+-n|ls|head|tail|wc|find|diff|awk|jq)\b)/;
const PHASES: Record<string, string> = { testes: 'rodando os testes', git: 'mexendo no git', 'lendo código': 'lendo arquivos', bash: 'rodando comandos', powershell: 'rodando comandos', shell_start: 'rodando comandos', codemode: 'rodando comandos', slack_send: 'te escrevendo', self_reload: 'recarregando o Pi' };
const TOOLS: readonly [RegExp, string][] = [
  [/^(?:zoom|log|date|memory|output_read|commitments|operation(?:al)?_state)/, 'consultando a memória'],
  [/^(?:browser|desktop|computer)/, 'usando o navegador'],
  [/^(?:web_|fetch_content|get_search_content)/, 'pesquisando na internet'],
  [/^(?:spawn|tell|crew|subagent)/, 'passando trabalho para um agente'],
  [/^(?:shell_st(?:atus|op)|gitwatch)/, 'acompanhando o que roda em segundo plano'],
];
/** A tool call in everyday words, for the card: never the command, the query or the tool's own name. */
export function plainStep(tool: string, args: unknown): string {
  const { command, path } = (args ?? {}) as { command?: unknown; path?: unknown };
  if (typeof command === 'string' && PUBLISHING.test(command)) return 'publicando o código';
  if (typeof command === 'string' && REMOTE_CHECKS.test(command)) return 'esperando os testes do GitHub';
  const phase = phaseOf(tool, args);
  if (phase === 'editando') return typeof path === 'string' ? `editando ${oneLine(scrubSecrets(path.split(/[\\/]/).at(-1)!), 40)}` : phase;
  if (phase === 'bash' && typeof command === 'string' && READING.test(command)) return PHASES['lendo código']!;
  return TOOLS.find(([names]) => names.test(tool))?.[1] ?? PHASES[phase] ?? 'trabalhando';
}

const took = (ms: number) => { const s = Math.floor(ms / 1000), m = Math.floor(s / 60); return s < 60 ? `${s} s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`; };
const several = (n: number, one: string) => n ? [`${n} ${one}${n === 1 ? '' : 's'}`] : [];
/** What an order still has running, by title; what has none is counted, never shown as a command. */
export function openJobs(orders: Orders, order: Order, except: ReadonlyMap<string, unknown> = new Map()): string {
  const open = Object.entries(orders.jobs).filter(([id, job]) => !job.ended && !job.quiet && !except.has(id) && sameOrder(job.order, order));
  const named = open.flatMap(([, job]) => job.label ? [oneLine(job.label, 50)] : []), agents = open.filter(([id]) => id.length === 8).length;
  return [...named.slice(0, 3), ...several(named.length - Math.min(named.length, 3), 'outro'), ...several(open.length - named.length - agents, 'comando'), ...several(agents, 'agente')].join(', ');
}
export const sameOrder = (a: Order, b: Order): boolean => a.channel === b.channel && a.thread === b.thread && a.ts === b.ts;

/** The open card: at most five short lines. Without a `step` the order still waits for its turn. */
export function openCard({ order, since, now, step, jobs, extra }: { order: Order; since: number; now: number; step?: string; jobs: string; extra: readonly string[] }): string {
  return [step === undefined ? '👀 *Recebi*, já pego nisso' : `🔧 *Trabalhando nisso*${now - since >= 60_000 ? ` há ${took(now - since)}` : ''}`,
    `> ${order.about || 'seu pedido'}`, ...step ? [`Agora: ${step}`] : [], ...jobs ? [`⏳ Em segundo plano: ${jobs}`] : [],
    ...extra.length ? [`📩 Recebi também: ${extra.slice(-2).join('; ')}`] : []].join('\n');
}
/** How a run left its order. `restart`: Pi went away in the middle. */
export type Outcome = 'done' | 'failed' | 'interrupted' | 'restart';
/** The closed card, in one line that is true as it stands: answered, failed or interrupted, and what still runs. */
export function closedCard(how: Outcome, { order, ms, jobs }: { order: Order; ms: number; jobs: string }): string {
  if (how === 'done' && jobs) return `⏳ *Falta terminar:* ${jobs} · ${order.about || 'seu pedido'}`;
  const head = how === 'restart' ? '⏹️ *Interrompido* pelo reinício do Pi' : how === 'failed' ? `❌ *Falhou* depois de ${took(ms)}` : how === 'interrupted' ? `⏹️ *Interrompido* depois de ${took(ms)}` : `✅ *Respondido* em ${took(ms)}`;
  return `${head}${jobs ? `, falta terminar: ${jobs}` : ''} · ${order.about || 'seu pedido'}`;
}
/** What he reads for an order the restart cut and nothing took up again. */
export const cutLine = (order: Order): string => `⏹️ Parei no meio: o Pi reiniciou. Manda de novo se ainda precisar${quoted(order)}`;
