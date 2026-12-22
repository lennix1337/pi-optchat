import { inWake, isNotice, kindOf } from './message-kind.ts';
export type Trigger = 'human' | 'machine' | 'heartbeat' | 'unknown' | 'worker';
type Content = string | { type?: string; text?: string; name?: string }[];
export type SessionEvent = { type?: string; customType?: string; content?: Content; timestamp?: string; message?: { role?: string; content?: Content; model?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } } };
export type Counts = Record<Trigger, number>;
export type Share = { total: number; machine: number };
export type Tally = { models: Map<string, Counts>; opusBefore: Share; opusAfter: Share; machineAfter: Map<string, number>; loads: Loads };
/** What Claude's requests of one trigger read, summed. A week's quota follows the re-read tokens: 21M took 1% of it on the main agent's log of 15-22/12. */
export type Load = { turns: number; requests: number; context: number; reread: number; zoom: number };
/** Per trigger, before and after the cut; with no cut, all in `before`. */
export type Loads = Record<'before' | 'after', Partial<Record<Trigger, Load>>>;
const REREAD_TOKENS_PER_QUOTA_POINT = 21_000_000;

export function addLoad(loads: Loads['before'], trigger: Trigger, more: Load) {
  const load = loads[trigger] ??= { turns: 0, requests: 0, context: 0, reread: 0, zoom: 0 };
  for (const key of Object.keys(load) as (keyof Load)[]) load[key] += more[key];
}

export const loadLine = (window: string, trigger: string, { turns, requests, context, reread, zoom }: Load) =>
  [window, trigger, turns, requests, (requests / (turns || 1)).toFixed(1), `${(context / requests / 1000).toFixed(1)}K`, `${(reread / 1e6).toFixed(1)}M`, (reread / REREAD_TOKENS_PER_QUOTA_POINT).toFixed(2), `${zoom} (${(100 * zoom / requests).toFixed(1)}%)`].join('\t');
export type TallyAccumulator = { push(event: SessionEvent): void; result: Tally };

const textOf = (content?: Content): string => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text ?? '').join('') : '';

export function classifyTrigger(event: SessionEvent): Trigger {
  const text = textOf(event.type === 'custom_message' ? event.content : event.message?.content);
  const kind = kindOf(text, event.customType);
  if (inWake(kind)) return 'heartbeat';
  if (kind === 'worker' && event.customType === 'optchat-report') return 'worker';
  if (event.customType === 'optchat-report' || isNotice(kind)) return 'machine';
  return event.type === 'message' && event.message?.role === 'user' ? 'human' : 'unknown';
}

export function createSessionTally(start: number, cut?: number, end = Infinity): TallyAccumulator {
  const result: Tally = { models: new Map(), opusBefore: { total: 0, machine: 0 }, opusAfter: { total: 0, machine: 0 }, machineAfter: new Map(), loads: { before: {}, after: {} } };
  let trigger: Trigger = 'unknown', opened = false;
  return {
    result,
    push(event: SessionEvent): void {
      if (event.type === 'custom_message' || (event.type === 'message' && event.message?.role !== 'assistant' && event.message?.role !== 'toolResult')) {
        trigger = classifyTrigger(event); opened = true;
      } else if (event.type === 'message' && event.message?.role === 'assistant') {
        const time = Date.parse(event.timestamp ?? '');
        if (!Number.isFinite(time) || time < start || time > end) return;
        const model = event.message.model || '(unknown model)';
        const counts = result.models.get(model) ?? { human: 0, machine: 0, heartbeat: 0, unknown: 0, worker: 0 };
        counts[trigger]++;
        result.models.set(model, counts);
        if (cut !== undefined && time >= cut && trigger === 'machine') result.machineAfter.set(model, (result.machineAfter.get(model) ?? 0) + 1);
        const { input = 0, cacheRead = 0, cacheWrite = 0 } = event.message.usage ?? {}, context = input + cacheRead + cacheWrite, { content } = event.message;
        if (model.startsWith('claude') && context) {
          addLoad(result.loads[cut !== undefined && time >= cut ? 'after' : 'before'], trigger,
            { turns: Number(opened), requests: 1, context, reread: cacheRead, zoom: Number(Array.isArray(content) && content.some(block => block.type === 'toolCall' && block.name === 'zoom')) });
          opened = false;
        }
        if (model.startsWith('claude-opus') && cut !== undefined) {
          const share = time < cut ? result.opusBefore : result.opusAfter;
          share.total++;
          if (trigger === 'machine') share.machine++;
        }
      }
    },
  };
}

export function tallySession(jsonl: string, start: number, cut?: number, end = Infinity): Tally {
  const tally = createSessionTally(start, cut, end);
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    tally.push(JSON.parse(line) as SessionEvent);
  }
  return tally.result;
}
