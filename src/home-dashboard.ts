import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { slackAgo, slackEscape, type HomeActiveWorker, type HomeBody, type HomeItem, type HomeSettings } from '../assistant/src/channels/home-view.ts';
import type { HomeCard } from '../assistant/src/channels/home-card.ts';
import type { WaitingItem } from './commitments.ts';
import type { PaceForecast } from './quota-pace.ts';
import { safeIdentifier } from './diagnostic-metadata.ts';
import { day, readDay } from './home-day.ts';
import { clipWords, headline, type HomeWork, type HomeWorker, type PrItem } from './home-items.ts';
import { scrubSecrets } from './secret-scrub.ts';
import { plainText } from './shells.ts';
import { readMission } from './mission.ts';
import { brasiliaDayTime } from './quota-hold.ts';
import { authTypeOf, resetText } from './quota-format.ts';
import { QUOTA_STALE_MS, routeBlock } from './quota-health.ts';
import { quotaWindows, type QuotaWindowRow } from './quota-history.ts';
import { asRecord } from './record.ts';
import { accountLabel } from './remote-login.ts';

/** What the mission's `Home` command prints, as JSON: the day's card (left out when it has nothing to show), and in Slack mrkdwn the line under it, what is down and what is up. */
export type HomeNumbers = { card?: HomeCard; caption?: string; down?: string[]; up?: string };
/** The run in progress; `about` is what the operator asked, empty when nobody did, and `plain` the step it is on, in everyday words. */
export type HomeRun = { since: number; origin: string; about: string; plain?: string | undefined };
export type HomeState = {
  dir: string; now: number; run?: HomeRun | undefined; work: HomeWork;
  /** Calls waiting for his approval, by the post that decides each. */
  approvals: readonly { ts: string; summary: string; expires: number; sessionAllow?: string }[];
  waiting: readonly WaitingItem[]; quota: unknown;
  /** Where each account's week ends at the rate of now. */
  pace?: readonly Pick<PaceForecast, 'provider' | 'verdict'>[] | undefined;
  /** `unread`: there is a command and it failed. */
  numbers?: HomeNumbers | 'unread' | undefined;
  paused?: boolean | undefined; settings?: HomeSettings | undefined;
};

const several = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listed = (names: readonly string[]) => names.length > 1 ? `${names.slice(0, -1).join(', ')} e ${names.at(-1)}` : names[0] ?? '';
const repoName = (repo: string) => repo.split('/').pop()!;

function healthTail(dir: string): string {
  const fd = openSync(join(dir, 'prod-health.history.jsonl'), 'r');
  try {
    const size = fstatSync(fd).size, start = Math.max(0, size - 16_384);
    const buffer = Buffer.alloc(size - start);
    const length = readSync(fd, buffer, 0, buffer.length, start);
    const content = buffer.subarray(0, length).toString('utf8');
    if (start === 0) return content;
    const newline = content.indexOf('\n');
    return newline < 0 ? '' : content.slice(newline + 1);
  } finally { closeSync(fd); }
}

/** The last round of production checks: what answers, what fails and since when, or why nothing is known. */
export function homeProduction(dir: string, now: number): { up: string[]; down: { probe: string; since: number }[]; unread?: string } {
  let content = '';
  try { content = healthTail(dir); } catch { return { up: [], down: [], unread: 'Produção sem leitura' }; }
  const rows = content.split('\n').flatMap(line => {
    try {
      const { at, probe, ok } = asRecord(JSON.parse(line));
      return typeof at === 'number' && Number.isFinite(at) && typeof probe === 'string' && probe && typeof ok === 'boolean' ? [{ at, probe, ok }] : [];
    } catch { return []; }
  });
  const latest = Math.max(...rows.map(row => row.at));
  if (!rows.length || now - latest > 15 * 60_000 || latest > now + 60_000) return { up: [], down: [], unread: `Produção sem leitura${rows.length ? `, ${slackAgo(latest, 'a última foi')}` : ''}` };
  const round = rows.filter(row => row.at === latest);
  const since = (probe: string) => rows.filter(row => row.probe === probe && row.at > Math.max(0, ...rows.filter(r => r.probe === probe && r.ok).map(r => r.at)))[0]!.at;
  return { up: round.filter(row => row.ok).map(row => row.probe), down: round.filter(row => !row.ok).map(({ probe }) => ({ probe, since: since(probe) })) };
}

const CI: Record<PrItem['checks'], string> = { vermelhos: '🔴', pendentes: '🟡', verdes: '🟢', 'não rodaram': '⚪', 'sem checks': '⚪' };

