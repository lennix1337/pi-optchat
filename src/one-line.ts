import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, ImageContent, TextContent } from '@earendil-works/pi-ai';
import { reasoningFor, resolveModel, type ModelChoice } from './compactor.ts';

type Ask = { systemPrompt: string; content: string | (TextContent | ImageContent)[]; maxTokens: number; what: string; cacheRetention?: 'none' | 'short' | 'long' };

/** One cheap call at the model's lowest thinking, and its whole text; throws when the model is missing or the call fails. */
export async function askText(registry: ModelRegistry, choice: ModelChoice, request: Ask, usage: (message: AssistantMessage) => void, signal: AbortSignal): Promise<{ text: string; model: string }> {
  const resolved = resolveModel(registry, choice);
  if (!resolved) throw new Error(`${request.what} model unavailable: ${choice.provider}/${choice.model}`);
  const { model } = resolved;
  const reply = await registry.streamSimple(model, {
    systemPrompt: request.systemPrompt,
    messages: [{ role: 'user', timestamp: Date.now(), content: request.content }],
    // external: Codex rejects the temperature parameter.

  }, { reasoning: reasoningFor(model, 'off'), maxTokens: request.maxTokens, ...(request.cacheRetention ? { cacheRetention: request.cacheRetention } : {}), ...(model.api === 'anthropic-messages' ? { temperature: 0 } : {}), signal }).result();
  usage(reply);
  if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw new Error(reply.errorMessage ?? reply.stopReason);
  return { text: reply.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('').trim(), model: `${model.provider}/${model.id}` };
}

/** `askText` whose first line must match `line`; throws on an unclear answer. */
export async function askOneLine(registry: ModelRegistry, choice: ModelChoice, request: Ask & { content: string; line: RegExp },
  usage: (message: AssistantMessage) => void, signal: AbortSignal): Promise<{ word: string; reason: string; model: string }> {
  const { text, model } = await askText(registry, choice, request, usage, signal);
  const match = request.line.exec(text.split('\n')[0] ?? '');
  if (!match) throw new Error(`no clear verdict from ${model}: ${text.slice(0, 80) || '(empty)'}`);
  return { word: match[1].toUpperCase(), reason: match[2].trim() || '(no reason given)', model };
}
