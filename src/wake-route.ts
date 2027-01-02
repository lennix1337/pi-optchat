import { accountGroup } from './account.ts';
import type { ModelChoice } from './compactor.ts';
import { quotaWindows, type QuotaRow } from './quota-history.ts';
import { brasiliaDayTime } from './quota-hold.ts';
import { QUOTA_NEAR_PERCENT, QUOTA_STALE_MS, routeBlock } from './quota-health.ts';
import { forecastPace, PACE_TARGET_PCT, paceForecasts } from './quota-pace.ts';
import { record } from './record.ts';

/** What a wake may run on right now. A `choice` is the first route that is not out of quota; with none, `until` is when the
 * earliest blocked route comes back. Neither: nothing is known about any route, so the wake goes ahead as before. */
export interface RouteDecision { choice?: ModelChoice; until?: number; why?: string }

/**
 * The first of `routes` (best first) whose provider is neither out of quota in the cached state nor blocked by a recent failed
 * wake (`blocks`, provider -> until). Routes the registry does not publish are skipped. Reads only; it never calls a model.
 */
export function pickWakeRoute(routes: ModelChoice[], state: unknown, blocks: Readonly<Record<string, number>>, now: number,
  published: (choice: ModelChoice) => boolean = () => true): RouteDecision | undefined {
  const blocked: { choice: ModelChoice; until: number }[] = [];
  for (const choice of routes) {
    if (!published(choice)) continue;
    const ends = [routeBlock(state, choice.provider, choice.model, now), blocks[choice.provider]].filter((at): at is number => at !== undefined && at > now);
    if (!ends.length) return { choice };
    blocked.push({ choice, until: Math.max(...ends) });
  }
  if (!blocked.length) return undefined;
  const until = Math.min(...blocked.map(route => route.until));
  return { until, why: blocked.map(route => `${route.choice.provider}/${route.choice.model} até ${brasiliaDayTime(route.until)}`).join('; ') };
}

const WORKER_SHARE_PCT = 5;
const accountLabel = (provider: string) => provider.replace(/^openai-codex/, 'codex').replace(/^anthropic/, 'claude').replace('-account-', '-');

/**
 * A worker kind's routes, best first by the quota cache, each family's on every account of that family with a current weekly
 * reading, billed by subscription and under 90% in both windows once its `load` of workers is counted. First the other accounts
 * whose week would expire unused, soonest reset first; then Claude, which the main agent lives on, while its week has room; then
 * the rest, and Claude last once its own week is headed past the target.
 * `why` says in a few words what decided. `pickWakeRoute` takes the first that is not blocked.
 */
export function quotaOrder(routes: ModelChoice[], state: unknown, history: readonly QuotaRow[], now: number, load: (provider: string) => number = () => 0) {
  const usage = (state as { usageByProvider?: Record<string, { fetchedAt?: number; plan?: string } | undefined> } | null | undefined)?.usageByProvider ?? {}, over = claudeOver(history, now);
  const open = routes.flatMap(route => Object.entries(usage).flatMap(([provider, reading]) => {
    const fetchedAt = reading?.fetchedAt, { w5h, w7d } = quotaWindows(reading), share = load(provider) * WORKER_SHARE_PCT;
    if (accountGroup(provider) !== accountGroup(route.provider) || fetchedAt === undefined || now - fetchedAt > QUOTA_STALE_MS || /^api[-_ ]key/i.test(reading?.plan ?? '')) return [];
    if (!w7d || w7d.resetAt <= now || [w7d, w5h].some(window => window && window.resetAt > now && window.used + share >= QUOTA_NEAR_PERCENT)) return [];
    const rows = [...history.filter(row => row.provider === provider && row.fetchedAt < fetchedAt), { at: now, provider, fetchedAt, w7d }];
    const projected = forecastPace(rows, now)?.projectedAtReset ?? w7d.used;
    const claude = accountGroup(provider) === 'anthropic', spare = projected + share < PACE_TARGET_PCT;
    return [{ choice: { ...route, provider }, tier: claude ? over ? 3 : 1 : spare ? 0 : 2, resetAt: w7d.resetAt, used: w7d.used, projected }];
  })).sort((a, b) => a.tier - b.tier || a.resetAt - b.resetAt);
  return open.map(({ choice, tier, resetAt, used, projected }) => ({ choice, why: `${accountLabel(choice.provider)}: ${tier === 0 ? `${Math.round(100 - projected)}% would expire ${brasiliaDayTime(resetAt).slice(0, 5)}`
    : tier === 1 ? 'no other account has quota to spare' : tier === 3 ? 'no other account is open' : `${used}% of its week used`}` }));
}

/**
 * `model` on the account of its family with the most quota left right now: the fuller of its two windows decides. A blocked
 * account loses to any open one; one without a current reading loses to any measured one. A tie keeps `model`'s own account.
 */
export function roomiestAccount<M extends { provider: string; id: string }>(model: M, models: readonly M[], state: unknown, now: number): M {
  const usage = (state as { usageByProvider?: Record<string, { fetchedAt?: number } | undefined> } | null | undefined)?.usageByProvider ?? {};
  const left = ({ provider, id }: M) => {
    if (routeBlock(state, provider, id, now) !== undefined) return -2;
    const reading = usage[provider], open = Object.values(quotaWindows(reading)).filter(window => window.resetAt > now);
    if (!open.length || reading?.fetchedAt === undefined || now - reading.fetchedAt > QUOTA_STALE_MS) return -1;
    return 100 - Math.max(...open.map(window => window.used));
  };
  return models.filter(other => other.id === model.id && accountGroup(other.provider) === accountGroup(model.provider))
    .reduce((best, other) => left(other) > left(best) ? other : best, model);
}

/** The week of any Claude account is headed past the target: what can run elsewhere should, so the main agent does not run out before the reset. */
export const claudeOver = (history: readonly QuotaRow[], now: number) => paceForecasts(history, now)
  .some(forecast => accountGroup(forecast.provider) === 'anthropic' && forecast.projectedAtReset >= PACE_TARGET_PCT);

/** A wake's routes with Claude's last while its week is headed past the target; otherwise as they came. */
export const wakeOrder = (routes: ModelChoice[], history: readonly QuotaRow[], now: number) => {
  if (!claudeOver(history, now)) return routes;
  const claude = (route: ModelChoice) => accountGroup(route.provider) === 'anthropic';
  return [...routes.filter(route => !claude(route)), ...routes.filter(claude)];
};

/** Every provider id the cached quota file or the failed-wake blocks mention: the accounts a wake could be routed across. */
export function knownProviders(state: unknown, blocks: Readonly<Record<string, number>> = {}): string[] {
  const data = state !== null && typeof state === 'object' ? state as Record<string, unknown> : {};
  const keys = (value: unknown) => record(value) ? Object.keys(value) : [];
  return [...new Set([...keys(data.usageByProvider), ...keys(data.exhaustedUntilByProvider), ...Object.keys(blocks)])];
}
