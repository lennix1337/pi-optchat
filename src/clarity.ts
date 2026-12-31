import type { DayEntry } from './slack-reports.ts';

const LONG_MESSAGE = 120, LONG_SENTENCE = 40, REPEAT_MS = 3_600_000, SHOWN = 5;
const RAW = /\b(?:rc|exit)\s?[:=]?\s?\d{1,3}\b|exited with code|\bexit code\b|\{"[\w$]+":|Operation aborted|\[object Object\]|\b(?:undefined|NaN)\b/i;
const HASH = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/, ID = /\bc_[0-9a-f]{6}\b/;
const FILE = /(?:^|[\s`(])[\w.~-]*\/[\w./-]*\w\.(?:ts|mjs|js|py|blood|sh|json|jsonl|log|toml|ya?ml)\b/;
const CALL = /\b[a-z]+[A-Z]\w*\(|`[a-z]+[A-Z]\w*`/;
const JARGON = /\b(?:worktree|rebase|squash|stash|lint|payload|endpoint|std(?:out|err)|runner|regex|hook|mock|parser|fixture|merge queue)\b/gi;

const words = (text: string) => text.split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word)).length;

/** Why the operator may not understand a message on his phone, in his language; empty for a clear one. Rules over the text, no model call. */
export function unclear(text: string): string[] {
  const seen = text.replace(/<https?:[^|>]*\|([^>]*)>|\[([^\]]*)\]\(https?:[^)]*\)|https?:\S+/g, (_all, slack, markdown) => slack ?? markdown ?? 'link');
  const reasons: string[] = [];
  if (RAW.test(seen)) reasons.push('saída crua de programa');
  if (HASH.test(seen) || ID.test(seen) || FILE.test(seen) || CALL.test(seen)) reasons.push('código interno');
  if (new Set([...seen.matchAll(JARGON)].map(([term]) => term.toLowerCase())).size > 2) reasons.push('termos técnicos demais');
  if (words(seen) > LONG_MESSAGE) reasons.push('longa');
  if (seen.split(/[.!?:;](?=\s|$)|\n/).some(sentence => words(sentence) > LONG_SENTENCE)) reasons.push('frase comprida');
  return reasons;
}

export type Clarity = { sent: number; clear: number; score: number | null; marked: { at: number; line: string; reasons: string[] }[] };

/** How many of the judged messages he got were clear, and each that was not; #wakes is a log he does not read. */
export function clarityOf(entries: readonly DayEntry[]): Clarity {
  const last = new Map<string, number>(), marked: Clarity['marked'] = [];
  let sent = 0;
  for (const { at, channel, line, digest = line, unclear: reasons } of entries) {
    if (channel === 'wakes' || !reasons) continue;
    sent++;
    const before = last.get(digest), all = before !== undefined && at - before < REPEAT_MS ? [...reasons, 'repetida'] : reasons;
    last.set(digest, at);
    if (all.length) marked.push({ at, line, reasons: all });
  }
  const clear = sent - marked.length;
  return { sent, clear, score: sent ? Math.round(clear / sent * 100) : null, marked };
}

/** The clarity of a day's messages as lines for the daily retro: the score and the latest unclear ones. */
export function clarityLines(day: readonly DayEntry[]): string[] {
  const { sent, clear, score, marked } = clarityOf(day);
  return score === null ? [] : [`${score}% (${clear} of ${sent})`, ...marked.slice(-SHOWN).map(({ line, reasons }) => `${reasons.join(', ')}: ${line}`)];
}
