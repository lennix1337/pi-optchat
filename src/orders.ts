import { join } from 'node:path';
import { jobIdsOf, kindOf, workerWords } from './message-kind.ts';
import { LAST_WORDS, NO_REPORT, NOT_BACK, type JobTalk, type RunInfo } from './runs.ts';
import { scrubSecrets } from './secret-scrub.ts';
import { slackEscape } from '../assistant/src/channels/home-view.ts';
import { shellOutcome } from './shell-digest.ts';
import { atomicWrite, readJsonOr } from './store.ts';
import { clipLine } from './text-clip.ts';
import { shipCalls } from './ship-call.ts';
import { phaseOf } from './waiting-board.ts';

/** The profile file with what he is still owed: the jobs his Slack orders started, the cards still open and the order a self reload interrupted. */
export const ORDERS = 'orders.json';
/** A job's end is still his order's this long after the job started. */
export const KEEP_MS = 48 * 60 * 60_000;

/** Where he wrote an order, and its first words. `tap`: he gave it on a button or a screen, so `ts` only names it and no thread can open under it. */
export interface Order { thread: string | null; channel: string | null; id?: string; ts?: string; threaded?: boolean; about?: string; tap?: true }
/** A shell or subagent an order started. `end`: it ended, and the line that says so until an answer of his covers it; `ended`: he was told; `quiet`: a shell asked not to report every end. */
export interface OrderJob { order: Order; at: number; label?: string; quiet?: true; end?: string; ended?: number }
/** A card on Slack that is not closed for good, by its order's `ts`. `waiting`: the run ended, jobs of the order did not; `end`: its last text, until Slack takes it; empty removes the card, because the answer already says it. */
export interface SavedCard { channel: string; ts: string; order: Order; since: number; waiting?: true; end?: string }
/** The order the chat works on, as one post that changes in place. `live`: its run has begun; `ended`: and is over; `extra`: what he wrote meanwhile; `at`: where the post is, once Slack took it. */
export interface LiveCard { order: Order; since: number; live: boolean; ended?: true; extra: string[]; shown: string; at?: Pick<SavedCard, 'channel' | 'ts'> }
/** A pull request an answer to an order named, by `owner/repo#number`. `at`: when the last such answer went out. */
export interface NamedPr { order: Order; at: number }
export interface Orders { jobs: Record<string, OrderJob>; cards: Record<string, SavedCard>; prs: Record<string, NamedPr>; reload?: { order: Order; at: number; card?: SavedCard } }

/** The saved orders of a profile. */
export function readOrders(dir: string): Orders {
  const { jobs = {}, cards = {}, prs = {}, reload } = readJsonOr<Partial<Orders>>(join(dir, ORDERS), {});
  return { jobs, cards, prs, reload };
}
export const saveOrders = (dir: string, orders: Orders): void => atomicWrite(join(dir, ORDERS), JSON.stringify(orders));

/** A report as its producer sent it; `runIds`: the workers whose final words it carries. */
export interface Reported { text: string; runIds?: readonly string[] }
/** One report: the job it names, `linked` when that job has ended (or raised an alert) and its text is not just a message about it. */
export interface ReportPart { text: string; id?: string; linked: boolean }
/** Reads a report on its own: the workers of one spawn come apart, and an alert folded with its shell's end leaves the end. */
export function readReport({ text, runIds = [] }: Reported): ReportPart[] {
  if (runIds.length > 1) {
    const starts: number[] = [];
    for (const id of runIds) starts.push(text.startsWith(`[${id}] `) ? 0 : text.indexOf(`\n\n[${id}] `, starts.at(-1)) + 2);
    return runIds.map((id, i) => ({ id, linked: true, text: text.slice(starts[i], starts[i + 1] && starts[i + 1]! - 2) }));
  }
  const [shell] = jobIdsOf(text, 'shell'), end = shell ? text.lastIndexOf(`\n\n[shell ${shell}] `) : -1, id = runIds[0] ?? shell;
  return [{ id: id ?? jobIdsOf(text, 'worker')[0], linked: id !== undefined, text: end < 0 ? text : text.slice(end + 2) }];
}

