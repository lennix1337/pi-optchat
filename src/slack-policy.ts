/**
 * Per-channel rules for what OptChat posts on Slack. The DM and each project channel have a word budget (100 by
 * default: the IM cap the DeepSeek Harness article verified). The budget is guidance for the model only: every post goes out
 * whole, in one message, never split into a head and a thread reply.
 */
export const DEFAULT_WORD_BUDGET = 100;
/** Budgets of project channels by name; a channel without one uses the default. The DM is never overridden. */
export type WordBudgets = Readonly<Record<string, number>>;

const BUILT_IN: WordBudgets = { wakes: 300 };
export const wordBudget = (channel: string | null, budgets: WordBudgets = {}): number =>
  channel === null ? DEFAULT_WORD_BUDGET : budgets[channel] ?? BUILT_IN[channel] ?? DEFAULT_WORD_BUDGET;

/** The instruction the model reads with each Slack message: the budget of the channel it answers in. */
export const budgetNote = (budget: number): string => `(Responda em até ${budget} palavras, numa mensagem só: abra com a conclusão em **negrito**, cite PRs e links como [PR #42](url) em vez de URL solta e use no máximo 5 itens.)`;
/** The paragraph `budgetNote` ends a Slack message with, matched to take it off again (a message's title). */
export const BUDGET_NOTE = /\n\n\(Responda em até \d+ palavras(?:, numa mensagem só(?::[^\n]*?)?|; o que passar disso vai para a thread)\.\)/;
/** The paragraph a Slack message gets when it arrives while a run is working. */
export const MID_RUN = '\n\n(Arrived while you were working: answer it with slack_send, then continue the current work. Do not end the run just to reply.)';
/** The paragraph it gets instead while a quick call (src/quick-reply.ts) answers him; a `[OptChat Slack event]` notice with the answer follows. */
export const QUICK_RUN = '\n\n(Arrived while you were working. A quick call without tools answers him on Slack now, in your name; a notice brings you its words. Do what his message asks for, then continue the current work. Use slack_send only for a result, or for what that answer lacks or got wrong.)';
/** His message without the notes the bridge appended to it; the messages it quotes and the files it lists stay. */
export const withoutBridgeNotes = (text: string): string => text.replace(QUICK_RUN, '').replace(MID_RUN, '').replace(BUDGET_NOTE, '');
/** Default number of recent thread replies hydrated automatically into an inbound Slack turn. */
export const THREAD_HISTORY_LIMIT = 20;
/** Default number of room messages returned by an on-demand channel history read. */
export const CHANNEL_HISTORY_DEFAULT = 50;
/** Maximum number of messages returned by a single on-demand Slack read call. */
export const READ_HISTORY_MAX = 200;
/** Character cap for the opening message quoted when hydrating a Slack thread. */
export const THREAD_ROOT_MAX_CHARS = 1_500;
/** Character cap for each hydrated thread reply. */
export const THREAD_REPLY_MAX_CHARS = 600;
/** Total character cap for the hydrated thread context appended to an inbound turn. */
export const THREAD_CONTEXT_MAX_CHARS = 8_000;
/** Character cap for each message formatted by the on-demand slack_read tool. */
export const READ_MESSAGE_MAX_CHARS = 1_000;

/** The part of a message that is his: without the linked messages and the thread history the bridge quotes after it. */
export const beforeQuotes = (text: string): string => text.split(/\n\n(?:Mensagem linkada |Em resposta (?:à|a uma) thread|Histórico da thread|Contexto da thread)/)[0]!;

export const words = (text: string): number => text.match(/\S+/g)?.length ?? 0;

/** All actions supported by the unified `slack_action` tool. */
export const SLACK_ACTION_NAMES = ['edit', 'delete', 'react', 'unreact', 'reactions', 'pin', 'unpin', 'list_pins', 'member_info', 'emoji_list'] as const;
export type SlackActionName = typeof SLACK_ACTION_NAMES[number];
/** Action groups that can be toggled in `slack.actions` configuration (all enabled by default). */
export const SLACK_ACTION_GROUPS = ['messages', 'reactions', 'pins', 'members', 'emojis'] as const;
export type SlackActionGroup = typeof SLACK_ACTION_GROUPS[number];
/** Optional per-group or per-action policy gates (all enabled by default when omitted). */
export type SlackActionsPolicy = Partial<Record<SlackActionGroup | SlackActionName, boolean>>;

