import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openCommitments, readCommitments, type Commitment } from './commitments.ts';
import { CI_NOT_RUN, PRS, type PrSeen } from './slack-reports.ts';
import { record } from './record.ts';

/**
 * The work the App Home counts: the operator's open PRs (the PR watch), the commitments this chat keeps and what runs in the
 * background now. Read-only. What the operator must decide is listed by the bridge, not here.
 */
export type PrItem = { repo: string; number: number; title: string; url: string; checks: 'verdes' | 'vermelhos' | 'pendentes' | 'não rodaram' | 'sem checks' };
export type CommitmentItem = { text: string; due?: number };
/** A subagent or a background shell, and the repository, summary, and current step it works on. */
export type HomeWorker = { id: string; started: number; repo?: string; shell?: true; label?: string; step?: string };
export type HomeWork = { prs: PrItem[]; prsKnown?: boolean; commitments: CommitmentItem[]; workers?: readonly HomeWorker[] };
export const NO_WORK: HomeWork = { prs: [], commitments: [] };

const RED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'CANCELLED', 'STARTUP_FAILURE']);
const FAILING_FIRST: Record<PrItem['checks'], number> = { vermelhos: 0, pendentes: 1, verdes: 2, 'não rodaram': 3, 'sem checks': 4 };

const checksOf = (ci: string): PrItem['checks'] => ci === 'SUCCESS' ? 'verdes' : RED.has(ci) ? 'vermelhos' : ci === CI_NOT_RUN ? 'não rodaram' : ci === 'NONE' || !ci ? 'sem checks' : 'pendentes';

function openPr(key: string, seen: PrSeen): PrItem | undefined {
  const match = /^(.+)#(\d+)$/.exec(key);
  if (!seen || typeof seen.sig !== 'string' || !seen.sig.startsWith('OPEN:') || !match || typeof seen.url !== 'string') return undefined;
  return { repo: match[1]!, number: Number(match[2]), title: String(seen.title ?? ''), url: seen.url, checks: checksOf(seen.sig.split(':')[1] ?? '') };
}

/** The open PRs of the watch, failing CI first. A missing or damaged watch file lists nothing. */
export function readPrItems(dir: string): PrItem[] {
  const watch = readWatch(dir);
  const items = Object.entries(watch).map(([key, seen]) => openPr(key, seen)).filter((item): item is PrItem => item !== undefined);
  return items.sort((a, b) => FAILING_FIRST[a.checks] - FAILING_FIRST[b.checks]);
}

/** The open commitments the operator is not waited on for, the nearest date first. */
export function commitmentItems(items: readonly Commitment[], now: number): CommitmentItem[] {
  return openCommitments(items, now)
    .filter(c => c.owner !== 'operator' && c.status !== 'waiting_operator')
    .map(c => ({ text: c.text, ...c.due ? { due: Date.parse(c.due) } : {} }))
    .sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));
}

/** Everything the Home counts as work, read from the profile's files; `workers` are the subagents and shells running now. */
export function readHomeWork(dir: string, workers: readonly HomeWorker[], now: number): HomeWork {
  const prs = readPrItems(dir);
  return { prs, prsKnown: watchCache.get(join(dir, PRS))?.valid === true, commitments: commitmentItems(readCommitments(dir), now), workers };
}

/** The repository of a folder, also when it is one of its worktrees. */
export function repoOf(cwd = ''): string | undefined {
  const parts = cwd.split(/[\\/]+/).filter(Boolean), at = parts.findLastIndex(part => /^\.?worktrees$/.test(part));
  return at > 0 ? parts[at - 1] : parts.at(-1);
}

/** At most `max` characters, cut at a word and marked with \u2026, so a quote or a link is never cut in half silently. */
export function clipWords(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return '';
  const cut = text.slice(0, max - 1).toWellFormed(), space = cut.search(/\s\S*$/);
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}\u2026`;
}

/** A title the phone reads at a glance: the first sentence, without its asides in parentheses; one too long ends at its last whole clause. */
export function headline(text: string, max = 80): string {
  const flat = text.replace(/\s*\([^()]*\)/g, '').replace(/\s+/g, ' ').trim();
  const sentence = (/^.{12,}?(?=\s\u2014\s|[.;](?:\s|$))/.exec(flat)?.[0] ?? flat).replace(/[,.;:]$/, ''), clause = sentence.slice(0, max + 1).lastIndexOf(', ');
  return sentence.length > max && clause > max / 2 ? sentence.slice(0, clause) : clipWords(sentence, max);
}

const PR_REF = /([A-Za-z][\w.-]*)\s?#(\d+)/g;

/**
 * Drops what waits on the operator once its subject is over: an item whose every PR it names that the watch knows is
 * merged or closed. An item naming no known PR stays. 03/11: the Home asked him to check #843 hours after it merged.
 */
export function stillWaiting<T extends { text: string; ask?: string }>(items: readonly T[], watch: Record<string, Pick<PrSeen, 'sig'>>): T[] {
  const byRef = new Map(Object.entries(watch).map(([key, seen]) => [key.split('/').pop()!.toLowerCase(), String(seen?.sig ?? '')]));
  return items.filter(item => {
    const states = [...`${item.text} ${item.ask ?? ''}`.matchAll(PR_REF)].map(([, repo, n]) => byRef.get(`${repo!.toLowerCase()}#${n}`)).filter((s): s is string => s !== undefined);
    return !states.length || states.some(s => s.startsWith('OPEN:'));
  });
}

export let watchReadBytes = 0;
const watchCache = new Map<string, { stamp: string; value: Record<string, PrSeen>; valid: boolean }>();

export function readWatch(dir: string): Record<string, PrSeen> {
  const file = join(dir, PRS);
  let stamp: string;
  try { const s = statSync(file); stamp = `${s.size}:${s.mtimeMs}`; } catch { watchCache.delete(file); return {}; }
  const hit = watchCache.get(file);
  if (hit?.stamp === stamp) return hit.value;
  let value: Record<string, PrSeen> = {}, valid = false;
  try {
    const raw = readFileSync(file, 'utf8'); watchReadBytes += Buffer.byteLength(raw);
    const parsed: unknown = JSON.parse(raw);
    if (record(parsed)) { value = parsed as Record<string, PrSeen>; valid = true; }
  } catch { valid = false; }
  if (watchCache.size >= 16) watchCache.delete(watchCache.keys().next().value!);
  watchCache.set(file, { stamp, value, valid });
  return value;
}
