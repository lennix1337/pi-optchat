import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { slackAgo, slackEscape, type HomeBody, type HomeItem, type HomeSettings } from '../assistant/src/channels/home-view.ts';
import type { HomeCard } from '../assistant/src/channels/home-card.ts';
import type { WaitingItem } from './commitments.ts';
import { safeIdentifier } from './diagnostic-metadata.ts';
import { day, readDay } from './home-day.ts';
import { clipWords, headline, readWatch, type HomeWork, type PrItem } from './home-items.ts';
import { readMission } from './mission.ts';
import { brasiliaDayTime } from './pc-health.ts';
import { authTypeOf } from './quota-format.ts';
import { QUOTA_STALE_MS, routeBlock } from './quota-health.ts';
import { quotaWindows } from './quota-history.ts';
import { asRecord } from './record.ts';
import { accountLabel } from './remote-login.ts';

/** What the mission's `Home` command prints, as JSON: the day's card, and in Slack mrkdwn the line under it, what is down and what is up. */
export type HomeNumbers = { card: HomeCard; caption?: string; down?: string[]; up?: string };
/** The run in progress; `about` is what the operator asked, empty when nobody did. */
export type HomeRun = { since: number; origin: string; about: string };
export type HomeState = {
  dir: string; now: number; run?: HomeRun | undefined; work: HomeWork;
  /** Calls waiting for his approval, by the post that decides each. */
  approvals: readonly { ts: string; summary: string; expires: number }[];
  waiting: readonly WaitingItem[]; quota: unknown;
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
  if (!rows.length || now - latest > 15 * 60_000 || latest > now + 60_000) return { up: [], down: [], unread: `Produção sem leitura${rows.length ? `, a última foi ${slackAgo(latest)}` : ''}` };
  const round = rows.filter(row => row.at === latest);
  const since = (probe: string) => rows.filter(row => row.probe === probe && row.at > Math.max(0, ...rows.filter(r => r.probe === probe && r.ok).map(r => r.at)))[0]!.at;
  return { up: round.filter(row => row.ok).map(row => row.probe), down: round.filter(row => !row.ok).map(({ probe }) => ({ probe, since: since(probe) })) };
}

const CI: Record<PrItem['checks'], string> = { vermelhos: '🔴', pendentes: '🟡', verdes: '🟢', 'não rodaram': '⚪', 'sem checks': '⚪' };

/** What Jarvis is doing, in one or two lines. `ago` writes a moment as its age: a token on the Home, words in an answer. */
export function jarvisLines({ run, work, lastEnd }: { run?: HomeRun | undefined; work: HomeWork; lastEnd?: number | undefined }, ago: (at: number) => string): string {
  const workers = work.workers ?? [], helpers = workers.filter(w => !w.shell), shells = workers.length - helpers.length;
  const repos = [...new Set(helpers.flatMap(w => w.repo ?? []))].slice(0, 3), ci = work.prs.filter(pr => pr.checks === 'pendentes').map(pr => `${repoName(pr.repo)}#${pr.number}`);
  const others = listed([
    ...helpers.length ? [`${several(helpers.length, 'ajudante')}${repos.length ? ` em ${slackEscape(listed(repos))}` : ''}`] : [],
    ...shells ? [`${several(shells, 'comando')} em segundo plano`] : [],
  ]), since = workers.length ? `, ${workers.length > 1 ? 'o mais antigo começou' : 'começou'} ${ago(Math.min(...workers.map(w => w.started)))}` : '';
  const tests = ci.length ? `\nTestes rodando em ${slackEscape(ci.length > 2 ? several(ci.length, 'PR') : listed(ci))}.` : '';
  if (run) return [`🔵 *Trabalhando*${run.about ? `: ${slackEscape(clipWords(run.about, 120))}` : run.origin === 'wake' ? ' por conta própria' : ' em avisos que chegaram'}`, `Começou ${ago(run.since)}.`, ...others ? [`⏳ Com ${others}${since}.`] : []].join('\n');
  if (others) return `⏳ *Esperando* ${others}${since}.${tests}`;
  return `🟢 *Livre*.${lastEnd ? ` Terminou o último trabalho ${ago(lastEnd)}.` : ''}${tests}`;
}

