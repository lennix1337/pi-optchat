import { join } from 'node:path';
import { kindOf, workerWords } from './message-kind.ts';
import { slackSafe, shellOutcome } from './shell-digest.ts';
import { atomicWrite, readJsonOr } from './store.ts';
import { withoutFullChat } from './transcript.ts';

/** The profile file with what he is still owed: the jobs his Slack orders started and the order a self reload interrupted. */
export const ORDERS = 'orders.json';
/** A job's end is still his order's this long after the job started. */
export const KEEP_MS = 48 * 60 * 60_000;

/** Where he wrote an order, and its first words. */
export interface Order { thread: string | null; channel: string | null; id?: string; ts?: string; threaded?: boolean; about?: string }
/** A shell or subagent an order started. `ended`: he was told; `quiet`: a shell asked not to report every end. */
export interface OrderJob { order: Order; at: number; label?: string; quiet?: true; ended?: number }
export interface Orders { jobs: Record<string, OrderJob>; reload?: { order: Order; at: number } }

/** The saved orders of a profile, without the jobs too old to matter. */
export function readOrders(dir: string, now: number): Orders {
  const { jobs, ...rest } = readJsonOr<Partial<Orders>>(join(dir, ORDERS), {});
  return { ...rest, jobs: Object.fromEntries(Object.entries(jobs ?? {}).filter(([, job]) => now - job.at <= KEEP_MS)) };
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
const titled = (label: string | undefined) => label ? `*${oneLine(label, 80)}*` : 'o que rodava em segundo plano';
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
  return `❌ ${capital(what)} falhou${ran}${last ? `: ${oneLine(last, 160)}` : ''}`;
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
