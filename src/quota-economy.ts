import { homedir } from 'node:os';
import { join } from 'node:path';
import type { QuotaRow } from './quota-history.ts';
import type { PaceForecast } from './quota-pace.ts';
import { nonnegative } from './diagnostic-metadata.ts';
import { readJsonOr } from './store.ts';
import { asRecord } from './record.ts';

/**
 * Where an account's quota goes. The quota history says how many points each window consumed between two readings; usage.jsonl
 * says how many tokens the calls on that provider took in the same interval, and what they would cost at API prices. A point of
 * the week follows the tokens, a Haiku one counting a fifth (r2 0.94 on unseen 12-hour steps, 08-22/12/2026), not the API
 * price (0.29). A call recorded with cost 0 (subscription models) is priced from Pi's model registry (`models-store.json`); a
 * model the registry has no price for stays unpriced, and its tokens are reported instead of a made-up dollar figure.
 */
export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
const BRASILIA_MS = 3 * 3_600_000;
/** The Brasília day `at` falls on, `YYYY-MM-DD`, and its midnight. */
export const dayOf = (at: number) => new Date(at - BRASILIA_MS).toISOString().slice(0, 10);
export const dayStart = (at: number) => Math.floor((at - BRASILIA_MS) / DAY_MS) * DAY_MS + BRASILIA_MS;
/** Two readings belong to one quota period when their reset times differ by less than this (the providers' reset stamp jitters). */
export const SAME_PERIOD_MS = 5 * 60_000;

/** `auto`: the main model in a turn the operator did not write in. */
export type RoleKey = 'main' | 'subagent' | 'compactor' | 'other' | 'auto';
export const ROLE_KEYS: readonly RoleKey[] = ['main', 'subagent', 'compactor', 'other', 'auto'];
export interface Call {
  at: number; provider: string; model?: string; runId?: string; role: RoleKey; tokens: number;
  /** Tokens as the subscription quota counts them; `tokens` when absent. */ weighted?: number;
  /** API-equivalent US$; undefined when no price is known. */ usd?: number;
  /** A bucket of the usage aggregate stands for several calls, some of them maybe unpriced. */ calls?: number; unpricedTokens?: number;
}
export const weightedOf = (call: Call) => call.weighted ?? call.tokens;
const unpricedOf = (call: Call) => call.unpricedTokens ?? (call.usd === undefined ? call.tokens : 0);
export interface Spend { calls: number; tokens: number; usd: number; unpricedTokens: number }
export interface Rates { input: number; output: number; cacheRead: number; cacheWrite: number; tiers?: { inputTokensAbove: number; input: number; output: number; cacheRead: number; cacheWrite: number }[] }
/** `provider/model` (the base provider: `openai-codex-account-2` is `openai-codex`) to US$ per million tokens. */
export type RateTable = Map<string, Rates>;

export const baseProvider = (provider: string) => provider.replace(/-account-\d+$/, '');
/** `crew` is the workers' own memory. */
export const roleKey = (role: unknown): RoleKey => role === 'crew' ? 'compactor' : role === 'main' || role === 'subagent' || role === 'compactor' ? role : 'other';
const HAIKU_WEIGHT = 0.2;
const emptySpend = (): Spend => ({ calls: 0, tokens: 0, usd: 0, unpricedTokens: 0 });
const addSpend = (to: Spend, call: Call) => {
  to.calls += call.calls ?? 1; to.tokens += call.tokens; to.unpricedTokens += unpricedOf(call); to.usd += call.usd ?? 0;
};

const rate = (value: unknown) => nonnegative(value) ? value : 0;
const ratesOf = (value: unknown): Rates | undefined => {
  const c = asRecord(value);
  const base = { input: rate(c.input), output: rate(c.output), cacheRead: rate(c.cacheRead), cacheWrite: rate(c.cacheWrite) };
  if (!base.input && !base.output && !base.cacheRead && !base.cacheWrite) return undefined;
  const tiers = (Array.isArray(c.tiers) ? c.tiers : []).flatMap(t => nonnegative(asRecord(t).inputTokensAbove)
    ? [{ inputTokensAbove: asRecord(t).inputTokensAbove as number, input: rate(asRecord(t).input), output: rate(asRecord(t).output), cacheRead: rate(asRecord(t).cacheRead), cacheWrite: rate(asRecord(t).cacheWrite) }] : []);
  return { ...base, ...tiers.length ? { tiers } : {} };
};

