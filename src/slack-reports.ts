import { createHash } from 'node:crypto';
import { ladderProposalLines } from './autonomy-ladder.ts';
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ModelRegistry } from '@earendil-works/pi-coding-agent';
import { assistantConfig, assistantRequest } from './assistant-client.ts';
import { readCommitments, summaryLines, type Commitment } from './commitments.ts';
import { forecast, type PrOutlook } from './forecast.ts';
import { healthLines, PC_FILE, readHealth } from './prod-health.ts';
import { fixLines, readFixes } from './self-fix.ts';
import { areaOfRepo, areasOf } from './projects.ts';
import { appendRecent, atomicWrite, readJsonl, readJsonOr } from './store.ts';
import { PR_TOPIC, readTopics } from './slack-topics.ts';
import { QUOTA_FILE, QUOTA_HEALTH_FILE, quotaRisks } from './quota-health.ts';
import { WeeklyScoreboard } from './scoreboard.ts';
import { briefFacts, FULL_BRIEF_FILE, writeBrief, type BriefSource } from './morning-brief.ts';
import { activityLines, githubActivity, harnessCost, type Activity } from './briefing-sources.ts';
import { logBackgroundFailure } from './exec-log.ts';
import { loadEconomy } from './quota-load.ts';
import { accountLines, weeklyLines } from './quota-format.ts';
import { createSessionTally } from './turn-share.ts';
import { createWakeYield, type WakeEvent } from './wake-yield.ts';
import type { MergedPr } from './orders.ts';
import { unclear } from './clarity.ts';
import { cleanText } from './text-clip.ts';

/**
 * What the operator hears on Slack without asking, each in its area's channel: his PRs changing (CI green or red,
 * merged, closed; one thread per PR), a short 07:00 DM (morning-brief.ts) with the full summary of the previous day in a file, and the
 * Monday scoreboard in #harness (scoreboard.ts).
 * What workers say is posted by the bridge (SlackBridge.say), not here.
 * Best effort: a failed post is dropped, never retried in a loop.
 */
export type Post = (text: string, channel: string | null, topic?: string, choices?: readonly string[]) => Promise<unknown>;
export type ReportOwner = { dir: string; name: string; bot?: boolean };

const DAY = 'slack-day.jsonl';
/** One message he got: `digest` is of the whole text, which `line` cuts; no `unclear` in an entry written before messages were judged. */
export type DayEntry = { at: number; channel: string | null; line: string; digest?: string; unclear?: string[] };
export function logSent(dir: string, channel: string | null, text: string, now = Date.now()): void {
  if (/^(?:⏸|☀️)/u.test(text)) return;
  appendRecent<DayEntry>(join(dir, DAY), { at: now, channel, line: cleanText(text.replace(/^\*Wake\* · /, ''), 200), digest: createHash('sha1').update(text).digest('hex').slice(0, 12), unclear: unclear(text) }, 256 * 1024, 3 * 86_400_000);
}
export const readDay = (dir: string, since: number): DayEntry[] => readJsonl<DayEntry>(join(dir, DAY), e => e.at >= since);

/** One PR runs through opened, CI green and merged: the day's list keeps its latest post, so four lines are four things done. */
export function latestPerLink(day: DayEntry[]): DayEntry[] {
  const key = (e: DayEntry) => /<(https:\/\/github\.com\/[^|>]+)\|/.exec(e.line)?.[1];
  const last = new Map<string, number>();
  day.forEach((e, i) => { const k = key(e); if (k) last.set(k, i); });
  return day.filter((e, i) => { const k = key(e); return !k || last.get(k) === i; });
}


