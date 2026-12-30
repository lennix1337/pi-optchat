import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { estimateTokens } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { appendRecent } from './store.ts';

const DEFAULT_OUTPUT_RESERVE = 16_384;

const ESTIMATE_MARGIN = 0.05;

const TIER_HEADROOM = 0.9;
/** The prompt size a model's request should stay under so it keeps its base price: the lowest `cost.tiers` threshold in Pi's
 * model table (Pi prices every token of a request at the tier its whole input, cache included, reaches), with headroom. */
export function priceTierBudget(model?: { cost?: { tiers?: readonly { inputTokensAbove: number }[] } }) {
  const limits = (model?.cost?.tiers ?? []).map(tier => tier.inputTokensAbove).filter(limit => limit > 0);
  return limits.length ? Math.floor(Math.min(...limits) * TIER_HEADROOM) : undefined;
}
export function inputTokenBudget(window: number, maxOutputTokens?: number) {
  const output = Math.min(window, Math.max(0, maxOutputTokens ?? Math.min(DEFAULT_OUTPUT_RESERVE, Math.ceil(window / 4))));
  const margin = Math.ceil(window * ESTIMATE_MARGIN);
  return Math.max(0, Math.floor(window) - output - margin);
}
/** What Pi's estimate assumes of every model. */
export const PI_CHARS_PER_TOKEN = 4;
const CHARS_PER_TOKEN: [RegExp, number][] = [[/^claude-(opus|sonnet|haiku)-4-[56]/, 2.5], [/^claude-/, 2], [/^gpt-/, 3.2], [/^(gemini|gemma)-/, 2.6]];
/** Characters per token of a model, by its tokenizer: one text sent to every model of an account, scaled to what 1,948 real tool results
 * of Claude 5 and GPT-6 took (docs/context-tuning.md). At Pi's 4, every limit set in tokens let through twice as many on Claude. */
export const charsPerToken = (id = '') => CHARS_PER_TOKEN.find(([model]) => model.test(id))?.[1] ?? PI_CHARS_PER_TOKEN;
/** The output a request must leave room for inside the window. Codex models count only input there: with a 272,000 window they took
 * 285,297 input tokens, so their 128,000 of output is not taken from it. */
export const reservedOutput = (model?: { api?: string; maxTokens?: number }) => model?.api === 'openai-codex-responses' ? undefined : model?.maxTokens;
/** Pi's estimate over the full assembled transcript. Main callers must pass the `context_with_system` result, whose system
 * message has the current prompt and active `toolsAdded`; child sessions use Pi's built-in compactor over that same structure. */
export const estimatedContextTokens = (messages: readonly AgentMessage[]) => messages.reduce((sum, message) => sum + estimateTokens(message), 0);
export function assertContextFits(messages: readonly AgentMessage[], window: number, maxOutputTokens?: number, chars = PI_CHARS_PER_TOKEN) {
  const tokens = Math.ceil(estimatedContextTokens(messages) * PI_CHARS_PER_TOKEN / chars), budget = inputTokenBudget(window, maxOutputTokens);
  if (tokens > budget) throw new Error(`OptChat context is too large: it needs about ${tokens} tokens, over its ${budget}-token input budget after the output reserve. Reduce the current input or use a larger-context model; originals are preserved.`);
}

const FAULT_LOG_BYTES = 200_000;
const FAULT_LOG_KEEP_MS = 7 * 86_400_000;
/** Context assembly aborts the run without a reply, so the cause is kept in context-faults.jsonl; a failing write never hides the abort. */
export function recordContextFault(dir: string, error: unknown, model: string | undefined, now = Date.now()) {
  try { appendRecent(join(dir, 'context-faults.jsonl'), { at: now, model, error: error instanceof Error ? error.message : String(error) }, FAULT_LOG_BYTES, FAULT_LOG_KEEP_MS); }
  catch { console.error('OptChat could not write context-faults.jsonl; the run is still aborted.'); }
}