const ACTION_GROUP: Record<SlackActionName, SlackActionGroup> = {
  edit: 'messages',
  delete: 'messages',
  react: 'reactions',
  unreact: 'reactions',
  reactions: 'reactions',
  pin: 'pins',
  unpin: 'pins',
  list_pins: 'pins',
  member_info: 'members',
  emoji_list: 'emojis',
};
const VALID_ACTION_POLICY_KEYS = new Set<string>([...SLACK_ACTION_GROUPS, ...SLACK_ACTION_NAMES]);

/** Returns an error string if `value` is not a valid `slack.actions` policy object, or undefined if valid. */
export function invalidSlackActionsPolicy(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'slack.actions must be an object mapping action or group names to booleans';
  for (const [key, entry] of Object.entries(value)) {
    if (!VALID_ACTION_POLICY_KEYS.has(key)) return `slack.actions.${key} is not a supported Slack action or group`;
    if (typeof entry !== 'boolean') return `slack.actions.${key} must be a boolean`;
  }
  return undefined;
}

/** Whether `action` is enabled under `policy` (all actions are enabled by default; explicit action keys override group keys). */
export function isSlackActionAllowed(action: SlackActionName, policy?: SlackActionsPolicy): boolean {
  if (!policy) return true;
  if (typeof policy[action] === 'boolean') return policy[action];
  const group = ACTION_GROUP[action];
  if (typeof policy[group] === 'boolean') return policy[group];
  return true;
}

/** Lifecycle event groups that can be toggled in `slack.events` configuration (`edits` enabled by default; passive groups opt-in). */
export const SLACK_EVENT_GROUPS = ['edits', 'deletes', 'reactions', 'pins', 'membership'] as const;
export type SlackEventGroup = typeof SLACK_EVENT_GROUPS[number];
/** All Slack lifecycle event kinds routed through the typed lifecycle pipeline. */
export const SLACK_LIFECYCLE_EVENT_KINDS = [
  'message_changed', 'message_deleted',
  'reaction_added', 'reaction_removed',
  'pin_added', 'pin_removed',
  'member_joined_channel', 'member_left_channel', 'channel_rename',
] as const;
export type SlackLifecycleEventKind = typeof SLACK_LIFECYCLE_EVENT_KINDS[number];
/** Optional per-group or per-event policy gates for Slack lifecycle events (`edits` enabled by default; passive groups disabled when omitted). */
export type SlackEventsPolicy = Partial<Record<SlackEventGroup | SlackLifecycleEventKind, boolean>>;

const EVENT_GROUP: Record<SlackLifecycleEventKind, SlackEventGroup> = {
  message_changed: 'edits',
  message_deleted: 'deletes',
  reaction_added: 'reactions',
  reaction_removed: 'reactions',
  pin_added: 'pins',
  pin_removed: 'pins',
  member_joined_channel: 'membership',
  member_left_channel: 'membership',
  channel_rename: 'membership',
};
const DEFAULT_EVENT_GROUP_ENABLED: Record<SlackEventGroup, boolean> = {
  edits: true,
  deletes: false,
  reactions: false,
  pins: false,
  membership: false,
};
const VALID_EVENT_KINDS = new Set<string>(SLACK_LIFECYCLE_EVENT_KINDS);
const VALID_EVENT_POLICY_KEYS = new Set<string>([...SLACK_EVENT_GROUPS, ...SLACK_LIFECYCLE_EVENT_KINDS]);

/** Whether `value` is a recognized Slack lifecycle event kind. */
export function isSlackLifecycleEventKind(value: unknown): value is SlackLifecycleEventKind {
  return typeof value === 'string' && VALID_EVENT_KINDS.has(value);
}

/** Returns an error string if `value` is not a valid `slack.events` policy object, or undefined if valid. */
export function invalidSlackEventsPolicy(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'slack.events must be an object mapping event or group names to booleans';
  for (const [key, entry] of Object.entries(value)) {
    if (!VALID_EVENT_POLICY_KEYS.has(key)) return `slack.events.${key} is not a supported Slack event or group`;
    if (typeof entry !== 'boolean') return `slack.events.${key} must be a boolean`;
  }
  return undefined;
}

/** Whether lifecycle event `kind` is enabled under `policy` (`edits` enabled by default; passive groups opt-in; explicit event keys override group keys). */
export function isSlackEventAllowed(kind: SlackLifecycleEventKind, policy?: SlackEventsPolicy): boolean {
  const group = EVENT_GROUP[kind];
  if (!policy) return DEFAULT_EVENT_GROUP_ENABLED[group];
  if (typeof policy[kind] === 'boolean') return policy[kind];
  if (typeof policy[group] === 'boolean') return policy[group];
  return DEFAULT_EVENT_GROUP_ENABLED[group];
}