const spoken = (ran: string) => ran.replace(/(\d+)m/, '$1 min').replace(/(\d+)(?:\.\d+)?s/, '$1 s');
const oneLine = (text: string, max: number) => slackEscape(clipLine(text, max, { trimEnd: true }));
const titled = (label: string | undefined) => label ? `*${oneLine(scrubSecrets(label), 80)}*` : 'o que rodava em segundo plano';
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const shortTitle = (about: string) => clipLine(about, 60, { trimEnd: true }).replace(/&\w*…$/, '…');
const quoted = (order: Order) => order.about ? ` (pedido: “${shortTitle(order.about)}”)` : '';

const WORKER_FAILED = /^\s*(?:Task error|Launch failed|failed):/;
/** A background job's end as one line for the phone, never its command; undefined for news that is not an end (an alert, a worker's note). */
export function endLine(text: string, label?: string): string | undefined {
  if (kindOf(text) !== 'shell') {
    const { note, body } = workerWords(text);
    return note ? undefined : WORKER_FAILED.test(body) ? '❌ *O agente* parou com erro' : '🤖 *O agente* terminou';
  }
  const shell = shellOutcome(text), what = titled(shell.label ?? label), ran = shell.ran ? ` ${shell.state === 'stopped' ? 'depois de' : 'em'} ${spoken(shell.ran)}` : '';
  if (shell.alert !== undefined) return undefined;
  if (shell.state === 'stopped') return `⏹️ ${capital(what)} foi parado${ran}`;
  if (shell.state === 'ok') return `✅ ${capital(what)} terminou${ran}`;
  return `❌ ${capital(what)} falhou${ran}`;
}
const CUT = 'o Pi reiniciou. Manda de novo se ainda precisar';
/** The end of a shell the restart killed: nobody else will report it. */
export const lostLine = (job: OrderJob) => `⏹️ ${capital(titled(job.label))} parou no meio: ${CUT}`;
/** The ends of an order's jobs he was not told yet. */
export const owed = ({ jobs }: Orders, order: Order): [string, OrderJob][] => Object.entries(jobs).filter(([, job]) => job.end && !job.ended && sameOrder(job.order, order));
/** A shell with no title that went well: no news once he has an answer, or a line that says more. */
export const plainEnd = (end: string) => end.startsWith('✅ O que');
export const untitledEnd = (end: string) => /^(?:✅|❌|⏹️) O que/.test(end) && !end.endsWith(CUT);
/** An end worth a post of its own: one that says what ended, one the restart killed. Any other waits for the order's last job. */
export const worthTelling = (end: string) => /^(?:❌|✅ \*)/.test(end) || end.endsWith(CUT);
/** A stop is Rika's own doing: no news in the middle of another order. */
export const stoppedByHer = (end: string) => end.startsWith('⏹️') && !end.endsWith(CUT);
/** Those ends as one post. `cut`: the restart stopped the order's own run too. */
export function endsPost(order: Order, jobs: readonly OrderJob[], cut = false): string {
  const named = jobs.filter(job => !plainEnd(job.end!)), lines = new Set((named.length ? named : jobs.slice(-1)).map(job => job.end!));
  if (cut && ![...lines].some(line => line.endsWith(CUT))) lines.add(`⏹️ Parei no meio: ${CUT}`);
  return `${[...lines].join('\n')}${quoted(order)}`;
}
/** A pull request that went into the main branch, and when. */
export interface MergedPr { key: string; url: string; title: string; at: number }
/** The pull requests a text links, as `owner/repo#number`. */
export const linkedPrs = (text: string): string[] => [...new Set([...text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g)].map(([, repo, n]) => `${repo}#${n}`))];
/** The news he waits for under an order: what it was about went in. */
export function mergedPost(prs: readonly MergedPr[]): string {
  const lines = prs.map(({ key, url, title }) => `<${url}|${key.split('/')[1]}> ${oneLine(title, 120)}`);
  return lines.length === 1 ? `✅ Entrou na versão principal: ${lines[0]}` : `✅ Entraram na versão principal:\n${lines.map(line => `• ${line}`).join('\n')}`;
}
/** How an order stands by the ends that no answer covered. A later job with the same label is a second try and replaces the first; jobs are kept in the order they started. */
export function endedAs({ jobs }: Orders, order: Order): Outcome {
  const tries = new Map(Object.entries(jobs).flatMap(([id, job]) => job.end && sameOrder(job.order, order) ? [[job.label ?? id, job.end] as const] : []));
  const ends = [...tries.values()];
  return ends.some(end => end.startsWith('❌')) ? 'failed' : ends.some(end => end.startsWith('⏹️')) ? 'interrupted' : 'done';
}