/** Pi's model registry cache (`models-store.json`): per-token prices of every model it lists. Empty when the file is missing. */
export function readRates(file = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'models-store.json')): RateTable {
  const table: RateTable = new Map();
  for (const [provider, entry] of Object.entries(asRecord(readJsonOr<unknown>(file, {})))) {
    const models = asRecord(entry).models;
    for (const model of Array.isArray(models) ? models : []) {
      const m = asRecord(model), rates = ratesOf(m.cost);
      if (typeof m.id === 'string' && rates) table.set(`${provider}/${m.id}`, rates);
    }
  }
  return table;
}

// external: Pi calculateCost chooses price tiers from the full input size.
function priced(usage: Record<string, unknown>, rates: Rates): number {
  const input = Number(usage.input) || 0, output = Number(usage.output) || 0, cacheRead = Number(usage.cacheRead) || 0, cacheWrite = Number(usage.cacheWrite) || 0;
  const long = Math.min(Number(usage.cacheWrite1h) || 0, cacheWrite);
  const size = input + cacheRead + cacheWrite;
  let r: Pick<Rates, 'input' | 'output' | 'cacheRead' | 'cacheWrite'> = rates, matched = -1;
  for (const tier of rates.tiers ?? []) if (size > tier.inputTokensAbove && tier.inputTokensAbove > matched) { r = tier; matched = tier.inputTokensAbove; }
  return (r.input * input + r.output * output + r.cacheRead * cacheRead + r.cacheWrite * (cacheWrite - long) + rates.input * 2 * long) / 1e6;
}

/** One usage.jsonl record as a call: its recorded cost when there is one, else the registry's price, else unpriced. Undefined for a record with no usage. */
export function toCall(entry: unknown, rates: RateTable): Call | undefined {
  const e = asRecord(entry), usage = asRecord(e.usage), at = typeof e.date === 'number' ? e.date : Date.parse(String(e.date));
  if (!Object.keys(usage).length || !Number.isFinite(at)) return undefined;
  const parts = ['input', 'output', 'cacheRead', 'cacheWrite'].reduce((sum, k) => sum + (nonnegative(usage[k]) ? usage[k] as number : 0), 0);
  const tokens = nonnegative(usage.totalTokens) && usage.totalTokens > 0 ? usage.totalTokens : parts;
  const provider = typeof e.provider === 'string' ? e.provider : '';
  const recorded = asRecord(usage.cost).total;
  let usd: number | undefined;
  if (nonnegative(recorded) && recorded > 0) usd = recorded;
  else if (!parts) usd = 0;
  else { const r = rates.get(`${baseProvider(provider)}/${String(e.model)}`); if (r) usd = priced(usage, r); }
  return { at, provider, ...typeof e.model === 'string' ? { model: e.model } : {}, ...typeof e.runId === 'string' ? { runId: e.runId } : {}, role: e.role === 'main' && e.kind === 'heartbeat' ? 'auto' : roleKey(e.role), tokens, weighted: String(e.model).includes('haiku') ? Math.round(tokens * HAIKU_WEIGHT) : tokens, usd };
}

export interface WindowEconomy {
  /** Pairs of consecutive readings inside one quota period. */
  intervals: number;
  /** Percentage points consumed over those intervals. */
  points: number;
  tokens: number;
  usd: number;
  unpricedTokens: number;
}
export interface AccountEconomy { provider: string; plan?: string; w5h?: WindowEconomy; w7d?: WindowEconomy;
  /** Weighted tokens behind 1% of the week, from the quota period (of 10 points or more, when there is one) with the most of them: use of the account outside this profile only lowers it. */ tokensPerPoint?: number;
  /** Where the 7-day meter will be at its reset at the recent burn rate (quota-pace.ts); set by `loadEconomy`. */ pace?: PaceForecast }