type Gh = (args: string[]) => Promise<string>;
const DROPPED = /dial tcp|TLS handshake timeout|connectex|connection (?:reset|refused)|i\/o timeout|EOF/i;
const defaultGh: Gh = args => new Promise((resolve, reject) => execFile('gh', args, { timeout: 30_000, windowsHide: true, maxBuffer: 4 << 20 }, (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolve(stdout)));
const PR_QUERY = `query($q:String!){search(query:$q,type:ISSUE,first:50){nodes{... on PullRequest{id number title url state isDraft createdAt updatedAt mergedAt baseRefName repository{name nameWithOwner defaultBranchRef{name}} commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}}}}}`;
type PrNode = { id?: string; number: number; title: string; url: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; isDraft: boolean; createdAt: string; updatedAt?: string; mergedAt?: string | null; baseRefName?: string; repository: { name: string; nameWithOwner: string; defaultBranchRef?: { name: string } | null }; commits: { nodes: { commit: { oid?: string; statusCheckRollup: { state: string } | null } }[] } };
/** `since`: when `sig` was first seen; `flips`: how often CI went from green to red or back; `verdict`: the last green/red seen. */
export type PrSeen = { sig: string; seen: number; title: string; url: string; channel: string; since?: number; flips?: number; verdict?: 'green' | 'red'; updated?: number; oid?: string; checkedAt?: number };

const VERDICT = new Set(['SUCCESS', 'FAILURE', 'ERROR']);
/** The CI state of a PR whose failed checks never ran a step: GitHub refused to start them (no Actions minutes, a spending limit), so nothing failed. */
export const CI_NOT_RUN = 'NOT_RUN';
const NOT_RUN_TTL_MS = 15 * 60_000;
const STEPS_BATCH_SIZE = 50;
const STEPS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{__typename ... on CheckRun{conclusion steps(first:1){totalCount}}}}}}}}}}}`;
const BATCH_STEPS_QUERY = `query($ids:[ID!]!){nodes(ids:$ids){... on PullRequest{id commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{__typename ... on CheckRun{conclusion steps(first:1){totalCount}}}}}}}}}}}`;
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
type Check = { __typename?: string; conclusion?: string | null; steps?: { totalCount?: number } };
type BatchStepNode = { id?: string; commits?: { nodes?: { commit?: { statusCheckRollup?: { contexts?: { nodes?: Check[] } } | null } }[] } } | null;

function allFailedNeverRan(checks: Check[] | undefined): boolean {
  if (!Array.isArray(checks)) return false;
  const failed = checks.filter(check => !PASSED.has(check.conclusion ?? ''));
  return failed.length > 0 && failed.every(check => check.__typename === 'CheckRun' && !!check.conclusion && check.steps?.totalCount === 0);
}

async function neverRan(gh: Gh, pr: PrNode): Promise<boolean> {
  const [owner, name] = pr.repository.nameWithOwner.split('/');
  try {
    const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=${STEPS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${pr.number}`]));
    return allFailedNeverRan(out.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes);
  } catch { return false; }
}

async function neverRanBatch(gh: Gh, ids: readonly string[]): Promise<{ notRun: Set<string>; answered: Set<string> }> {
  const notRun = new Set<string>(), answered = new Set<string>();
  for (let i = 0; i < ids.length; i += STEPS_BATCH_SIZE) {
    const chunk = ids.slice(i, i + STEPS_BATCH_SIZE);
    try {
      const args = ['api', 'graphql', '-f', `query=${BATCH_STEPS_QUERY}`, ...chunk.flatMap(id => ['-f', `ids[]=${id}`])];
      const out = JSON.parse(await gh(args)) as { data?: { nodes?: BatchStepNode[] } };
      for (const node of out.data?.nodes ?? []) {
        if (!node?.id) continue;
        answered.add(node.id);
        if (allFailedNeverRan(node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes)) notRun.add(node.id);
      }
    } catch { }
  }
  return { notRun, answered };
}

function cachedFailureCi(prev: PrSeen | undefined, oid: string | undefined, now: number): { ci: string; checkedAt?: number } | undefined {
  if (!oid || !prev || prev.oid !== oid) return undefined;
  if (prev.sig === 'OPEN:FAILURE') return { ci: 'FAILURE', ...(prev.checkedAt !== undefined ? { checkedAt: prev.checkedAt } : {}) };
  if (prev.sig === `OPEN:${CI_NOT_RUN}` && typeof prev.checkedAt === 'number' && now >= prev.checkedAt && now - prev.checkedAt < NOT_RUN_TTL_MS) {
    return { ci: CI_NOT_RUN, checkedAt: prev.checkedAt };
  }
  return undefined;
}
/**
 * The next record of a PR: `since` survives while its state and CI hold; `flips` counts changes of CI verdict, so
 * green, pending, red is one flip (the pending run in between does not hide it).
 */
export function nextSeen(before: PrSeen | undefined, sig: string, now: number): Pick<PrSeen, 'since' | 'flips' | 'verdict'> {
  const ci = sig.split(':')[1] ?? '';
  const verdict = VERDICT.has(ci) ? (ci === 'SUCCESS' ? 'green' : 'red') : before?.verdict;
  const flips = (before?.flips ?? 0) + (before?.verdict && verdict !== before.verdict ? 1 : 0);
  return { since: before?.sig === sig ? before.since ?? now : now, flips, ...verdict ? { verdict } : {} };
}
export const PRS = 'pr-watch.json';
const PR_KEEP_MS = 14 * 86_400_000;