const ORDER_CHARS = 700, TALK_CHARS = 3000, ERROR_CHARS = 300;
const DETAILS = /^[\s#*_]*detalhes[*_ ]*(?::|$)/im;
const MANAGER = 'a Rika';
const KINDS: Record<string, string> = { code: 'código', mechanical: 'tarefa simples', hard: 'trabalho difícil', plan: 'plano' };
type JobRun = Pick<RunInfo, 'kind' | 'model' | 'state'>;
function reportWords({ state }: JobRun, report: string): string {
  if (state === 'completed') return report === NO_REPORT ? 'Terminei sem escrever um relatório.' : report;
  if (state === 'stopped') return ['Parei antes de terminar.', report.split(LAST_WORDS)[1]?.trim()].filter(Boolean).join('\n');
  if (report.includes(NOT_BACK)) return 'A cota voltou, mas não consegui retomar o trabalho. O motivo está com a Rika.';
  return `Parei com erro: ${report.replace(/^(?:Task \w+|Launch failed|failed): /, '').replace(/\s+/g, ' ').slice(0, ERROR_CHARS)}`;
}
/** Words of an agent as a post: without secrets or mentions, without what comes under a line "Detalhes:", and cut at the end of a line or sentence when long. `reader`: who got them whole. */
export function talkPost(text: string, { told = clean => clean, max = TALK_CHARS, reader }: { told?: (clean: string) => string; max?: number; reader?: string } = {}): string {
  const words = told(scrubSecrets(text)).trim(), details = DETAILS.exec(words)?.index || words.length, opening = words.slice(0, details).trim();
  if (opening.length <= max) return slackEscape(details < words.length ? `${opening}\n${restWith(reader)}` : opening);
  const cut = opening.slice(0, max).replace(/[\uD800-\uDBFF]$/, ''), end = Math.max(cut.lastIndexOf('\n'), cut.search(/[.!?](?=\s[^.!?]*$)/) + 1);
  return slackEscape(`${(end > max / 2 ? cut.slice(0, end) : cut).trimEnd()}\n${restWith(reader)}`);
}
const restWith = (reader?: string) => reader ? `_… o resto ficou com ${reader}_` : '… (cortado)';
/** What was said in a job, as its thread shows it: the words the other one got. The order opens with whose job it is; an end the program wrote is told in Portuguese. */
export function jobPost(run: JobRun, talk: JobTalk, text: string, name: string): string {
  const head = talk === 'order' ? `*${slackEscape(name)}* · ${[KINDS[run.kind ?? ''], run.model.split('/').at(-1)].filter(Boolean).join(' · ')}\n` : '';
  return head + talkPost(text, talk === 'report' ? { told: clean => reportWords(run, clean), reader: MANAGER } : talk === 'note' ? { reader: MANAGER } : { max: talk === 'order' ? ORDER_CHARS : TALK_CHARS, reader: slackEscape(name) });
}

const PUBLISHING = /\bgit\s+push\b|\bgh\s+pr\s+(?:create|merge)\b/, REMOTE_CHECKS = /\bgh\s+(?:run\s+(?:watch|view)|pr\s+checks)\b/;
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
  if (typeof command === 'string' && (PUBLISHING.test(command) || shipCalls(command).length)) return 'publicando o código';
  if (typeof command === 'string' && REMOTE_CHECKS.test(command)) return 'esperando os testes do GitHub';
  const phase = phaseOf(tool, args);
  if (phase === 'editando') return typeof path === 'string' ? `editando ${oneLine(scrubSecrets(path.split(/[\\/]/).at(-1)!), 40)}` : phase;
  if (phase === 'bash' && typeof command === 'string' && READING.test(command)) return PHASES['lendo código']!;
  return TOOLS.find(([names]) => names.test(tool))?.[1] ?? PHASES[phase] ?? 'trabalhando';
}

