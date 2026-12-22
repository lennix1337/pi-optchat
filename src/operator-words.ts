import type { Entry } from './memory.ts';
import { FROM_SLACK, kindOf } from './message-kind.ts';


/**
 * What the operator himself wrote, or undefined for a machine notice that also arrives as a user message (gitwatch,
 * shell ends, reload resumes, status notes, Slack approval relays) or an approval token. Counting notices let a
 * release order fall out of the window after four gitwatch notices (03/11: three refusals of a requested delete).
 */
export function operatorWords(raw: string): string | undefined {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text || /^approve-(?:effect|standing)\b/.test(text)) return undefined;
  if (kindOf(text) === 'slack') { const said = text.replace(FROM_SLACK, '').trimStart(); return /^\(aprova\u00e7\u00e3o\)/.test(said) ? undefined : said; }
  return text.startsWith('[') ? undefined : text;
}

/** The operator's latest own message in memory. The message that started the current turn is not in the view yet,
 * so tools that cite a source accept "latest" for it instead of an id the model cannot see. */
export function latestOperatorMessage(root: readonly Entry[], hidden?: (i: number) => boolean): Entry | undefined {
  for (let i = root.length - 1; i >= 0; i--) {
    const entry = root[i];
    if (entry?.kind === 'user' && !entry.origin && !hidden?.(i) && operatorWords(entry.text)) return entry;
  }
  return undefined;
}

/** Whether the operator himself wrote these words in a message dated at or after `since` (case and spacing ignored). */
export function operatorSaid(root: readonly Entry[], quote: string, since: string, hidden?: (i: number) => boolean): boolean {
  const from = Date.parse(since), want = quote.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!want || Number.isNaN(from)) return false;
  return root.some((entry, i) => entry?.kind === 'user' && !entry.origin && Date.parse(entry.date) >= from && !hidden?.(i) && (operatorWords(entry.text) ?? '').replace(/\s+/g, ' ').toLowerCase().includes(want));
}

const ADDED = /\s*(?:\(Responda em até \d+ palavras|Em resposta à thread que começa|\(Arrived while you were working)[^]*$/;
/** `operatorWords` without what the Slack bridge appends to the message: the length note, the quoted thread, the "arrived while working" note. */
export const typedWords = (raw: string): string | undefined => operatorWords(raw)?.replace(ADDED, '');

/** What message `i` answers: the last reply before it and, in a Slack thread, the opener the bridge quotes under his words. */
export const answeredBy = (root: readonly Entry[], i: number): string | undefined =>
  [root.findLast((entry, at) => at < i && entry.kind === 'talk')?.text, root[i]?.text.split('Em resposta à thread que começa')[1]].filter(Boolean).join('\n') || undefined;
