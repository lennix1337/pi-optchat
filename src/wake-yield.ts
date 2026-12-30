import { classifyTrigger, textOf } from './turn-share.ts';

type ToolCall = { type?: string; id?: string; name?: string; arguments?: { command?: unknown; code?: unknown; path?: unknown; action?: unknown } };
export type WakeEvent = { type?: string; customType?: string; content?: string | { type?: string; text?: string }[]; timestamp?: string; message?: { role?: string; model?: string; content?: string | ToolCall[]; toolCallId?: string; isError?: boolean } };
export type Wake = { start: string; messages: number; models: string[]; delivered: boolean };
export type WakeYieldSummary = { wakes: number; delivered: number; without: number; messagesWithout: number; messages: number };
export type WakeYieldResult = { wakes: Wake[]; summary: WakeYieldSummary };
export type WakeYieldAccumulator = { push(event: WakeEvent): void; finish(): WakeYieldResult };

const PUBLISHES = /\bgit(?:\s+-[cC]\s+\S+)*\s+commit\b|(?:\bnode\b[^\n;&|]*\bship\.mjs|(?:^|[\n;&|(])\s*(?:[^\s;&|"']*\/)?ship(?=\s|$))(?![^\n]*--(?:dry-run|help)\b)|\bgh\s+pr\s+(?:create|merge)\b|\bgh\s+release\s+create\b|\bnpm\s+publish\b|\bwrangler\b[^\n|;]*\bdeploy\b|\bvercel\b[^\n|;]*--prod|\bpublica[\w-]*\.(?:py|sh|mjs)\b/;
const RESULT = /- \[x\]|## Results|- \d\d\/\d\d /;
const REFUSED = /^(?:rc: [12]|status: (?:refused|failed))\s*$/m;

function delivers({ name, arguments: args = {} }: ToolCall): boolean {
  if (name === 'crew') return args.action === 'accept';
  const script = String(args.command ?? args.code ?? ''), written = name === 'edit' || name === 'write' ? JSON.stringify(args) : script;
  return PUBLISHES.test(script) || written.includes('mission.md') && RESULT.test(written);
}

/** Follows one session and answers, event by event, whether something was just left done: a commit, a PR, a release, a deploy, a worker's change accepted, or a task or result line of the mission, in a call that ended without error and printed no `rc: 1` or `rc: 2` of ship, whose exit code a pipe hides. Opening a worker is not a result. */
export function deliveries(): (event: WakeEvent) => boolean {
  const pending = new Set<string>();
  return ({ message }) => {
    if (message?.role === 'toolResult') return pending.delete(message.toolCallId ?? '') && !message.isError && !REFUSED.test(textOf(message.content));
    if (message?.role === 'assistant' && Array.isArray(message.content)) for (const call of message.content) if (call.type === 'toolCall' && call.id && delivers(call)) pending.add(call.id);
    return false;
  };
}

export function createWakeYield(start: number, end = Infinity): WakeYieldAccumulator {
  const wakes: Wake[] = [];
  const delivered = deliveries();
  let current: Wake | undefined;
  return {
    push(event: WakeEvent): void {
      if (delivered(event) && current) current.delivered = true;
      const time = Date.parse(event.timestamp ?? '');
      if (event.type === 'custom_message' && classifyTrigger(event) === 'heartbeat') {
        current = undefined;
        if (Number.isFinite(time) && time >= start && time <= end) {
          current = { start: event.timestamp!, messages: 0, models: [], delivered: false };
          wakes.push(current);
        }
      } else if (event.type === 'message' && event.message?.role === 'user' && classifyTrigger(event) === 'human') {
        current = undefined;
      } else if (current && event.type === 'message' && event.message?.role === 'assistant' && Number.isFinite(time) && time <= end) {
        current.messages++;
        const model = event.message.model || '(unknown model)';
        if (!current.models.includes(model)) current.models.push(model);
      }
    },
    finish(): WakeYieldResult {
      const delivered = wakes.filter(w => w.delivered).length;
      return { wakes, summary: { wakes: wakes.length, delivered, without: wakes.length - delivered, messagesWithout: wakes.filter(w => !w.delivered).reduce((n, w) => n + w.messages, 0), messages: wakes.reduce((n, w) => n + w.messages, 0) } };
    },
  };
}

export function wakeYield(jsonl: string, start: number, end = Infinity): WakeYieldResult {
  const acc = createWakeYield(start, end);
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    acc.push(JSON.parse(line) as WakeEvent);
  }
  return acc.finish();
}