function doneToday(dir: string, now: number): string[] {
  const [, month, date] = day(now).split('-'), stamp = new RegExp(`^${date}/${month}\\b[\\s,~]*(?:\\d{1,2}[:h]\\d{2})?[\\s:]*`);
  const results = (readMission(dir, 0)?.results ?? []).filter(line => stamp.test(line)).map(line => headline(line.replace(stamp, ''), 70)).filter(Boolean);
  const merged = new Map<string, number>();
  for (const [key, pr] of Object.entries(readWatch(dir))) {
    if (typeof pr?.sig !== 'string' || !pr.sig.startsWith('MERGED:') || day(pr.since ?? 0) !== day(now)) continue;
    const repo = repoName(key.split('#')[0]!);
    merged.set(repo, (merged.get(repo) ?? 0) + 1);
  }
  const total = [...merged.values()].reduce((sum, n) => sum + n, 0), repos = [...merged].sort((a, b) => b[1] - a[1]).map(([repo, n]) => `${repo} ${n}`);
  return [...results.slice(-3).reverse(), ...total ? [`${several(total, 'PR entrou', 'PRs entraram')}: ${repos.join(', ')}`] : []].map(line => `✓ ${slackEscape(line)}`);
}

function quotaLines(state: unknown, now: number): { summary: string; lines: string[] } {
  const usage = asRecord(asRecord(state).usageByProvider), lost = asRecord(asRecord(state).invalidatedByProvider), cooldowns = asRecord(asRecord(state).exhaustedUntilByProvider);
  const ids = [...new Set([...Object.keys(usage), ...Object.keys(lost).filter(id => lost[id]), ...Object.keys(cooldowns)])].filter(id => safeIdentifier(id)).sort();
  const out: string[] = [], lines: string[] = [], live: { name: string; used: number; of: string; read: string }[] = [], spent: number[] = [];
  for (const id of ids) {
    const name = accountLabel(id), { w5h, w7d } = quotaWindows(usage[id]), until = routeBlock(state, id, '', now), at = asRecord(usage[id]).fetchedAt;
    if (lost[id]) { out.push(`🔐 *${name}* sem login: ${authTypeOf(id, state) === 'api_key' ? 'troque a chave com `/login` no terminal' : `mande *login ${id}* na DM`}`); continue; }
    if (!w5h && !w7d && !until) continue;
    const read = typeof at === 'number' && now - at > QUOTA_STALE_MS ? `, lida ${slackAgo(at)}` : '';
    if (until) { spent.push(until); lines.push(`${name}: *esgotada* até ${brasiliaDayTime(until)}`); continue; }
    const week = w7d && w7d.resetAt > now ? w7d.used : 0, hours = w5h && w5h.resetAt > now ? w5h.used : 0;
    live.push(hours > week ? { name, used: hours, of: 'das 5 horas', read } : { name, used: week, of: 'da semana', read });
    lines.push(`${name}: ${Math.round(week)}% da semana${w7d && w7d.resetAt > now ? `, renova ${brasiliaDayTime(w7d.resetAt)}` : ''}${hours >= 50 ? `; ${Math.round(hours)}% das 5 horas` : ''}${read}`);
  }
  const top = live.sort((a, b) => b.used - a.used)[0];
  const summary = top ? `${spent.length || top.used >= 80 ? '🟡' : '🟢'} Cota: ${spent.length ? `${several(spent.length, 'conta esgotada', 'contas esgotadas')}; ` : ''}a mais usada é ${top.name}, ${Math.round(top.used)}% ${top.of}${top.read}`
    : spent.length ? `🔴 Cota esgotada até ${brasiliaDayTime(Math.min(...spent))}` : '⚪ Cota sem leitura';
  return { summary: [...out, summary].join('\n'), lines: [...out, ...lines] };
}