const OPENED = '🆕 PR aberto';
/** What changed between two sightings of one PR, as a post; undefined when nothing worth saying. */
export function prChange(before: string | undefined, pr: { state: string; ci: string; createdAt: number }, now: number): string | undefined {
  const [state, ci] = before?.split(':') ?? [];
  if (pr.state !== state && before !== undefined) {
    if (pr.state === 'MERGED') return '🟣 Mergeado';
    if (pr.state === 'CLOSED') return '⚪ Fechado sem merge';
  }
  if (before === undefined && pr.state === 'OPEN' && now - pr.createdAt < 6 * 3_600_000) return OPENED;
  if (pr.state === 'OPEN' && pr.ci !== ci && before !== undefined) {
    if (pr.ci === 'SUCCESS') return '✅ CI verde';
    if (pr.ci === 'FAILURE' || pr.ci === 'ERROR') return '❌ CI vermelho';
  }
  return undefined;
}

export type PrChange = { channel: string; key: string; change: string; line: string };
const URGENT = /^❌/u;
/** At least this many low-priority changes in one channel in one pass become a single post. */
export const COALESCE_FROM = 3;

/**
 * What one pass posts, as `[channel, text, topic]`: an urgent change, or one of a PR that has a thread, is its own post there, without the title the thread already shows; a burst of
 * other low-priority changes in one channel is one post whose first line says how many and what (that is what the phone
 * shows), the details under it.
 */
export function coalescePrChanges(changes: readonly PrChange[], threaded: (key: string) => boolean = () => false): [string, string, string][] {
  const out: [string, string, string][] = [];
  const low = new Map<string, PrChange[]>();
  for (const c of changes) {
    if (threaded(c.key)) { out.push([c.channel, c.change.startsWith(OPENED) ? c.line : c.line.replace(/(\|[^>]+>) .*$/s, '$1'), `${PR_TOPIC}${c.key}`]); continue; }
    if (URGENT.test(c.change)) { out.push([c.channel, c.line, `${PR_TOPIC}${c.key}`]); continue; }
    low.set(c.channel, [...low.get(c.channel) ?? [], c]);
  }
  for (const [channel, list] of low) {
    if (list.length < COALESCE_FROM) { for (const c of list) out.push([channel, c.line, `${PR_TOPIC}${c.key}`]); continue; }
    const counts = new Map<string, number>();
    for (const c of list) counts.set(c.change, (counts.get(c.change) ?? 0) + 1);
    out.push([channel, [`*${list.length} PRs mudaram* · ${[...counts].map(([change, n]) => `${n}× ${change}`).join(' · ')}`, ...list.map(c => c.line)].join('\n'), 'prs']);
  }
  return out;
}

/** The forecast's view of a recorded PR. */
export const outlook = (p: PrSeen): PrOutlook => ({ title: p.title, url: p.url, ci: p.sig.split(':')[1] ?? 'NONE', since: p.since ?? p.seen, flips: p.flips ?? 0, ...(p.updated ? { updated: p.updated } : {}) });

export class PrWatch {
  private polling = false;
  constructor(private readonly owner: () => ReportOwner | undefined, private readonly post: Post, private readonly gh: Gh = defaultGh, private readonly now: () => number = Date.now, private readonly merged?: (prs: MergedPr[]) => Promise<void>) {}

  open(dir: string): PrSeen[] {
    return Object.values(this.read(dir)).filter(p => p.sig.startsWith('OPEN:'));
  }

