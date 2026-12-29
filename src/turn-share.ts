import { inWake, isNotice, kindOf } from './message-kind.ts';
export type Trigger = 'human' | 'machine' | 'heartbeat' | 'unknown' | 'worker';
type Content = string | { type?: string; text?: string; name?: string }[];
export type SessionEvent = { type?: string; customType?: string; content?: Content; timestamp?: string; message?: { role?: string; content?: Content; model?: string; stopReason?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } } };
export type Counts = Record<Trigger, number>;
export type Share = { total: number; machine: number };
export type Tally = { models: Map<string, Counts>; opusBefore: Share; opusAfter: Share; machineAfter: Map<string, number>; loads: Loads };
/** What Claude's requests of one trigger read, summed. `scripts/regua.mjs` turns tokens into points of quota. */
export type Load = { turns: number; requests: number; context: number; reread: number; zoom: number };
/** Per trigger, before and after the cut; with no cut, all in `before`. */
export type Loads = Record<'before' | 'after', Partial<Record<Trigger, Load>>>;

export function addLoad(loads: Loads['before'], trigger: Trigger, more: Load) {
  const load = loads[trigger] ??= { turns: 0, requests: 0, context: 0, reread: 0, zoom: 0 };
  for (const key of Object.keys(load) as (keyof Load)[]) load[key] += more[key];
}

export const loadLine = (window: string, trigger: string, { turns, requests, context, reread, zoom }: Load) =>
  [window, trigger, turns, requests, (requests / (turns || 1)).toFixed(1), `${(context / requests / 1000).toFixed(1)}K`, `${(reread / 1e6).toFixed(1)}M`, `${zoom} (${(100 * zoom / requests).toFixed(1)}%)`].join('\t');
export type TallyAccumulator = { push(event: SessionEvent): void; result: Tally };

export const textOf = (content?: Content): string => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text ?? '').join('') : '';

export function classifyTrigger(event: SessionEvent): Trigger {
  const text = textOf(event.type === 'custom_message' ? event.content : event.message?.content);
  const kind = kindOf(text, event.customType);
  if (inWake(kind)) return 'heartbeat';
  if (kind === 'worker' && event.customType === 'optchat-report') return 'worker';
  if (event.customType === 'optchat-report' || isNotice(kind) || kind === 'claim-check') return 'machine';
  if (event.type !== 'message' || event.message?.role !== 'user') return 'unknown';
  return kind === 'human' && text.startsWith('[') ? 'machine' : 'human';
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
  const result: Tally = { models: new Map(), opusBefore: { total: 0, machine: 0 }, opusAfter: { total: 0, machine: 0 }, machineAfter: new Map(), loads: { before: {}, after: {} } };
  const track = turnOwner();
  let counted = '';
  return {
    result,
    push(event: SessionEvent): void {
      const { owner: trigger, turn } = track(event);
      if (event.type === 'message' && event.message?.role === 'assistant') {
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
            { turns: Number(counted !== `${turn} ${trigger}`), requests: 1, context, reread: cacheRead, zoom: Number(Array.isArray(content) && content.some(block => block.type === 'toolCall' && block.name === 'zoom')) });
          counted = `${turn} ${trigger}`;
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