const URL_IN = /https:\/\/[^\s<>|)]+/;
function waitingItem({ text, ask = '', choices, since }: WaitingItem): HomeItem {
  const url = URL_IN.exec(`${ask} ${text}`)?.[0].replace(/[.,;:]+$/, ''), bare = (s: string) => s.replace(URL_IN, '').replace(/\s+/g, ' ').trim();
  const words = [...ask ? [slackEscape(clipWords(bare(ask), 200)).replace(/(?<![.!?\u2026:])$/, '.')] : [], ...since ? [`Aberto ${slackAgo(since)}.`] : []].join(' ');
  return { title: clipWords(bare(text) || 'Ver o link', 140), ...words ? { text: words } : {}, ...url && URL.canParse(url) ? { url } : {}, ...choices?.length ? { choices: choices.slice(0, 4) } : {} };
}

const block = (title: string, lines: readonly string[], max = 10) => lines.length ? [[`*${title}*`, ...lines.slice(0, max), ...lines.length > max ? [`e mais ${lines.length - max}`] : []].join('\n')] : [];

/** The whole Home, from the state as it is now. Every age is written so that the phone keeps it right. */
export function homeBody({ dir, now, run, work, approvals, waiting, quota, numbers, paused, settings }: HomeState): HomeBody {
  const production = homeProduction(dir, now), accounts = quotaLines(quota, now), done = doneToday(dir, now);
  const read = numbers === 'unread' ? undefined : numbers, up = [...read?.up ? [read.up] : [], ...production.up.length > 3 ? [`${production.up.length} sites`] : production.up.map(slackEscape)];
  const items: HomeItem[] = [
    ...approvals.map(({ ts, summary, expires }) => ({ title: `Aprovar: ${clipWords(summary, 140)}`, text: `Vale até ${brasiliaDayTime(expires).slice(6)}.`, approval: ts })),
    ...waiting.map(waitingItem),
  ].slice(0, 10);
  return {
    down: [...read?.down ?? [], ...production.down.map(({ probe, since }) => `🔴 *${slackEscape(probe)}* com falha, começou ${slackAgo(since)}`)],
    ...read ? { card: read.card, ...read.caption ? { caption: read.caption } : {} } : numbers ? { caption: '⚪ Vendas e anúncios sem leitura agora.' } : {},
    items, working: !!run,
    jarvis: [jarvisLines({ run, work, lastEnd: readDay(dir, now).at(-1)?.end }, slackAgo), ...paused ? ['⏸️ Proatividade pausada.'] : []].join('\n'),
    ...done.length ? { done: `*Terminou hoje*\n${done.join('\n')}` } : {},
    status: [...up.length ? [`🟢 No ar: ${listed(up)}`] : [], ...production.unread ? [`⚪ ${production.unread}`] : [], accounts.summary, `Conferido ${slackAgo(now)}`].join('\n'),
    details: [
      ...work.prsKnown === false ? ['*PRs abertas*\nsem leitura'] : block(`PRs abertas (${work.prs.length})`, work.prs.map(pr => `${CI[pr.checks]} <${pr.url}|${slackEscape(`${repoName(pr.repo)}#${pr.number}`)}> ${slackEscape(headline(pr.title, 70))}${pr.checks === 'não rodaram' ? ' · os testes não rodaram' : ''}`)),
      ...block('Marcado para depois', work.commitments.map(c => `${c.due ? `${brasiliaDayTime(c.due)} · ` : ''}${slackEscape(headline(c.text, 90))}`)),
      ...block('Cota da semana', accounts.lines),
    ],
    ...settings ? { settings } : {},
  };
}