/** What Rika is doing, in one or two lines. `ago` writes a word and the age of a moment: a token on the Home, words in an answer. */
export function jarvisLines({ run, work, lastEnd }: { run?: HomeRun | undefined; work: HomeWork; lastEnd?: number | undefined }, ago: (at: number, lead: string) => string): string {
  const workers = work.workers ?? [], helpers = workers.filter(w => !w.shell), shells = workers.length - helpers.length;
  const repos = [...new Set(helpers.flatMap(w => w.repo ?? []))].slice(0, 3);
  const others = listed([
    ...helpers.length ? [`${several(helpers.length, 'ajudante')}${repos.length ? ` em ${slackEscape(listed(repos))}` : ''}`] : [],
    ...shells ? [`${several(shells, 'comando')} em segundo plano`] : [],
  ]), since = workers.length ? `, ${ago(Math.min(...workers.map(w => w.started)), workers.length > 1 ? 'o mais antigo começou' : 'começou')}` : '';
  if (run) return [`🔵 *Trabalhando*${run.about ? `: ${slackEscape(clipWords(run.about, 120))}` : `${run.origin === 'wake' ? ' por conta própria' : ' em avisos que chegaram'}${run.plain ? `: ${slackEscape(run.plain)}` : ''}`}`, `${ago(run.since, 'Começou')}.`, ...others ? [`⏳ Com ${others}${since}.`] : []].join('\n');
  if (others) return `⏳ *Esperando* ${others}${since}.`;
  return `🟢 *Livre*.${lastEnd ? ` ${ago(lastEnd, 'Terminou o último trabalho')}.` : ''}`;
}

function doneToday(dir: string, now: number): string[] {
  const [, month, date] = day(now).split('-'), stamp = new RegExp(`^${date}/${month}\\b[\\s,~]*(?:\\d{1,2}[:h]\\d{2})?[\\s:]*`);
  const results = (readMission(dir, 0)?.results ?? []).filter(line => stamp.test(line)).map(line => headline(line.replace(stamp, ''), 90)).filter(Boolean);
  return results.slice(-3).reverse().map(line => `✓ ${slackEscape(line[0]!.toUpperCase() + line.slice(1))}`);
}

const METER = 5;
function quotaLines(state: unknown, now: number, pace: HomeState['pace'] = []): string[] {
  const usage = asRecord(asRecord(state).usageByProvider), lost = asRecord(asRecord(state).invalidatedByProvider), cooldowns = asRecord(asRecord(state).exhaustedUntilByProvider);
  const ids = [...new Set([...Object.keys(usage), ...Object.keys(lost).filter(id => lost[id]), ...Object.keys(cooldowns)])].filter(id => safeIdentifier(id)).sort();
  const window = (label: '5h' | '7d', w: QuotaWindowRow | undefined) => {
    if (!w) return `\`${label}\` sem leitura`;
    const open = w.resetAt > now, used = open ? Math.round(w.used) : 0, full = used ? Math.min(METER, Math.max(1, Math.round(used * METER / 100))) : 0;
    return `\`${label} ${'▰'.repeat(full)}${'▱'.repeat(METER - full)} ${used}%\`${open ? ` até ${resetText(w.resetAt, now)}` : ''}`;
  };
  const lines = ids.flatMap(id => {
    const name = accountLabel(id), { w5h, w7d } = quotaWindows(usage[id]), until = routeBlock(state, id, '', now), at = asRecord(usage[id]).fetchedAt;
    if (lost[id]) return [`🔐 *${name}* sem login: ${authTypeOf(id, state) === 'api_key' ? 'troque a chave com `/login` no terminal' : `mande *login ${id}* na DM`}`];
    if (!w5h && !w7d && !until) return [];
    const old = typeof at === 'number' && now - at > QUOTA_STALE_MS, early = !until && !old && pace.some(f => f.provider === id && f.verdict === 'over');
    const high = [w5h, w7d].some(w => w && w.resetAt > now && w.used >= 80);
    return [[`${until ? '🔴' : early || high ? '🟡' : '🟢'} *${name}*`, ...w5h || w7d ? [window('5h', w5h), window('7d', w7d)] : [], ...until ? [`esgotada até ${resetText(until, now)}`] : early ? ['acaba antes de renovar'] : [], ...old ? [slackAgo(at, 'lida')] : []].join('  ')];
  });
  return lines.length ? lines : ['⚪ Cota sem leitura'];
}

const URL_IN = /https:\/\/[^\s<>|)]+/;
function waitingItem({ text, ask = '', choices, since }: WaitingItem): HomeItem {
  const url = URL_IN.exec(`${ask} ${text}`)?.[0].replace(/[.,;:]+$/, ''), bare = (s: string) => s.replace(URL_IN, '').replace(/\s+/g, ' ').trim();
  const moreChoices = choices && choices.length > 4 ? choices.length - 4 : 0;
  const words = [
    ...ask ? [slackEscape(clipWords(bare(ask), 200)).replace(/(?<![.!?\u2026:])$/, '.')] : [],
    ...since ? [`${slackAgo(since, 'Aberto')}.`] : [],
    ...moreChoices ? [`e mais ${several(moreChoices, 'opção', 'opções')} na DM.`] : [],
  ].join(' ');
  return { title: clipWords(bare(text) || 'Ver o link', 140), ...words ? { text: words } : {}, ...url && URL.canParse(url) ? { url } : {}, ...choices?.length ? { choices: choices.slice(0, 4) } : {} };
}