export interface WeekAccount { spend: Spend; byRole: Record<RoleKey, Spend>; points7d: number; points5h: number }
export interface Week {
  /** Exclusive start and inclusive end, ms; `index` 0 is the latest seven days. */
  index: number; from: number; to: number;
  byAccount: Record<string, WeekAccount>;
  byRole: Record<RoleKey, Spend>;
  /** Calls the usage log records without a provider (session overhead). */
  unattributed: Spend;
}
/** Points of the week by who spent them. */
export type Points = Record<RoleKey, number>;
export interface Economy { now: number; since?: number;   usageMissing?: true; accounts: AccountEconomy[]; weeks: Week[];
  /** Today and yesterday (Brasília) on the account that ran most of the conversation; a day that began before the ledger told automatic turns apart is left out. */ points?: { provider: string; today?: Points; yesterday?: Points } }

interface Interval { from: number; to: number; points: number; resetAt: number }
/** Points consumed between consecutive readings of one window; a reset (new reset time) or a drop starts a new period and counts nothing, never a negative amount. */
export function intervalsOf(rows: readonly QuotaRow[], key: 'w5h' | 'w7d'): Interval[] {
  const out: Interval[] = [];
  let prev: QuotaRow | undefined;
  for (const row of rows) {
    const w = row[key], p = prev?.[key];
    if (w && p && prev && Math.abs(w.resetAt - p.resetAt) < SAME_PERIOD_MS && w.used >= p.used && row.fetchedAt > prev.fetchedAt)
      out.push({ from: prev.fetchedAt, to: row.fetchedAt, points: w.used - p.used, resetAt: w.resetAt });
    prev = w ? row : undefined;
  }
  return out;
}


class Ledger {
  readonly at: number[] = [];
  readonly tokens = [0]; readonly weighted = [0]; readonly usd = [0]; readonly unpriced = [0]; readonly calls: Call[];
  constructor(calls: Call[]) {
    this.calls = calls;
    for (const c of calls) {
      this.at.push(c.at);
      this.tokens.push(this.tokens.at(-1)! + c.tokens);
      this.weighted.push(this.weighted.at(-1)! + weightedOf(c));
      this.usd.push(this.usd.at(-1)! + (c.usd ?? 0));
      this.unpriced.push(this.unpriced.at(-1)! + unpricedOf(c));
    }
  }

  private upTo(t: number) { let lo = 0, hi = this.at.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (this.at[mid]! <= t) lo = mid + 1; else hi = mid; } return lo; }
  between(from: number, to: number) { const a = this.upTo(from), b = this.upTo(to); return { tokens: this.tokens[b]! - this.tokens[a]!, weighted: this.weighted[b]! - this.weighted[a]!, usd: this.usd[b]! - this.usd[a]!, unpricedTokens: this.unpriced[b]! - this.unpriced[a]! }; }
}

function windowEconomy(intervals: readonly Interval[], ledger: Ledger | undefined): WindowEconomy | undefined {
  if (!intervals.length) return undefined;
  const sum: WindowEconomy = { intervals: intervals.length, points: 0, tokens: 0, usd: 0, unpricedTokens: 0 };
  for (const i of intervals) {
    sum.points += i.points;
    const s = ledger?.between(i.from, i.to);
    if (s) { sum.tokens += s.tokens; sum.usd += s.usd; sum.unpricedTokens += s.unpricedTokens; }
  }
  return sum;
}

const MIN_PERIOD_POINTS = 10;
function pointRate(intervals: readonly Interval[], ledger: Ledger | undefined): number | undefined {
  const periods: { resetAt: number; points: number; weighted: number }[] = [], all = { points: 0, weighted: 0 };
  for (const i of intervals) {
    let period = periods.at(-1);
    if (!period || Math.abs(period.resetAt - i.resetAt) >= SAME_PERIOD_MS) periods.push(period = { resetAt: i.resetAt, points: 0, weighted: 0 });
    const weighted = ledger?.between(i.from, i.to).weighted ?? 0;
    for (const sum of [period, all]) { sum.points += i.points; sum.weighted += weighted; }
  }
  const known = periods.filter(p => p.points >= MIN_PERIOD_POINTS);
  return Math.max(0, ...(known.length ? known : [all]).map(p => p.points ? p.weighted / p.points : 0)) || undefined;
}