  /** One pass; the first ever only records what exists, so a fresh install posts nothing. */
  async poll(): Promise<number> {
    const owner = this.owner();

    if (!owner || !existsSync(join(owner.dir, 'assistant.json'))) return 0;
    if (this.polling) return 0;
    this.polling = true;
    try {
      const now = this.now();
      const since = new Date(now - 2 * 86_400_000).toISOString().slice(0, 10);

      const read = async (q: string) => {
        const args = ['api', 'graphql', '-f', `query=${PR_QUERY}`, '-f', `q=${q}`];

        try { return await this.gh(args); }
        catch (error) {
          const e = error as { message?: string; stderr?: string };
          if (!DROPPED.test(`${e?.stderr ?? ''} ${e?.message ?? ''}`)) throw error;
          await new Promise(done => setTimeout(done, 1500));
          return this.gh(args);
        }
      };
      const search = async (q: string) => ((JSON.parse(await read(q)) as { data?: { search?: { nodes?: PrNode[] } } })
        .data?.search?.nodes ?? []).filter(n => typeof n?.number === 'number');
      const byKey = new Map<string, PrNode>();

      const [open, updated] = await Promise.all([search('is:pr author:@me is:open'), search(`is:pr author:@me updated:>=${since} sort:updated-desc`)]);
      for (const n of [...open, ...updated]) byKey.set(`${n.repository.nameWithOwner}#${n.number}`, n);
      const nodes = [...byKey.values()];
      let known: Record<string, PrSeen> | undefined;
      try { known = JSON.parse(readFileSync(join(owner.dir, PRS), 'utf8')); } catch { known = undefined; }

      const next: Record<string, PrSeen> = Object.fromEntries(Object.entries(known ?? {})
        .filter(([key, p]) => now - p.seen < PR_KEEP_MS && (byKey.has(key) || !p.sig.startsWith('OPEN:'))));
      let posted = 0;
      const changes: PrChange[] = [], areas = areasOf(owner);
      const entries: { pr: PrNode; channel: string; key: string; state: string; oid?: string; cached?: { ci: string; checkedAt?: number } }[] = [];
      const batchIds: string[] = [];
      const fallbackPrs: { key: string; pr: PrNode }[] = [];
      for (const pr of nodes) {
        const { channel, prs } = areaOfRepo(areas, pr.repository.name) ?? {};
        if (!channel || prs === 'off') continue;
        const key = `${pr.repository.nameWithOwner}#${pr.number}`;
        const commit = pr.commits.nodes[0]?.commit;
        const state = commit?.statusCheckRollup?.state ?? 'NONE';
        const oid = commit?.oid;
        const cached = pr.state === 'OPEN' && state === 'FAILURE' ? cachedFailureCi(known?.[key], oid, now) : undefined;
        if (pr.state === 'OPEN' && state === 'FAILURE' && !cached) {
          if (pr.id) batchIds.push(pr.id);
          else fallbackPrs.push({ key, pr });
        }
        entries.push({ pr, channel, key, state, oid, cached });
      }
      const { notRun: notRunIds, answered } = await neverRanBatch(this.gh, batchIds);
      const notRunKeys = new Set<string>();
      for (const { key, pr } of fallbackPrs) {
        if (await neverRan(this.gh, pr)) notRunKeys.add(key);
      }
      for (const { pr, channel, key, state, oid, cached } of entries) {
        const needsCheck = pr.state === 'OPEN' && state === 'FAILURE';
        const ci = cached ? cached.ci : needsCheck && (pr.id ? notRunIds.has(pr.id) : notRunKeys.has(key)) ? CI_NOT_RUN : state;
        const checkedAt = cached ? cached.checkedAt : needsCheck ? now : undefined;
        const sig = `${pr.state}:${ci}`;
        const change = known && prChange(known[key]?.sig, { state: pr.state, ci, createdAt: Date.parse(pr.createdAt) }, now);
        next[key] = {
          sig, seen: now, title: cleanText(pr.title, 120), url: pr.url, channel,
          ...nextSeen(known?.[key], sig, now),
          ...(pr.updatedAt ? { updated: Date.parse(pr.updatedAt) } : {}),
          ...(oid && (cached || !needsCheck || answered.has(pr.id ?? '')) ? { oid } : {}),
          ...(checkedAt !== undefined ? { checkedAt } : {}),
        };
        if (!change) continue;
        changes.push({ channel, key, change, line: `${change} · <${pr.url}|${pr.repository.name}#${pr.number}> ${cleanText(pr.title, 120)}${pr.isDraft && pr.state === 'OPEN' ? ' (draft)' : ''}` });
      }
      const topics = readTopics(owner.dir);
      for (const [channel, line, topic] of coalescePrChanges(changes, key => `${PR_TOPIC}${key}` in topics)) {
        try { await this.post(line, channel, topic); posted++; }
        catch {   }
      }
      atomicWrite(join(owner.dir, PRS), JSON.stringify(next));
      await this.merged?.(nodes.flatMap(pr => pr.state === 'MERGED' && pr.mergedAt && pr.baseRefName === pr.repository.defaultBranchRef?.name ? [{ key: `${pr.repository.nameWithOwner}#${pr.number}`, url: pr.url, title: pr.title, at: Date.parse(pr.mergedAt) }] : []));
      return posted;
    } finally {
      this.polling = false;
    }
  }

  private read(dir: string): Record<string, PrSeen> {
    try { return JSON.parse(readFileSync(join(dir, PRS), 'utf8')); } catch { return {}; }
  }
}


type Briefing = { localDate: string; items: { section: string; title: string; urgency: string; reason?: string }[]; sources: { sourceId: string; state: string }[] };
type Request = (owner: ReportOwner, path: string, body?: unknown, timeoutMs?: number) => Promise<unknown>;
const defaultRequest: Request = (owner, path, body, timeoutMs = 20_000) => assistantRequest(assistantConfig(owner), path, body, timeoutMs);
const DAILY = 'slack-daily.json';
export const localDate = (at: number) => new Date(at).toLocaleDateString('sv-SE');

