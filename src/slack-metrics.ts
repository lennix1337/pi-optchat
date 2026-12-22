import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { UnansweredMessage } from './obligations.ts';
import { appendRecent, readJsonl } from './store.ts';

/**
 * What the operator's Slack conversation shows about Jarvis: how long his messages wait for a first answer, and how
 * often he has to ask "e aí?" because nothing reached him. The bridge records each message as it arrives and each answer
 * it delivers (the run's final answer or a slack_send); automatic posts (PR watch, morning summary, approvals) are not
 * answers. Only times, channels and the nudge flag are stored, never message text. Read by the weekly scoreboard.
 */
export const SLACK_METRICS = 'slack-metrics.jsonl';
const KEEP_MS = 35 * 86_400_000;
type Entry = { at: number; kind: 'in' | 'out'; channel: string | null; nudge?: true };


const LEAD = String.raw`(?:(?:e\s*a[ií]|e|da[ií]|sim|ok|mas|j[aá])[\s,]+)*`, END = String.raw`(?![\p{L}\p{N}])`;
const NUDGE = new RegExp(String.raw`^${LEAD}(?:e\s*a[ií]|cad[eê]|como\s+(?:t[aá]|est[aá]|estamos|anda|ficou)|(?:alguma\s+)?novidades?|status|e\s+ent[aã]o|terminou|acabou|deu\s+(?:boa|bom|certo)|n(?:[aã]o)?\s+deu\s+ainda|nada\s+ainda|t[aá]\s+pronto)${END}`, 'iu');
const DONE_YET = new RegExp(String.raw`^${LEAD}(?:fez|foi(?!\s+mal))${END}`, 'iu');
/** He is chasing something: "eai?", "terminou?", "já fez a cópia?". A short "fez" or "foi" counts; in a longer text it does only as a question. */
export const isNudge = (text: string) => { const t = text.trim(); return t.length <= 60 && (NUDGE.test(t) || DONE_YET.test(t) && (t.includes('?') || t.split(/\s+/).length <= 4)); };

const QUESTION = new Set(['eai', 'iai', 'cade', 'status', 'novidade', 'novidades', 'como']);
const CHASED = new Set([...QUESTION, 'terminou', 'acabou', 'pronto', 'deu', 'fez', 'foi', 'falta', 'rolou', 'conseguiu', 'ainda']);
const FILLER = new Set(['e', 'a', 'o', 'ai', 'dai', 'ta', 'tao', 'esta', 'estao', 'estamos', 'anda', 'ficou', 'indo', 'ja', 'mas', 'mano', 'cara', 'jarvis', 'n', 'nao', 'nada', 'boa', 'bom', 'certo', 'tudo', 'isso', 'alguma', 'tem', 'entao', 'agora', 'quase', 'muito']);
/**
 * A message that only chases the work in progress, with no subject of its own: `asks` when it can only be a question, so the
 * bridge may answer it alone; `maybe` for a bare "terminou", which may also be his news.
 */
export function statusChase(text: string): 'asks' | 'maybe' | undefined {
  const words = text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/\be\s+ai\b/g, 'eai').match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length > 8 || !words.some(w => CHASED.has(w)) || !words.every(w => CHASED.has(w) || FILLER.has(w)) || words.join() === 'como') return undefined;
  return text.includes('?') || words.some(w => QUESTION.has(w)) ? 'asks' : 'maybe';
}

const unansweredCache = new Map<string, { stamp: string; items: UnansweredMessage[] }>();

const append = (dir: string, entry: Entry) => {
  const file = join(dir, SLACK_METRICS);
  unansweredCache.delete(file);
  appendRecent(file, entry, 256 * 1024, KEEP_MS);
};
export const recordInbound = (dir: string, channel: string | null, text: string, now = Date.now()) =>
  append(dir, { at: now, kind: 'in', channel, ...isNudge(text) ? { nudge: true as const } : {} });
export const recordAnswer = (dir: string, channel: string | null, now = Date.now()) => append(dir, { at: now, kind: 'out', channel });

const readEntries = (dir: string, since: number) =>
  readJsonl<Entry>(join(dir, SLACK_METRICS), e => Number.isFinite(e.at) && e.at >= since && (e.kind === 'in' || e.kind === 'out'));

/** Currently unanswered operator messages per channel from `slack-metrics.jsonl`, cached by file size and mtime. */
export function readUnansweredMessages(dir: string): UnansweredMessage[] {
  const file = join(dir, SLACK_METRICS);
  let stamp: string;
  try { const s = statSync(file); stamp = `${s.size}:${s.mtimeMs}`; } catch { unansweredCache.delete(file); return []; }
  const hit = unansweredCache.get(file);
  if (hit?.stamp === stamp) return hit.items.map(item => ({ ...item }));
  const pending = new Map<string, UnansweredMessage>();
  for (const e of readEntries(dir, 0).sort((a, b) => a.at - b.at)) {
    const key = e.channel ?? '';
    if (e.kind === 'in') {
      const prev = pending.get(key);
      pending.set(key, prev
        ? { channel: prev.channel, at: prev.at, count: (prev.count ?? 1) + 1, ...(prev.nudge || e.nudge ? { nudge: true } : {}) }
        : { channel: e.channel, at: e.at, count: 1, ...(e.nudge ? { nudge: true } : {}) });
    } else {
      pending.delete(key);
    }
  }
  const items = [...pending.values()].sort((a, b) => a.at - b.at);
  if (unansweredCache.size >= 16) unansweredCache.delete(unansweredCache.keys().next().value!);
  unansweredCache.set(file, { stamp, items });
  return items.map(item => ({ ...item }));
}

/**
 * The week's numbers: each message pairs with the first answer in the same channel after it. `recordingSince` is the
 * oldest record kept; without it nothing was ever recorded, so every count here is unmeasured rather than zero.
 */
export type SlackWeek = { received: number; answered: number; waiting: number; nudges: number; medianMs?: number; worstMs?: number; recordingSince?: number };
export function slackWeek(dir: string, since: number): SlackWeek {
  const pending = new Map<string, number[]>();
  const delays: number[] = [];
  let received = 0, nudges = 0;
  const all = readEntries(dir, 0).sort((a, b) => a.at - b.at);
  for (const e of all.filter(e => e.at >= since)) {
    const key = e.channel ?? '';
    if (e.kind === 'in') {
      received++;
      if (e.nudge) nudges++;
      pending.set(key, [...pending.get(key) ?? [], e.at]);
    } else {
      for (const at of pending.get(key) ?? []) delays.push(e.at - at);
      pending.delete(key);
    }
  }
  delays.sort((a, b) => a - b);
  const waiting = [...pending.values()].reduce((n, list) => n + list.length, 0);
  return { received, answered: delays.length, waiting, nudges,
    ...delays.length ? { medianMs: delays[Math.floor((delays.length - 1) / 2)], worstMs: delays.at(-1) } : {},
    ...all.length ? { recordingSince: all[0]!.at } : {} };
}

/** When the operator last wrote (a message that reached the agent; commands answered on the spot are not recorded), or undefined. */
export function lastInboundAt(dir: string, before = Number.MAX_SAFE_INTEGER): number | undefined {
  const times = readEntries(dir, 0).filter(e => e.kind === 'in' && e.at < before).map(e => e.at);
  return times.length ? Math.max(...times) : undefined;
}
