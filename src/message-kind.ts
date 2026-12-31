/** Who or what wrote the text that opens a turn. */
export type MessageKind = 'human' | 'slack' | 'whatsapp' | 'wake' | 'wake-note' | 'shell' | 'worker' | 'claim-check' | 'machine';

export const FROM_SLACK = /^\[Slack(?: #([a-z0-9][a-z0-9_-]{0,79}))?\]\s/;
const FROM_WHATSAPP = /^\[WhatsApp\] /;
const WAKE_PROMPT = /^\[OptChat heartbeat\] You have been idle for \d+ min and the operator is away\./;
export const SHELL_HEAD = /^\[shell [^\]]+\]\s*(.*)$/;
const SHELL_END = /^\[shell [^\]]+\]/;
const WORKER = /^\[(?:[0-9a-f]{8}\] |[\w-]+\] Message from subagent)/;
const SHELL_END_ID = /^\[shell ([^\]]+)\]/;
const WORKER_ID = /^\[(?:([0-9a-f]{8})\] |([\w-]+)\] Message from subagent)/;
const WORKER_HEAD = /^\[[\w-]+\] ((?:Message from subagent(?: \(still running\))?|Connected agent message|Watcher): )?/;
const MACHINE = /^\[(?:OptChat[\] ]|gitwatch\]|desktop-watch\]|optchat-reload-resume\])/;
const MACHINE_TYPES = ['gitwatch', 'desktop-watch', 'optchat-reload-resume', 'optchat-brake'];

/**
 * The one place that tells a wake prompt, a worker report, a notice, a chat message and the operator's own words apart.
 * Every `[OptChat …]`, `[gitwatch]`, `[desktop-watch]`, `[shell …]` and `[optchat-reload-resume]` notice is a machine notice: none are the operator's.
 */
export function kindOf(text: string, customType?: string): MessageKind {
  if (customType && MACHINE_TYPES.includes(customType)) return 'machine';
  if (FROM_SLACK.test(text)) return 'slack';
  if (FROM_WHATSAPP.test(text)) return 'whatsapp';
  if (WAKE_PROMPT.test(text)) return 'wake';
  if (text.startsWith('[OptChat heartbeat]')) return 'wake-note';
  if (text.startsWith('[OptChat claim check]')) return 'claim-check';
  if (SHELL_END.test(text)) return 'shell';
  if (WORKER.test(text)) return 'worker';
  return MACHINE.test(text) ? 'machine' : 'human';
}

/** A turn that belongs to a wake: its prompt or a note that steers it. */
export const inWake = (kind: MessageKind): boolean => kind === 'wake' || kind === 'wake-note';

/** A notice from OptChat's own machinery (not a worker report, not a wake): what the cheaper wake model may handle. A claim check is none: it stays on the model of the run it checks. */
export const isNotice = (kind: MessageKind): boolean => kind === 'machine' || kind === 'shell';

/** Not written by a person: the operator's chats (Slack, WhatsApp, terminal) are the only others. */
export const fromMachine = (kind: MessageKind): boolean => kind !== 'human' && kind !== 'slack' && kind !== 'whatsapp';

/** A worker's message without its `[id]` head; `note`: it is still at work, this is not its final report. */
export function workerWords(text: string): { note: boolean; body: string } {
  const head = WORKER_HEAD.exec(text);
  return { note: head?.[1] !== undefined, body: text.slice(head?.[0].length ?? 0) };
}

/** The ID a shell end notice or a worker report names in its first line; text further down is output and names nothing. */
export function jobIdsOf(text: string, kind: MessageKind): string[] {
  const id = kind === 'shell' ? SHELL_END_ID.exec(text)?.[1] : kind === 'worker' ? WORKER_ID.exec(text)?.[1] ?? WORKER_ID.exec(text)?.[2] : undefined;
  return id ? [id] : [];
}