/** The points each kind of turn took on one account from `from` until `to` (exclusive). */
export function pointsBetween(calls: readonly Call[], { provider, tokensPerPoint }: AccountEconomy, from: number, to: number): Points {
  const points = Object.fromEntries(ROLE_KEYS.map(k => [k, 0])) as Points;
  if (tokensPerPoint) for (const c of calls) if (c.provider === provider && c.at >= from && c.at < to) points[c.role] += weightedOf(c) / tokensPerPoint;
  return points;
}

/**
 * The quota economy from the history rows and the priced calls: per account the tokens per 1% of the week, the points of today
 * and yesterday by kind of turn, and the last `weeks` weeks (newest first) by account and by role. Pure: the files are read by the caller.
 */
export function analyzeQuota(history: readonly QuotaRow[], calls: readonly Call[], now: number, weeks = 2, providers: readonly string[] = []): Economy {
  const rows = new Map<string, QuotaRow[]>();
  for (const row of history) (rows.get(row.provider) ?? rows.set(row.provider, []).get(row.provider)!).push(row);
  for (const list of rows.values()) list.sort((a, b) => a.fetchedAt - b.fetchedAt);
  const byProvider = new Map<string, Call[]>();
  for (const call of calls) (byProvider.get(call.provider) ?? byProvider.set(call.provider, []).get(call.provider)!).push(call);
  const ledgers = new Map([...byProvider].map(([p, list]) => [p, new Ledger(list.sort((a, b) => a.at - b.at))] as const));
  const ids = [...new Set([...rows.keys(), ...providers])].sort();
  const intervals = new Map(ids.map(id => [id, { w5h: intervalsOf(rows.get(id) ?? [], 'w5h'), w7d: intervalsOf(rows.get(id) ?? [], 'w7d') }] as const));

  const accounts = ids.map((id): AccountEconomy => {
    const plan = [...rows.get(id) ?? []].reverse().find(r => r.plan)?.plan, i = intervals.get(id)!, ledger = ledgers.get(id);
    return { provider: id, ...plan ? { plan } : {}, w5h: windowEconomy(i.w5h, ledger), w7d: windowEconomy(i.w7d, ledger), tokensPerPoint: pointRate(i.w7d, ledger) };
  });

  const slices: Week[] = [];
  for (let index = 0; index < weeks; index++) {
    const to = now - index * WEEK_MS, from = to - WEEK_MS;
    const week: Week = { index, from, to, byAccount: {}, byRole: Object.fromEntries(ROLE_KEYS.map(k => [k, emptySpend()])) as Record<RoleKey, Spend>, unattributed: emptySpend() };
    const account = (id: string) => week.byAccount[id] ??= { spend: emptySpend(), byRole: Object.fromEntries(ROLE_KEYS.map(k => [k, emptySpend()])) as Record<RoleKey, Spend>, points7d: 0, points5h: 0 };
    for (const id of ids) account(id);
    for (const call of calls) {
      if (call.at <= from || call.at > to) continue;
      addSpend(week.byRole[call.role], call);
      if (!call.provider) { addSpend(week.unattributed, call); continue; }
      const a = account(call.provider);
      addSpend(a.spend, call); addSpend(a.byRole[call.role], call);
    }
    for (const id of ids) {
      const a = week.byAccount[id]!;
      for (const i of intervals.get(id)!.w7d) if (i.to > from && i.to <= to) a.points7d += i.points;
      for (const i of intervals.get(id)!.w5h) if (i.to > from && i.to <= to) a.points5h += i.points;
    }
    slices.push(week);
  }
  const talk = (a: AccountEconomy) => slices[0]?.byAccount[a.provider]?.byRole.main.tokens ?? 0;
  const main = accounts.filter(a => a.tokensPerPoint && talk(a)).sort((a, b) => talk(b) - talk(a))[0], today = dayStart(now);
  const split = calls.reduce((first, c) => c.role === 'auto' ? Math.min(first, c.at) : first, Infinity), day = (from: number, to: number) => from >= split ? pointsBetween(calls, main!, from, to) : undefined;
  const points = main && { provider: main.provider, today: day(today, now + 1), yesterday: day(today - DAY_MS, today) };
  return { now, since: history[0]?.fetchedAt, accounts, weeks: slices, ...points ? { points } : {} };
}
