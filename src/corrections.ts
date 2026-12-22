import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { FROM_SLACK } from './message-kind.ts';
import { typedWords } from './operator-words.ts';
import { isNudge } from './slack-metrics.ts';
import { appendRecent, readJsonl } from './store.ts';

/**
 * Operator corrections become tests or rules. When an operator message reads as a correction ("já falei", "não era
 * isso", "para de…"), the next tool result of that run carries one reminder to turn it into a regression test or a rule.
 * Every message of friction (he chases, repeats himself or corrects) is logged for the weekly scoreboard with its time,
 * origin and cause, never the text. Both are cue matches over the words he typed.
 */
export const CORRECTIONS = 'corrections.jsonl';
const KEEP_MS = 35 * 86_400_000;
export const CAUSES = ['cobrou', 'corrigiu', 'repetiu'] as const;
export type Cause = typeof CAUSES[number];
type Entry = { at: number; origin: 'tui' | 'slack'; cause?: Cause };

const CUE = new RegExp([
  String.raw`n[aã]o\s+(?:era|é|e|foi)\s+(?:isso|assim|pra|para|o\s+que)`,
  String.raw`(?:t[aá]|est[aá]|ficou)\s+errad[oa]`, String.raw`(?:voc[eê]|vc)\s+errou`, String.raw`errou\s+de\s+novo`,
  String.raw`j[aá]\s+(?:te\s+)?(?:falei|disse|pedi|avisei|expliquei)`, String.raw`eu\s+(?:te\s+)?(?:falei|disse|pedi)\s+(?:pra|para|que|n[aã]o)`,
  String.raw`(?:para|pare)\s+de\s+\p{L}`, String.raw`n[aã]o\s+(?:fa[cç]a|faz|fazer)\s+(?:isso|mais)`, String.raw`nunca\s+(?:mais\s+)?(?:fa[cç]a|faz)`,
  String.raw`de\s+novo\s+(?:isso|esse|essa|o\s+mesmo)`, String.raw`sem\s+(?:eu\s+)?(?:pedir|autoriza[cç][aã]o|permiss[aã]o)`,
  String.raw`(?:deveria|devia)\s+ter\s+\p{L}`, String.raw`n(?:[aã]o)?\s+(?:deveria|devia)\s+\p{L}`, String.raw`era\s+(?:pra|para)\s+\p{L}`,
  String.raw`pq\s+(?:parou|paro)\b`, String.raw`pq\s+(?:vc|voc[eê]|tu)\s+(?:n(?:[aã]o)?\s+(?:fez|fiz|consegue|fica)|ficou\s+parad)`, String.raw`n(?:[aã]o)?\s+fez\s+nada`,
  String.raw`quem\s+pediu\s+(?:pra|para)`, String.raw`n(?:[aã]o)?\s+(?:pedi|mandei|autorizei)\s+\p{L}`, String.raw`n[aã]o\s+quero\s+desculpa`, String.raw`de\s+sacanagem`,
  String.raw`that'?s\s+(?:wrong|not\s+what)`, String.raw`not\s+what\s+i\s+(?:asked|said|meant)`, String.raw`i\s+(?:already\s+)?(?:told|said)\s+(?:you|to|not)`,
  String.raw`stop\s+(?:doing|\w+ing)`, String.raw`don'?t\s+do\s+that`,
].map(p => `(?<![\\p{L}\\p{N}])(?:${p})`).join('|'), 'iu');

const SHORT_CHASE = /^(?:como\s+est[aã]o\s|(?:(?:e\s+)?[oa]s?\s+[\p{L}\p{N}]+(?:\s+d[aeo]s?\s+[\p{L}\p{N}]+)?|(?:j[aá]\s+)?(?:feito|pronto|deu)(?:\s+\p{L}+)?)\s*\?)/iu;
const LONG_CHASE = /(?<![\p{L}\p{N}])(?:cad[eê](?![\p{L}\p{N}])|(?:terminou|terminaram|acabou|finaliz(?:ou|ad[oa]s?)|deu\s+(?:boa|bom|certo)|(?:t[aá]|est[aá])\s+(?:tudo\s+)?pront[oa]s?|tudo\s+(?:pronto|certo|\p{L}*(?:[ai]d|eit)[oa])|falta(?:\s+(?:muito|mto?|oq|o\s+qu[eê]))?|j[aá]\s+(?:entrou|subiu|foi|saiu|fez|deu|rodou)|n(?:[aã]o)?\s+(?:deu|foi|saiu)\s+ainda)(?![\p{L}\p{N}])[^?]{0,40}\?)/iu;
const REPEAT = /(?<![\p{L}\p{N}])(?:j[aá]\s+(?:te\s+)?(?:falei|disse|pedi|avisei|expliquei)|t[ií]nha\s+(?:te\s+)?(?:falado|pedido|dito)|de\s+novo|dnv|novamente)(?![\p{L}\p{N}])/iu;
const COMPLAINT = /(?<![\p{L}\p{N}])(?:n(?:[aã]o)?\s+(?:(?:era|[eé]|foi)\s+(?:isso|assim|pra|para|o\s+que|nada|s[oó]|\p{L}+[ai]d[oa]s?)|fez|salvou|avisou|aparece(?:u)?|consegue|funcion(?:a|ou)|(?:tinha\s+)?entend(?:eu|ido)|precisa\s+pedir|te(?:m|ve)\s+(?:nada|nenhum))|deveria|devia|era\s+(?:pra|para)|(?:pq|por\s*qu?e)\s+(?:vc|voc[eê]|tu|parou|tirou|alterou|(?:\p{L}+\s+){0,2}n(?:[aã]o)?)|como\s+q(?:ue)?|sem\s+(?:resposta|entrega|aviso)|eu\s+pe[cç]o|abort(?:ou|ed)|bugad[oa]|trav(?:ou|ad[oa]|ando)|demora(?:ndo)?|falh(?:a|ou)|vazando|explodiu|u[eé]|s[oó]\s+isso|horr[ií]vel|irritad[oa]|sacanagem|merda|bosta|burr[oa]|imbecil|fdp)(?![\p{L}\p{N}])/iu;