const took = (ms: number) => { const s = Math.floor(ms / 1000), m = Math.floor(s / 60); return s < 60 ? `${s} s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`; };
const several = (n: number, one: string) => n ? [`${n} ${one}${n === 1 ? '' : 's'}`] : [];
/** What an order still has running, by title; what has none is counted, never shown as a command. */
export function openJobs(orders: Orders, order: Order): string {
  const open = Object.entries(orders.jobs).filter(([, job]) => !job.ended && !job.end && !job.quiet && sameOrder(job.order, order));
  const named = open.flatMap(([, job]) => job.label ? [oneLine(job.label, 50)] : []), agents = open.filter(([id]) => id.length === 8).length;
  return [...named.slice(0, 3), ...several(named.length - Math.min(named.length, 3), 'outro'), ...several(open.length - named.length - agents, 'comando'), ...several(agents, 'agente')].join(', ');
}
export const orderKey = ({ channel, thread, ts }: Order) => [channel, thread, ts].join(' ');
export const sameOrder = (a: Order, b: Order): boolean => orderKey(a) === orderKey(b);
/** The thread the replies to an order go to; null is the conversation itself. */
export const threadOf = ({ thread, threaded, ts }: Order): string | null => thread ?? (threaded ? ts ?? null : null);

/** The open card: at most five short lines. Without a `step` the order still waits for its turn. */
export function openCard({ order, since, now, step, jobs, extra }: { order: Order; since: number; now: number; step?: string; jobs: string; extra: readonly string[] }): string {
  return [step === undefined ? '👀 *Recebi*, já pego nisso' : `🔧 *Trabalhando nisso*${now - since >= 60_000 ? ` há ${took(now - since)}` : ''}`,
    `> ${order.about || 'seu pedido'}`, ...step ? [`Agora: ${step}`] : [], ...jobs ? [`⏳ Em segundo plano: ${jobs}`] : [],
    ...extra.length ? [`📩 Recebi também: ${extra.slice(-2).map(shortTitle).join('; ')}`] : []].join('\n');
}
/** How a run left its order. `restart`: Pi went away in the middle. */
export type Outcome = 'done' | 'failed' | 'interrupted' | 'restart';
/** The closed card, in one line that is true as it stands: failed, interrupted or what still runs; empty once the answer alone says it all. */
export function closedCard(how: Outcome, { order, ms, jobs }: { order: Order; ms: number; jobs: string }): string {
  if (how === 'done' && !jobs) return '';
  const about = order.about ? shortTitle(order.about) : 'seu pedido';
  if (how === 'done') return `⏳ *Falta terminar:* ${jobs} · ${about}`;
  const head = how === 'restart' ? '⏹️ *Interrompido* pelo reinício do Pi' : how === 'failed' ? `❌ *Falhou* depois de ${took(ms)}` : `⏹️ *Interrompido* depois de ${took(ms)}`;
  return `${head}${jobs ? `, falta terminar: ${jobs}` : ''} · ${about}`;
}