export type SummaryInputs = { day: DayEntry[]; waiting: string[]; prs: PrSeen[]; briefing?: Briefing; approvals: number; autonomyProposals?: string[]; commitments?: { waiting: string[]; attention: string[] }; health?: string[]; pc?: string[]; quota?: string[]; accounts?: string[]; risks?: string[]; fixes?: string[]; github?: Activity; cost?: string; weekly?: string[]; opusMachineShare?: string; wakeWithoutDelivery?: string; interventionScoreboard?: string };
/**
 * The full morning summary, which the agent opens when he wants more than the brief, most actionable first: what needs him today, a short plan, what closed in the last day, what
 * the harness did and noticed, then state (production, PC, quotas, PRs, agenda) and its cost. A source that failed
 * is named at the end.
 */
export function composeSummary({ day, waiting, prs, briefing, approvals, autonomyProposals, commitments, health, pc, quota, accounts, risks, fixes, github, cost, weekly, opusMachineShare, wakeWithoutDelivery, interventionScoreboard }: SummaryInputs): string {
  const lines = ['☀️ *Bom dia! Resumo das últimas 24h*'];
  const act = github ? activityLines(github) : { needs: [], closed: [] };
  const wait = [...(approvals ? [`${approvals} aprovação(ões) pendente(s) no terminal/Slack`] : []), ...waiting.map(t => `Pergunta minha: ${cleanText(t, 140)}`),
    ...(autonomyProposals ?? []).map(p => cleanText(p, 220)),
    ...(commitments?.waiting ?? []).map(t => `Pendência: ${cleanText(t, 160)}`), ...act.needs.map(n => cleanText(n, 260))];
  lines.push('', '*Precisa de você hoje*', ...(wait.length ? wait.map(w => `• ${w}`) : ['• Nada.']));
  const plan = [...wait.slice(0, 3), ...(risks ?? []).slice(0, Math.max(0, 3 - wait.length))];
  if (plan.length) lines.push('', '*Plano do dia*', ...plan.map((p, i) => `${i + 1}. ${cleanText(p.replace(/<([^|>]+)\|([^>]+)>/g, '$2'), 160)}`));
  if (act.closed.length) lines.push('', '*Fechado nas últimas 24h*', ...act.closed);
  if (fixes?.length) lines.push('', '*Resolvi sozinho*', ...fixes.slice(-8).map(f => `• ${cleanText(f, 200)}`));
  const byChannel = new Map<string, string[]>();
  for (const e of latestPerLink(day)) if (e.channel) byChannel.set(e.channel, [...byChannel.get(e.channel) ?? [], e.line]);
  lines.push('', '*Feito*');
  if (!byChannel.size) lines.push('• Nada reportado nos canais.');
  for (const [channel, entries] of byChannel) {
    lines.push(`• #${channel} (${entries.length}):`);
    for (const line of entries.slice(-4)) lines.push(`   – ${cleanText(line, 160)}`);
  }
  if (risks) lines.push('', '*Pode dar problema hoje*', ...(risks.length ? risks.slice(0, 10).map(r => `• ${cleanText(r, 220)}`) : ['• Nada previsto.']));
  if (health?.length) lines.push('', '*Produção agora*', ...health.map(h => `\u2022 ${h}`));
  if (pc?.length) lines.push('', '*Este PC*', ...pc.map(h => `\u2022 ${h}`));
  if (quota?.length || accounts?.length) lines.push('', '*Cotas dos modelos*', ...quota?.map(h => `\u2022 ${cleanText(h, 450)}`) ?? [], ...accounts?.map(h => cleanText(h, 450)) ?? []);
  if (commitments?.attention.length) lines.push('', `*Compromissos meus atrasados ou parados (${commitments.attention.length})*`, ...commitments.attention.slice(0, 8).map(t => `• ${cleanText(t, 160)}`));
  if (prs.length) {
    lines.push('', `*PRs abertos (${prs.length})*`);
    const ci: Record<string, string> = { SUCCESS: '✅', FAILURE: '❌', ERROR: '❌', PENDING: '⏳', EXPECTED: '⏳', NONE: '·' };
    for (const pr of prs.slice(0, 10)) lines.push(`• ${ci[pr.sig.split(':')[1]!] ?? '·'} <${pr.url}|${pr.url.replace(/^https:\/\/github\.com\//, '').replace('/pull/', '#')}> ${pr.title}`);
  }
  if (briefing) {
    const agenda = briefing.items.filter(i => i.section === 'agenda').slice(0, 8);
    const mail = briefing.items.filter(i => i.section === 'messages' && (i.urgency === 'urgent' || i.urgency === 'high')).slice(0, 5);
    lines.push('', '*Agenda de hoje*', ...(agenda.length ? agenda.map(i => `• ${cleanText(i.title, 140)}`) : ['• Nada na agenda.']));
    const bills = briefing.items.filter(i => i.section === 'bills').slice(0, 8);
    if (bills.length) lines.push('', '*Contas a pagar*', ...bills.map(i => `• ${i.urgency === 'urgent' ? '⚠️ ' : ''}${cleanText(i.title, 140)}${i.reason === 'bill_overdue' ? ' (vencida)' : ''}`));
    if (mail.length) lines.push('', '*E-mails que parecem urgentes*', ...mail.map(i => `• ${cleanText(i.title, 140)}`));
    const off = briefing.sources.filter(s => s.state !== 'ok').map(s => `${s.sourceId} ${s.state}`);
    if (off.length) lines.push(`_Fontes incompletas: ${off.join(', ')}_`);
  } else lines.push('', '_Briefing do Google indisponível agora._');
  if (cost || weekly?.length || opusMachineShare || wakeWithoutDelivery) lines.push('', '*Custo do harness*', ...cost ? [`• ${cost}`] : [], ...weekly?.map(h => `• ${cleanText(h, 450)}`) ?? [], ...opusMachineShare ? [`• ${opusMachineShare}`] : [], ...wakeWithoutDelivery ? [`• ${wakeWithoutDelivery}`] : []);
  if (interventionScoreboard) lines.push('', `• ${interventionScoreboard}`);
  if (github?.failed.length) lines.push(`_Fontes incompletas: ${github.failed.join(', ')}_`);
  return lines.join('\n');
}