/** The operator's own words without a `[Slack]` marker; undefined for inputs that are not his (wakes, reports, goal events). */
export function operatorText(text: string, source: string): { text: string; origin: Entry['origin'] } | undefined {
  const words = typedWords(text), slack = FROM_SLACK.test(text);
  return words && (slack || source === 'interactive') ? { text: words, origin: slack ? 'slack' : 'tui' } : undefined;
}
export const isCorrection = (text: string) => CUE.test(text);

/** Why a message of his is friction, from the words he typed: he chases ("terminou?"), repeats himself ("já falei") or corrects ("era pra ser azul"); undefined for the rest. */
export function frictionOf(words: string): Cause | undefined {
  const t = words.replace(/\s+/g, ' ').trim();
  if (isNudge(t) || t.length <= 60 && SHORT_CHASE.test(t) || t.length <= 200 && LONG_CHASE.test(t)) return 'cobrou';
  if (t.length > 600) return undefined;
  return REPEAT.test(t) ? 'repetiu' : isCorrection(t) || COMPLAINT.test(t) ? 'corrigiu' : undefined;
}

export const recordFriction = (dir: string, origin: Entry['origin'], cause: Cause, now = Date.now()) =>
  appendRecent<Entry>(join(dir, CORRECTIONS), { at: now, origin, cause }, 64 * 1024, KEEP_MS);

export type Friction = Record<Cause, number>;
export const noFriction = (): Friction => ({ cobrou: 0, corrigiu: 0, repetiu: 0 });
export const frictionTotal = (f: Friction) => CAUSES.reduce((n, cause) => n + f[cause], 0);
export const frictionText = (f: Friction) => CAUSES.map(cause => `${cause} ${f[cause]}`).join(', ');

/** His Slack messages of friction since `since`, by cause; `recordingSince` is undefined when no cause was ever logged (unmeasured, not zero). */
export function frictionWeek(dir: string, since: number): Friction & { recordingSince?: number } {
  const all = readJsonl<Entry>(join(dir, CORRECTIONS), e => Number.isFinite(e.at) && CAUSES.includes(e.cause as Cause)), week = noFriction();
  for (const e of all) if (e.at >= since && e.origin === 'slack') week[e.cause!]++;
  return { ...week, ...all.length ? { recordingSince: Math.min(...all.map(e => e.at)) } : {} };
}

export const CORRECTION_NOTICE = '[OptChat correction] The operator\'s latest message reads as a correction. Before this run ends, add a scoped rule to src/correction-rules.json and its runnable detector and tests in src/correction-scan.ts and test/correction-scan.test.ts; also add a regression test for the underlying fix where applicable, and run `npm run replay` before shipping a guard or claim-check change.';

/** Logs the operator's messages of friction and reminds the run that received a correction, once, on its next tool result. */
export function registerCorrections(pi: ExtensionAPI, owner: () => { dir: string } | undefined, now: () => number = Date.now) {
  let due = false;
  pi.on('input', event => {
    const o = owner(), words = operatorText(event.text, event.source);
    if (!o || !words) return;
    if (isCorrection(words.text)) due = true;
    const cause = frictionOf(words.text);
    if (cause) try { recordFriction(o.dir, words.origin, cause, now()); }
    catch (error) { console.error(`Friction log not written: ${error instanceof Error ? error.message : String(error)}`); }
  });
  pi.on('tool_result', event => {
    if (!due) return;
    due = false;
    if (!owner()) return;
    return { content: [...event.content, { type: 'text' as const, text: `\n${CORRECTION_NOTICE}` }] };
  });
}
