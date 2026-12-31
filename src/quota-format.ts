import { brasiliaDayTime } from './quota-hold.ts';
import { QUOTA_STALE_MS, routeBlock } from './quota-health.ts';
import { quotaWindows, type QuotaWindowRow } from './quota-history.ts';
import { dayOf, ROLE_KEYS, type AccountEconomy, type Economy, type Points, type RoleKey, type Spend, type WindowEconomy } from './quota-economy.ts';
import { paceText } from './quota-pace.ts';
import { safeIdentifier } from './diagnostic-metadata.ts';
import { asRecord } from './record.ts';


/** A reset time: the clock alone when it falls on the same Brasília day as `now` (and `always` is off), else `dd/mm HH:MM`. */
export function resetText(at: number, now: number, always = false): string {
  return !always && dayOf(at) === dayOf(now) ? brasiliaDayTime(at).slice(6) : brasiliaDayTime(at);
}
export const usd = (value: number) => `US$${value.toFixed(2)}`;
export const compactTokens = (n: number) => n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n));

/** State of a single 5h or 7d quota window at a point in time. */
export type QuotaWindowState =
  | { status: 'missing' }
  | { status: 'open'; used: number; resetAt: number }
  | { status: 'expired'; used: number; resetAt: number };

/** Shared read-only classification of an account's cached quota state for `/cota` and Slack App Home. */
export interface AccountQuotaState {
  id: string;
  authType: 'oauth' | 'api_key' | undefined;
  invalidated: boolean;
  apiKey: boolean;
  w5h: QuotaWindowState;
  w7d: QuotaWindowState;
  hasOpenWindow: boolean;
  hasWindow: boolean;
  highUsage: boolean;
  blockedUntil: number | undefined;
  unserviceable: boolean;
  fetchedAt: number | undefined;
  stale: boolean;
}

function classifyWindow(w: QuotaWindowRow | undefined, now: number): QuotaWindowState {
  if (!w) return { status: 'missing' };
  return w.resetAt > now
    ? { status: 'open', used: w.used, resetAt: w.resetAt }
    : { status: 'expired', used: w.used, resetAt: w.resetAt };
}

function windowStateText(name: '5h' | '7d', w: QuotaWindowState, now: number): string | undefined {
  if (w.status === 'missing') return undefined;
  const used = Math.round(w.used * 10) / 10;
  if (w.status === 'expired') return `${name} ${used}% na última leitura (janela já renovou)`;
  return `${name} ${used}% usado, renova ${resetText(w.resetAt, now, name === '7d')}`;
}

/** `5h 5% usado, renova 14:59`; a window whose reset time has passed is an old reading, said as such instead of as current use. */
export function windowText(name: '5h' | '7d', w: QuotaWindowRow | undefined, now: number): string | undefined {
  return windowStateText(name, classifyWindow(w, now), now);
}

/** Where the points of the main account's week went, one line for today and one for yesterday; a part under half a point is left out, and nothing is said without a history. */
export function pointLines({ points }: Pick<Economy, 'points'>): string[] {
  const line = (day: string, p?: Points) => {
    if (!p) return [];
    const parts = ([['conversa', p.main], ['automáticos', p.auto + p.other], ['memória', p.compactor], ['workers', p.subagent]] as const)
      .map(([name, n]) => ({ name, n: Math.round(n) })).filter(part => part.n);
    return parts.length ? [`${day}: ${parts.map(({ name, n }, i) => `${name} ${n}${i ? '' : n === 1 ? ' ponto' : ' pontos'}`).join(', ')} (${parts.reduce((sum, part) => sum + part.n, 0)}% da semana de ${points!.provider})`] : [];
  };
  return points ? [...line('Hoje', points.today), ...line('Ontem', points.yesterday)] : [];
}

/** The credential kind pi-multi-account recorded for `id` (`oauth` or `api_key`), or undefined when unknown. */
export function authTypeOf(id: string, state: unknown): 'oauth' | 'api_key' | undefined {
  const recorded = asRecord(asRecord(state).authTypeByProvider)[id];
  if (recorded === 'oauth' || recorded === 'api_key') return recorded;
  const plan = asRecord(asRecord(asRecord(state).usageByProvider)[id]).plan;
  return plan === 'api-key' ? 'api_key' : undefined;
}

export function authTag(type: 'oauth' | 'api_key' | undefined): string {
  return type === 'oauth' ? ' [OAuth]' : type === 'api_key' ? ' [API key]' : '';
}