function scanInterventions(): Promise<string> {
  const script = fileURLToPath(new URL('../scripts/scoreboard.mjs', import.meta.url));
  return new Promise(resolve => execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', script], { timeout: 120_000, maxBuffer: 1 << 20, windowsHide: true }, (error, stdout) => {
    if (error) { console.error('Intervention scoreboard failed:', error.message); resolve('Intervenções por PR: indisponível (sessões ou GitHub).'); return; }
    const line = stdout.trim().split('\n').at(-1);
    resolve(line?.startsWith('Intervenções: ') ? line : 'Intervenções por PR: resposta inválida.');
  }));
}

export class DailySummary {
  private scanning = false;
  constructor(private readonly owner: () => ReportOwner | undefined, private readonly post: Post, private readonly prs: PrWatch,
    private readonly approvals: () => number, private readonly options: { at?: string; until?: number; now?: () => number; request?: Request; quotaFile?: string; gh?: Gh; sessionsDir?: string; interventionScoreboard?: () => Promise<string>; brief?: () => BriefSource | undefined; canPost?: (owner: ReportOwner) => boolean } = {}) {}

  /** Posts the brief and then writes the full summary, once a day, the first check after `at` (07:00) and before `until` (noon): a late start skips the day. */
  async maybePost(): Promise<boolean> {
    const owner = this.owner();
    const now = (this.options.now ?? Date.now)();
    const [hh, mm] = (this.options.at ?? '07:00').split(':').map(Number);
    const local = new Date(now);
    const minutes = local.getHours() * 60 + local.getMinutes();
    const canPost = this.options.canPost ?? ((o: ReportOwner) => existsSync(join(o.dir, 'assistant.json')));
    if (!owner || !canPost(owner) || minutes < hh! * 60 + mm! || local.getHours() >= (this.options.until ?? 12)) return false;
    if (this.scanning) return false;
    const today = localDate(now), file = join(owner.dir, DAILY), claimed = () => readJsonOr<{ date?: string }>(file, {}).date === today;
    if (claimed()) return false;
    this.scanning = true;
    try {
      const source = this.options.brief?.(), facts = await briefFacts(owner.dir, now, source?.chat, this.approvals());
      const brief = await writeBrief(facts, source?.ask), choices = facts.decision?.choices, record = join(owner.dir, FULL_BRIEF_FILE), read = `# ${today}\n\nThe brief he got:\n\n${brief}\n`;
      if (this.owner()?.dir !== owner.dir || claimed()) return false;
      atomicWrite(file, JSON.stringify({ date: today }));
      const sent = await this.post(brief, null, `brief:${today}`, choices && choices.length > 1 && brief.includes('?') ? choices : undefined);
      const ts = (sent as { ts?: unknown } | undefined)?.ts;
      atomicWrite(file, JSON.stringify({ date: today, sentAt: (this.options.now ?? Date.now)(), ...(typeof ts === 'string' ? { ts } : {}) }));
      atomicWrite(record, read);
      const remote = await assistantInputs(owner, today, this.options.request ?? defaultRequest);
      const github = await githubInputs(this.options.gh ?? defaultGh, now);
      const interventionScoreboard = await (this.options.interventionScoreboard ?? scanInterventions)();
      const shares = await sessionShares(this.options.sessionsDir ?? join(homedir(), '.pi', 'agent', 'sessions'), now);
      const full = composeSummary({ interventionScoreboard, ...remote, ...withQuota(localInputs(owner.dir, now, this.prs.open(owner.dir)), owner.dir, now, this.options.quotaFile ?? QUOTA_FILE),
        approvals: this.approvals(), github, cost: harnessCost(owner.dir, now), ...shares, ...quotaSection(owner.dir, now, this.options.quotaFile ?? QUOTA_FILE) });
      atomicWrite(record, `${read}\nThe full summary, which he did not get:\n\n${full}\n`);
      return true;
    } finally { this.scanning = false; }
  }
}

