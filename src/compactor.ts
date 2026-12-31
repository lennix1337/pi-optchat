import { setTimeout as sleep } from 'node:timers/promises';
import { clampThinkingLevel, type Api, type AssistantMessage, type Message, type Model, type Tool } from '@earendil-works/pi-ai';
import type { AgentMessage, ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { accountGroup } from './profiles.ts';
import { olderIds, realChoice } from './model-family.ts';
import { PROMPT } from './recipe-prompt.ts';
import { IMPORT_GUIDANCE, SUMMARY_SIGNPOSTS, compaction, tooLong } from './prompts.ts';
import { bytes, NODE, start, type Compression, type Compressor, type Part } from './memory.ts';
import { cachePayload, splitView } from './cache.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { CompactorTrace, createCompactorIncidentId, errorCategory, type CompactorDiagnostic, type SummaryVerdict } from './compactor-diagnostics.ts';
import type { UsageAttribution } from './usage.ts';
import { assertContextFits, charsPerToken, reservedOutput } from './run-context.ts';
import { carriedFeedback, dropCarried, foreignIds } from './carried-ids.ts';
import { cited, closedFeedback, dropClosed, type ClosedConflict } from './closed-conflicts.ts';

export interface ModelChoice { provider: string; model: string; thinking: ThinkingLevel }
// external: pi-multi-account republishes numbered accounts at session_start after reload.
const published = (registry: ModelRegistry, provider: string) => registry.getAll().some(model => model.provider === provider);
/** The chosen model, with the base provider as the fallback: a published numbered account that lacks the model still runs it on the family's base account.
 * One not published yet resolves to nothing: the base account is another account, with its own bill (a reload sent summaries to an `anthropic` key with no credit). */
export function resolveModel(registry: ModelRegistry, selected: ModelChoice): { provider: string; model: Model<Api> } | undefined {
  const find = (provider: string) => registry.find(provider, realChoice(registry, { provider, model: selected.model }).model);
  const model = find(selected.provider);
  if (model) return { provider: selected.provider, model };
  const base = accountGroup(selected.provider);
  const fallback = base === selected.provider || !published(registry, selected.provider) ? undefined : find(base);
  return fallback && { provider: base, model: fallback };
}

const accountPending = (registry: ModelRegistry, selected: ModelChoice) => accountGroup(selected.provider) !== selected.provider && !published(registry, selected.provider);
const ACCOUNT_WAIT_MS = 10_000, ACCOUNT_POLL_MS = 100;
/** A level the model can't take would be sent as no level, which Sonnet 5.5 runs at high effort; Pi's own sessions clamp the same way. */
export const reasoningFor = (model: Model<Api>, level: ThinkingLevel) => {
  const thinking = clampThinkingLevel(model, level);
  return thinking === 'off' ? undefined : thinking;
};


const RULER = '-'.repeat(NODE);
const label = (part: Part) => `${start(part)}+${2 ** part.l}`;
/** The recipe's compaction task. A tool result also gets the call that produced it, plus its output. */
export function task(input: { source: string; part: Part; result?: string; call?: { i: number; text: string }; revise?: string; days?: [string, string][] }, targetBytes?: number, lean = false) {
  const { source, part, result, call, days } = input;

  if (input.revise !== undefined) return `Compaction: rewrite line ${label(part)} without the closed conflicts in <closed>. Keep every other item, its kind tags,\nids, numbers and wording; drop only what cites them. Output only the line.\n<closed>\n${input.revise}\n</closed>\n`
    + (targetBytes === undefined ? '' : `Aim for at most ${targetBytes} UTF-8 bytes.\n`) + `<input>\n${source}\n</input>`;
  const written = days?.map(([first, last]) => first === last ? `on ${first}` : `from ${first} to ${last}`);
  const dated = !written ? '' : `${written.length === 1 ? `This message was written ${written[0]}.` : `The first line's messages were written ${written[0]}; the second's, ${written[1]}.`}
When you say on which day something happened, use only these days. A line that covers a single day: write that day for its facts.
A line that covers several days: leave out every day it gives to a fact, even one inside its range, because the line does not say
which day of the range the fact belongs to. Keep dates the messages themselves mention, such as deadlines.\n`;
  const sizeHint = `${dated}${lean ? '' : `${SUMMARY_SIGNPOSTS}\n`}` + (targetBytes === undefined ? '' : `Aim for at most ${targetBytes} UTF-8 bytes (not characters), leaving room below the limit.\n`);
  const callContext = call ? `\nThe call is in <call>: context, like <chat>.\n<call>\n${call.text}\n</call>` : '';
  if (!part.l) {
    const kind = /^(\w+): /.exec(source)?.[1];

    const replay = /^echo: (?:zoom|output_read|project_evidence|get_search_content): /.test(source)
      ? 'This echo replays earlier messages or saved output: report it as recalled (what was looked up and what it showed), never as something done now.\n' : '';
    const head = `Compaction: compress message ${part.i}${kind ? `, kind ${kind},` : ''} into one line of at most 512 bytes`;
    return (lean ? `${head}${kind ? `, starting with "${kind}:"` : ''}.\n${replay}${sizeHint}<input>\n${source}\n</input>` : `${head}\n(about 70 words), the length of this ruler:\n${RULER}\n`
      + `Summarize <input> alone${kind ? `, starting with "${kind}:"` : ''}: the <chat> lines are other messages, never copy them in,\nnor their ids or open items: what <input> did not check, it does not report.\n${replay}${sizeHint}<input>\n${source}\n</input>`)
      + callContext + (result === undefined ? '' : `\nThe call's result is in <result>: say in a few words what it found or did.\n<result>\n${result}\n</result>`);
  }
  const a = { l: part.l - 1, i: 2 * part.i }, b = { l: part.l - 1, i: 2 * part.i + 1 };
  if (lean) return `Compaction: merge lines ${label(a)} and ${label(b)}, adjacent, into one line of at most 512 bytes.\n${sizeHint}<input>\n${source}\n</input>`;
  return `Compaction: merge lines ${label(a)} and ${label(b)}, adjacent, into one line of at most\n512 bytes (about 70 words), the length of this ruler:\n${RULER}\n`
    + `<chat> may hold their messages, ${start(part)} to ${start(part) + 2 ** part.l - 1}, in more detail: take details\nof them from there too.\n${sizeHint}<input>\n${source}\n</input>`;
}

const WARM_MS = 4 * 60_000; // external: Anthropic short cache entries last five minutes from their last use.


function primeFirst() {
  const warm = new Map<string, number | Promise<void>>();
  return async (prefix: string, signal: AbortSignal) => {
    const priming = () => { for (const [k, state] of warm) if (typeof state !== 'number' && prefix.startsWith(k)) return state; };
    for (let state = warm.get(prefix) ?? priming(); state !== undefined; state = warm.get(prefix) ?? priming()) {
      if (typeof state === 'number') { if (Date.now() - state < WARM_MS) break; warm.delete(prefix); continue; }
      signal.throwIfAborted();
      let wake = () => {};
      const aborted = new Promise<void>(resolve => { wake = resolve; });
      signal.addEventListener('abort', wake, { once: true });
      await Promise.race([state, aborted]);
      signal.removeEventListener('abort', wake);
      signal.throwIfAborted();
    }
    let release = () => {};
    const pending = warm.has(prefix) ? undefined : new Promise<void>(resolve => { release = resolve; });
    if (pending) warm.set(prefix, pending);
    return (ok: boolean) => {
      if (ok) { for (const [k, at] of warm) if (typeof at === 'number' && Date.now() - at >= WARM_MS) warm.delete(k); warm.set(prefix, Date.now()); }
      else if (warm.get(prefix) === pending) warm.delete(prefix);
      release();
    };
  };
}
/** What a compaction shares with the turns: the same system prompt and tools (never called) once available. `model`: the turns'
 * model; a compactor on another one has no cached prefix to share with them, so it leaves their tools out. */
export interface Shared { systemPrompt: string; tools?: Tool[]; model?: { provider: string; model: string };
  /** A request of its own, with no cache to share: `systemPrompt` and the task, without the lines around the input. Measured 22/12 on 42 real
   * nodes with a blind judge: more faithful (9.05 against 8.19 of 10) at 3.6K tokens a call instead of 24K, since nearby lines leak into the summary. */
  lean?: boolean }
const forModel = (shared: Shared, model: { provider: string; id: string }): Shared =>
  shared.model && (shared.model.provider !== model.provider || shared.model.model !== model.id) ? { systemPrompt: shared.systemPrompt } : shared;
type IncidentContext = { sessionId?: string; recoveryIncidentId?: string };
function compactorError(error: unknown, detail: string) {
  if (errorCategory(error) !== 'stream_interrupted') return error;
  return new Error(`Compactor stream interrupted before a usable summary (${detail}); original messages are retained and the node will retry in the background.`, { cause: error });
}
function summaryText(reply: AssistantMessage, detail: string) {
  if (reply.stopReason === 'error') throw compactorError(new Error(reply.errorMessage ?? `Compactor error (${detail})`), detail);
  if (reply.stopReason === 'aborted') throw new Error(reply.errorMessage ?? `Compactor aborted (${detail})`);
  if (reply.stopReason === 'length') throw new Error(`Compactor response truncated (${detail}).`);
  if (reply.content.some(block => block.type === 'toolCall')) throw new Error(`Compactor returned a tool call instead of a summary (${detail}).`);
  const line = reply.content.filter(block => block.type === 'text').map(block => block.text).join('').trim().replace(/^\d+\+\d+\|\s*/, '');
  if (!line) throw new Error(`Compactor returned no text (${detail}; blocks=${reply.content.map(block => block.type).join(',') || 'none'}). See compactor-diagnostics.jsonl.`);
  return line;
}
function usageOutcome(outcome: string | undefined): UsageAttribution['outcome'] {
  switch (outcome) {
    case 'stop': case 'toolUse': case 'length': case 'error': case 'aborted':
    case 'text': case 'tool_call': case 'empty': case 'exception': return outcome;
    default: return undefined;
  }
}
const policyRefusalPattern = /\b(?:content|safety|usage)\s+policy\b|\bpolicy\s+(?:violation|refusal|rejection)\b|\b(?:blocked|rejected|refused)\s+by\s+(?:the\s+)?(?:provider\s+)?(?:content\s+|safety\s+|usage\s+)?policy\b|\bcontent[- ]filter\b/i;
function isPolicyRefusal(error: unknown) {
  const messages: string[] = [];
  for (let depth = 0; depth < 5 && typeof error === 'object' && error !== null; depth++) {
    // external: Anthropic reports a refusal in the stop reason; its message is free text.
    if ('rawStopReason' in error && error.rawStopReason === 'refusal') return true;
    if (error instanceof Error) { messages.push(error.message); error = error.cause; }
    else if ('errorMessage' in error && typeof error.errorMessage === 'string') { messages.push(error.errorMessage); break; }
    else break;
  }
  if (typeof error === 'string') messages.push(error);
  return policyRefusalPattern.test(messages.join('\n'));
}
const policyRefusalError = () => Object.assign(new Error('Compactor request rejected by provider policy.'), { code: 'OPTCHAT_POLICY_REFUSAL' as const });
function markPolicyRefusal(trace: CompactorTrace, error: unknown) {
  if (isPolicyRefusal(error)) trace.diagnostic.errorCategory = 'policy_refusal';
}
function retryable(error: unknown, trace: CompactorTrace, failures: number, retries: readonly number[], signal: AbortSignal) {
  const message = typeof error === 'object' && error !== null && 'errorMessage' in error && typeof error.errorMessage === 'string' ? error.errorMessage : undefined;
  if (isPolicyRefusal(error)) return false;
  const assistantReply = message !== undefined && typeof error === 'object' && error !== null && 'role' in error;
  const category = errorCategory(message ?? error);
  const interruptedBeforeResponse = category === 'stream_interrupted' && assistantReply
    && !trace.diagnostic.events.start && trace.diagnostic.nativeStatus === undefined;
  return !signal.aborted && failures < retries.length && trace.diagnostic.httpStatus !== 200
    && (category === 'connection_failure' || category === 'unavailable' || category === 'timeout' || interruptedBeforeResponse);
}
// external: when a safety classifier declines a request, Anthropic's way out is another model (docs: refusals-and-fallback); here, the previous versions of its family.
const refusalFallbacks = (registry: ModelRegistry, model: Model<Api>) => model.provider === 'anthropic' ? olderIds(registry.getAll(), model.provider, model.id).slice(0, 2) : [];
/** The model is asked for 512-byte lines; shared keeps turn prompts/tools aligned and each attempt records metadata only. */
export function createCompressor(registry: ModelRegistry, choice: (level?: number) => ModelChoice,
  onUsage: (message: AssistantMessage, attribution: UsageAttribution) => void = () => {}, accepted = () => DEFAULT_SETTINGS.summaryAcceptBytes,
  sharedOrRetries: (() => Shared | undefined) | readonly number[] = () => undefined,
  diagnose: (diagnostic: CompactorDiagnostic) => void = () => {}, retryDelays: readonly number[] = [1000, 2000],
  incidentContext: () => IncidentContext = () => ({}), closed: () => readonly ClosedConflict[] = () => []): Compressor {
  const gate = primeFirst();
  const shared = typeof sharedOrRetries === 'function' ? sharedOrRetries : () => undefined;
  const retries = typeof sharedOrRetries === 'function' ? retryDelays : sharedOrRetries;
  const compress = async (input: Compression, signal: AbortSignal) => {
    const incidentId = createCompactorIncidentId();
    const { sessionId, recoveryIncidentId } = incidentContext();
    const turns = shared(), lean = !!turns?.lean && !input.historical;
    let selected = choice(input.part.l), resolved = resolveModel(registry, selected);
    for (const until = Date.now() + ACCOUNT_WAIT_MS; !resolved && accountPending(registry, selected) && Date.now() < until;) {
      await sleep(ACCOUNT_POLL_MS, undefined, { signal });
      selected = choice(input.part.l); resolved = resolveModel(registry, selected);
    }
    if (!resolved) throw new Error(`Compactor model unavailable: ${selected.provider}/${selected.model}. Use /optchat model.`);
    let model = resolved.model, thinking = reasoningFor(model, selected.thinking);
    let fallbacks: string[] | undefined;
    const sourceBytes = bytes(input.source), limit = Math.min(accepted(), sourceBytes - 1);
    const target = Math.floor(Math.min(NODE, limit) * 7 / 8);
    const step = `${input.historical ? IMPORT_GUIDANCE + '\n\n' : ''}${task(input, target, lean)}`;
    const messages: Message[] = [{ role: 'user', content: lean ? [{ type: 'text', text: step }] : [{ type: 'text', text: input.context }, { type: 'text', text: `\n\n${step}` }], timestamp: Date.now() }];
    const view = lean ? [] : splitView(input.context);
    const prefixFor = () => model.api === 'anthropic-messages' && view.length > 1 ? `${model.provider}/${model.id}/${thinking ?? 'off'}\n${view.slice(0, -1).join('')}` : undefined;
    const baseFor = () => turns ? forModel(turns, model) : { systemPrompt: PROMPT };
    let prefix = prefixFor(), base = baseFor();

    const own = [input.source, input.call?.text ?? '', input.result ?? '', String(input.part.i), String(input.call?.i ?? '')];
    const carriedIn = (line: string) => input.part.l === 0 && input.revise === undefined ? foreignIds(line, own) : [];
    let request = 0, failures = 0, attempts = 0, summaries = 0;
    let shortest: string | undefined, blank: string | undefined, stale: string | undefined, closedRetries = 0;
    let pending: CompactorDiagnostic | undefined;
    const report = (verdict: SummaryVerdict, summaryBytes: number) => {
      if (pending) diagnose({ ...pending, verdict, limitBytes: limit, summaryBytes });
      pending = undefined;
    };
    const ask = async (): Promise<AssistantMessage> => {
      for (;;) {
        signal.throwIfAborted();
        const context: AgentMessage[] = [{ role: 'system', content: base.systemPrompt, toolsAdded: base.tools, timestamp: 0 }, ...messages];
        assertContextFits(context, model.contextWindow, reservedOutput(model), charsPerToken(model.id));
        const warmed = prefix ? await gate(prefix, signal) : () => {};
        const trace = new CompactorTrace(input, model, selected.thinking, thinking, ++request, base.tools?.length ?? 0, incidentId);
        Object.assign(trace.diagnostic, { sessionId, recoveryIncidentId });
        let reply: AssistantMessage | undefined, failure: unknown;
        let responded = false;
        try {
          const stream = registry.streamSimple(model, { ...base, messages }, {
            sessionId: 'optchat-compactor', transport: 'sse', reasoning: thinking, signal, cacheRetention: 'short', toolChoice: 'none',
            onPayload: payload => { const cached = model.api === 'anthropic-messages' ? cachePayload(payload, { end: false }) : payload; trace.payload(cached); return cached; },
            onResponse: response => trace.response(response),
            onProviderStreamEvent: event => trace.native(event),
          });
          for await (const event of stream) {
            trace.event(event);
            if (!responded) {
              responded = true;
              warmed(event.type !== 'error');
            }
          }
          reply = await stream.result();
          trace.result(reply);
          if (reply.stopReason === 'error') markPolicyRefusal(trace, reply);
          const diagnostic = trace.diagnostic;
          onUsage(reply, { incidentId: diagnostic.incidentId, attempt: diagnostic.attempt, outcome: usageOutcome(diagnostic.outcome),
            failed: diagnostic.failed, errorCategory: diagnostic.errorCategory,
            recoveryIncidentId: diagnostic.recoveryIncidentId });
        } catch (error) {
          failure = error;
          trace.failure(error);
          markPolicyRefusal(trace, error);
        } finally {
          if (!responded) warmed(false);
          const finished = trace.finish(signal);
          if (failure !== undefined || reply?.stopReason === 'error') diagnose(finished);
          else pending = finished;
        }
        const retryError = failure ?? (reply?.stopReason === 'error' ? reply : undefined);
        if (retryError !== undefined) {
          if (isPolicyRefusal(retryError)) {
            let fallback: ReturnType<typeof resolveModel>;
            fallbacks ??= refusalFallbacks(registry, model);
            while (!fallback && fallbacks.length) fallback = resolveModel(registry, { ...selected, model: fallbacks.shift()! });
            if (!fallback) throw policyRefusalError();
            model = fallback.model; thinking = reasoningFor(model, selected.thinking);
            prefix = prefixFor(); base = baseFor();
            continue;
          }
          signal.throwIfAborted();
          if (retryable(retryError, trace, failures, retries, signal)) {
            await sleep(retries[failures++], undefined, { signal });
            continue;
          }
          const detail = `${model.provider}/${model.id}`;
          throw compactorError(failure ?? new Error(reply?.errorMessage ?? 'Compactor error'), detail);
        }
        if (!reply) throw new Error('Compactor produced no response.');
        return reply;
      }
    };
    while (attempts < 5) {
      attempts++;
      const reply = await ask();
      const detail = `${model.provider}/${model.id}, ${thinking ?? 'off'}, stop=${reply.stopReason}`;
      const textBytes = bytes(reply.content.map(block => block.type === 'text' ? block.text : '').join(''));
      if (reply.stopReason === 'length') { report('truncated', textBytes); continue; }
      if (reply.content.some(block => block.type === 'toolCall')) { report('tool_call', textBytes); continue; }
      // external: Haiku can return an empty end-turn response.

      if (reply.stopReason === 'stop' && !reply.content.some(block => block.type === 'text' && block.text.trim())) {
        report('blank', textBytes);
        blank = `${detail}; blocks=${reply.content.map(block => block.type).join(',') || 'none'}`;
        continue;
      }
      let line: string;
      try { line = summaryText(reply, detail); } catch (error) { report('invalid', textBytes); throw error; }
      summaries++;
      const size = bytes(line);
      if (size <= limit) {
        const hits = cited(line, closed()), carried = carriedIn(line);
        if (!hits.length && !carried.length) { report('accepted', size); return line; }


        stale = dropCarried(dropClosed(line, hits), carried);
        if (closedRetries++ >= (hits.length ? 2 : 1)) { report('accepted_trimmed', size); return stale; }
        report(hits.length ? 'cited_closed' : 'carried_ids', size);
        const feedback = [...hits.length ? [closedFeedback(hits)] : [], ...carried.length ? [carriedFeedback(carried)] : []].join('\n\n');
        messages.push(reply, { role: 'user', content: feedback, timestamp: Date.now() });
        continue;
      }
      report('too_long', size);
      if (size < sourceBytes && (shortest === undefined || size < bytes(shortest))) shortest = line;
      messages.push(reply);
      const cut = Buffer.from(line).subarray(0, limit).toString('utf8').replace(/\uFFFD$/, '');
      messages.push({ role: 'user', content: tooLong(size, cut, limit, sourceBytes), timestamp: Date.now() });
    }


    if (stale !== undefined) return stale;
    if (shortest !== undefined) return dropCarried(dropClosed(shortest, closed()), carriedIn(shortest));
    if (!summaries && blank !== undefined) throw new Error(`Compactor returned no text in ${attempts} tries (${blank}). See compactor-diagnostics.jsonl.`);
    if (!summaries) throw new Error('Compactor returned no whole line in 5 tries.');
    throw new Error(`Compactor returned no acceptable summary in ${attempts} attempts (limit ${limit} bytes; source ${sourceBytes} bytes; shortest ${shortest === undefined ? 'none' : bytes(shortest)}; it must be smaller than the source).`);
  };
  return Object.assign(compress, { route: () => { const { provider, model } = choice(); return `${provider}/${model}`; } });
}