function block<T>(title: string, items: readonly T[], format: (item: T) => string, max = 10): string[] {
  return items.length ? [[`*${title}*`, ...items.slice(0, max).map(format), ...items.length > max ? [`e mais ${items.length - max}`] : []].join('\n')] : [];
}

const MAX_HOME_WORKERS = 8;
const WORKER_ID = /^[A-Za-z0-9_-]{1,64}$/;

function cleanWorkerText(text: string | undefined, max: number): string {
  if (!text) return '';
  return clipWords(scrubSecrets(plainText(text)).replace(/\s+/g, ' ').trim(), max);
}

function activeWorkerRow(worker: HomeWorker): HomeActiveWorker | undefined {
  const short = worker.id.trim().slice(0, 8);
  if (!WORKER_ID.test(short)) return undefined;
  const label = cleanWorkerText(worker.label, 120) || (worker.shell ? 'Comando em segundo plano' : 'Ajudante');
  const repo = cleanWorkerText(worker.repo, 60);
  const step = cleanWorkerText(worker.step, 120);
  const started = Number.isFinite(worker.started) && worker.started >= 0 ? Math.trunc(worker.started) : 0;
  return {
    id: short,
    kind: worker.shell ? 'shell' : 'agent',
    label,
    started,
    ...repo ? { repo } : {},
    ...step ? { step } : {},
  };
}

/** The whole Home, from the state as it is now. Every age is written so that the phone keeps it right. */
export function homeBody({ dir, now, run, work, approvals, waiting, quota, pace, numbers, paused, settings }: HomeState): HomeBody {
  const production = homeProduction(dir, now), done = doneToday(dir, now);
  const read = numbers === 'unread' ? undefined : numbers, up = [...read?.up ? [read.up] : [], ...production.up.length > 3 ? [`${production.up.length} sites`] : production.up.map(slackEscape)];
  const itemsTotal = approvals.length + waiting.length;
  const approvalItems: HomeItem[] = approvals.slice(0, 10).map(({ ts, summary, expires, sessionAllow }) => {
    const scope = sessionAllow && sessionAllow.length <= 150 ? sessionAllow.trim() : '';
    return { title: `Aprovar: ${clipWords(summary, 140)}`, text: `Vale até ${brasiliaDayTime(expires).slice(6)}.`, approval: ts, ...scope ? { sessionAllow: scope } : {} };
  });
  const items: HomeItem[] = [
    ...approvalItems,
    ...waiting.slice(0, 10 - approvalItems.length).map(waitingItem),
  ];
  const allWorkers = work.workers ?? [];
  const workers = allWorkers.slice(0, MAX_HOME_WORKERS).map(activeWorkerRow).filter((row): row is HomeActiveWorker => row !== undefined);
  return {
    down: [...read?.down ?? [], ...production.down.map(({ probe, since }) => `🔴 *${slackEscape(probe)}* com falha, ${slackAgo(since, 'começou')}`)],
    ...read ? { ...read.card ? { card: read.card } : {}, ...read.caption ? { caption: read.caption } : {} } : numbers ? { caption: '⚪ Vendas e anúncios sem leitura agora.' } : {},
    items, ...itemsTotal > items.length ? { itemsTotal } : {}, working: !!run,
    jarvis: [jarvisLines({ run, work, lastEnd: readDay(dir, now).at(-1)?.end }, slackAgo), ...paused ? ['⏸️ Proatividade pausada.'] : []].join('\n'),
    ...workers.length ? { workers } : {},
    ...allWorkers.length > workers.length ? { workersTotal: allWorkers.length } : {},
    ...done.length ? { done: `*Terminou hoje*\n${done.join('\n')}` } : {},
    status: [...up.length ? [`🟢 No ar: ${listed(up)}`] : [], ...production.unread ? [`⚪ ${production.unread}`] : [], ...quotaLines(quota, now, pace), slackAgo(now, 'Conferido')].join('\n'),
    details: [
      ...work.prsKnown === false ? ['*PRs abertas*\nsem leitura'] : block(`PRs abertas (${work.prs.length})`, work.prs, pr => `${CI[pr.checks]} <${pr.url}|${slackEscape(`${repoName(pr.repo)}#${pr.number}`)}> ${slackEscape(headline(pr.title, 70))}${pr.checks === 'não rodaram' ? ' · os testes não rodaram' : ''}`),
      ...block('Marcado para depois', work.commitments, c => `${c.due ? `${brasiliaDayTime(c.due)} · ` : ''}${slackEscape(headline(c.text, 90))}`),
    ],
    ...settings ? { settings } : {},
  };
}