/** Splits on LF only, like the JSONL writers do: a lone CR is JSON whitespace inside a record, not a record boundary. */
export async function* lfLines(stream: AsyncIterable<string>): AsyncGenerator<string> {
  let rest = '';
  for await (const chunk of stream) {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop() ?? '';
    yield* parts;
  }
  if (rest) yield rest;
}

const TAIL_PROBE_BYTES = 8192;

async function readTailChunk(path: string, size: number): Promise<{ buf: Buffer; offset: number } | undefined> {
  const length = Math.min(size, TAIL_PROBE_BYTES);
  const offset = size - length;
  const buf = Buffer.allocUnsafe(length);
  const handle = await open(path, 'r');
  try {
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buf, filled, length - filled, offset + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (offset > 0 && filled < length) return undefined;
    return { buf: buf.subarray(0, filled), offset };
  } finally {
    await handle.close();
  }
}

async function canSkipSessionFile(path: string, size: number, start: number): Promise<boolean> {
  if (size === 0) return true;
  const chunk = await readTailChunk(path, size);
  if (!chunk) return false;
  const { buf, offset } = chunk;
  let end = buf.length;
  while (end > 0) {
    const nl = buf.lastIndexOf(0x0a, end - 1);
    if (nl === -1 && offset > 0) return false;
    const lineStart = nl === -1 ? 0 : nl + 1;
    const line = buf.subarray(lineStart, end).toString('utf8').trim();
    if (line) {
      try {
        const parsed = JSON.parse(line) as { timestamp?: unknown };
        if (!parsed || typeof parsed !== 'object' || typeof parsed.timestamp !== 'string') return false;
        const ts = Date.parse(parsed.timestamp);
        return Number.isFinite(ts) && ts < start;
      } catch {
        return false;
      }
    }
    if (nl === -1) break;
    end = nl;
  }
  return offset === 0;
}

/** A failed or incomplete session scan cannot support a trustworthy share. */
export async function sessionShares(root: string, now: number): Promise<Pick<SummaryInputs, 'opusMachineShare' | 'wakeWithoutDelivery'>> {
  let total = 0, machine = 0, wakes = 0, without = 0;
  const start = now - 86_400_000;
  const scanFile = async (path: string): Promise<void> => {
    const tally = createSessionTally(start, undefined, now);
    const yields = createWakeYield(start, now);
    const stream = createReadStream(path, { encoding: 'utf8' });
    try {
      for await (const line of lfLines(stream)) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as WakeEvent;
        tally.push(event);
        yields.push(event);
      }
    } finally {
      stream.destroy();
    }
    const yieldSummary = yields.finish().summary;
    wakes += yieldSummary.wakes;
    without += yieldSummary.without;
    for (const [model, counts] of tally.result.models) if (model.startsWith('claude-opus')) {
      machine += counts.machine;
      total += counts.human + counts.machine + counts.heartbeat + counts.unknown + counts.worker;
    }
  };
  const scan = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await scan(path);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const info = await stat(path);
        if (info.mtimeMs < start && await canSkipSessionFile(path, info.size, start)) continue;
        await scanFile(path);
      }
    }
  };
  try { await scan(root); } catch { return {}; }
  return {
    opusMachineShare: total ? `Opus em avisos de máquina: ${machine}/${total} (${Number((100 * machine / total).toFixed(1))}%) — meta: perto de 0 depois do #447` : undefined,
    wakeWithoutDelivery: wakes ? `Wakes sem entrega: ${without}/${wakes} (${Math.round(100 * without / wakes)}%) — um wake sem PR/commit conta como vazio` : undefined,
  };
}


async function githubInputs(gh: Gh, now: number): Promise<Activity> {
  let me: string;
  try { me = (await gh(['api', 'user', '--jq', '.login'])).trim(); }
  catch { return { closed: [], reviews: [], mentions: [], comments: [], failed: ['GitHub (gh sem login)'] }; }
  return githubActivity(gh, now, me);
}


async function assistantInputs(owner: ReportOwner, today: string, request: Request): Promise<Pick<SummaryInputs, 'briefing' | 'waiting'>> {
  let briefing: Briefing | undefined;
  try {
    briefing = await request(owner, '/v1/briefing') as Briefing;
    if (briefing.localDate !== today) briefing = await request(owner, '/v1/briefing', {}, 120_000) as Briefing;
  } catch { briefing = undefined; }
  let waiting: string[] = [];
  try { waiting = ((await request(owner, '/v1/tasks?limit=50')) as { tasks: { status: string; title: string }[] }).tasks.filter(t => t.status === 'needs_input').map(t => t.title); }
  catch {   }
  return { briefing, waiting };
}