/** Classifies a single account's cached quota state without polling any provider. */
export function classifyAccountQuota(id: string, state: unknown, now: number): AccountQuotaState {
  const data = asRecord(state);
  const authType = authTypeOf(id, state);
  const invalidated = Boolean(asRecord(data.invalidatedByProvider)[id]);
  const usage = asRecord(asRecord(data.usageByProvider)[id]);
  const raw = quotaWindows(usage);
  const w5h = classifyWindow(raw.w5h, now);
  const w7d = classifyWindow(raw.w7d, now);
  const hasOpenWindow = w5h.status === 'open' || w7d.status === 'open';
  const hasWindow = w5h.status !== 'missing' || w7d.status !== 'missing';
  const apiKey = (usage.plan === 'api-key' || authType === 'api_key') && !hasWindow;
  const highUsage = [w5h, w7d].some(w => w.status === 'open' && w.used >= 80);
  const blockedUntil = routeBlock(state, id, '', now);
  const unserviceable = usage.serviceable === false;
  const fetchedAt = typeof usage.fetchedAt === 'number' && Number.isFinite(usage.fetchedAt) ? usage.fetchedAt : undefined;
  const stale = fetchedAt !== undefined && now - fetchedAt > QUOTA_STALE_MS;
  return { id, authType, invalidated, apiKey, w5h, w7d, hasOpenWindow, hasWindow, highUsage, blockedUntil, unserviceable, fetchedAt, stale };
}

/** Classifies every account present in `accountIds(state)` in sorted order. */
export function classifyAccounts(state: unknown, now: number): AccountQuotaState[] {
  return accountIds(state).map(id => classifyAccountQuota(id, state, now));
}

/**
 * One account's line (without its name): both windows with their resets, `esgotada até` when the cache says it cannot serve
 * (a window at 100%, a cooldown, or a fresh `serviceable: false`), `API key, sem limite de cota` for an API-key account.
 */
export function accountText(id: string, state: unknown, now: number, economy?: AccountEconomy): string {
  const info = classifyAccountQuota(id, state, now);
  if (info.invalidated) {
    return info.authType === 'api_key'
      ? '🔐 *API key recusada* — atualize com `/login` no terminal'
      : `🔐 *login OAuth expirado* — mande *login ${id}*`;
  }
  const parts = info.apiKey ? ['API key, sem limite de cota']
    : [windowStateText('5h', info.w5h, now), windowStateText('7d', info.w7d, now)].filter((p): p is string => Boolean(p));
  if (!parts.length) parts.push(info.blockedUntil ? 'sem medição de cota' : 'sem medição');
  if (info.blockedUntil) parts.push(`*esgotada até ${resetText(info.blockedUntil, now, true)}*`);
  else if (info.unserviceable) parts.push(info.fetchedAt !== undefined ? `*sem acesso na última leitura* (${brasiliaDayTime(info.fetchedAt)})` : '*sem acesso na última leitura*');
  if (!info.blockedUntil && economy?.pace) parts.push(paceText(economy.pace));
  return parts.join(' · ');
}

/** The ids of every account in the cache (a reading, cooldown, invalidation or auth type), sorted; unsafe ids never reach a message. */
export function accountIds(state: unknown): string[] {
  const data = asRecord(state);
  return [...new Set([
    ...Object.keys(asRecord(data.usageByProvider)),
    ...Object.keys(asRecord(data.exhaustedUntilByProvider)),
    ...Object.keys(asRecord(data.invalidatedByProvider)),
    ...Object.keys(asRecord(data.authTypeByProvider)),
  ])].filter(id => safeIdentifier(id)).sort();
}

/** One bullet per account: the `cota` command, the morning summary and the terminal command share it. */
export function accountLines(state: unknown, now: number, economy?: Economy, label: (id: string) => string = id => id): string[] {
  const ids = accountIds(state);
  if (!ids.length) return ['sem leitura de cota (o pi-multi-account ainda não mediu nenhuma conta)'];
  const recordedAuth = asRecord(asRecord(state).authTypeByProvider);
  return ids.map(id => {
    const rawKind = recordedAuth[id];
    const tag = rawKind === 'oauth' || rawKind === 'api_key' ? authTag(rawKind) : '';
    return `• ${label(id)}${tag}: ${accountText(id, state, now, economy?.accounts.find(a => a.provider === id))}`;
  });
}

const ROLE_LABEL: Record<RoleKey, string> = { main: 'main', subagent: 'subagent', compactor: 'compactor', other: 'outros', auto: 'automático' };
const spendText = (s: Spend) => `${usd(s.usd)}${s.unpricedTokens ? ` +${compactTokens(s.unpricedTokens)} tokens sem preço` : ''}`;
const signed = (n: number) => `${n >= 0 ? '+' : ''}${Math.round(n * 10) / 10}`;

