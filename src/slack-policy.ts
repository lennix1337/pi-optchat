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
/** His message without the notes the bridge appended to it; the messages it quotes and the files it lists stay. */
export const withoutBridgeNotes = (text: string): string => text.replace(MID_RUN, '').replace(BUDGET_NOTE, '');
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