/**
 * What this profile recorded on disk (the day's reports, commitments, production health, PRs) and the forecast drawn
 * from it. A new sense adds its section here.
 */
export function localInputs(dir: string, now: number, prs: PrSeen[]): Omit<SummaryInputs, 'briefing' | 'waiting' | 'approvals'> {
  let items: Commitment[] = [];
  let commitments: SummaryInputs['commitments'];
  try { items = readCommitments(dir); commitments = summaryLines(items, now); } catch { commitments = undefined; }
  const health = readHealth(dir), pc = readHealth(dir, PC_FILE);
  const risks = forecast({ commitments: items, prs: prs.map(outlook), health, pc, now });
  const autonomyProposals = ladderProposalLines(dir, now);
  return { day: readDay(dir, now - 86_400_000), prs, commitments, health: healthLines(health, now), pc: healthLines(pc, now), risks, fixes: fixLines(readFixes(dir), now), ...(autonomyProposals.length ? { autonomyProposals } : {}) };
}


function quotaSection(dir: string, now: number, cacheFile: string): Pick<SummaryInputs, 'accounts' | 'weekly'> {
  try {
    const state = readJsonOr<unknown>(cacheFile, {}), economy = loadEconomy({ dir, now, weeks: 2, cacheFile });
    return { accounts: accountLines(state, now, economy), weekly: weeklyLines(economy) };
  } catch (error) { logBackgroundFailure(dir, 'quota-economy', error); return {}; }
}

function withQuota<T extends { risks?: string[] }>(inputs: T, dir: string, now: number, file: string): T & { quota: string[]; risks: string[] } {
  return { ...inputs, quota: healthLines(readHealth(dir, QUOTA_HEALTH_FILE), now), risks: [...inputs.risks ?? [], ...quotaRisks(readJsonOr<unknown>(file, {}), now)] };
}

export const BACKGROUND_FAILURE_TYPE = 'optchat-background-failure';

/** Failures of the timed reports. Every one goes to the exec log; the agent hears of each job once per session, in a hidden
 * message at its next turn. Nothing is printed: console output lands over the terminal UI the operator is reading. */
export class BackgroundFailures {
  private readonly warned = new Set<string>();
  private pending: string[] = [];
  constructor(private readonly dir: () => string | undefined) {}
  pass(label: string, run: () => Promise<unknown>) {
    return () => void run().catch(error => {
      logBackgroundFailure(this.dir(), label, error);
      if (this.warned.has(label)) return;
      this.warned.add(label);
      this.pending.push(`OptChat ${label} failed (later failures of this job go only to exec-log.jsonl): ${cleanText(error instanceof Error ? error.message : String(error), 600)}`);
    });
  }
  take() {
    if (!this.pending.length) return undefined;
    const content = `${this.pending.splice(0).join('\n')}\nMachine notice, not the operator's words.`;
    return { message: { customType: BACKGROUND_FAILURE_TYPE, content, display: false } };
  }
}

/** Timers for the PR watch (every 3 min) and the morning summary (checked every minute), per session. */
export function registerSlackReports(pi: ExtensionAPI, owner: () => ReportOwner | undefined, post: Post, approvals: () => number, brief?: (registry: ModelRegistry) => BriefSource | undefined, merged?: (prs: MergedPr[]) => Promise<void>) {
  const prs = new PrWatch(owner, post, undefined, undefined, merged);
  let registry: ModelRegistry | undefined;
  const daily = new DailySummary(owner, post, prs, approvals, { brief: () => registry && brief?.(registry) });
  const weekly = new WeeklyScoreboard(owner, post);
  let timers: ReturnType<typeof setInterval>[] = [];
  const failures = new BackgroundFailures(() => owner()?.dir);
  const pass = failures.pass.bind(failures);
  pi.on('before_agent_start', () => failures.take());
  const prPass = pass('PR watch', () => prs.poll());
  pi.on('session_start', (_event, ctx) => {
    registry = ctx.modelRegistry;
    for (const t of timers) clearInterval(t);
    const first = setTimeout(prPass, 30_000); first.unref?.();
    timers = [first, setInterval(prPass, 3 * 60_000), setInterval(pass('morning summary', () => daily.maybePost()), 60_000),
      setInterval(pass('weekly scoreboard', () => weekly.maybePost()), 5 * 60_000)];
    for (const t of timers) t.unref?.();
  });
  pi.on('session_shutdown', () => { for (const t of timers) clearInterval(t); timers = []; });
  return { prs, daily, weekly };
}
