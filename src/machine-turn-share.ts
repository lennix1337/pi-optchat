import { inWake, isNotice, kindOf } from './message-kind.ts';
export type Trigger = 'human' | 'machine' | 'heartbeat' | 'unknown' | 'worker';
type Content = string | { type?: string; text?: string }[];
export type SessionEvent = { type?: string; customType?: string; content?: Content; timestamp?: string; message?: { role?: string; content?: Content; model?: string } };
export type Counts = Record<Trigger, number>;
export type Share = { total: number; machine: number };
export type Tally = { models: Map<string, Counts>; opusBefore: Share; opusAfter: Share; machineAfter: Map<string, number> };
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
  const result: Tally = { models: new Map(), opusBefore: { total: 0, machine: 0 }, opusAfter: { total: 0, machine: 0 }, machineAfter: new Map() };
  let trigger: Trigger = 'unknown';
  return {
    result,
    push(event: SessionEvent): void {
      if (event.type === 'custom_message' || (event.type === 'message' && event.message?.role !== 'assistant' && event.message?.role !== 'toolResult')) {
        trigger = classifyTrigger(event);
      } else if (event.type === 'message' && event.message?.role === 'assistant') {
        const time = Date.parse(event.timestamp ?? '');
        if (!Number.isFinite(time) || time < start || time > end) return;
        const model = event.message.model || '(unknown model)';
        const counts = result.models.get(model) ?? { human: 0, machine: 0, heartbeat: 0, unknown: 0, worker: 0 };
        counts[trigger]++;
        result.models.set(model, counts);
        if (cut !== undefined && time >= cut && trigger === 'machine') result.machineAfter.set(model, (result.machineAfter.get(model) ?? 0) + 1);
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
