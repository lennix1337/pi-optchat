import { inWake, isNotice, kindOf } from './message-kind.ts';
export type Trigger = 'human' | 'machine' | 'heartbeat' | 'unknown' | 'worker';
type Content = string | { type?: string; text?: string }[];
export type SessionEvent = { type?: string; customType?: string; content?: Content; timestamp?: string; message?: { role?: string; content?: Content; model?: string; stopReason?: string } };
export type Counts = Record<Trigger, number>;
export type Share = { total: number; machine: number };
export type Tally = { models: Map<string, Counts>; opusBefore: Share; opusAfter: Share; machineAfter: Map<string, number> };
export type TallyAccumulator = { push(event: SessionEvent): void; result: Tally };

export const textOf = (content?: Content): string => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text ?? '').join('') : '';

export function classifyTrigger(event: SessionEvent): Trigger {
  const text = textOf(event.type === 'custom_message' ? event.content : event.message?.content);
  const kind = kindOf(text, event.customType);
  if (inWake(kind)) return 'heartbeat';
  if (kind === 'worker' && event.customType === 'optchat-report') return 'worker';
  if (event.customType === 'optchat-report' || isNotice(kind)) return 'machine';
  if (event.type !== 'message' || event.message?.role !== 'user') return 'unknown';
  return text.startsWith('[') && kind !== 'slack' && kind !== 'whatsapp' ? 'machine' : 'human';
}

/**
 * Whose turn each event belongs to. The message that opens a turn decides; a notice that lands in the middle of one changes
 * nothing, and a message of the operator makes the rest of it his. `turn` counts the turns seen.
 */
export function turnOwner(): (event: SessionEvent) => { owner: Trigger; turn: number } {
  let owner: Trigger = 'unknown', turn = 0, open = false;
  return event => {
    const role = event.message?.role;
    if (event.type === 'message' && role === 'assistant') open = event.message?.stopReason === 'toolUse';
    else if (event.type === 'custom_message' || event.type === 'message' && role !== 'toolResult') {
      const from = classifyTrigger(event);
      if (!open || owner === 'unknown' || from === 'human') owner = from;
      if (!open) turn++;
      open = true;
    }
    return { owner, turn };
  };
}
/** A turn the operator did not write in; one with no known opener counts as his. */
export const isAutomatic = (owner: Trigger) => owner !== 'human' && owner !== 'unknown';

export function createSessionTally(start: number, cut?: number, end = Infinity): TallyAccumulator {
  const result: Tally = { models: new Map(), opusBefore: { total: 0, machine: 0 }, opusAfter: { total: 0, machine: 0 }, machineAfter: new Map() };
  const track = turnOwner();
  return {
    result,
    push(event: SessionEvent): void {
      const trigger = track(event).owner;
      if (event.type === 'message' && event.message?.role === 'assistant') {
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