/**
 * The compact weekly block for the 07:00 summary: the last 7 days against the 7 before, API-equivalent US$ per account with the
 * points of its 7d window consumed, then US$ per role. Accounts and roles with no spend in either week are left out.
 */
export function weeklyLines(economy: Economy, label: (id: string) => string = id => id): string[] {
  const [now, before] = economy.weeks;
  if (!now || economy.usageMissing) return [];
  const out: string[] = [];
  for (const id of Object.keys(now.byAccount).sort()) {
    const a = now.byAccount[id]!, b = before?.byAccount[id];
    if (!a.spend.calls && !b?.spend.calls) continue;
    const pts = a.points7d || b?.points7d ? ` · 7d: ${signed(a.points7d)} pts${b ? ` (antes ${signed(b.points7d)})` : ''}` : '';
    out.push(`${label(id)}: ${spendText(a.spend)}${b ? ` (antes ${spendText(b.spend)})` : ''}${pts}`);
  }
  const roles = ROLE_KEYS.filter(k => now.byRole[k].calls || before?.byRole[k].calls)
    .map(k => `${ROLE_LABEL[k]} ${spendText(now.byRole[k])}${before ? ` (antes ${spendText(before.byRole[k])})` : ''}`);
  if (roles.length) out.push(`Por papel: ${roles.join(' · ')}`);
  return out.length ? ['US$ equivalente em API, últimos 7 dias (antes entre parênteses):', ...out] : [];
}

const windowRow = (name: string, w: WindowEconomy | undefined) => w
  ? `${name}: ${signed(w.points)} pts em ${w.intervals} leituras · ${compactTokens(w.tokens)} tokens${w.points > 0 ? '' : ' · sem pontos consumidos ainda'}`
  : `${name}: sem leituras suficientes ainda`;

/** The full report for `scripts/quota-report.mjs` and the terminal `/cota`: every account's quota, its economy and the weekly comparison. */
export function reportText(state: unknown, economy: Economy, label: (id: string) => string = id => id): string {
  const { now } = economy;
  const lines = [...pointLines(economy), 'Cota por conta (leitura em cache, horário de Brasília):', ...accountLines(state, now, economy, label)];
  lines.push('', `Histórico de cota: ${economy.since ? `desde ${brasiliaDayTime(economy.since)}` : 'ainda sem leituras'} (os pontos por tipo de turno aparecem depois de um dia inteiro de registro).`);
  for (const a of economy.accounts) {
    if (a.plan === 'api-key' || (!a.w5h && !a.w7d)) continue;
    lines.push(`• ${label(a.provider)}`, `   ${windowRow('7d', a.w7d)}${a.tokensPerPoint ? ` · 1% = ${compactTokens(a.tokensPerPoint)} tokens` : ''}`, `   ${windowRow('5h', a.w5h)}`);
  }
  if (economy.usageMissing) lines.push('', 'Gasto em US$ e tokens: o agregado de uso do perfil ainda não existe (o amostrador o cria no próximo ciclo de 5 minutos).');
  else for (const week of economy.weeks) {
    const covered = economy.since !== undefined && economy.since < week.to;
    lines.push('', `Semana ${week.index === 0 ? 'mais recente' : `-${week.index}`} (${brasiliaDayTime(week.from)} → ${brasiliaDayTime(week.to)}):`);
    for (const id of Object.keys(week.byAccount).sort()) {
      const a = week.byAccount[id]!;
      if (!a.spend.calls && !a.points7d && !a.points5h) continue;
      const roles = ROLE_KEYS.filter(k => a.byRole[k].calls).map(k => `${ROLE_LABEL[k]} ${spendText(a.byRole[k])}`).join(', ');
      lines.push(`• ${label(id)}: ${spendText(a.spend)} · ${compactTokens(a.spend.tokens)} tokens · ${a.spend.calls} chamadas · ${covered ? `cota 7d ${signed(a.points7d)} pts, 5h ${signed(a.points5h)} pts` : 'cota sem histórico nesta semana'}${roles ? ` · ${roles}` : ''}`);
    }
    if (week.unattributed.calls) lines.push(`• sem conta registrada: ${spendText(week.unattributed)} · ${compactTokens(week.unattributed.tokens)} tokens`);
    lines.push(`Por papel: ${ROLE_KEYS.map(k => `${ROLE_LABEL[k]} ${spendText(week.byRole[k])}`).join(' · ')}`);
  }
  return lines.join('\n');
}
