import type { HomeLink } from '../assistant/src/channels/home-view.ts';
import { slackMemoryKey, type UndoCommand } from './memory-undo.ts';
import { mapBounded } from './map-bounded.ts';
import { join } from 'node:path';
import { Type } from 'typebox';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { FROM_SLACK, fromMachine, kindOf, type MessageKind } from './message-kind.ts';
import { freeActionQuestions, NOTHING_NEW, withoutQuestions } from './claim-check.ts';
import { closedCard, endedAs, endLine, endsPost, jobPost, talkPost, KEEP_MS as FOLLOW_UP_MS, linkedPrs, lostLine, mergedPost, openCard, openJobs, orderKey, owed, plainEnd, plainStep, readOrders, readReport, sameOrder, saveOrders, stoppedByHer, threadOf, untitledEnd, worthTelling, type Order, type OrderJob, type Orders, type Outcome, type LiveCard, type MergedPr, type Reported, type ReportPart, type SavedCard } from './orders.ts';
import { RELOAD_RESUME } from './self-reload.ts';
import { getAgentDir, type ExtensionAPI, type ModelRegistry } from '@earendil-works/pi-coding-agent';
import { HANDOFF_MAX_BYTES } from './handoff-envelope.ts';
import { assistantConfig, assistantRequest, HttpError } from './assistant-client.ts';
import { readSlackCursor, writeSlackCursor } from './slack-cursor.ts';
import { JOB_TOPIC, keepTopic, openTopic, PR_TOPIC, readTopics } from './slack-topics.ts';
import { revisorText, revisorWords, shippedPr } from './revisor-notice.ts';
import type { Settled } from './authorization.ts';
import { promptText, wakeTask } from './heartbeat.ts';
import type { QuickReply } from './quick-reply.ts';
import { recordAnswer, recordInbound, statusChase } from './slack-metrics.ts';
import { areaOfRepo, areaOfWork, areasOf, CrewFaceCache, delivers, faceOf, toolCalls, type Area, type Face } from './projects.ts';
import type { JobTalk, RunInfo } from './runs.ts';
import { awayRecap } from './away-recap.ts';
import { readDay, recordRun } from './home-day.ts';
import type { Economy } from './quota-economy.ts';
import { getSupportedThinkingLevels, type Api, type Model } from '@earendil-works/pi-ai';
import { missionBrief, missionHome } from './mission-brief.ts';
import { failoverReader, modelName, remoteCommand, type CommandState, type ModelRef, type RemoteSupervision } from './remote-commands.ts';
import { QUEUE_COMMANDS, deliveryModeOf, queueSurfaceLabel, resolveQueueMode, type QueueConfig, type QueueMode, type QueueSurface } from './queue-mode.ts';
import { randomUUID } from 'node:crypto';
import { QUOTA_FILE } from './quota-health.ts';
import { quotaResumeArmed } from './quota-hold.ts';
import { scrubSecrets } from './secret-scrub.ts';
import { REPORT_TYPE, SLACK_EVENT_TYPE, textContent } from './transcript.ts';
import { transcribeAudio } from './transcribe.ts';
import { budgetNote, CHANNEL_HISTORY_DEFAULT, isSlackActionAllowed, isSlackEventAllowed, isSlackLifecycleEventKind, MID_RUN, QUICK_RUN, withoutBridgeNotes, READ_HISTORY_MAX, READ_MESSAGE_MAX_CHARS, THREAD_CONTEXT_MAX_CHARS, THREAD_HISTORY_LIMIT, THREAD_REPLY_MAX_CHARS, THREAD_ROOT_MAX_CHARS, wordBudget, type SlackActionName, type SlackActionsPolicy, type SlackEventsPolicy, type WordBudgets } from './slack-policy.ts';
import { clipWords, NO_WORK, type HomeWork } from './home-items.ts';
import { homeBody, jarvisLines } from './home-dashboard.ts';
import { memoryShapedReply } from './wake-noise.ts';
import { WAKE_LOG_CHANNEL, wakeEffects, wakeLogPost } from './wake-log.ts';
import { afterWake } from './wake-model.ts';
import { operatorActs, type WaitingItem } from './commitments.ts';
import { screenTap } from './pending-screen.ts';
import { LiveFile, nextStep, type LiveScreen, type LiveStep } from './live-screen.ts';
import { activeRefusals, recordRefusal, rememberWake, revokeRefusal } from './wake-refusal.ts';
import { slackEscape } from '../assistant/src/channels/home-view.ts';
import { canCard, extractPlan, planShape } from '../assistant/src/channels/plan-card.ts';
import { SLACK_CHANNEL_ID, SLACK_FILE_ID, SLACK_TS, SLACK_USER_ID, isSlackChannelId, isSlackTs, isSlackUserId, type SlackLifecycleEvent } from '../assistant/src/channels/slack-ids.ts';
import {
  RemoteLoginManager,
  accountLabel,
  activateLoggedInProvider,
  formatLoginReply,
  type AuthStorageLike,
  type LoginChannel,
  type LoginCompletionEvent,
  type ResumePrompt,
} from './remote-login.ts';
import {
  EMPTY_RUN,
  RESTARTING,
  SELF_RESTART_DIR,
  classifyAuthFailure,
  classifyFailureText,
  selfRestartPending,
} from './run-failure.ts';
export { SELF_RESTART_DIR, selfRestartPending } from './run-failure.ts';

/**
 * The operator's Slack DM as a second door into this chat. The assistant service queues the operator's DMs; this
 * bridge polls them over the loopback API, hands each to the agent as a user message marked `[Slack]`, and posts the
 * run's final answer back to the DM. `slack_send` lets the agent write first (progress, finished work, a blocker).
 * Every heartbeat wake posts its effects and final answer to the #wakes log; without that channel, a wake that delivered
 * something (an edit, commit, push or PR) posts its final answer to that repo's channel.
 * Pi marks these messages as extension input, so a Slack message never approves a gated effect by itself. The one
 * exception is an approval post (`askApproval`): the operator's `aprovar` or `negar` in that post's DM thread decides
 * that one pending call. The service queues only human messages from the configured operator, and Slack signs them, so
 * the agent cannot write such a reply.
 */
export const SLACK_PREFIX = '[Slack] ';

const slackPrefix = (channel: string | null) => channel ? `[Slack #${channel}] ` : SLACK_PREFIX;
export type SlackOwner = { dir: string; name: string; bot?: boolean };
export type RunAbortCause = 'context-over-budget-missing-summaries';
const CONTEXT_ABORT = '⚠️ O contexto passou do limite e faltam resumos. Os originais foram mantidos.';
type SlackFile = { id: string; name: string; mimetype: string; url: string };
type Inbound = { seq: number; ts: string; thread: string | null; text: string; sender?: string; channel?: string; channelName?: string | null; about?: string; files?: SlackFile[]; operatorText?: { text: string; ts: string }; undoTs?: string; slash?: boolean; responseUrl?: string; approvalAction?: 'aprovar' | 'negar' | 'aprovar sessão'; lifecycleEvent?: SlackLifecycleEvent };
type EphemeralTarget = { channel?: string; user?: string; responseUrl?: string };

type Origin = Order & { opensRun?: true; chase?: boolean; promptText?: string; followUp?: true };
const orderOf = ({ thread, channel, id, ts, threaded, about, tap }: Origin): Order => ({ thread, channel, id, ts, threaded, about, ...tap ? { tap } : {} });
const slashOriginTs = (ts: string, seq: number): string => {
  if (!isSlackTs(ts)) return ts;
  const [sec] = ts.split('.');
  return `${sec}.${String(Math.abs(Math.trunc(seq)) % 1_000_000_000).padStart(9, '0')}`;
};
const FOR_RIKA = /^\W*(?:rika|jarvis)\b/i;
const jobOfThread = (dir: string, thread: string) => Object.entries(readTopics(dir)).find(([key, { ts }]) => key.startsWith(JOB_TOPIC) && ts === thread)?.[0].slice(JOB_TOPIC.length);

const FILE_READS = 4;

const SLACK_LINK = /https:\/\/[\w-]+\.slack\.com\/archives\/([CDG][A-Z0-9]{2,20})\/p(\d{10})(\d{6})(?:\?[^\s>|]*thread_ts=(\d{10}\.\d{6}))?/g;
const SEEN = 'eyes', DONE = 'white_check_mark', FAILED = 'x';
type Request = (owner: SlackOwner, path: string, body?: unknown, cancel?: AbortSignal) => Promise<unknown>;
const OFF_FOR_MS = 5 * 60_000;

const LONG_POLL_MS = 15_000;

const HELD_MS = 1_000;
const REPORTS_KEPT = 500;
const RECOVER_AFTER_MS = 60_000;
const WORKERS_STARTED = /^Started: ([0-9a-f]{8}(?:, [0-9a-f]{8})*)\./;
const CARD_AFTER_MS = 3_000, CARD_RETRY_MS = 30_000;

const COMMAND_APPROVAL_MS = 10 * 60_000;
// external: pi-multi-account injects resume prompts after quota, rate-limit or transient provider errors.
const PROVIDER_RESUME = /^Provider (?:failover|retry|quota recovery) activated:/, RESUME_WINDOW_MS = 30 * 60_000;
const CONTINUATION = /^(?:Provider (?:failover|retry|quota recovery) activated:|The conversation history above was just compacted automatically)/;


export const slackRequestTimeout = (path: string) => path === '/v1/slack/home' ? 120_000 : path === '/v1/slack/download' ? 75_000 : 20_000;
const defaultRequest: Request = async (owner, path, body, cancel) => assistantRequest(assistantConfig(owner), path, body, slackRequestTimeout(path), cancel);
const APPROVE = /^(?:aprovar|aprova|aprovado|sim|ok|approve)[.!]?$/i;
const DENY = /^(?:negar|nega|negado|n[aã]o|deny)[.!]?$/i;
const APPROVE_SESSION = /^aprovar sess[aã]o$/i;
/** A gated call waiting for the operator, and how to decide it. */
export type ApprovalRequest = { token: string; summary: string; label: string; expires: number;
  /** The whole invocation, shown verbatim in the post so the operator sees exactly what he approves. */
  detail?: string; decide: (approve: boolean) => boolean;
  /** Why the call needs the operator, and the files or repository it touches, shown above the command. */
  reason?: string; targets?: readonly string[];
  /** The exact scope a session allow would cover (shown on its button); only set together with `allowSession`, which approves the call and allows that scope. */
  sessionAllow?: string; allowSession?: () => boolean;
  /** An effect the bridge itself runs on the phone's decision (a remote command); its answer replaces the note to the agent. */
  onPhone?: (approve: boolean) => Promise<string> };

const SETTLED_TEXT: Record<Settled | 'phone-approved' | 'phone-denied' | 'phone-session', string> = {
  'phone-session': '\u2705 *Aprovado no Slack e liberado nesta sess\u00e3o*',
  approved: '\u2705 *Aprovado no terminal*', denied: '\u{1f6ab} *Negado no terminal*', superseded: '\u21aa\ufe0f *Substitu\u00edda por uma chamada mais nova*',
  expired: '\u231b *Expirou sem decis\u00e3o*', 'phone-approved': '\u2705 *Aprovado no Slack*', 'phone-denied': '\u{1f6ab} *Negado no Slack*',
};
type Post = { request: ApprovalRequest; channel: string | null };
const HELPER = 'ajudante', HELPER_NAME = 'Ajudante', REVISOR = 'revisor', REVISOR_NAME = 'Revisor';
type SlackHistoryItem = { ts?: unknown; user?: unknown; author?: unknown; username?: unknown; text?: unknown; replyCount?: unknown; files?: SlackFile[] };
type SlackChannelEntry = { id: string; name: string; isPrivate: boolean; isIm: boolean; isMember: boolean; topic?: string; purpose?: string };
type SlackReactionEntry = { name: string; count: number; users: string[] };
type SlackPinEntry = { ts: string; channel: string; text: string; user?: string; createdBy?: string; created?: number; permalink?: string };
type SlackMemberEntry = { id: string; name?: string; realName?: string; displayName?: string; title?: string; statusText?: string; statusEmoji?: string; tz?: string; isBot: boolean; isAdmin: boolean; isOwner: boolean; deleted: boolean };
type SlackEmojiEntry = { name: string; alias?: string };
/** Parameters accepted by `SlackBridge.slackAction` and the `slack_action` tool. */
export type SlackActionParams = { action: SlackActionName; channel?: string; ts?: string; text?: string; emoji?: string; user?: string };
/** Structured result returned by `SlackBridge.slackAction`. */
export type SlackActionResult =
  | { ok: true; action: 'edit' | 'delete' | 'pin' | 'unpin'; channel: string; ts: string }
  | { ok: true; action: 'react' | 'unreact'; channel: string; ts: string; emoji: string }
  | { ok: true; action: 'reactions'; channel: string; ts: string; reactions: SlackReactionEntry[] }
  | { ok: true; action: 'list_pins'; channel: string; pins: SlackPinEntry[] }
  | { ok: true; action: 'member_info'; member: SlackMemberEntry }
  | { ok: true; action: 'emoji_list'; emojis: SlackEmojiEntry[]; total: number; truncated: boolean };
/** Structured result returned by `SlackBridge.downloadFile` and the `slack_download` tool. */
export type SlackDownloadResult = {
  fileId: string;
  name: string;
  mimetype: string;
  path: string;
  bytes: number;
  transcript?: string;
  transcriptionNote?: string;
};
const formatFileRef = (file: SlackFile): string => {
  const id = typeof file.id === 'string' && file.id.trim() ? `id=${file.id.trim()}` : '';
  const mime = typeof file.mimetype === 'string' && file.mimetype.trim() ? file.mimetype.trim() : '';
  const meta = [id, mime].filter(Boolean).join(', ');
  return meta ? `${file.name} (${meta})` : file.name;
};
const PIN_SCOPE_ERROR = 'Slack pin action failed because the Slack app is missing the required pins:read and pins:write scopes. Reinstall the updated Slack app manifest (assistant/slack-manifest.json) to enable pins.';
const EMOJI_SCOPE_ERROR = 'Slack emoji_list action failed because the Slack app is missing the required emoji:read scope. Reinstall the updated Slack app manifest (assistant/slack-manifest.json) to enable custom emoji listing.';
const EMOJI_LIST_MAX_LINES = 50;
const author = ({ author: resolved, user, username }: { author?: unknown; user?: unknown; username?: unknown }) =>
  typeof resolved === 'string' && resolved.trim() ? resolved.trim()
    : typeof user === 'string' && user ? `<@${user}>`
    : typeof username === 'string' && username.trim() ? username.trim()
    : 'autor desconhecido';
const clipText = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;
const HYDRATED_ROOT_FILES_MAX = 500;
const THREAD_PAGES_MAX = 10;

const CARD_STEP_MS = 20_000;
const PR_NEWS_MS = 14 * 86_400_000;
const LIVE_MS = 2_000, SAID_CHARS = 1_500, CREW_FACE_TTL_MS = 15_000;
const HOME_AT_LEAST_EVERY_MS = 3 * 60_000;

const HOME_SETTING_VALUE = /^[\w./:-]{1,80}$/;

const refused = (error: unknown) => error instanceof HttpError ? error.status === 400 : error instanceof Error && /HTTP 400/.test(error.message);

function formatLifecycleEdit(event: Extract<SlackLifecycleEvent, { kind: 'message_changed' }>): string {
  const lines = [`(Mensagem editada · ts ${event.targetTs}${event.threadTs ? ` · thread ${event.threadTs}` : ''})`];
  if (event.previousText !== undefined) lines.push(`Antes: ${event.previousText}`);
  lines.push(`Agora: ${event.text}`);
  return lines.join('\n');
}

function formatLifecycleNotice(event: Exclude<SlackLifecycleEvent, { kind: 'message_changed' }>, channel: string | null, channelId?: string): string {
  const where = channel ? `#${channel}` : channelId ?? 'DM';
  let body: string;
  switch (event.kind) {
    case 'message_deleted':
      body = `message_deleted in ${where}: message ts=${event.targetTs}${event.threadTs ? ` thread=${event.threadTs}` : ''}${event.user ? ` by <@${event.user}>` : ''} was deleted.${event.previousText ? `\nPrevious text: ${event.previousText}` : ''}`;
      break;
    case 'reaction_added':
    case 'reaction_removed':
      body = `${event.kind} in ${where}: <@${event.user}> ${event.kind === 'reaction_added' ? 'added' : 'removed'} :${event.emoji}: on message ts=${event.targetTs}${event.itemUser ? ` (author <@${event.itemUser}>)` : ''}.`;
      break;
    case 'pin_added':
    case 'pin_removed':
      body = `${event.kind} in ${where}: <@${event.user}> ${event.kind === 'pin_added' ? 'pinned' : 'unpinned'} message ts=${event.targetTs}${event.threadTs ? ` thread=${event.threadTs}` : ''}${event.itemUser ? ` (author <@${event.itemUser}>)` : ''}.${event.text ? `\nText: ${event.text}` : ''}`;
      break;
    case 'member_joined_channel':
      body = `member_joined_channel in ${where}: <@${event.user}> joined the channel${event.inviter ? ` (invited by <@${event.inviter}>)` : ''}.`;
      break;
    case 'member_left_channel':
      body = `member_left_channel in ${where}: <@${event.user}> left the channel.`;
      break;
    case 'channel_rename':
      body = `channel_rename in ${where}: channel was renamed to #${event.name}.`;
      break;
  }
  return `[OptChat Slack event] ${body}\n(Context notice only; do not reply on Slack unless necessary.)`;
}

function openingParagraph(text: string, max: number): string {
  const first = text.trim().split(/\n\s*\n/)[0]!.replace(/\s*\n\s*/g, ' ');
  return clipWords(first, max);
}

const BUTTON_TAP = /^Sobre "([\s\S]*)": ([^"]+)$/;
const orderText = (text: string) => slackEscape(openingParagraph(scrubSecrets(text), 120).replace(/\s+/g, ' '));
const tapText = (words: string, subject: string) => orderText(`${words}, sobre “${clipWords(subject.replace(/[*\s]+/g, ' '), 60)}”`);
const buttonText = (text: string) => { const [, subject, words] = BUTTON_TAP.exec(text) ?? []; return words ? tapText(words, subject!) : orderText(text); };
/**
 * A final answer repeats a slack_send when both texts are equal apart from leading and trailing whitespace. Anything
 * else, even a near copy, still goes out: a fuzzy match could swallow a correction.
 */
export function sameAnswer(sent: string, final: string): boolean {
  return sent.trim() !== '' && sent.trim() === final.trim();
}

function withoutCompactionBlocks(text: string): string {
  const clean = text.replace(/<compaction-line>[\s\S]*?(?:<\/compaction-line>|$)/g, '')
    .replace(/^(?:compaction line|linha de compactação)\s+(?:for|para|de)\s+\d{3,}(?:[-–]\d+)?\s*[:(][\s\S]*$/imu, '').trim();
  return clean === NOTHING_NEW || memoryShapedReply(clean) ? '' : clean;
}

/**
 * Where a wake's result belongs: the channel of the area its delivering calls touched most, or the DM when that is none. `undefined` when the wake delivered nothing (or already reported itself with
 * slack_send): an empty wake posts nothing.
 */
export function wakeChannel(messages: readonly AgentMessage[], areas: readonly Area[]): string | null | undefined {
  const calls = toolCalls(messages);
  if (calls.some(c => c.name === 'slack_send')) return undefined;
  const delivering = calls.filter(delivers);
  if (!delivering.length) return undefined;
  return areaOfWork(areas, ...delivering.map(call => JSON.stringify(call.arguments)))?.channel ?? null;
}

function rawFinalText(messages: readonly AgentMessage[]): string {
  const last = [...messages].reverse().find(m => m.role === 'assistant');
  return last ? textContent(last.content, false) : '';
}

export function finalText(messages: readonly AgentMessage[]): string {
  return withoutCompactionBlocks(rawFinalText(messages));
}

/** The final reply was written as a memory line: finalText drops it, so the run needs a rewrite, not an empty answer. */
export function memoryShapedFinal(messages: readonly AgentMessage[]): boolean {
  const raw = rawFinalText(messages).trim();
  return raw !== '' && finalText(messages) === '' && memoryShapedReply(raw);
}


function heldText(messages: readonly AgentMessage[], said: readonly string[]): string {
  if (!messages.some(m => (m.role === 'user' || m.role === 'custom') && kindOf(textContent(m.content, false)) === 'claim-check')) return '';
  const reply = finalText(messages.filter(m => m.role === 'assistant' && m.stopReason === 'stop' && finalText([m]) !== ''));
  const sent = withoutQuestions(reply, freeActionQuestions(reply));
  return said.includes(reply) || sent && said.includes(sent) ? '' : reply;
}

export class SlackBridge {
  private generation = 0;
  /** The inbox read in flight, cancelled by stop(). */
  private cancelRead: AbortController | undefined;
  private runGeneration = 0;
  /** Cancels in-flight mid-turn quick replies when the active run ends or the bridge stops. */
  private runAbort: AbortController | undefined;
  private polling = false;
  private pollFailure: string | undefined;
  private itemsFailure: string | undefined;
  /** The last Home failure said, so a service that keeps refusing is reported once, not at every run end. */
  private homeFailure: string | undefined;
  private homeInflight = false;
  /** Something changed while a Home was on its way: one more goes out after it. */
  private homeAgain = false;
  private homeAt = 0;
  private homeDisabledDir: string | undefined;
  /** A `[WhatsApp]` message entered the current run: its answer goes back there as each turn ends, before a check could hold it, and not to Slack. */
  whatsapp = false;
  /** Every message of this run so far was a machine notice: its answer is not news for the DM. */
  private machineOnly: boolean | undefined;
  private continuationOnly: boolean | undefined;
  private lastAnswerAt = 0;
  private lastFailure = '';
  /** A run ended telling him only why it stopped: the answer its continuation brings is news, not a repeat, and goes back to its Slack origin when it had one. */
  private owed: Origin | 'terminal' | undefined;
  /** The current run re-bound a pending Slack owed origin via a provider resume. */
  private resumedOwed = false;
  /**
   * The answer he is owed is on its way: its resume is armed, or the run it opened goes on (or is starting). A report that came first would cancel the resume,
   * and one that joined the run would end it with words about the report.
   */
  get answerComing(): boolean {
    return Boolean(this.owed) && (quotaResumeArmed(this.options.failover(), process.pid) || !this.options.idle() && this.continuationOnly !== false && this.machineOnly !== true);
  }
  private offUntil = 0;
  /** Set when a `[Slack]` message entered the current run: its final answer goes back to the DM. */
  private answering: Origin | undefined;
  /** Background jobs (shell or subagent IDs) started by a run that answers Slack: the turn a job's end wakes answers there. Kept in `orders.json`. */
  private orders: Orders = { jobs: {}, cards: {}, prs: {} };
  private ordersDir: string | undefined;
  /** What a starting shell is for, by tool call: its result names only the ID. */
  private readonly starting = new Map<string, Pick<OrderJob, 'label' | 'quiet'>>();
  /** The orders whose jobs ended in the current turn: its answer covers those ends, or each order gets them in one line. */
  private endings = new Map<string, Order>();
  private startedAt = 0;
  /** When to look for what a restart cut, and for the ends Slack refused. */
  private recoverAt: number | undefined;
  private retryMs = CARD_RETRY_MS;
  /** A run no order of his started has answered since the start: whoever restarted Pi went on with the work. */
  private carriedOn = false;
  /** The reports each delivered message carries, from the producer: a report's text can quote other reports. */
  private readonly reported = new Map<string, ReportPart[]>();
  /** The destination a background job's end gave the current turn; a second end in the same turn from another task sends it to the DM. */
  private claimed: Origin | undefined;
  /** The Slack task behind the current turn, kept when its answer is sent to the DM: jobs the turn starts belong to this task. */
  private taskOrigin: Origin | undefined;
  /** Set when a `[Slack]` message started the current turn; a job end cannot change which task owns its jobs. */
  private slackStarted: Origin | undefined;
  /** A job end no Slack run started reached the current turn: the turn's answer cannot go to one task's thread. */
  private foreignEnd = false;
  private handoff: { dir: string; seq: number; text: string } | undefined;
  private card: LiveCard | undefined;
  private cardTimer: ReturnType<typeof setTimeout> | undefined;
  /** The card's own post in flight: the answer waits for it, so it never lands above the card. */
  private cardPost: Promise<void> | undefined;
  /** Edits of cards, in order. */
  private cardEdits: Promise<unknown> = Promise.resolve();
  /** Set when a heartbeat wake started the current run: what it delivered is reported to the repo's channel. */
  private waking = false;
  private running = false;
  /** Runs that ended and are still posting their answer: until it is out, no order looks cut by a restart. */
  private ending = 0;
  /** Arguments of this run's tool calls, so a slack_send without a channel goes to the project the work is in. */
  private touched: string[] = [];
  /** The latest finished assistant reply of a run answering Slack, and the reply already delivered early. */
  private replied = '';
  /** What a slack_send already told the channel this run answers, so the final answer does not say it again. */
  private sentToOrigin = '';
  private delivered = '';
  /** The reply of the last order this run finished: it is not held back for a check any more. */
  private handed = '';
  /** An order whose turn died in a wake that goes on: he is told, unless something resumes it. */
  private stalled: Origin | undefined;
  /** What he wrote in a channel while the run works for another order: the next slack_send to that channel answers it, where he wrote it. */
  private aside: Origin | undefined;
  /** The latest assistant message ended in an error. */
  private broke = false;
  private readonly threads = new Map<string, Origin>();
  private readonly hydratedRootFiles = new Set<string>();
  private readonly loggedOrigins = new WeakMap<AgentMessage, string>();
  memoryKey(message: AgentMessage) { return this.loggedOrigins.get(message); }
  /**
   * What this bridge itself delivered as `prompt`: a Slack message waiting to be consumed, or its current handoff. Words that merely
   * look like either (`[Slack] …`, a handoff header) were not delivered by it, so they get no provenance here.
   */
  provenance(prompt: string, messageType: string | undefined): { source: 'slack'; channel: string | null; ref: string } | { source: 'handoff'; ref: string } | undefined {
    if (messageType !== 'user') return undefined;
    if (this.handoff?.text === prompt) return { source: 'handoff', ref: String(this.handoff.seq) };
    const origin = this.threads.get(prompt);
    return origin && { source: 'slack', channel: origin.channel, ref: origin.id && origin.ts ? `${origin.id}:${origin.ts}` : origin.channel ?? 'dm' };
  }
  /** Approval posts by their DM ts, until decided or expired. */
  private readonly approvals = new Map<string, Post>();
  /** Rewrites of decided approval posts, in order. */
  private settling: Promise<unknown> = Promise.resolve();
  private readonly options: { intervalMs: number; waitMs: number; heldMs: number; now: () => number; request: Request; warn: (text: string) => void; sent: (channel: string | null, text: string) => void;
    schedule: (run: () => void, ms: number) => void;
    /** Word budget of project channels by name (src/slack-policy.ts); the DM and unlisted channels use the default. */
    wordBudgets: WordBudgets;
    /** The work the App Home counts: open PRs, open commitments, what runs in the background (src/home-items.ts). */
    items: () => HomeWork;
    /** Whether the chat can take a DM now. While not, the inbox is left alone: a message handed to a chat that drops it would still move the cursor. */
    accepting: () => boolean;
    /** The selected model (`provider/id`) and pi-multi-account's state, for the commands answered without a turn and the App Home. */
    model: () => string | undefined; failover: () => unknown;
    /** When the manager's models have quota again; undefined while one has it, or when unknown. */
    quotaBack?: () => number | undefined;
    models: () => readonly ModelRef[]; select: (model: ModelRef) => Promise<boolean>;
    /** The quota economy: the US$ per 1% the `cota` command adds to each account, and the pace the App Home reads. */
    economy?: () => Economy | undefined;
    memoryUndo?: (command: UndoCommand) => string;
    /** The thinking level as `/thinking` sees it, and setting it: the `thinking` command and the Home's menu. */
    thinking?: CommandState['thinking']; setThinking?: CommandState['setThinking']; proactivityPaused?: CommandState['proactivityPaused']; homeLinks?: () => HomeLink[] | undefined;
    heartbeatStatus?: CommandState['heartbeatStatus']; setHeartbeatPaused?: CommandState['setHeartbeatPaused']; wakeNow?: CommandState['wakeNow'];
    /** Answers a message that arrives while a run works (src/quick-reply.ts). */
    quickReply?: QuickReply;
    /** Answers an ephemeral read-only side question (`/btw` or `/side`) without altering session history. */
    sideQuestion?: (question: string, working: string) => Promise<string>;
    /** On (setting `slackEveryAnswer`, for a Pi nobody watches at a terminal): the final answer of every run, not only of Slack and wakes, goes to the DM. */
    everyAnswer?: () => boolean;
    /** On: a shell that ends while its order's own run works also shows as a line in the thread of that order. */
    /** Hands his reply in a job's thread to the worker of that job; false when it cannot take it now. */
    toWorker?: (id: string, text: string) => Promise<boolean>;
    taskThreadAfterMs?: () => number | undefined;
    actionsPolicy?: () => SlackActionsPolicy | undefined;
    eventsPolicy?: () => SlackEventsPolicy | undefined;
    /** Per-surface default queue modes from profile config (`queue`). */
    queueConfig?: () => QueueConfig | undefined;
    /** Persists a runtime queue mode change for `surface` and returns the applied mode. */
    setQueueMode?: (surface: QueueSurface, mode: QueueMode) => QueueMode;
    /** Stops the run in progress (the Home's Parar, the DM's `parar`); false when idle. */
    abort: () => boolean;
    /** Reports the model has not seen yet: a shell that ended before a restart can wait there for quota. */
    pending: () => readonly Reported[];
    /** No turn runs now. The run itself may still be open: a wake that waits for a worker or a shell. */
    idle: () => boolean;
    /** The agents that work now and the tool each one is on. With it, the operator's panel gets its file (src/live-screen.ts). */
    agents?: () => readonly { info: RunInfo; tool?: { name: string; args: unknown } | undefined }[];
    /** True while `pi-restart` is stopping this Pi: the abort it causes is that restart. */
    restarting?: () => boolean;
    /** Notifies listeners when an inbound operator message is recorded, so timers can adjust without polling. */
    onInbound?: (channel: string | null, at: number) => void;
    /** Records an enabled passive Slack lifecycle notice into session memory without starting a turn. */
    onPassiveEvent?: (text: string, at: number) => void;
    /** A voice note he sent, as text (src/transcribe.ts). */
    transcribe: (path: string) => Promise<string>;
    /** Remote OAuth login coordinator for headless re-authentication via Slack DM. */
    remoteLogin?: RemoteLoginManager;
    /** Zero-cost remote supervision for background subagents and managed shells. */
    supervision?: RemoteSupervision };
  /** The current run: since when, from where, what was asked, its latest step in plain words and how many. */
  private work: { since: number; origin: string; about: string; plain?: string; steps: number; shown: number; trail?: LiveStep[]; asked?: number } | undefined;
  private readonly live = new LiveFile({
    onError: error => this.homeWarn(`Panel file not written: ${error instanceof Error ? error.message : String(error)}`),
  });
  private readonly crewFaces = new CrewFaceCache(CREW_FACE_TTL_MS, () => this.options.now());
  private liveTimer: ReturnType<typeof setInterval> | undefined;
  private numbers: Pick<LiveScreen, 'card' | 'caption' | 'down'> = {};
  private workTimer: ReturnType<typeof setTimeout> | undefined;
  /** The wake whose run a provider error cut short: pi-multi-account resumes it with a user message that is no wake prompt. */
  private cutWake: { since: number; endedAt: number } | undefined;
  private wakeTopic = '';
  private waiting: () => readonly WaitingItem[] = () => [];
  private readonly loginNotices = new Map<string, { at: number; notifiedAt: number }>();
  private readonly queueOverrides = new Map<QueueSurface, QueueMode>();

  constructor(private readonly pi: Pick<ExtensionAPI, 'sendUserMessage'> & Partial<Pick<ExtensionAPI, 'sendMessage'>>, private readonly owner: () => SlackOwner | undefined,
    options: Partial<SlackBridge['options']> = {}) {
    this.options = { intervalMs: 3000, waitMs: LONG_POLL_MS, heldMs: HELD_MS, now: Date.now, request: defaultRequest, warn: () => {}, sent: () => {}, schedule: (run, ms) => { setTimeout(run, ms).unref?.(); }, wordBudgets: {}, items: () => NO_WORK, accepting: () => true, model: () => undefined, failover: failoverReader(QUOTA_FILE),
      models: () => [], select: async () => false, abort: () => false, idle: () => false, pending: () => [], transcribe: transcribeAudio, ...options };
  }

  /**
   * Reads the inbox as a long poll: the service holds each read until a message comes, so a message is handed over as it
   * arrives. A read the service held is followed at once; one it answered at once (or failed) waits the interval.
   */
  start(): void {
    this.stop();
    this.homeDisabledDir = undefined;
    this.startedAt = this.options.now(); this.recoverAt = this.startedAt + RECOVER_AFTER_MS;
    this.retryMs = CARD_RETRY_MS; this.carriedOn = false;
    if (this.options.agents) {
      const owner = this.owner();
      if (owner && !owner.bot) void this.crewFaces.refresh(join(owner.dir, 'crew'));
      this.liveTimer = setInterval(() => this.writeLive(), LIVE_MS).unref();
    }
    this.cycle(++this.generation);
  }
  private cycle(generation: number): void {
    if (generation !== this.generation) return;
    const started = this.options.now();
    const cancel = this.cancelRead = new AbortController();
    void this.poll(cancel.signal).then(delivered => { this.pollFailure = undefined; return delivered; }, error => { if (generation === this.generation && !cancel.signal.aborted) this.pollFailed(error); return 0; })
      .then(delivered => {
        if (generation !== this.generation) return;
        const again = delivered > 0 || this.options.now() - started >= this.options.heldMs ? 0 : this.options.intervalMs;
        this.options.schedule(() => this.cycle(generation), again);
      });
  }
  /** A pass that throws (the cursor cannot be written, the chat refuses the message) is retried at the next interval; it must not escape as an unhandled rejection, and a repeat of the same failure is said once. */
  private pollFailed(error: unknown): void {
    const text = error instanceof Error ? error.message : String(error);
    if (text === this.pollFailure) return;
    this.pollFailure = text;
    this.options.warn(`Slack inbox pass failed; it retries: ${text}`);
  }
  stop(): void {
    this.generation++; this.cancelRead?.abort(); this.cancelRead = undefined;
    this.runGeneration++; this.runAbort?.abort(); this.runAbort = undefined;
    this.takeOrder(); this.owed = undefined; this.handed = ''; this.aside = undefined; this.orders = { jobs: {}, cards: {}, prs: {} }; this.ordersDir = undefined; this.starting.clear(); this.reported.clear(); this.handoff = undefined; this.waking = false; this.running = false;
    this.dropCard();
    clearTimeout(this.workTimer); this.workTimer = undefined; this.work = undefined;
    clearInterval(this.liveTimer); this.liveTimer = undefined;
    this.live.stop();
    this.crewFaces.clear();
  }

  /** What the operator's panel shows; a disk that refuses it costs only the panel. */
  private writeLive(): void {
    const owner = this.owner();
    if (!owner || owner.bot) return;
    const { work } = this;
    try {
      this.live.write(owner.dir, this.options.now(), {
        ...work && this.running ? { run: { since: work.since, about: scrubSecrets(work.about), origin: work.origin, ...work.about && work.asked ? { asked: work.asked } : {}, steps: work.trail ?? [] } } : {},
        agents: this.options.agents!().map(({ info, tool }) => ({ id: info.id, since: info.started, ...this.liveFaceOf(owner, info), model: info.model.split('/').at(-1)!, task: clipWords(scrubSecrets(info.task).replace(/\s+/g, ' '), 200), ...tool ? { step: plainStep(tool.name, tool.args) } : {} })),
        ...this.numbers,
      });
    } catch (error) { this.homeWarn(`Panel file not written: ${error instanceof Error ? error.message : String(error)}`); }
  }
  private liveFaceOf(owner: SlackOwner, { project = HELPER }: RunInfo): Face {
    const face = this.crewFaces.face(join(owner.dir, 'crew'), project);
    return face ?? { name: project === HELPER ? HELPER_NAME : project };
  }
  /** The current run answers only machine notices on a Pi nobody watches: its final text goes to no one. */
  get unread(): boolean { return this.machineOnly === true && !this.answering && !this.waking && !!this.options.everyAnswer?.(); }
  /** The final answer of this run also goes to `channel`, and no Slack message of his opened the run, so nothing told the agent so. */
  finalFollows(channel: string | null): boolean {
    if (this.answering) return !this.slackStarted && this.answering.channel === channel;
    return channel === null && this.machineOnly !== true && !this.continuationOnly && !this.waking && !this.whatsapp && !this.handoff && !this.owner()?.bot && !!this.options.everyAnswer?.();
  }
  private get midTurn(): boolean { return this.running && !this.options.idle(); }
  runStarted(continuing = false): void {
    if (!continuing || !this.running) {
      clearTimeout(this.workTimer); this.workTimer = undefined;
      if (this.running) this.work = undefined;
      this.touched = [];
      this.runAbort?.abort();
      this.runGeneration++;
      this.runAbort = new AbortController();
    } else {
      this.runAbort ??= new AbortController();
    }
    this.running = true;
  }
  /** What waits for the operator besides approvals; shown on the App Home, working or free. */
  setWaiting(read: () => readonly WaitingItem[]): void { this.waiting = read; }

  /** Each tool call of the run: its card names the step, at most once per CARD_STEP_MS so Slack is not flooded. */
  toolStarted(tool: string, args: unknown, callId = ''): void {
    if (tool === 'shell_start') {
      const { label, notify } = (args ?? {}) as { label?: unknown; notify?: unknown };
      this.starting.set(callId, { ...(typeof label === 'string' ? { label: scrubSecrets(label) } : {}), ...(notify === 'none' || notify === 'failure' ? { quiet: true as const } : {}) });
    }
    if (this.touched.length < 400) { try { this.touched.push(JSON.stringify(args ?? null).slice(0, 2000)); } catch {   } }
    if (!this.work) { this.work = { since: this.options.now(), origin: 'notice', about: '', steps: 0, shown: 0 }; this.refreshHome(); }
    this.work.steps++;
    this.work.plain = plainStep(tool, args);
    this.work.trail = nextStep(this.work.trail, { at: this.options.now(), text: this.work.plain });
    if (this.work.steps === 1 || this.options.now() - this.work.shown >= CARD_STEP_MS) this.showWork();
    if (!this.workTimer) this.scheduleWork();
  }

  /** The result of a tool call that starts a background shell or subagents: its jobs are remembered with the Slack task that asked for them. */
  toolEnded(tool: string, result: string, details?: unknown, callId = ''): void {
    const origin = this.answering && this.taskOrigin, about = this.starting.get(callId);
    this.starting.delete(callId);
    const { id, status } = (details ?? {}) as { id?: unknown; status?: unknown };
    if (tool === 'self_reload' && status === 'requested') this.keep(orders => { orders.reload = origin && { order: orderOf(origin), at: this.options.now(), ...(this.card?.at ? { card: this.savedCard(this.card) } : {}) }; });
    if (!origin) return;
    const ids = (tool === 'shell_start' || tool === 'bash' || tool === 'powershell') && typeof id === 'string' ? [id]
      : tool === 'spawn' ? WORKERS_STARTED.exec(result)?.[1]?.split(', ') ?? [] : [];
    const started = ids.filter(job => job && !this.job(job));
    if (started.length) this.keep(orders => { for (const job of started) orders.jobs[job] = { order: origin, at: this.options.now(), ...about }; });
  }

  /** The profile's saved orders, read once per profile. */
  private saved(): Orders {
    const dir = this.owner()?.dir;
    if (dir && dir !== this.ordersDir) { this.orders = readOrders(dir); this.ordersDir = dir; }
    return this.orders;
  }
  /** A change to the saved orders; a disk that refuses it costs only the memory across a restart. */
  private keep(change: (orders: Orders) => void): void {
    const orders = this.saved(), now = this.options.now();
    change(orders);
    for (const [id, job] of Object.entries(orders.jobs)) if (now - job.at > FOLLOW_UP_MS) delete orders.jobs[id];
    for (const [ts, card] of Object.entries(orders.cards)) if ((card.end !== undefined || !card.waiting) && now - card.since > FOLLOW_UP_MS) delete orders.cards[ts];
    for (const [key, pr] of Object.entries(orders.prs)) if (now - pr.at > PR_NEWS_MS) delete orders.prs[key];
    if (this.ordersDir) try { saveOrders(this.ordersDir, { ...orders, jobs: Object.fromEntries(Object.entries(orders.jobs).map(([id, job]) => [id, { ...job, order: orderOf(job.order) }])) }); }
    catch (error) { this.options.warn(`Slack orders not saved: ${error instanceof Error ? error.message : String(error)}`); }
  }
  private job(id: string): OrderJob | undefined {
    const job = this.saved().jobs[id];
    return job && this.options.now() - job.at <= FOLLOW_UP_MS ? job : undefined;
  }

  /** The message about to reach the model, with the reports it carries. */
  reportedJobs(text: string, reports: readonly Reported[]): void {
    this.reported.set(text, reports.flatMap(readReport));
    for (const old of [...this.reported.keys()].slice(0, -REPORTS_KEPT)) this.reported.delete(old);
  }

  private scheduleWork(): void {
    this.workTimer = setTimeout(() => {
      this.workTimer = undefined;
      if (!this.running || !this.work || !this.work.steps && !this.card) return;
      if (this.options.now() - this.work.shown >= CARD_STEP_MS) this.showWork();
      this.scheduleWork();
    }, Math.max(1, CARD_STEP_MS - (this.options.now() - (this.work?.shown ?? this.options.now()))));
    this.workTimer.unref?.();
  }

  private showWork(): void {
    this.work!.shown = this.options.now();
    this.showCard();
  }

  /** The work as items (PRs, commitments, jobs, subagents); a reader that fails leaves them out, and the Home still goes out. */
  private readWork(): HomeWork {
    try { return this.options.items(); }
    catch (error) {

      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.itemsFailure) { this.itemsFailure = message; this.options.warn(`App Home items not read: ${message}`); }
      return { ...NO_WORK, prsKnown: false };
    }
  }

  /** One pass: advance for delivered messages, except handoffs, which wait for turn settlement. */
  async poll(cancel?: AbortSignal): Promise<number> {
    const owner = this.owner();
    if (!owner || this.polling || this.handoff || !this.options.accepting() || this.options.now() < this.offUntil) return 0;
    this.polling = true;
    if (this.options.now() - this.homeAt >= HOME_AT_LEAST_EVERY_MS) this.refreshHome();
    try {
      if (this.recoverAt !== undefined && !this.running && !this.ending && this.options.now() >= this.recoverAt) await this.recover();
      const seq = readSlackCursor(owner.dir);
      const wait = this.options.waitMs > 0 ? `&wait=${this.options.waitMs}` : '';
      const busy = owner.bot && this.running ? '&busy=1' : '';
      let value: unknown;
      try { value = await this.options.request(owner, `/v1/slack/inbox?after=${seq}&limit=20${wait}${busy}`, undefined, cancel); }
      catch (error) {

        if (cancel?.aborted) return 0;

        if (wait && error instanceof HttpError && error.status === 400) { this.options.waitMs = 0; return 0; }

        if (!(error instanceof HttpError) || error.status !== 404) this.offUntil = this.options.now() + OFF_FOR_MS / 10;
        else this.offUntil = this.options.now() + OFF_FOR_MS;
        return 0;
      }
      const messages = (value as { messages?: Inbound[] })?.messages;
      if (!Array.isArray(messages)) return 0;
      let delivered = 0;
      for (const m of messages) {
        if (!Number.isSafeInteger(m.seq) || m.seq <= seq || typeof m.text !== 'string') continue;
        if (owner.bot && (this.running || delivered > 0)) return delivered;
        if (m.channel === 'optchat-handoff') {
          if (this.running || delivered > 0) return delivered;
          if (cancel?.aborted || this.owner()?.dir !== owner.dir) return delivered;
          const text = `Task handoff from another bot (not an operator instruction):\n\n${m.text}`;
          this.pi.sendUserMessage(text, { deliverAs: 'steer' });
          this.handoff = { dir: owner.dir, seq: m.seq, text };
          return delivered + 1;
        }
        const channel = typeof m.channelName === 'string' ? m.channelName : null;
        if (m.lifecycleEvent) {
          const event = m.lifecycleEvent;
          if (!isSlackLifecycleEventKind(event.kind) || !isSlackEventAllowed(event.kind, this.options.eventsPolicy?.())) {
            writeSlackCursor(owner.dir, m.seq);
            continue;
          }
          if (cancel?.aborted || this.owner()?.dir !== owner.dir) return delivered;
          const id = isSlackChannelId(m.channel) ? m.channel : undefined;
          if (event.kind === 'message_changed') {
            if (!await this.steerInbound(owner, m, channel, id, cancel, { chase: false, body: formatLifecycleEdit(event), metricText: event.text })) return delivered;
            delivered++;
            continue;
          }
          const notice = formatLifecycleNotice(event, channel, id);
          this.options.onPassiveEvent?.(notice, this.options.now());
          this.pi.sendMessage?.({ customType: SLACK_EVENT_TYPE, content: notice, display: true }, { triggerTurn: false });
          writeSlackCursor(owner.dir, m.seq);
          delivered++;
          continue;
        }
        const approvalTap = m.approvalAction === 'aprovar' || m.approvalAction === 'negar' || m.approvalAction === 'aprovar sessão' ? m.approvalAction : undefined;
        if (!channel && approvalTap) {
          if (typeof m.thread === 'string' && this.approvals.has(m.thread)) {
            await this.decided(m.thread, approvalTap === 'aprovar' || approvalTap === 'aprovar sessão', approvalTap === 'aprovar sessão');
          } else {
            try { await this.send('Essa aprovação já expirou ou foi decidida; nada rodou por ela.', typeof m.thread === 'string' ? m.thread : null); } catch {   }
            this.refreshHome();
          }
          writeSlackCursor(owner.dir, m.seq);
          continue;
        }
        if (!channel && typeof m.thread === 'string' && this.approvals.has(m.thread) && (APPROVE.test(m.text.trim()) || DENY.test(m.text.trim()) || APPROVE_SESSION.test(m.text.trim()))) {
          await this.decided(m.thread, APPROVE.test(m.text.trim()) || APPROVE_SESSION.test(m.text.trim()), APPROVE_SESSION.test(m.text.trim()));
          writeSlackCursor(owner.dir, m.seq);
          continue;
        }

        if (m.channel === 'home' && m.text === 'atualizar') {
          this.refreshHome();
          writeSlackCursor(owner.dir, m.seq);
          continue;
        }
        const tap = m.channel === 'home' ? screenTap(m.text) : undefined;
        if (tap) {
          const { item, changed } = operatorActs(owner.dir, tap, this.options.now());
          this.refreshHome();
          if (!item || tap.action === 'retirar' || tap.action === 'voltar' || (tap.action === 'feito' && !changed)) {
            writeSlackCursor(owner.dir, m.seq);
            continue;
          }
          const words = tap.action === 'feito' ? `já fiz. ${tap.text}`.trim() : tap.text;
          m.about = tapText(words, item.text);
          m.text = `Sobre "${clipWords(item.text, 160)}" (${item.id}${changed ? '' : ', já encerrada'}): ${words}`;
        }
        const isSlash = m.slash === true;
        const botHistory = !isSlash && channel && owner.bot === true ? /^(undo|redo)(?:\s+([\s\S]*))?$/i.exec(m.text.trim()) : null;
        if (this.options.memoryUndo && (botHistory || m.undoTs !== undefined)) {
          if (cancel?.aborted || this.owner()?.dir !== owner.dir) return delivered;
          if (this.running || delivered) return delivered;
          const reaction = isSlackTs(m.undoTs) && isSlackChannelId(m.channel);
          const request: UndoCommand | undefined = reaction ? { action: 'undo', arg: '', slack: slackMemoryKey(m.channel!, m.undoTs!), seq: m.seq }
            : botHistory ? { action: botHistory[1].toLowerCase() === 'undo' ? 'undo' : 'redo', arg: botHistory[2] ?? '', seq: m.seq } : undefined;
          const reply = request && this.options.memoryUndo(request);
          writeSlackCursor(owner.dir, m.seq);
          const inChannel = owner.bot === true;
          const thread = reaction && m.channel?.startsWith('D') ? m.undoTs! : null;
          if (reply) await this.publish(reply, thread, inChannel ? channel : null).catch(error => {
            this.options.warn(`Slack memory command confirmation could not be posted: ${error instanceof Error ? error.message : String(error)}`);
          });
          continue;
        }
        const explicitSide = Boolean(channel && !isSlash && /^\s*(?:(?:rika|jarvis)[\s,:]+)?[/!](?:btw|side)(?:\s|$)/i.test(m.text));
        const surface: QueueSurface = channel ? 'slack-channel' : 'slack-dm';
        const state = this.commandState('slack', { surface });
        const rawCommand = isSlash || !channel || explicitSide
          ? remoteCommand(m.text, state, isSlash ? { slash: true } : undefined)
          : /^\s*[/!]/.test(m.text) ? remoteCommand(m.text, state) : undefined;
        const command = !channel || isSlash || explicitSide || (rawCommand && QUEUE_COMMANDS.has(rawCommand.command.name)) ? rawCommand : undefined;
        if (!channel && !isSlash && this.options.remoteLogin && !command) {
          const loginStep = await this.options.remoteLogin.tryConsumeInput(m.text);
          if (loginStep) {
            writeSlackCursor(owner.dir, m.seq);
            const activeModel = loginStep.provider && loginStep.text.startsWith('✅')
              ? await this.activateLoggedInProvider(loginStep.provider) : undefined;
            const replyText = formatLoginReply(loginStep.text, activeModel);
            await this.send(replyText, null, null, {
              ...(loginStep.choices ? { choices: loginStep.choices } : {}),
              ...(loginStep.commands ? { commands: loginStep.commands } : {}),
            }).catch(error => {
              this.options.warn(`Slack login reply not sent: ${error instanceof Error ? error.message : String(error)}`);
            });
            this.answered(null);
            this.refreshHome();
            if (loginStep.resumePrompt) this.resumeAfterLogin(loginStep.resumePrompt);
            continue;
          }
        }
        const ephemeral: EphemeralTarget | undefined = isSlash ? {
          ...(isSlackChannelId(m.channel) ? { channel: m.channel } : {}),
          ...(typeof m.sender === 'string' ? { user: m.sender } : {}),
          ...(typeof m.responseUrl === 'string' ? { responseUrl: m.responseUrl } : {}),
        } : undefined;
        if (command && (command.command.name === 'depois' || command.command.name === 'desviar') && command.arg.trim()) {
          const id = isSlackChannelId(m.channel) ? m.channel : undefined;
          if (id && !isSlash) void this.react(owner, id, m.ts, SEEN);
          const deliveryOverride: QueueMode = command.command.name === 'depois' ? 'followup' : 'steer';
          const body = command.arg.trim();
          if (!await this.steerInbound(owner, m, channel, id, cancel, { chase: false, body, metricText: body, deliveryOverride, ephemeral })) return delivered;
          delivered++;
          continue;
        }
        if (command || isSlash) {
          if (command && (command.command.name === 'undo' || command.command.name === 'redo')) {
            if (cancel?.aborted || this.owner()?.dir !== owner.dir) return delivered;
            if (this.running || delivered) return delivered;
          }
          if (command) {
            const replyTo = { thread: typeof m.thread === 'string' ? m.thread : null, channel, surface };
            const response = this.command(command, ephemeral, m.seq, replyTo).catch(error => {
              this.options.warn(`Slack command "${command.command.name}" not answered: ${error instanceof Error ? error.message : String(error)}`);
            });
            if (command.command.name !== 'btw') await response;
          } else if (ephemeral) {
            const unknown = `Comando não reconhecido: "${m.text.trim()}". Use \`/optchat comandos\` para ver a lista.`;
            await this.sendEphemeral(unknown, ephemeral).catch(error => {
              this.options.warn(`Slack slash command not answered: ${error instanceof Error ? error.message : String(error)}`);
            });
          }
          writeSlackCursor(owner.dir, m.seq);
          continue;
        }
        const chase = !channel && !m.files?.length ? statusChase(m.text) : undefined;
        if (chase === 'asks' && this.running && this.card) {
          await this.machinePost(this.cardText(this.card), typeof m.thread === 'string' ? m.thread : null, null)
            .catch(error => this.options.warn(`Slack status question not answered: ${error instanceof Error ? error.message : String(error)}`));
          writeSlackCursor(owner.dir, m.seq);
          this.measure(dir => recordInbound(dir, null, m.text, this.options.now()));
          continue;
        }
        const id = isSlackChannelId(m.channel) ? m.channel : undefined;
        if (id && typeof m.thread === 'string' && typeof m.operatorText?.text === 'string' && m.operatorText.ts === m.ts) {
          try { recordRefusal(owner.dir, id, m.thread, m.operatorText, this.options.now()); }
          catch (error) { this.options.warn(`Wake refusal not recorded: ${error instanceof Error ? error.message : String(error)}`); }
        }
        if (id) void this.react(owner, id, m.ts, SEEN);
        const job = typeof m.thread === 'string' && !m.files?.length && !FOR_RIKA.test(m.text) ? jobOfThread(owner.dir, m.thread) : undefined;
        if (job && await this.options.toWorker?.(job, m.text)) {
          writeSlackCursor(owner.dir, m.seq);
          this.options.onInbound?.(channel, this.options.now());
          continue;
        }
        if (!await this.steerInbound(owner, m, channel, id, cancel, { chase: !!chase, body: m.text, metricText: m.text })) return delivered;
        delivered++;
      }
      return delivered;
    } finally { this.polling = false; }
  }

  private queueModeFor(surface: QueueSurface): QueueMode {
    return resolveQueueMode(surface, this.options.queueConfig?.(), this.queueOverrides);
  }

  private updateQueueMode(surface: QueueSurface, mode: QueueMode): QueueMode {
    if (this.options.setQueueMode) return this.options.setQueueMode(surface, mode);
    this.queueOverrides.set(surface, mode);
    return mode;
  }

  private async steerInbound(
    owner: SlackOwner,
    m: Inbound,
    channel: string | null,
    id: string | undefined,
    cancel: AbortSignal | undefined,
    { chase, body, metricText, deliveryOverride, ephemeral }: { chase: boolean; body: string; metricText: string; deliveryOverride?: QueueMode; ephemeral?: EphemeralTarget },
  ): Promise<boolean> {
    const surface: QueueSurface = channel ? 'slack-channel' : 'slack-dm';
    const mode = deliveryOverride ?? this.queueModeFor(surface);
    const followUp = mode === 'followup';
    const origin: Origin = { ...this.inboundOrigin(m, channel, id, { body, followUp }), chase };
    let queuedMidRun = followUp && this.midTurn;
    if (!queuedMidRun) this.follow(origin);
    const extras = await this.enrich(owner, m, id);
    if (cancel?.aborted || this.owner()?.dir !== owner.dir) return false;
    if (queuedMidRun && !this.midTurn) {
      queuedMidRun = false;
      this.follow(origin);
    }
    const asked = `${slackPrefix(channel)}${body}${extras}\n\n${budgetNote(wordBudget(channel, this.options.wordBudgets))}`;
    const quick = !followUp && this.midTurn && !owner.bot && this.options.quickReply;
    let text = `${asked}${quick ? QUICK_RUN : !followUp && this.midTurn ? MID_RUN : ''}`;
    while (!sameOrder(this.threads.get(text) ?? origin, origin)) text += '\n';
    origin.promptText = text;
    this.threads.set(text, origin);
    this.pi.sendUserMessage(text, { deliverAs: deliveryModeOf(mode) });
    writeSlackCursor(owner.dir, m.seq);
    const inboundAt = this.options.now();
    this.measure(dir => recordInbound(dir, channel, metricText, inboundAt));
    this.options.onInbound?.(channel, inboundAt);
    if (queuedMidRun) {
      const ack = '⏳ Mensagem enfileirada para o próximo turno.';
      if (ephemeral) {
        await this.sendEphemeral(ack, ephemeral).catch(error => {
          this.options.warn(`Slack queue confirmation not sent: ${error instanceof Error ? error.message : String(error)}`);
        });
      } else {
        await this.machinePost(ack, origin.thread, origin.channel).catch(error => {
          this.options.warn(`Slack queue confirmation not sent: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    } else if (ephemeral) {
      const ack = followUp ? '✅ Mensagem enviada.' : '↩️ Direcionamento enviado ao turno atual.';
      await this.sendEphemeral(ack, ephemeral).catch(error => {
        this.options.warn(`Slack command confirmation not sent: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    if (quick) void this.quickAnswer(quick, owner, origin, asked, body, this.runGeneration, this.runAbort?.signal);
    return true;
  }

  /** Answers him while the run works on, and tells the run what was said. Aborts and stays silent if the run ends or the profile changes before delivery. */
  private async quickAnswer(ask: QuickReply, owner: SlackOwner, origin: Origin, asked: string, message: string, runGeneration: number, signal?: AbortSignal): Promise<void> {
    const { about = '', trail = [] } = this.work ?? {};
    const stillActive = () => this.owner()?.dir === owner.dir && this.running && this.runGeneration === runGeneration;
    const which = `his Slack message "${clipWords(scrubSecrets(message), 30)}"`;
    let notice: string, failed = false;
    try {
      const reply = scrubSecrets(await ask(asked, [`Order: ${about || 'automatic work, no order of his'}`, ...trail.slice(-8).map(step => `- ${step.text}`)].join('\n'), signal));
      if (!stillActive()) return;
      if (!reply) throw new Error('empty answer');
      await this.publishTo(origin, reply);
      if (this.owner()?.dir === owner.dir) {
        this.answered(origin.channel);
        this.markDone(origin);
      }
      notice = `[OptChat Slack event] Your quick call answered ${which}: "${reply}"`;
    } catch (error) {
      if (!stillActive()) return;
      this.options.warn(`Quick Slack answer not sent: ${error instanceof Error ? error.message : String(error)}`);
      const target = `channel: "${origin.channel ?? 'dm'}"`;
      notice = `[OptChat Slack event] The quick call did not answer ${which}: answer it yourself with slack_send (${target})${origin.thread ? ` in thread ${origin.thread}` : ''}.`;
      failed = true;
    }
    if (!stillActive()) return;
    this.pi.sendMessage?.({ customType: SLACK_EVENT_TYPE, content: notice, display: true }, { deliverAs: 'steer', ...failed ? { triggerTurn: true } : {} });
  }

  private inboundOrigin(m: Inbound, channel: string | null, id?: string, options?: { body?: string; followUp?: boolean }): Origin {
    const isSlash = m.slash === true;
    const thread = isSlash ? null : typeof m.thread === 'string' ? m.thread : null;
    const followUp = options?.followUp === true;
    const startsTask = !isSlash && (!this.midTurn || followUp) && !channel && !thread && id?.startsWith('D') && isSlackTs(m.ts);
    const text = options?.body ?? m.text;
    const target = isSlash
      ? { tap: true as const, ts: slashOriginTs(m.ts, m.seq) }
      : id
        ? { id, ts: m.ts }
        : m.channel === 'home'
          ? { tap: true as const, ts: m.ts }
          : {};
    return { thread, channel, about: m.about ?? buttonText(text), ...target, ...(startsTask ? { opensRun: true } : {}), ...(followUp ? { followUp: true as const } : {}) };
  }

  /**
   * What a message carries besides its text: the files the operator sent (saved locally, so the agent can look at an
   * image or transcribe an audio) and the Slack messages he linked (read by the bot). Each part is best effort and says
   * why when it fails, so the agent never answers as if it had seen something it did not.
   */
  private async enrich(owner: SlackOwner, m: Inbound, channelId?: string): Promise<string> {

    const [lines, quotes, parent] = await Promise.all([
      mapBounded(Array.isArray(m.files) ? m.files : [], FILE_READS, file => this.attachment(owner, file, channelId)),
      Promise.all([...m.text.matchAll(SLACK_LINK)].slice(0, 3).map(([, channel, sec, frac, thread]) => this.quote(owner, channel!, `${sec}.${frac}`, thread))),
      channelId && typeof m.thread === 'string' && m.thread !== m.ts ? this.threadParent(owner, channelId, m.thread, m.ts) : Promise.resolve(''),
    ]);
    const files = lines.length ? `\n\nAnexos:\n${lines.join('\n')}` : '';
    return files + (quotes.length ? `\n\n${quotes.join('\n\n')}` : '') + parent;
  }

  private markRootFile(channel: string, thread: string, fileId: string): void {
    const key = `${channel}:${thread}:${fileId}`;
    if (this.hydratedRootFiles.size >= HYDRATED_ROOT_FILES_MAX) {
      const oldest = this.hydratedRootFiles.values().next().value;
      if (oldest !== undefined) this.hydratedRootFiles.delete(oldest);
    }
    this.hydratedRootFiles.add(key);
  }

  /** A reply in a thread is about that thread: hydrate the opening post, its attachments once, and up to 20 recent replies. */
  private async threadParent(owner: SlackOwner, channel: string, thread: string, currentTs?: string): Promise<string> {
    const id = jobOfThread(owner.dir, thread), job = id ? `\n\nEsta thread é o trabalho [${id}]: o que for para quem trabalha nele, passe com tell.` : '';
    try {
      let root: SlackHistoryItem | undefined;
      let replies: SlackHistoryItem[] = [];
      let usedThread = false;
      try {
        type Page = { messages?: unknown; hasMore?: unknown } | undefined;
        let res: Page;
        let usedTail = false;
        try {
          res = await this.options.request(owner, '/v1/slack/thread', {
            channel,
            thread,
            limit: THREAD_HISTORY_LIMIT,
            tail: true,
            ...(currentTs ? { excludeTs: currentTs } : {}),
          }) as Page;
          usedTail = true;
        } catch (error) {
          if (!refused(error)) throw error;
          res = await this.options.request(owner, '/v1/slack/thread', { channel, thread, limit: READ_HISTORY_MAX }) as Page;
        }
        if (res && Array.isArray(res.messages)) {
          usedThread = true;
          let items = res.messages as SlackHistoryItem[];
          if (!usedTail) {
            // external: Slack pages a thread oldest first: the recent replies of a long one are on its last page.
            for (let page = 1; page < THREAD_PAGES_MAX && res?.hasMore === true; page++) {
              const after = items.at(-1)?.ts;
              if (typeof after !== 'string') break;
              res = await this.options.request(owner, '/v1/slack/thread', { channel, thread, after, limit: READ_HISTORY_MAX }) as Page;
              const more = (Array.isArray(res?.messages) ? res.messages as SlackHistoryItem[] : []).filter(item => item.ts !== thread);
              if (!more.length) break;
              items = [...items, ...more];
            }
          }
          root = items.find(item => item.ts === thread) ?? items[0];
          if (!root) throw new Error('message_not_found');
          replies = items.filter(item => item.ts !== root!.ts && (!currentTs || item.ts !== currentTs)).slice(-THREAD_HISTORY_LIMIT);
        }
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
      }
      if (!usedThread) {
        root = await this.options.request(owner, '/v1/slack/fetch', { channel, ts: thread, thread }) as SlackHistoryItem;
      }
      const raw = typeof root?.text === 'string' && root.text.trim() ? root.text : '(sem texto: só anexo ou bloco)';
      const text = clipText(raw, THREAD_ROOT_MAX_CHARS);
      let block = `\n\nEm resposta à thread que começa com (${author(root ?? {})}); o assunto dele é este:\n${text.split('\n').map(line => `> ${line}`).join('\n')}`;
      const rootFiles = Array.isArray(root?.files) ? root.files.filter(f => f && typeof f.id === 'string' && !this.hydratedRootFiles.has(`${channel}:${thread}:${f.id}`)).slice(0, FILE_READS) : [];
      if (rootFiles.length) {
        const fileLines = await mapBounded(rootFiles, FILE_READS, file => this.attachment(owner, file, channel, () => this.markRootFile(channel, thread, file.id)));
        if (fileLines.length) block += `\nAnexos da mensagem inicial:\n${fileLines.join('\n')}`;
      }
      if (replies.length) {
        const formatted: string[] = [];
        for (const reply of replies) {
          const replyRaw = typeof reply.text === 'string' && reply.text.trim() ? reply.text.trim() : '(sem texto: só anexo ou bloco)';
          const clipped = clipText(replyRaw, THREAD_REPLY_MAX_CHARS).replace(/\n+/g, '\n  ');
          const fileNames = Array.isArray(reply.files) && reply.files.length ? ` [anexos: ${reply.files.map(formatFileRef).join(', ')}]` : '';
          formatted.push(`- ${author(reply)}: ${clipped}${fileNames}`);
        }
        const header = `\nMensagens recentes da thread (${formatted.length}):\n`;
        const remaining = THREAD_CONTEXT_MAX_CHARS - block.length - header.length;
        if (remaining > 0) {
          const kept: string[] = [];
          let used = 0;
          for (let i = formatted.length - 1; i >= 0; i--) {
            const line = formatted[i]!;
            const next = used + line.length + (kept.length ? 1 : 0);
            if (next > remaining) {
              if (!kept.length) kept.push(clipText(line, remaining));
              break;
            }
            kept.unshift(line);
            used = next;
          }
          if (kept.length) block += `\nMensagens recentes da thread (${kept.length}):\n${kept.join('\n')}`;
        }
      }
      return `${block}${job}`;
    } catch (error) { return `\n\nEm resposta a uma thread; não consegui ler a mensagem que a abriu (${error instanceof Error ? error.message : String(error)}).${job}`; }
  }

  /** One file he sent, saved locally: its line for the message, with what the agent should do with it. */
  private async attachment(owner: SlackOwner, file: SlackFile, channel?: string, onDownloaded?: () => void): Promise<string> {
    try {
      const { path } = await this.options.request(owner, '/v1/slack/download', { fileId: file.id, ...(channel ? { channel } : {}) }) as { path: string };
      onDownloaded?.();
      const line = `- ${file.name} [${file.mimetype}]: ${path}`;
      if (file.mimetype.startsWith('audio/')) {

        try {
          const words = (await this.options.transcribe(path)).trim();
          return words ? `${line}\n  Transcrição: "${words}"` : `${line} (transcrição local vazia)`;
        } catch (error) { return `${line} (transcrição local falhou: ${error instanceof Error ? error.message : String(error)})`; }
      }
      return `${line}${file.mimetype.startsWith('video/') ? ' (vídeo: transcreva o áudio dele)' : file.mimetype.startsWith('image/') ? ' (veja com read)' : ''}`;
    } catch (error) { return `- ${file.name} [${file.mimetype}]: não baixou (${error instanceof Error ? error.message : String(error)})`; }
  }

  /** One Slack message he linked, quoted; a failure says why, so the agent never answers as if it had read it. */
  private async quote(owner: SlackOwner, channel: string, ts: string, thread: string | undefined): Promise<string> {
    try {
      const found = await this.options.request(owner, '/v1/slack/fetch', { channel, ts, thread: thread ?? ts }) as { user?: unknown; username?: unknown; text: string; files?: SlackFile[] };
      const hasFiles = Array.isArray(found.files) && found.files.length > 0;
      const body = typeof found.text === 'string' && found.text.trim() ? found.text : hasFiles ? '(sem texto: só anexo ou bloco)' : found.text;
      const files = hasFiles ? `\nAnexos: ${found.files!.map(formatFileRef).join(', ')}` : '';
      return `Mensagem linkada (${author(found)} em <#${channel}>):\n${body.split('\n').map(line => `> ${line}`).join('\n')}${files}`;
    } catch (error) { return `Mensagem linkada em <#${channel}>: não consegui ler (${error instanceof Error ? error.message : String(error)}; o bot precisa estar no canal).`; }
  }

  /** An emoji on the operator's message: 👀 when it reached the chat, ✅ when the answer went out. Never blocks. */
  private react(owner: SlackOwner, channel: string, ts: string, name: string, remove = false): Promise<unknown> {
    return this.options.request(owner, '/v1/slack/react', { channel, ts, name, remove }).catch(() => undefined);
  }

  modelSelected(): void { this.refreshHome(); }

  /**
   * Publishes the operator's App Home as things are now. Never blocks. One at a time, each written from the state when its turn
   * comes: requests that overlap can finish out of order and leave an older view on screen.
   */
  private homeAvailable(owner: SlackOwner): boolean {
    if (this.homeDisabledDir !== undefined && this.homeDisabledDir !== owner.dir) this.homeDisabledDir = undefined;
    if (this.homeDisabledDir === owner.dir) return false;
    if (this.options.request === defaultRequest) {
      try { assistantConfig(owner); }
      catch (error) {
        if (error instanceof Error && error.message.startsWith('Assistant disabled.')) {
          this.homeDisabledDir = owner.dir;
          return false;
        }
      }
    }
    return true;
  }

  refreshHome(): void {
    const owner = this.owner();
    if (!owner || owner.bot || !this.homeAvailable(owner)) return;
    if (this.homeInflight) { this.homeAgain = true; return; }
    this.homeInflight = true; this.homeAt = this.options.now();
    void this.publishHome(owner)
      .then(() => { this.homeFailure = undefined; }, error => {
        if (error instanceof Error && error.message.startsWith('Assistant disabled.')) {
          this.homeDisabledDir = owner.dir;
          return;
        }
        this.homeWarn(refused(error) ? 'App Home not published: the assistant service does not know this view (older than this extension). Restart it to load its new code.' : `App Home not published: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => { this.homeInflight = false; if (this.homeAgain) { this.homeAgain = false; this.refreshHome(); } });
  }

  private async publishHome(owner: SlackOwner): Promise<void> {
    if (!this.homeAvailable(owner)) return;
    const numbers = await missionHome(owner.dir), now = this.options.now();
    if (numbers && numbers !== 'unread') this.numbers = { ...numbers.card ? { card: numbers.card } : {}, ...numbers.caption ? { caption: numbers.caption } : {}, ...numbers.down?.length ? { down: numbers.down } : {} };
    let waiting: readonly WaitingItem[] = [];
    try { waiting = this.waiting(); } catch { waiting = [{ text: 'Não consegui ler o que espera você' }]; }
    const approvals = [...this.approvals].filter(([, { request }]) => request.expires > now).map(([ts, { request }]) => ({
      ts, summary: request.summary, expires: request.expires,
      ...(request.sessionAllow && request.allowSession ? { sessionAllow: request.sessionAllow } : {}),
    }));
    await this.options.request(owner, '/v1/slack/home', homeBody({ dir: owner.dir, now, run: this.work, work: this.readWork(), approvals, waiting, numbers,
      quota: this.options.failover(), pace: this.options.economy?.()?.accounts.flatMap(account => account.pace ?? []), paused: this.options.proactivityPaused?.(), heartbeat: this.options.heartbeatStatus?.(), settings: this.settings(owner.dir), links: this.options.homeLinks?.() }));
  }

  /** The Home's menus: model (the account is its provider) and thinking level; each pick comes back as the `modelo`/`thinking` command.
   * While an automatic turn borrows the session for a cheaper model, they show what answers the operator, not the borrowed one. */
  private settings(dir: string): { model?: string; models: { value: string; label: string }[]; level?: string; levels?: readonly string[] } | undefined {
    const refs = this.options.models().map(m => `${m.provider}/${m.id}`).filter(ref => HOME_SETTING_VALUE.test(ref)).slice(0, 100);
    if (!refs.length) return undefined;
    const current = this.options.model(), thinking = this.options.thinking?.(), slash = current?.indexOf('/') ?? -1;
    const back = current ? afterWake(dir, { provider: current.slice(0, slash), id: current.slice(slash + 1) }) : undefined;
    const model = back ? `${back.provider}/${back.model}` : current;
    return { ...(model && refs.includes(model) ? { model } : {}), models: refs.map(value => ({ value, label: modelName(value).slice(0, 75) })), ...(thinking ? { level: back?.thinking ?? thinking.level, levels: thinking.levels } : {}) };
  }

  private homeWarn(message: string): void {
    if (message !== this.homeFailure) { this.homeFailure = message; this.options.warn(message); }
  }

  /** Snapshot of the active run's working trail for read-only side questions. */
  workingTrail(): string {
    if (!this.work) return 'Idle (no active run).';
    const { about = '', trail = [] } = this.work;
    return [`Order: ${about || 'automatic work, no order of his'}`, ...trail.slice(-8).map(step => `- ${step.text}`)].join('\n');
  }

  /** What the remote commands read: the live model and activity, and pi-multi-account's cached quota. */
  commandState(channel: LoginChannel = 'slack', undoContext?: { seq?: number; prefix?: string; surface?: QueueSurface }): CommandState {
    const { model, failover, now, models, select, abort, economy, thinking, setThinking, proactivityPaused, heartbeatStatus, setHeartbeatPaused, wakeNow, remoteLogin, memoryUndo, supervision, sideQuestion } = this.options;
    const profile = this.owner(), sales = profile && missionBrief(profile.dir, now());
    const surface: QueueSurface = channel === 'whatsapp' ? 'whatsapp' : (undoContext?.surface ?? 'slack-dm');
    return { model, activity: () => this.activity(), failover, now, models, select, abort: () => { const stopped = abort(); if (stopped) this.dropWaiting(); return stopped; }, economy, thinking, setThinking, proactivityPaused,
      ...(heartbeatStatus ? { heartbeatStatus } : {}),
      ...(setHeartbeatPaused ? { setHeartbeatPaused } : {}),
      ...(wakeNow ? { wakeNow } : {}),
      ...(sales ? { sales } : {}),
      ...(remoteLogin ? { login: (arg: string) => this.runLoginCommand(arg, channel) } : {}),
      ...(supervision ? { supervision } : {}),
      ...(sideQuestion ? { sideQuestion: (question: string) => sideQuestion(question, this.workingTrail()) } : {}),
      ...(channel === 'slack' && memoryUndo ? { memoryUndo: (action, arg) => memoryUndo({ action, arg, seq: undoContext?.seq, prefix: undoContext?.prefix ?? '' }) } : {}),
      queueMode: () => this.queueModeFor(surface),
      setQueueMode: mode => this.updateQueueMode(surface, mode),
      queueSurface: () => queueSurfaceLabel(surface),
      recap: () => { const owner = this.owner(); return owner ? awayRecap(owner.dir, now()) : 'Perfil indisponível.'; }, wakeRefusals: ts => {
      const owner = this.owner();
      if (!owner) return 'Perfil indisponível.';
      if (ts) return revokeRefusal(owner.dir, ts) ? 'Assunto liberado.' : 'Recusa não encontrada.';
      const rules = activeRefusals(owner.dir, now());
      return rules.length ? `*Assuntos recusados:*\n${rules.map(r => `• ${r.channel}:${r.ts}: ${r.topic}`).join('\n')}\nPara liberar: *recusas ID*.` : 'Nenhum assunto recusado ativo.';
    } };
  }

  private activity(): string {
    const now = this.options.now(), owner = this.owner();
    return jarvisLines({ run: this.work, work: this.readWork(), lastEnd: owner && readDay(owner.dir, now).at(-1)?.end },
      (at, lead) => { const m = Math.max(0, Math.round((now - at) / 60_000)); return `${lead} ${m < 1 ? 'agora há pouco' : m < 120 ? `há ${m} min` : `há ${Math.round(m / 60)} h`}`; });
  }

  private async runLoginCommand(arg: string, channel: LoginChannel = 'slack'): Promise<{ text: string; commands?: readonly string[]; dmOnly?: boolean }> {
    const login = this.options.remoteLogin!;
    const failover = this.options.failover() as { invalidatedByProvider?: Record<string, unknown> } | undefined;
    const invalidated = failover?.invalidatedByProvider && typeof failover.invalidatedByProvider === 'object'
      ? Object.keys(failover.invalidatedByProvider) : [];
    const resolved = login.resolveAccount(arg, this.options.models().map(m => m.provider), invalidated);
    if ('provider' in resolved) {
      const started = await login.start(resolved.provider, { reason: 'manual', channel });
      return { ...started, ...(started.provider ? { dmOnly: true } : {}) };
    }
    const commands = resolved.candidates.length >= 2 && resolved.candidates.length <= 5
      ? resolved.candidates.map(id => `login ${id}`) : undefined;
    return { text: resolved.message, ...(commands ? { commands } : {}) };
  }

  private resumeAfterLogin(prompt: ResumePrompt): void {
    this.threads.set(prompt.text, {
      thread: prompt.thread,
      channel: prompt.channel,
      ...(prompt.id ? { id: prompt.id } : {}),
      ...(prompt.ts ? { ts: prompt.ts } : {}),
      promptText: prompt.text,
    });
    this.pi.sendUserMessage(prompt.text, { deliverAs: 'steer' });
  }

  private activateLoggedInProvider(provider: string): Promise<string | undefined> {
    return activateLoggedInProvider(provider, this.options);
  }

  async handleBackgroundLogin(event: LoginCompletionEvent): Promise<void> {
    if (!this.owner()) return;
    const activeModel = event.ok ? await this.activateLoggedInProvider(event.provider) : undefined;
    const text = formatLoginReply(event.text, activeModel);
    await this.send(text).catch(error => {
      this.options.warn(`Slack login completion not sent: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.answered(null);
    this.refreshHome();
    if (event.ok && event.resumePrompt) this.resumeAfterLogin(event.resumePrompt);
  }

  async notifyAuthInvalidated(event: { provider?: unknown; reason?: unknown; at?: unknown }): Promise<void> {
    const provider = typeof event.provider === 'string' && event.provider ? event.provider : undefined;
    if (!provider || !this.owner()) return;
    const login = this.options.remoteLogin;
    if (login?.activeProvider === provider) return;
    const now = this.options.now();
    const at = typeof event.at === 'number' ? event.at : now;
    const prev = this.loginNotices.get(provider);
    if (prev && (prev.at === at || now - prev.notifiedAt < 10 * 60_000)) return;
    this.loginNotices.set(provider, { at, notifiedAt: now });
    this.refreshHome();
    const label = accountLabel(provider);
    if (login?.canRemoteLogin(provider)) {
      await this.send(
        `🔐 *${label}* (\`${provider}\`) perdeu o login e saiu da rotação. Toque abaixo ou mande *login ${provider}* para reconectar.`,
        null, null, { commands: [`login ${provider}`, 'status'] },
      ).catch(error => {
        this.options.warn(`Slack auth invalidation notice not sent: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    await this.send(
      `🔐 *${label}* (\`${provider}\`) teve a autenticação recusada e saiu da rotação. Atualize no terminal com \`/login\`.`,
    ).catch(error => {
      this.options.warn(`Slack auth invalidation notice not sent: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** Answers a remote command (ephemerally for `/optchat`, else in the originating DM/channel); an effect it asks to confirm goes out as a DM approval post first. */
  private async command(
    { command, arg }: NonNullable<ReturnType<typeof remoteCommand>>,
    ephemeral?: EphemeralTarget,
    seq?: number,
    target: { channel: string | null; thread: string | null; surface: QueueSurface } = { channel: null, thread: null, surface: 'slack-dm' },
  ): Promise<void> {
    const owner = this.owner()?.dir, generation = this.generation, side = command.name === 'btw';
    const result = await command.run(this.commandState('slack', { seq, prefix: ephemeral ? '/optchat ' : '', surface: target.surface }), arg);
    if (side && (this.owner()?.dir !== owner || this.generation !== generation)) return;
    if (!result.confirm) {
      const dmOnly = Boolean(result.commands || result.dmOnly);
      if (ephemeral && !dmOnly) {
        await this.sendEphemeral(result.text, { ...ephemeral, ...(result.choices ? { choices: result.choices } : {}) });
      } else {
        await this.send(result.text, dmOnly ? null : target.thread, dmOnly ? null : target.channel, {
          ...(result.choices ? { choices: result.choices } : {}),
          ...(result.commands ? { commands: result.commands } : {}),
        });
        if (ephemeral && !ephemeral.channel?.startsWith('D')) {
          const notice = result.dmOnly
            ? '🔐 Enviei as instruções de login na sua DM.'
            : 'Enviei as opções com botões na sua DM.';
          await this.sendEphemeral(notice, ephemeral).catch(error => {
            this.options.warn(`Slack slash command DM redirect notice not sent: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      }
      this.answered(dmOnly ? null : target.channel);
      this.refreshHome();
      return;
    }
    const { summary, apply } = result.confirm;
    let ran = false;
    const posted = await this.askApproval({
      token: `cmd-${randomUUID()}`, label: `Comando *${command.name}*`, summary: `${result.text} ${summary}`.slice(0, 500), expires: this.options.now() + COMMAND_APPROVAL_MS,
      decide: () => !ran && (ran = true),
      onPhone: async approve => approve ? apply() : `Negado: continuo em ${this.options.model() ?? 'nenhum modelo'}.`,
    });

    if (ephemeral) {
      const notice = posted
        ? `${result.text} Enviei o pedido de aprovação na sua DM.`
        : `Não consegui postar o Aprovar no Slack; nada mudou, continuo em ${this.options.model() ?? 'nenhum modelo'}. Tente de novo ou use /approve no terminal.`;
      await this.sendEphemeral(notice, ephemeral).catch(() => {});
    } else if (!posted) {
      await this.send(`Não consegui postar o Aprovar no Slack; nada mudou, continuo em ${this.options.model() ?? 'nenhum modelo'}. Tente de novo ou use /approve no terminal.`).catch(() => {});
    }
    this.answered(null);
  }

  private async sendEphemeral(text: string, target: EphemeralTarget & { choices?: readonly string[] }): Promise<void> {
    const owner = this.owner();
    if (!owner) throw new Error('No active profile.');
    await this.options.request(owner, '/v1/slack/ephemeral', { text: scrubSecrets(text), ...target });
  }

  /** A report delivered as a custom message (a shell end, a subagent's report): machine text, and the end of a job a Slack run started. */
  sawReportNotice(text = ''): void {
    this.machineOnly = this.machineOnly ?? true;
    const kind = kindOf(text);
    if (kind === 'claim-check') this.replied = '';
    void this.deliverReady(kind);
    this.claimJob(text, kind);
  }

  /** The run's reply goes back to be checked: news that lands before the check must not send it out. */
  holdReply(): void { this.replied = ''; }
  /** What is left of the reply goes out without these questions. */
  dropQuestions(asked: readonly string[]): void { if (asked.length) this.replied = withoutQuestions(this.replied, asked); }

  private delivery = Promise.resolve(false);
  /** News is about to reach a run whose reply is complete: that reply goes out now, or the next text would take its place. A check that sends the reply back is not news. True when he has the reply. */
  async deliverReady(kind: MessageKind): Promise<boolean> {
    const { answering, replied } = this;
    if (!answering || !replied || kind === 'claim-check') return false;
    if (sameAnswer(this.sentToOrigin, replied)) return true;
    if (replied !== this.delivered) {
      if (this.card?.live && !this.cardPost && !this.card.at) this.dropCard();
      this.delivered = replied;
      this.delivery = this.settle(this.takeEnds(), this.answer(answering, replied, false, this.cardPost)).then(told => { if (!told && this.delivered === replied) this.delivered = ''; return told; });
    }
    return this.delivery;
  }

  private readonly shown = new Set<string>();
  /** Whether this is the first time this session that a text goes out: the same output reaches a turn twice when a log is read again. */
  private first(text: string): boolean {
    if (this.shown.has(text)) return false;
    this.shown.add(text);
    if (this.shown.size > REPORTS_KEPT) this.shown.delete(this.shown.values().next().value!);
    return true;
  }
  /** A post that is not an answer of Rika to the operator, so no answer count and no daily summary sees it. */
  private async machinePost(text: string, threadTs: string | null, channel: string | null, persona?: Face, owner = this.owner()): Promise<{ ts: string; channel?: string }> {
    if (!owner) throw new Error('No active profile.');
    return await this.options.request(owner, '/v1/slack/send', { text, threadTs, ...(channel ? { channel } : {}), ...(persona ? { persona } : {}) }) as { ts: string; channel?: string };
  }

  /** The posts of the job threads, in the order they were said. */
  private talking: Promise<unknown> = Promise.resolve();
  private readonly refusedChannels = new Set<string>();
  /**
   * Shows what Rika and a worker say to each other: one thread per job in its area's channel, else in #wakes, each post under the name and
   * icon of who wrote it. `✅` or `❌` on the opening post says how the last report came, until Rika writes again.
   */
  say(run: RunInfo, talk: JobTalk, text: string): void {
    const owner = this.owner();
    if (!owner || owner.bot) return;
    const { channel, face } = this.placeOf(owner, run), end = talk !== 'report' ? undefined : run.state === 'completed' ? DONE : FAILED;
    if (this.options.agents) this.live.said(owner.dir, { at: this.options.now(), job: run.id, kind: talk, worker: face.name, ...face.icon ? { icon: face.icon } : {}, about: clipWords(scrubSecrets(run.task).replace(/\s+/g, ' '), 120), text: scrubSecrets(text).slice(0, SAID_CHARS) });
    const post = jobPost(run, talk, text, face.name), persona = talk === 'note' || talk === 'report' ? face : undefined;
    this.talk(owner, channel, `Job ${run.id}`, async () => {
      const { ts, thread, channel: id } = await this.inTopic(owner.dir, `${JOB_TOPIC}${run.id}`, channel, open => this.machinePost(post, open, channel, persona, owner));
      if (id && (end || talk === 'tell' && thread !== ts)) await this.mark(owner, id, thread, end);
    });
  }

  /**
   * Shows what the Revisor said in a `ship` output, under his own name: in the thread of the job, else in the PR's when its area shows PRs,
   * else nowhere. The author's answer to him goes first (`own`: the worker ran the ship itself, so it wrote it). A pass is worth a post only
   * after an objection. The PR of a job continues in the job's thread. `back`: the points went to the worker, so the job is open again.
   */
  reviewed(output: string, run: RunInfo | undefined, { own = false, back = false } = {}): void {
    const owner = this.owner(), words = revisorWords(output), pr = shippedPr(output);
    if (!owner || owner.bot || !words && !(run && pr)) return;
    let channel: string, topic: string, author: Face | undefined;
    if (run) {
      const place = this.placeOf(owner, run);
      channel = place.channel; topic = `${JOB_TOPIC}${run.id}`; if (own) author = place.face;
    } else {
      const area = pr && areaOfRepo(areasOf(owner), pr.repo);
      if (!pr || !area?.channel || area.prs === 'off') return;
      channel = area.channel; topic = `${PR_TOPIC}${pr.key}`;
    }
    const news = words && (words.verdict !== 'approve' || words.stoppedBefore)
      && this.first([topic, words.round, words.verdict, (words.points[0] ?? '').slice(0, 40)].join(' ')) ? words : undefined;
    this.talk(owner, channel, run ? `Job ${run.id}` : `PR ${pr!.key}`, async () => {
      const post = (text: string, persona?: Face) => this.inTopic(owner.dir, topic, channel, open =>
        this.machinePost(run || open ? text : `<${pr!.url}|${pr!.key.split('/')[1]}>\n${text}`, open, channel, persona, owner));
      if (news?.answer && (author || !own)) await post(talkPost(news.answer), author);
      const posted = news && await post(talkPost(revisorText(news, true)), faceOf(join(owner.dir, 'crew'), REVISOR) ?? { name: REVISOR_NAME });
      if (posted?.channel && back) await this.mark(owner, posted.channel, posted.thread);
      const thread = run && pr && openTopic(owner.dir, topic, channel, this.options.now());
      if (thread) keepTopic(owner.dir, `${PR_TOPIC}${pr.key}`, channel, thread, this.options.now());
    });
  }

  /** The channel of a job and the face of who works on it. */
  private placeOf(owner: SlackOwner, { project = HELPER }: RunInfo): { channel: string; face: Face } {
    const area = areasOf(owner).find(({ slug }) => slug === project);
    const { name, icon } = area ?? faceOf(join(owner.dir, 'crew'), project) ?? { name: project === HELPER ? HELPER_NAME : project, icon: undefined };
    return { channel: area?.channel ?? WAKE_LOG_CHANNEL, face: { name, ...(icon ? { icon } : {}) } };
  }

  /** Leaves on a thread's opening post only the mark of how its job stands. */
  private async mark(owner: SlackOwner, channel: string, thread: string, end?: string): Promise<void> {
    for (const mark of [DONE, FAILED]) await this.react(owner, channel, thread, mark, mark !== end);
  }

  /** Queues posts of the agents' talk. Nobody waits for Slack here: what it refuses is a warning, and never goes to the DM. */
  private talk(owner: SlackOwner, channel: string, what: string, posts: () => Promise<void>): void {
    this.talking = this.talking.then(posts).catch(error => {
      if (refused(error)) { if (this.refusedChannels.has(channel)) return; this.refusedChannels.add(channel); }
      const why = refused(error) ? 'the assistant service has no such channel, or runs older code and needs a restart' : error instanceof HttpError ? `HTTP ${error.status}` : String(error);
      this.options.warn(`${what} not shown on Slack #${channel}: ${why}.`);
    });
  }

  /** The ends this turn owes him: the answer that goes out now covers them. */
  private takeEnds(): [string, OrderJob][] {
    const ends = [...this.endings.values()].flatMap(order => owed(this.saved(), order));
    this.endings.clear();
    return ends;
  }

  /** The ends that `post` covers count as told while it is on its way, for good once Slack took it (`line`: it said them one by one), and as owed again when Slack refused it. */
  private async settle(ends: readonly [string, OrderJob][], post: Promise<boolean> | true, line = false): Promise<boolean> {
    const at = this.options.now();
    for (const [, job] of ends) job.ended = at;
    if (await post) {
      this.retryMs = CARD_RETRY_MS;
      if (ends.length) this.keep(({ jobs }) => { for (const [id] of ends) if (jobs[id]) { jobs[id].ended = at; if (!line) delete jobs[id].end; } });
      return true;
    }
    for (const [, job] of ends) delete job.ended;
    this.tellLater();
    return false;
  }
  private tellLater(): void {
    if (this.recoverAt !== undefined) return;
    this.recoverAt = this.options.now() + this.retryMs;
    this.retryMs *= 2;
  }

  /** Posts what he is owed about an order, in one post; undefined when that is nothing, or can wait for the order's last job. */
  private async tell(order: Order, after?: Promise<void>, cut = false): Promise<boolean | undefined> {
    const ends = owed(this.saved(), order), jobs = ends.map(([, job]) => job);
    if (!cut && (!ends.length || openJobs(this.saved(), order) && !jobs.some(job => worthTelling(job.end!)))) return undefined;
    return this.settle(ends, this.answer(order, endsPost(order, jobs, cut), false, after), true);
  }

  /** A minute after a start, and again later while Slack refuses: a shell the restart killed reports nothing, and a run it cut answers nothing, so he hears it here. */
  private async recover(): Promise<void> {
    const live = this.readWork().workers;
    if (!live) return;
    const since = this.startedAt, { carriedOn } = this, first = this.recoverAt === since + RECOVER_AFTER_MS;
    this.recoverAt = undefined;
    const reported = this.options.pending().flatMap(readReport);
    if (first) this.keep(orders => { for (const [id, job] of Object.entries(orders.jobs)) {
      if (job.ended || job.at >= since) continue;
      if (!job.end && id.length > 8 && !job.quiet && !live.some(worker => worker.id === id)) job.end = reported.flatMap(part => part.id === id ? endLine(part.text, job.label) ?? [] : [])[0] ?? lostLine(job);
      else if (job.end && carriedOn && !openJobs(orders, job.order)) { job.ended = this.options.now(); delete job.end; }
    } });
    for (const card of Object.values(this.saved().cards)) {
      if (card.end !== undefined) { await this.writeEnd(card); continue; }
      const jobs = openJobs(this.saved(), card.order);
      if (card.since >= since) continue;
      if (card.waiting && jobs) { if (first) await this.endCard(card, 'done'); continue; }
      if (await this.tell(card.order, undefined, !card.waiting && !carriedOn && !jobs) === false) continue;
      await this.endCard(card, card.waiting ? endedAs(this.saved(), card.order) : 'restart');
    }
    const orders = new Map(Object.values(this.saved().jobs).filter(job => job.end && !job.ended).map(job => [orderKey(job.order), job.order]));
    for (const order of orders.values()) await this.tell(order);
  }

  /** The run Pi continues after a self reload: it still works for the order that asked for the reload. */
  reloadResumed(): void {
    const { reload } = this.saved();
    if (!reload) return;
    this.keep(orders => { delete orders.reload; });
    if (this.answering || this.options.now() - reload.at > RESUME_WINDOW_MS) return;
    this.answering = this.taskOrigin = this.slackStarted = reload.order;
    if (!reload.card) return;
    this.resumeCard(reload.card);
    this.keep(orders => { orders.cards[reload.order.ts!] = reload.card!; });
  }

  /** Called for every user message of a run; a `[Slack]` one makes this run answer where it came from. */
  sawUserMessage(text: string, message?: AgentMessage): void {
    const match = FROM_SLACK.exec(text);
    const resumed = this.cutWake && !wakeTask(text) && PROVIDER_RESUME.test(text) && this.options.now() - this.cutWake.endedAt <= RESUME_WINDOW_MS ? this.cutWake : undefined;
    this.cutWake = undefined;
    const wake = wakeTask(text) !== undefined || resumed !== undefined;
    const owedSlack = !match && !wake && !this.answering && !this.stalled && this.owed && this.owed !== 'terminal' && PROVIDER_RESUME.test(text) ? this.owed : undefined;
    const about = wake || fromMachine(kindOf(text)) ? '' : scrubSecrets(withoutBridgeNotes(text.replace(FROM_SLACK, '')).split('\n')[0]!).slice(0, 300);

    if (!this.work || match) {
      this.work = { since: this.work?.since ?? resumed?.since ?? this.options.now(), origin: wake ? 'wake' : match || owedSlack ? 'Slack' : about ? 'terminal' : 'notice', about: owedSlack ? (owedSlack.about ?? '') : about, plain: this.work?.plain, steps: this.work?.steps ?? 0, shown: 0, trail: this.work?.trail, asked: this.options.now() };
      this.refreshHome();
      this.showWork();
    }
    if (wake) { this.waking = true; if (!resumed) this.wakeTopic = wakeTask(text) ?? ''; return; }

    const kind = kindOf(text);
    this.machineOnly = (this.machineOnly ?? true) && fromMachine(kind);
    if (kind === 'claim-check') { this.replied = ''; return; }
    if (kind === 'whatsapp') {
      if (this.answering && (this.replied || this.delivered || this.stalled || this.woken)) {
        this.work!.plain = undefined;
        void this.finishOrder(!this.replied && this.stalled === this.answering ? EMPTY_RUN : '');
      }
      this.whatsapp = true;
    }
    this.continuationOnly = (this.continuationOnly ?? true) && !match && CONTINUATION.test(text);
    if (!match) {
      void this.deliverReady(kind);
      if (!fromMachine(kind) && !CONTINUATION.test(text)) this.owed = undefined;
      if (PROVIDER_RESUME.test(text)) {
        if (this.stalled) this.answering = this.stalled;
        else if (owedSlack) { this.answering = this.taskOrigin = this.slackStarted = owedSlack; this.resumedOwed = true; }
      }
      this.claimJob(text, kind);
      return;
    }
    const origin = this.threads.get(text) ?? { thread: null, channel: match[1] ?? null };
    this.threads.delete(text);
    if (this.answering && (origin.followUp || this.replied || this.delivered || this.stalled || this.woken)) { this.work!.plain = undefined; void this.finishOrder(!this.replied && this.stalled === this.answering ? EMPTY_RUN : ''); }
    if (message && origin.id && origin.ts) this.loggedOrigins.set(message, slackMemoryKey(origin.id, origin.ts));
    if (this.card && this.card.order.ts! < (origin.ts ?? '')) this.dropWaiting();
    this.follow(origin);
    if (this.card?.order === origin) { this.card.live = true; this.showCard(); if (!this.workTimer) this.scheduleWork(); }
    const { answering } = this;
    if (!origin.followUp && answering && (answering.opensRun || this.slackStarted && origin.channel)) {
      if (origin.channel && (!origin.thread || origin.thread !== answering.thread || origin.channel !== answering.channel)) this.aside = origin;
      return;
    }
    this.answering = origin; this.taskOrigin = this.slackStarted = origin;
    this.owed = undefined; this.resumedOwed = false;
    this.sentToOrigin = '';
  }

  /**
   * The end of a job a Slack run started (a shell, a subagent's report) wakes a turn of its own; without this its answer
   * stays in the terminal. That turn answers where the task came from, found by the job's ID.
   */
  private claimJob(text: string, kind: MessageKind): void {
    const reported = this.reported.get(text);
    if (!reported && kind !== 'shell' && kind !== 'worker') return;
    const parts = reported ?? readReport({ text }), slackRun = this.answering ? this.slackStarted : undefined, elsewhere = new Map<string, Order>();
    for (const { id, linked, text: part } of parts) {
      const job = id ? this.job(id) : undefined, line = linked ? endLine(part, job?.label) : undefined, own = job && slackRun && sameOrder(job.order, slackRun);
      if (!job || !line || job.ended && id!.length > 8 && (!job.end || job.end === line)) continue;
      this.keep(() => { job.end = line; delete job.ended; });
      if (slackRun && !own && (untitledEnd(line) || stoppedByHer(line))) { this.keep(() => { job.ended = this.options.now(); }); continue; }
      (slackRun && !own ? elsewhere : this.endings).set(orderKey(job.order), job.order);
    }
    for (const order of elsewhere.values()) void this.tell(order);
    const named = parts.filter(({ id, linked }) => linked || reported || /^[0-9a-f]{8}$/.test(id ?? ''));
    const bound = named.flatMap(({ id, linked }): Origin[] => { const job = linked ? this.job(id!) : undefined; return job ? [job.order] : []; });
    const [first] = bound, foreign = bound.length < named.length;
    if (slackRun) {
      if (slackRun.channel === null && (foreign || bound.some(o => o.channel !== null || o.thread !== slackRun.thread))) this.answering = this.claimed = { thread: null, channel: null };
      return;
    }
    if (!first) {
      if (this.answering) { this.answering = this.claimed = { thread: null, channel: null }; this.taskOrigin = undefined; }
      else this.foreignEnd = true;
      return;
    }
    const sameTask = !foreign && bound.every(o => o.channel === first.channel && o.thread === first.thread);
    const { thread, channel, ts, threaded, about, tap } = first;
    const next: Origin = sameTask && !this.foreignEnd ? { thread, channel, ts, threaded, about, ...tap ? { tap } : {} } : { thread: null, channel: null };
    const card = next.ts && this.saved().cards[next.ts];
    if (card && !this.card) this.resumeCard(card);
    const held = this.claimed && this.answering === this.claimed ? this.claimed : undefined;
    if (!held) { this.answering = this.claimed = next; this.taskOrigin = sameTask && !this.foreignEnd ? next : undefined; return; }
    if (held.thread !== next.thread || held.channel !== next.channel) { this.answering = this.claimed = { thread: null, channel: null }; this.taskOrigin = undefined; }
  }

  /**
   * Shows the work on an order, wherever he gave it: a card of its own when none is open, a line on the open one when it arrives meanwhile.
   * The card goes where he wrote; an order from a button or a screen (`tap`) has no such place, and its card goes to the DM.
   */
  private follow(order: Origin): void {
    if (order.chase || this.owner()?.bot || !order.id && !order.tap || !isSlackTs(order.ts)) return;
    if (this.card) {
      const about = order.about || 'um anexo';
      if (sameOrder(this.card.order, order)) this.card.order = order;
      else if (!this.card.extra.includes(about)) { this.card.extra.push(about); this.showCard(); }
      return;
    }
    const known = this.saved().cards[order.ts!];
    const card: LiveCard = this.card = { order, since: this.options.now(), live: false, extra: [], shown: '', ...(known ? { at: { channel: known.channel, ts: known.ts } } : {}) };
    if (known) { this.keep(orders => { orders.cards[order.ts!] = this.savedCard(card); }); this.showCard(); return; }
    this.cardTimer = setTimeout(() => { this.cardPost = this.postCard(card); }, this.options.taskThreadAfterMs?.() ?? CARD_AFTER_MS);
    this.cardTimer.unref?.();
  }

  // external: Slack does not document whether editing a broadcast thread reply also changes its copy in the conversation, so the card is never broadcast.
  private async postCard(card: LiveCard): Promise<void> {
    const generation = this.generation, dir = this.owner()?.dir, shown = card.shown = this.cardText(card);
    try {
      const { ts, channel } = await this.machinePost(shown, card.order.thread, card.order.channel);
      if (!ts || !channel) return;
      const at = { channel, ts }, closed = generation !== this.generation;
      if (closed && !(card.ended && dir === this.owner()?.dir)) { await this.editCard(at, closedCard('restart', { order: card.order, ms: 0, jobs: '' })); return; }
      card.at = at;
      if (card.ended) return;
      this.keep(orders => { orders.cards[card.order.ts!] = this.savedCard(card); });
      this.showCard(card);
    } catch (error) { this.options.warn(`Slack order card not posted: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /** An order that goes on after its run ended: its own card opens again, and stays saved as waiting: a restart now cuts no order. */
  private resumeCard({ order, since, channel, ts }: SavedCard): void {
    const now = this.options.now();
    this.card = { order, since, live: true, extra: [], shown: '', at: { channel, ts } };
    this.work ??= { since: now, origin: 'Slack', about: order.about ?? '', steps: 0, shown: 0, asked: Number(order.ts) * 1000 };
  }
  private savedCard({ order, since, at }: LiveCard): SavedCard { return { ...at!, order: orderOf(order), since }; }

  private cardText({ order, since, live, extra }: LiveCard): string {
    return openCard({ order, since, now: this.options.now(), ...(live ? { step: this.work?.plain ?? 'lendo o pedido' } : {}), jobs: openJobs(this.saved(), order), extra });
  }

  /** Rewrites the open card when it has something new to say. */
  private showCard(card = this.card): void {
    if (!card?.at) return;
    const text = this.cardText(card), { at } = card;
    if (text === card.shown) return;
    card.shown = text;
    this.cardEdits = this.cardEdits.catch(() => {}).then(() => this.editCard(at, text)).catch(() => { card.shown = ''; });
  }
  private async editCard({ channel, ts }: Pick<SavedCard, 'channel' | 'ts'>, text: string): Promise<void> {
    const owner = this.owner();
    if (owner) await this.options.request(owner, '/v1/slack/update', { channel, ts, text });
  }

  private async removeCard({ channel, ts }: Pick<SavedCard, 'channel' | 'ts'>): Promise<void> {
    const owner = this.owner();
    if (owner) await this.options.request(owner, '/v1/slack/delete', { channel, ts });
  }

  private dropCard(): void {
    clearTimeout(this.cardTimer);
    this.card = this.cardTimer = this.cardPost = undefined;
  }
  /** The card of the run that is ending; one whose order still waits for its turn stays, unless that is the one asked for. */
  private takeCard(live = true): LiveCard | undefined {
    const card = this.card;
    if (card?.live !== live) return undefined;
    card.ended = true;
    this.dropCard();
    return card;
  }

  /** Pi drops the messages that wait when a run is stopped, and hands over the others in the sequence he wrote them: the card of an order that never got its turn is closed, not left open. */
  private dropWaiting(): void {
    const posted = this.cardPost;
    void this.closeCard(this.takeCard(false), posted, 'interrupted');
  }

  /** Closes a card for good, or leaves it waiting for the jobs its order still has. */
  private async endCard({ channel, ts, order, since }: SavedCard, how: Outcome): Promise<void> {
    const jobs = openJobs(this.saved(), order), end = closedCard(how, { order, ms: this.options.now() - since, jobs });
    await this.writeEnd({ channel, ts, order, since, ...(jobs ? { waiting: true } : {}), end });
  }
  /** A card's last text is saved before Slack gets it, so a Slack that is down gets it later: once more here, then at the next start. */
  private async writeEnd(card: SavedCard): Promise<void> {
    const key = card.order.ts!;
    this.keep(orders => { orders.cards[key] = card; });
    const write = () => this.cardEdits = this.cardEdits.catch(() => {}).then(async () => {
      if (this.saved().cards[key] !== card) return;
      await (card.end ? this.editCard(card, card.end) : this.removeCard(card));
      this.keep(orders => { if (card.waiting) delete card.end; else delete orders.cards[key]; });
    });
    try { await write(); }
    catch { this.options.schedule(() => { write().catch(error => this.options.warn(`Slack order card not closed: ${error instanceof Error ? error.message : String(error)}`)); }, CARD_RETRY_MS); }
  }
  private async closeCard(card: LiveCard | undefined, posted: Promise<void> | undefined, how: Outcome): Promise<void> {
    await posted;
    if (card?.at) await this.endCard(this.savedCard(card), how);
  }

  private progressThread(channel: string | null): string | null {
    const origin = this.aside?.channel === channel ? this.aside : this.answering;
    if (!origin || origin.channel !== channel) return null;
    if (origin.thread || !origin.ts || origin.tap || channel !== null && !origin.id) return origin.thread;
    origin.threaded = true;
    return origin.ts;
  }

  /** At the end of a run that received a Slack message, its final answer goes back to the DM. */
  /** Every finished assistant message: a text-only one is the reply so far to the Slack message of this run. */
  assistantSaid(message: AgentMessage): void {
    if (message.role !== 'assistant') return;
    const content = (message as { content?: unknown }).content;
    this.broke = message.stopReason === 'error';
    if (!this.answering) return;
    if (Array.isArray(content) && content.some(part => (part as { type?: string })?.type === 'toolCall')) return;
    const text = withoutCompactionBlocks(textContent(message.content, false));
    if (!text || this.broke) return;
    this.replied = text;
    if (this.stalled === this.answering) this.stalled = undefined;
  }

  /** His message goes from 👀 to ✅: it was answered. */
  private markDone({ id, ts }: Origin): void {
    const owner = this.owner();
    if (owner && id && ts) { void this.react(owner, id, ts, SEEN, true); void this.react(owner, id, ts, DONE); }
  }

  /** Posts under an order, where its replies go. */
  private async publishTo(order: Order, text: string): Promise<void> {
    const thread = threadOf(order);
    await this.publish(text, thread, order.channel, thread && (order.channel === null || order.thread === null) ? { broadcast: true } : {});
  }

  /** Posts what he is waiting for; false when Slack did not take it. */
  private async answer(answering: Origin, text: string, closing: boolean, after?: Promise<void>): Promise<boolean> {
    try {
      const dir = this.owner()?.dir;
      if (after) await after;
      if (this.owner()?.dir !== dir) throw new Error('Slack profile changed before delivery.');
      await this.publishTo(answering, text);
      this.answered(answering.channel);
      if (closing) this.markDone(answering);
      return true;
    }
    catch (error) {
      const warning = closing ? 'Slack final answer not sent' : 'Slack reply not sent';
      this.options.warn(`${warning}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async answerDuringHold(abortCause?: RunAbortCause): Promise<void> {
    if (!this.answering) return;
    if (abortCause || this.replied || this.woken || this.sentToOrigin && !this.broke) await this.finishOrder(abortCause ? CONTEXT_ABORT : '');
    else this.stalled ??= this.answering;
  }

  /** The turn began with the end of a job of the order, which has no reply yet: the end is what he waits for. */
  private get woken(): boolean { return !this.slackStarted && this.endings.size > 0; }

  /** What the run has for the order it answers; the run no longer answers it. `died`: an order it dropped before. */
  private takeOrder() {
    const { answering, replied, delivered, sentToOrigin, stalled, resumedOwed } = this, orders = [...this.endings.values()], ends = this.takeEnds();
    this.answering = this.claimed = this.taskOrigin = this.slackStarted = this.stalled = undefined; this.foreignEnd = false; this.resumedOwed = false; this.replied = this.delivered = this.sentToOrigin = ''; this.handed = replied || delivered;
    return { answering: answering!, replied, delivered, spoken: sentToOrigin || delivered, sentToOrigin, orders, ends, died: stalled === answering ? undefined : stalled, resumedOwed };
  }

  /** An answer may name pull requests that are still open: the order is kept with them, so `merged` knows whose thread waits. An answer about one takes it over; a list of several only fills those no order named. */
  private awaitPrs(order: Origin, text: string): void {
    const keys = linkedPrs(text);
    const named = orderOf(order);
    if (keys.length) this.keep(({ prs }) => { for (const key of keys) if (keys.length === 1 || !prs[key] || sameOrder(prs[key].order, named)) prs[key] = { order: named, at: this.options.now() }; });
  }

  /** Tells him, under the order whose answer named it, that a pull request went in; not when a later answer already covered that. What Slack refuses, or what the run in that thread may still say itself, stays for the next pass. */
  async merged(done: readonly MergedPr[]): Promise<void> {
    const news = new Map<string, { order: Order; prs: MergedPr[] }>(), over: string[] = [];
    for (const pr of done) {
      const named = this.saved().prs[pr.key];
      if (!named) continue;
      if (named.at >= pr.at) { over.push(pr.key); continue; }
      if (this.answering && this.answering.channel === named.order.channel && threadOf(this.answering) === threadOf(named.order)) continue;
      const key = orderKey(named.order), { prs } = news.get(key) ?? news.set(key, { order: named.order, prs: [] }).get(key)!;
      prs.push(pr);
    }
    for (const { order, prs } of news.values()) {
      try { await this.publishTo(order, mergedPost(prs)); over.push(...prs.map(({ key }) => key)); }
      catch (error) { this.options.warn(`Slack merge notice not sent: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (over.length) this.keep(({ prs }) => { for (const key of over) delete prs[key]; });
  }

  /** Gives an order its reply, unless he has it, and that covers the ends its turn saw; without a reply, the ends themselves. Undefined when he was told nothing. */
  private async give({ answering, delivered, spoken, sentToOrigin, orders, ends, died }: ReturnType<SlackBridge['takeOrder']>, said: string, posted?: Promise<void>): Promise<Outcome | undefined> {
    if (died) await this.answer(died, EMPTY_RUN, true, posted);
    if (answering) this.awaitPrs(answering, [delivered, said].join('\n'));
    let how: Outcome | undefined;
    if (said) {
      this.owed = undefined;
      const has = said === delivered || sameAnswer(sentToOrigin, said);
      if (has) this.markDone(answering);
      how = await this.settle(ends, has || this.answer(answering, said, true, posted)) ? 'done' : 'failed';
    } else {
      const told: boolean[] = [];
      if (spoken) await this.settle(ends.filter(([, job]) => plainEnd(job.end!)), true);
      for (const order of orders) { const sent = await this.tell(order, posted); if (sent !== undefined) told.push(sent); }
      if (spoken || told.length) this.markDone(answering);
      how = told.includes(false) ? 'failed' : told.length ? endedAs(this.saved(), answering) : spoken ? 'done' : undefined;
    }
    return died ? 'failed' : how;
  }

  /** The run goes on without the order it answered: he gets what it has for him, or the `notice` that nothing more comes, and the card closes. */
  private async finishOrder(notice: string): Promise<void> {
    const posted = this.cardPost, card = this.takeCard(), order = this.takeOrder(), how = await this.give(order, notice ? '' : order.replied, posted);
    if (notice) await this.answer(order.answering, notice, true, posted);
    await this.closeCard(card, posted, notice ? 'failed' : how ?? endedAs(this.saved(), order.answering));
  }

  private finishHandoff(messages: readonly AgentMessage[], settledCleanly: boolean): boolean {
    const handoff = this.handoff;
    if (!handoff) return false;
    const input = messages.findIndex(message => message.role === 'user' && promptText(message) === handoff.text);
    if (input < 0) return false;
    this.handoff = undefined;
    if (!settledCleanly || this.owner()?.dir !== handoff.dir) return true;
    const reply = messages.findLastIndex(message => message.role === 'assistant');
    const last = messages[reply];
    if (reply <= input || last?.role !== 'assistant' || last.stopReason !== 'stop') return true;
    try { writeSlackCursor(handoff.dir, handoff.seq); }
    catch (error) { this.pollFailed(error); }
    return true;
  }

  /**
   * `quiet`: a wake that delivered nothing (heartbeat-report silentWake): its effects reach the wake log, its text reaches nobody; an `unverified` warning still does.
   * `wake`: the host's heartbeat says this run is a wake, also when its opener is not the wake prompt (the continuation after a self-reload).
   */
  async runEnded(messages: readonly AgentMessage[], unverified?: string, quiet = false, settledCleanly = true, wake = false, abortCause?: RunAbortCause): Promise<void> {
    this.runGeneration++; this.runAbort?.abort(); this.runAbort = undefined;
    const posted = this.card?.live ? this.cardPost : undefined, card = this.takeCard(), stop = messages.findLast(message => message.role === 'assistant')?.stopReason;
    this.ending++;
    try {
      const how = await this.deliverEnd(messages, { unverified, quiet, settledCleanly, wake, abortCause, posted, failed: stop === 'error' });
      await this.closeCard(card, posted, stop === 'aborted' && !abortCause ? 'interrupted' : how);
    } finally { this.ending--; }
    for (const other of Object.values(this.saved().cards)) if (other.waiting && !openJobs(this.saved(), other.order)) await this.endCard(other, endedAs(this.saved(), other.order));
  }

  private failureText(messages: readonly AgentMessage[], held = ''): string {
    const { failover, quotaBack, now, restarting } = this.options;
    return classifyFailureText(messages, { failover, quotaBack, now, restarting, held });
  }

  /** Sends the run's answer where it belongs, or what he is owed when it has none, and says how its order came out. */
  private async deliverEnd(messages: readonly AgentMessage[], { unverified, quiet, settledCleanly, wake, abortCause, posted, failed }: { unverified?: string; quiet: boolean; settledCleanly: boolean; wake: boolean; abortCause?: RunAbortCause; posted?: Promise<void>; failed: boolean }): Promise<Outcome> {
    const handoffTurn = this.finishHandoff(messages, settledCleanly);
    const { handed, whatsapp } = this, order = this.takeOrder(), { answering, delivered, spoken } = order, ready = order.replied === delivered ? '' : order.replied, waking = this.waking || wake, machineOnly = this.machineOnly === true;
    const repeat = this.continuationOnly === true && this.options.now() - this.lastAnswerAt <= RESUME_WINDOW_MS;
    this.machineOnly = undefined; this.continuationOnly = undefined;
    this.waking = false; this.whatsapp = false; this.handed = ''; this.aside = undefined;
    this.running = false;
    clearTimeout(this.workTimer); this.workTimer = undefined;
    const steps = this.work?.steps ?? 0, work = this.work, owner = this.owner();
    this.work = undefined;
    this.cutWake = waking ? { since: work?.since ?? this.options.now(), endedAt: this.options.now() } : undefined;
    if (work && steps && owner) try { recordRun(owner.dir, { start: work.since, end: this.options.now(), origin: work.origin, steps }); } catch {   }
    const hushed = quiet && waking && !answering && !unverified;
    const last = hushed ? '' : unverified ? `${unverified}${finalText(messages) ? `\n\n${finalText(messages)}` : ''}` : finalText(messages);
    const held = last || hushed ? '' : heldText(messages, [delivered, handed]), whole = (text: string) => [held, text].filter(Boolean).join('\n\n');
    this.refreshHome();
    if (answering) {
      this.lastFailure = '';
      const said = abortCause ? '' : last || ready, broke = this.failureText(messages, held);
      if (broke === RESTARTING) order.orders = [];
      const how = await this.give(order, said, posted);
      if (said) {
        if (owner && this.options.agents) this.live.answered(owner.dir, { at: this.options.now(), about: scrubSecrets(answering.about ?? ''), text: scrubSecrets(said).slice(0, SAID_CHARS) });
        return failed && last ? 'failed' : how!;
      }
      let notice = abortCause ? CONTEXT_ABORT : '';
      if (!notice) {
        const resumePrompt: ResumePrompt | undefined = answering.promptText
          ? { text: answering.promptText, thread: answering.thread, channel: answering.channel, ...(answering.id ? { id: answering.id } : {}), ...(answering.ts ? { ts: answering.ts } : {}) }
          : undefined;
        notice = await classifyAuthFailure(messages, {
          channel: 'slack',
          model: this.options.model,
          remoteLogin: this.options.remoteLogin,
          resumePrompt,
        });
      }
      if (!notice && order.resumedOwed) {
        if (!failed && !broke && how === 'done') { this.owed = undefined; return 'done'; }
        this.owed = orderOf(answering);
        return failed || broke ? 'failed' : how ?? 'done';
      }
      if (!notice && (held || spoken || !(machineOnly && how))) notice = broke || (machineOnly || how ? '' : EMPTY_RUN);
      if (notice) { this.owed = orderOf(answering); this.lastFailure = notice; await this.answer(answering, whole(notice), true, posted); return 'failed'; }
      return how ?? 'done';
    }
    if (!waking) {
      let text = this.owner()?.bot || handoffTurn || whatsapp || repeat && !(this.owed === 'terminal' && last) || !this.options.everyAnswer?.() ? '' : machineOnly ? this.failureText(messages) : last || this.failureText(messages, held);
      if (!whatsapp && this.options.everyAnswer?.() && !last) {
        const authNotice = await classifyAuthFailure(messages, {
          channel: 'slack',
          model: this.options.model,
          remoteLogin: this.options.remoteLogin,
        });
        if (authNotice) text = authNotice;
      }
      if (machineOnly && text === this.lastFailure) text = '';
      else this.lastFailure = text;
      if (text && !machineOnly) this.owed = text !== last ? 'terminal' : undefined;
      if (text) try { await this.publish(whole(text), null, null); this.answered(null); this.carriedOn ||= !!last && !machineOnly; }
      catch (error) { this.lastFailure = ''; this.options.warn(`Answer not sent to Slack: ${error instanceof Error ? error.message : String(error)}`); }
      return 'done';
    }
    const text = last;


    if (!text && !wakeEffects(messages).length) { this.wakeTopic = ''; return 'done'; }
    const topic = text.trim().replace(/^(?:proponho|sugiro)\s+/i, '').replace(/[.!?]+$/, '') || this.wakeTopic;
    this.wakeTopic = '';
    try {
      const post = await this.publish(wakeLogPost({ start: work?.since ?? this.options.now(), end: this.options.now(), steps, messages, report: text }), null, WAKE_LOG_CHANNEL);
      if (owner && post.channel) try { for (const ts of post.timestamps ?? [post.ts]) rememberWake(owner.dir, post.channel, ts, topic, this.options.now()); }
      catch (error) { this.options.warn(`Wake post not recorded: ${error instanceof Error ? error.message : String(error)}`); }
      return 'done';
    }
    catch (error) {
      if (!(error instanceof Error && error.message.startsWith('Unknown Slack channel'))) { this.options.warn(`Wake log not sent to Slack: ${error instanceof Error ? error.message : String(error)}`); return 'done'; }
    }
    const channel = text ? wakeChannel(messages, areasOf(this.owner())) : undefined;
    if (!text || channel === undefined) return 'done';
    try {
      const post = await this.publish(`*Wake* · ${text}`, null, channel);
      if (owner && post.channel) try { for (const ts of post.timestamps ?? [post.ts]) rememberWake(owner.dir, post.channel, ts, topic, this.options.now()); }
      catch (error) { this.options.warn(`Wake post not recorded: ${error instanceof Error ? error.message : String(error)}`); }
    } catch (error) { this.options.warn(`Wake report not sent to Slack: ${error instanceof Error ? error.message : String(error)}`); }
    return 'done';
  }

  /**
   * Posts a gated call to the operator's DM with Aprovar/Negar buttons; a tap (relayed by the service as that reply) or
   * their `aprovar`/`negar` in its thread decides it. Best effort: the terminal `/approve` keeps working when Slack is down.
   */
  async askApproval(request: ApprovalRequest): Promise<boolean> {
    const now = this.options.now();
    for (const [ts, post] of this.approvals) if (post.request.expires <= now) this.approvals.delete(ts);
    const minutes = Math.max(1, Math.round((request.expires - now) / 60_000));
    const full = request.detail ? `\`\`\`${request.detail.replaceAll('```', '`\u200b``')}\`\`\`\n` : '';
    const why = `${request.reason ? `*Motivo:* ${request.reason}\n` : ''}${request.targets?.length ? `*Alvo:* ${request.targets.slice(0, 5).map(t => `\`${t}\``).join(', ')}${request.targets.length > 5 ? ` e mais ${request.targets.length - 5}` : ''}\n` : ''}`;
    const head = `⏸ *Aprovação pendente* · ${request.label}: ${request.summary}\n${why}${full}`, tail = `(vale ${minutes} min). Aprova só esta chamada, uma vez.`;
    const session = request.sessionAllow && request.allowSession ? request.sessionAllow : undefined;
    const scope = session ? `\n*Aprovar nesta sessão* libera só \`${session}\` até a sessão reiniciar; deploy, produção, gastos, mensagens a terceiros e credenciais continuam pedindo a cada chamada.\n` : ' ';
    try {
      let ts: string, channel: string | undefined;
      try { ({ ts, channel } = await this.send(`${head}Toque em *Aprovar* ou *Negar*, ou responda *aprovar*/*negar* nesta thread ${tail}${session ? scope.trimEnd() : ''}`, null, null, { approval: true, ...(session ? { sessionAllow: session } : {}) })); }
      catch (error) {

        if (!refused(error)) throw error;
        ({ ts, channel } = await this.send(`${head}Responda *aprovar* ou *negar* nesta thread ${tail}`));
      }
      this.approvals.set(ts, { request, channel: typeof channel === 'string' ? channel : null });
      this.refreshHome();
      this.options.schedule(() => void this.settled(request.token, 'expired'), Math.max(0, request.expires - now));
      return true;
    } catch (error) { this.options.warn(`Approval not posted to Slack: ${error instanceof Error ? error.message : String(error)}`); return false; }
  }

  /** The call of an approval post stopped waiting outside Slack (terminal, a newer call, expiry): the post says so. */
  settled(token: string, outcome: Settled, via?: string): Promise<unknown> {
    const found = [...this.approvals].find(([, post]) => post.request.token === token);
    if (!found) return this.settling;
    this.approvals.delete(found[0]);
    this.refreshHome();
    const where = via && (outcome === 'approved' || outcome === 'denied') ? `${outcome === 'approved' ? '\u2705 *Aprovado' : '\u{1f6ab} *Negado'} no ${via}*` : undefined;
    return this.retire(found[0], found[1], outcome, where);
  }

  /** Settles pending post rewrites (tests). */
  idle(): Promise<unknown> { return this.settling; }

  /** Rewrites the post without its buttons; a service without `update` (or a post without its DM id) gets a thread reply. */
  private retire(ts: string, { request, channel }: Post, outcome: keyof typeof SETTLED_TEXT, head = SETTLED_TEXT[outcome]): Promise<unknown> {
    const text = `${head} \u00b7 ${request.label}: ${request.summary}`;
    const owner = this.owner();
    this.settling = this.settling.then(async () => {
      try {
        if (!owner || !channel) throw new Error('no DM id');
        await this.options.request(owner, '/v1/slack/update', { channel, ts, text });
      } catch {
        try { await this.send(text, ts); }
        catch (error) { this.options.warn(`Approval post not updated on Slack: ${error instanceof Error ? error.message : String(error)}`); }
      }
    });
    return this.settling;
  }

  private async decided(ts: string, approve: boolean, session = false): Promise<void> {
    const post = this.approvals.get(ts)!, { request } = post;
    if (session && !(request.sessionAllow && request.allowSession)) {
      try { await this.send('Essa chamada n\u00e3o aceita libera\u00e7\u00e3o de sess\u00e3o; responda *aprovar* ou *negar*.', ts); } catch {   }
      return;
    }
    this.approvals.delete(ts);
    this.refreshHome();
    const done = request.expires > this.options.now() && (session ? request.allowSession!() : request.decide(approve));
    if (done) await this.retire(ts, post, session ? 'phone-session' : approve ? 'phone-approved' : 'phone-denied');
    if (done && request.onPhone) {
      let reply: string;
      try { reply = await request.onPhone(approve); } catch (error) { reply = `Falhou: ${error instanceof Error ? error.message : String(error)}`; }
      try { await this.send(reply, ts); } catch {   }
      return;
    }
    const reply = !done ? 'Essa aprovação já expirou ou foi decidida; nada rodou por ela.' : session ? `Aprovado e liberado nesta sess\u00e3o (s\u00f3 \`${request.sessionAllow}\`): ${request.summary}. Vou rodar agora.` : approve ? `Aprovado: ${request.summary}. Vou rodar agora.` : `Negado: ${request.summary}. Não vou rodar.`;
    try { await this.send(reply, ts); } catch {   }
    if (!done) return;
    const note = session ? `aprovou no celular e liberou nesta sess\u00e3o s\u00f3 \`${request.sessionAllow}\`: ${request.summary}. Rode de novo exatamente a mesma chamada.` : approve ? `aprovou no celular: ${request.summary}. Rode de novo exatamente a mesma chamada, uma vez.` : `negou no celular: ${request.summary}. Não rode nem tente de novo.`;
    this.pi.sendUserMessage(`${SLACK_PREFIX}(aprovação) O operador ${note}`, { deliverAs: 'steer' });
  }

  /**
   * Posts under a topic: the first post of a `topic` opens a message in the channel, later ones reply in its thread,
   * so one subject (a PR, a long task) keeps its history together. Topics last two weeks.
   */
  async post(text: string, channel: string | null, topic?: string, options: { broadcast?: true; choices?: readonly string[] } = {}): Promise<{ parts: number; ts: string; thread: string; channelId?: string; timestamps: string[] }> {
    const owner = this.owner();
    const sameChannel = this.answering?.channel === channel;
    const choices = options.choices ? { choices: options.choices } : {};
    const format = (sent: { parts: number; ts: string; channel?: string; timestamps?: string[] }, thread: string) => ({
      parts: sent.parts,
      ts: sent.ts,
      thread,
      ...(sent.channel ? { channelId: sent.channel } : {}),
      timestamps: Array.isArray(sent.timestamps) && sent.timestamps.length ? sent.timestamps : sent.ts ? [sent.ts] : [],
    });
    if (!topic || !owner) {
      const thread = this.progressThread(channel);
      const broadcast = options.broadcast && thread && channel === null ? true : undefined;
      const sent = await this.publish(text, thread, channel, broadcast ? { ...choices, broadcast } : choices);
      return format(sent, thread ?? sent.ts);
    }
    const sent = await this.inTopic(owner.dir, topic, channel, open => {
      const broadcast = (open || sameChannel) && options.broadcast;
      return this.publish(text, open, channel, broadcast ? { ...choices, broadcast } : choices);
    });
    return format(sent, sent.thread);
  }

  /** Posts in the thread of a topic, or opens it. The file is read again once Slack answered: another topic may have opened meanwhile. */
  private async inTopic<T extends { ts: string }>(dir: string, topic: string, channel: string | null, post: (open: string | null) => Promise<T>): Promise<T & { thread: string }> {
    const now = this.options.now(), open = openTopic(dir, topic, channel, now) ?? null;
    const sent = await post(open);
    if (!open) keepTopic(dir, topic, channel, sent.ts, now);
    return { ...sent, thread: open ?? sent.ts };
  }

  /**
   * A slack_send: without a channel it goes where the work is (the area of its topic, else of the repos this run
   * touched), unless the run answers his DM; `dm` forces the DM. A reply in a thread also shows in the conversation,
   * so he sees every report without opening threads.
   */
  async report(text: string, channel?: string, topic?: string, files: readonly string[] = [], choices?: readonly string[]): Promise<{ channel: string | null; channelId?: string; ts: string; thread: string; timestamps: string[] }> {
    const named = channel ?? this.workChannel(topic), to = named === 'dm' ? null : named;
    const opts = { broadcast: true as const, ...(choices ? { choices } : {}) }, aside = this.aside?.channel === to ? this.aside : undefined;
    let posted = to;
    let sent: { parts: number; ts: string; thread: string; channelId?: string; timestamps: string[] };
    try { sent = await this.post(text, to, aside ? undefined : topic, opts); }
    catch (error) {
      if (to === null || !(error instanceof Error && error.message.startsWith('Unknown Slack channel'))) throw error;
      posted = null;
      sent = await this.post(`*#${to}* (esse canal não está configurado, então veio para cá)\n${text}`, null, topic, opts);
    }
    if (aside) { if (this.aside === aside) this.aside = undefined; }
    else if (this.answering && posted === this.answering.channel) { this.sentToOrigin = text; this.awaitPrs(this.answering, text); await this.settle(this.takeEnds(), true); }
    for (const path of files) await this.attach(path, sent.thread, posted);
    return { channel: posted, ...(sent.channelId ? { channelId: sent.channelId } : {}), ts: sent.ts, thread: sent.thread, timestamps: sent.timestamps };
  }

  /** A generated file under the post that explains it, in the same thread. */
  private async attach(path: string, threadTs: string, channel: string | null): Promise<void> {
    const owner = this.owner();
    if (!owner) throw new Error('No active profile.');
    try { await this.options.request(owner, '/v1/slack/upload', { path, threadTs, ...(channel ? { channel } : {}) }); }
    catch (error) {

      const why = error instanceof HttpError && error.status === 502 ? 'Slack or the service refused it (any file up to 50 MB at an absolute path in /tmp, ~/projetos, ~/scratch, ~/Downloads or ~/Documents, never a credential file or a text holding a secret; the Slack app needs the files:write scope)' : error instanceof Error ? error.message : String(error);
      throw new Error(`The message was sent, but the file ${path} was not: ${why}`);
    }
  }

  private workChannel(topic?: string): string | null {
    const order = this.aside ?? this.answering;
    if (order) return order.channel;
    const areas = areasOf(this.owner());
    return ((topic ? areaOfRepo(areas, topic) : undefined) ?? areaOfWork(areas, ...this.touched))?.channel ?? null;
  }

  /** A post the agent wants to make (a final answer, a wake report, slack_send): always one whole message. */
  private async publish(text: string, threadTs: string | null, channel: string | null, options: { broadcast?: true; choices?: readonly string[] } = {}): Promise<{ parts: number; ts: string; channel?: string; timestamps?: string[] }> {
    return this.send(text, threadTs, channel, options);
  }

  /** The plan card last posted in the DM, so a later send of the same plan updates it. */
  private planCard: { shape: string; ts: string; channel: string } | undefined;

  /** To the operator's DM, or with `channel` to that configured project channel. */
  async send(text: string, threadTs: string | null = null, channel: string | null = null, options: { approval?: true; broadcast?: true; sessionAllow?: string; choices?: readonly string[]; commands?: readonly string[] } = {}): Promise<{ parts: number; ts: string; channel?: string; timestamps?: string[] }> {
    const owner = this.owner();
    if (!owner) throw new Error('No active profile.');
    try {
      const plan = channel === null && !threadTs && !options.approval && !options.choices && !options.commands ? extractPlan(text) : undefined;
      const card = plan && this.planCard?.shape === planShape(plan.plan) ? this.planCard : undefined;
      if (card && plan && canCard(plan)) {
        const moved = await this.options.request(owner, '/v1/slack/plan', { channel: card.channel, ts: card.ts, text }).then(() => true, () => false);
        if (moved) {
          this.options.sent(channel, text);
          return { parts: 1, ts: card.ts, channel: card.channel };
        }
        this.planCard = undefined;
      }
      let result: { parts: number; ts: string; channel?: string; timestamps?: string[] };
      try {
        result = await this.options.request(owner, '/v1/slack/send', { text, threadTs, ...(channel ? { channel } : {}), ...options }) as { parts: number; ts: string; channel?: string; timestamps?: string[] };
      } catch (error) {
        if (error instanceof HttpError && error.status === 400 && options.commands && channel === null) {
          const { commands: _dropped, ...rest } = options;
          result = await this.options.request(owner, '/v1/slack/send', { text, threadTs, ...rest }) as { parts: number; ts: string; channel?: string; timestamps?: string[] };
        } else {
          throw error;
        }
      }
      if (plan && canCard(plan) && result.ts && result.channel && /^D/.test(result.channel)) this.planCard = { shape: planShape(plan.plan), ts: result.ts, channel: result.channel };
      this.options.sent(channel, text);
      return result;
    }
    catch (error) {
      if (error instanceof HttpError) throw new Error(error.status === 404 ? 'The assistant service has no Slack chat (no bot token configured).' : error.status === 503 ? 'Slack bot token not configured.' : error.status === 400 && channel ? `Unknown Slack channel "${channel}": it is not in the service's slack.channels.` : `Slack send failed (HTTP ${error.status}).`);
      throw error;
    }
  }

  /** Reads Slack channel or thread history on demand via the assistant service. */
  async readHistory(params: { channel: string; thread_ts?: string; limit?: number; before?: string; after?: string }): Promise<{ messages: SlackHistoryItem[]; hasMore: boolean }> {
    const owner = this.owner();
    if (!owner) throw new Error('No active profile.');
    const path = params.thread_ts ? '/v1/slack/thread' : '/v1/slack/history';
    const limit = Math.max(1, Math.min(READ_HISTORY_MAX, Math.trunc(params.limit ?? (params.thread_ts ? THREAD_HISTORY_LIMIT : CHANNEL_HISTORY_DEFAULT))));
    const body = {
      channel: params.channel,
      ...(params.thread_ts ? { thread: params.thread_ts } : {}),
      limit,
      ...(params.before ? { before: params.before } : {}),
      ...(params.after ? { after: params.after } : {}),
    };
    try {
      const res = await this.options.request(owner, path, body) as { messages?: SlackHistoryItem[]; hasMore?: boolean };
      return { messages: Array.isArray(res?.messages) ? res.messages : [], hasMore: res?.hasMore === true };
    } catch (error) {
      if (error instanceof HttpError) throw new Error(error.status === 403 ? 'Access denied: the operator cannot see that conversation, or this bot does not own the channel.' : error.status === 404 ? 'The assistant service does not support Slack history reads or has no Slack chat configured.' : error.status === 503 ? 'Slack bot token not configured.' : error.status === 400 ? 'Invalid Slack read parameters.' : `Slack read failed (HTTP ${error.status}).`);
      throw error;
    }
  }

  /** The ID of a channel given as slack_send takes it (`dm`, a project channel's name, with or without #) or already as an ID. */
  async channelIdOf(channel: string): Promise<string> {
    if (SLACK_CHANNEL_ID.test(channel)) return channel;
    const name = channel.replace(/^#/, '').toLowerCase(), { channels } = await this.listChannels();
    const found = channels.find(c => name === 'dm' ? c.isIm : !c.isIm && c.name === name);
    if (!found) throw new Error(`No readable Slack channel "${channel}". Readable: ${channels.map(c => c.isIm ? 'dm' : c.name).join(', ') || 'none'}.`);
    return found.id;
  }

  /** Lists readable Slack channels via the assistant service. */
  async listChannels(params: { types?: string; limit?: number } = {}): Promise<{ channels: SlackChannelEntry[] }> {
    const owner = this.owner();
    if (!owner) throw new Error('No active profile.');
    const body = {
      ...(params.types ? { types: params.types } : {}),
      ...(params.limit !== undefined ? { limit: Math.max(1, Math.min(READ_HISTORY_MAX, Math.trunc(params.limit))) } : {}),
    };
    try {
      const res = await this.options.request(owner, '/v1/slack/channels', body) as { channels?: SlackChannelEntry[] };
      return { channels: Array.isArray(res?.channels) ? res.channels : [] };
    } catch (error) {
      if (error instanceof HttpError) throw new Error(error.status === 403 ? 'Access denied to list Slack channels.' : error.status === 404 ? 'The assistant service does not support Slack channel listing or has no Slack chat configured.' : error.status === 503 ? 'Slack bot token not configured.' : error.status === 400 ? 'Invalid Slack channel list parameters.' : `Slack channel list failed (HTTP ${error.status}).`);
      throw error;
    }
  }

  /** Downloads a Slack file attachment by file ID via the assistant service, optionally transcribing audio locally. */
  async downloadFile(params: { file_id: string; channel?: string; transcribe?: boolean }): Promise<SlackDownloadResult> {
    const owner = this.owner();
    if (!owner) throw new Error('No active profile.');
    const body = {
      fileId: params.file_id,
      ...(params.channel ? { channel: params.channel } : {}),
    };
    let downloaded: { id?: string; name?: string; mimetype?: string; path?: string; bytes?: number };
    try {
      downloaded = await this.options.request(owner, '/v1/slack/download', body) as typeof downloaded;
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 403 || error.code === 'channel_not_visible' || error.code === 'file_not_visible' || error.code === 'slack_file_forbidden') {
          throw new Error(error.code === 'slack_file_forbidden'
            ? 'Access denied: Slack refused the file download (missing files:read permission or unauthorized file).'
            : 'Access denied: the operator cannot see any channel where this file is shared, or this bot does not own the channel.');
        }
        if (error.status === 404 || error.code === 'slack_file_not_found' || error.code === 'slack_file_deleted') {
          throw new Error(error.code === 'slack_file_not_found' || error.code === 'slack_file_deleted'
            ? `Slack file "${params.file_id}" was not found or has been deleted.`
            : 'The assistant service does not support Slack file downloads or has no Slack chat configured.');
        }
        if (error.status === 413 || error.code === 'file_too_large') {
          throw new Error(`Slack file "${params.file_id}" exceeds the 50 MB download size limit.`);
        }
        if (error.status === 503) throw new Error('Slack bot token not configured.');
        if (error.status === 400) throw new Error('Invalid Slack file download parameters.');
        const reason = error.code ? `: ${error.code}` : '';
        throw new Error(`Slack file download failed (HTTP ${error.status}${reason}).`);
      }
      throw error;
    }
    if (typeof downloaded?.path !== 'string' || !downloaded.path) {
      throw new Error('Slack file download returned no local path.');
    }
    const result: SlackDownloadResult = {
      fileId: typeof downloaded.id === 'string' && downloaded.id ? downloaded.id : params.file_id,
      name: typeof downloaded.name === 'string' && downloaded.name ? downloaded.name : params.file_id,
      mimetype: typeof downloaded.mimetype === 'string' && downloaded.mimetype ? downloaded.mimetype : 'application/octet-stream',
      path: downloaded.path,
      bytes: typeof downloaded.bytes === 'number' && Number.isFinite(downloaded.bytes) ? downloaded.bytes : 0,
    };
    if (result.mimetype.startsWith('audio/') && params.transcribe !== false) {
      try {
        const words = (await this.options.transcribe(result.path)).trim();
        if (words) result.transcript = words;
        else result.transcriptionNote = 'local transcription empty';
      } catch (error) {
        result.transcriptionNote = `local transcription failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    return result;
  }

  /** Executes a Slack message, reaction, pin, member, or emoji action via the assistant service, enforcing `slack.actions` policy gates. */
  async slackAction(params: SlackActionParams): Promise<SlackActionResult> {
    if (!isSlackActionAllowed(params.action, this.options.actionsPolicy?.())) {
      throw new Error(`Slack action "${params.action}" is disabled by configuration (slack.actions).`);
    }
    const owner = this.owner();
    if (!owner) throw new Error('No active profile.');
    const { action } = params;
    const isPinAction = action === 'pin' || action === 'unpin' || action === 'list_pins';
    const isEmojiAction = action === 'emoji_list';
    const requireChannel = (): string => {
      if (!isSlackChannelId(params.channel)) throw new Error(`Slack action "${action}" requires a valid Slack channel ID.`);
      return params.channel;
    };
    const requireTs = (): string => {
      if (!isSlackTs(params.ts)) throw new Error(`Slack action "${action}" requires a valid message ts.`);
      return params.ts;
    };
    const requireEmoji = (): string => {
      const normalized = (params.emoji ?? '').trim().replace(/^:+|:+$/g, '').toLowerCase();
      if (!/^[a-z0-9_+-]{1,40}$/.test(normalized)) throw new Error(`Slack action "${action}" requires a valid emoji name (e.g. white_check_mark).`);
      return normalized;
    };
    const requireUser = (): string => {
      if (!isSlackUserId(params.user)) throw new Error(`Slack action "${action}" requires a valid Slack user ID (e.g. U01234567).`);
      return params.user;
    };
    try {
      switch (action) {
        case 'edit': {
          const channel = requireChannel();
          const ts = requireTs();
          if (!params.text || !params.text.trim()) throw new Error('Slack action "edit" requires non-empty text.');
          await this.options.request(owner, '/v1/slack/update', { channel, ts, text: params.text });
          return { ok: true, action, channel, ts };
        }
        case 'delete': {
          const channel = requireChannel();
          const ts = requireTs();
          await this.options.request(owner, '/v1/slack/delete', { channel, ts });
          return { ok: true, action, channel, ts };
        }
        case 'react':
        case 'unreact': {
          const channel = requireChannel();
          const ts = requireTs();
          const emoji = requireEmoji();
          await this.options.request(owner, '/v1/slack/react', { channel, ts, name: emoji, remove: action === 'unreact' });
          return { ok: true, action, channel, ts, emoji };
        }
        case 'reactions': {
          const channel = requireChannel();
          const ts = requireTs();
          const res = await this.options.request(owner, '/v1/slack/reactions', { channel, ts }) as { reactions?: SlackReactionEntry[] };
          return { ok: true, action, channel, ts, reactions: Array.isArray(res?.reactions) ? res.reactions : [] };
        }
        case 'pin': {
          const channel = requireChannel();
          const ts = requireTs();
          await this.options.request(owner, '/v1/slack/pin', { channel, ts });
          return { ok: true, action, channel, ts };
        }
        case 'unpin': {
          const channel = requireChannel();
          const ts = requireTs();
          await this.options.request(owner, '/v1/slack/unpin', { channel, ts });
          return { ok: true, action, channel, ts };
        }
        case 'list_pins': {
          const channel = requireChannel();
          const res = await this.options.request(owner, '/v1/slack/pins', { channel }) as { pins?: SlackPinEntry[] };
          return { ok: true, action, channel, pins: Array.isArray(res?.pins) ? res.pins : [] };
        }
        case 'member_info': {
          const user = requireUser();
          const res = await this.options.request(owner, '/v1/slack/member', { user }) as { member?: SlackMemberEntry };
          if (!res?.member || typeof res.member !== 'object') throw new Error(`Slack user "${user}" not found.`);
          return { ok: true, action, member: res.member };
        }
        case 'emoji_list': {
          const res = await this.options.request(owner, '/v1/slack/emojis', { limit: EMOJI_LIST_MAX_LINES }) as { emojis?: unknown; total?: unknown; truncated?: unknown };
          if (Array.isArray(res?.emojis)) {
            const parsed: SlackEmojiEntry[] = [];
            for (const item of res.emojis) {
              if (!item || typeof item !== 'object') continue;
              const entry = item as { name?: unknown; alias?: unknown };
              if (typeof entry.name !== 'string' || !entry.name) continue;
              parsed.push(typeof entry.alias === 'string' && entry.alias ? { name: entry.name, alias: entry.alias } : { name: entry.name });
            }
            const emojis = parsed.slice(0, EMOJI_LIST_MAX_LINES);
            const total = typeof res.total === 'number' && Number.isSafeInteger(res.total) && res.total >= emojis.length ? res.total : parsed.length;
            const truncated = typeof res.truncated === 'boolean' ? res.truncated || total > emojis.length : total > emojis.length;
            return { ok: true, action, emojis, total, truncated };
          }
          if (res?.emojis && typeof res.emojis === 'object') {
            const parsed: SlackEmojiEntry[] = [];
            for (const [key, value] of Object.entries(res.emojis as Record<string, unknown>)) {
              if (!key || typeof value !== 'string' || !value) continue;
              if (value.startsWith('alias:')) {
                const alias = value.slice(6);
                parsed.push(alias ? { name: key, alias } : { name: key });
              } else {
                parsed.push({ name: key });
              }
            }
            parsed.sort((a, b) => a.name.localeCompare(b.name));
            const emojis = parsed.slice(0, EMOJI_LIST_MAX_LINES);
            return { ok: true, action, emojis, total: parsed.length, truncated: parsed.length > emojis.length };
          }
          return { ok: true, action, emojis: [], total: 0, truncated: false };
        }
      }
    } catch (error) {
      if (error instanceof HttpError) {
        if (isPinAction && (error.code === 'slack_missing_pin_scope' || error.code === 'slack_missing_scope')) {
          throw new Error(PIN_SCOPE_ERROR);
        }
        if (isEmojiAction && (error.code === 'slack_missing_emoji_scope' || error.code === 'slack_missing_scope')) {
          throw new Error(EMOJI_SCOPE_ERROR);
        }
        if (error.code === 'slack_user_not_found') {
          throw new Error(`Slack user "${params.user ?? ''}" not found.`);
        }
        if (error.status === 403) throw new Error('Access denied: this bot does not own the channel or the operator cannot see it.');
        if (error.status === 404) throw new Error('The assistant service does not support this Slack action or has no Slack chat configured.');
        if (error.status === 503) throw new Error('Slack bot token not configured.');
        if (error.status === 400) throw new Error(`Invalid parameters for Slack action "${action}".`);
        const reason = error.code ? `: ${error.code}` : '';
        throw new Error(`Slack action "${action}" failed (HTTP ${error.status}${reason}).`);
      }
      if (isPinAction && error instanceof Error && /missing_scope|slack_missing_pin_scope/.test(error.message)) {
        throw new Error(PIN_SCOPE_ERROR);
      }
      if (isEmojiAction && error instanceof Error && /missing_scope|slack_missing_emoji_scope/.test(error.message)) {
        throw new Error(EMOJI_SCOPE_ERROR);
      }
      throw error;
    }
  }

  /** An answer the operator received in `channel` (a run's final answer, or a slack_send), for the scoreboard. */
  answered(channel: string | null): void { this.lastAnswerAt = this.options.now(); this.measure(dir => recordAnswer(dir, channel, this.options.now())); }

  /** The scoreboard's log never gets in the way of a message. */
  private measure(write: (dir: string) => void): void {
    const owner = this.owner();
    try { if (owner) write(owner.dir); } catch (error) { this.options.warn(`Slack metrics not recorded: ${error instanceof Error ? error.message : String(error)}`); }
  }
}

/** Wires the bridge into Pi: polling per session, replies at run end, and the `slack_send` tool. */
export function registerSlackBridge(pi: ExtensionAPI, owner: () => SlackOwner | undefined, sent: (channel: string | null, text: string) => void = () => {},
  options: { quickReply?: (registry: ModelRegistry, ...said: Parameters<QuickReply>) => Promise<string>; sideQuestion?: (registry: ModelRegistry, question: string, working: string, model: Model<Api> | undefined, cwd: string) => Promise<string>; request?: Request; transcribe?: (path: string) => Promise<string>; accepting?: () => boolean; items?: () => HomeWork; pending?: () => readonly Reported[]; wordBudgets?: WordBudgets; deferEnd?: boolean; economy?: () => Economy | undefined; everyAnswer?: () => boolean; quotaBack?: () => number | undefined; mirrorJobs?: () => boolean; agents?: SlackBridge['options']['agents']; toWorker?: (id: string, text: string) => Promise<boolean>; proactivityPaused?: () => boolean; homeLinks?: () => HomeLink[] | undefined; heartbeatStatus?: CommandState['heartbeatStatus']; setHeartbeatPaused?: CommandState['setHeartbeatPaused']; wakeNow?: CommandState['wakeNow']; onInbound?: (channel: string | null, at: number) => void; onPassiveEvent?: (text: string, at: number) => void; taskThreadAfterMs?: () => number | undefined; actionsPolicy?: () => SlackActionsPolicy | undefined; eventsPolicy?: () => SlackEventsPolicy | undefined; queueConfig?: () => QueueConfig | undefined; setQueueMode?: (surface: QueueSurface, mode: QueueMode) => QueueMode; memoryUndo?: (command: UndoCommand) => string; remoteLogin?: RemoteLoginManager; supervision?: RemoteSupervision } = {}): SlackBridge {
  let abort: () => boolean = () => false, idle: () => boolean = () => false;
  let warn: (text: string) => void = () => {};
  let model: string | undefined;
  let cwd = process.cwd();
  const named = (m: { provider: string; id: string } | undefined) => m ? `${m.provider}/${m.id}` : undefined;
  let registry: { getAvailable(): readonly ModelRef[]; find(provider: string, id: string): unknown; authStorage?: AuthStorageLike } | undefined;
  let selected: Parameters<typeof getSupportedThinkingLevels>[0] | undefined;
  const ownsLogin = !options.remoteLogin;
  const remoteLogin = options.remoteLogin ?? new RemoteLoginManager({
    authStorage: () => registry?.authStorage,
    onUpdated: (provider, meta) => pi.events?.emit?.('pi:auth:updated:v1', { provider, activate: true, skipPendingResume: meta.skipPendingResume }),
    onBackgroundComplete: event => { void bridge.handleBackgroundLogin(event); },
  });
  const bridge = new SlackBridge(pi, owner, {
    warn: text => warn(text), sent, model: () => model, abort: () => abort(), idle: () => idle(),
    restarting: () => selfRestartPending(getAgentDir(), process.pid, Date.now()),
    thinking: () => selected ? { level: pi.getThinkingLevel(), levels: getSupportedThinkingLevels(selected) } : undefined,

    setThinking: level => { pi.setThinkingLevel(level as never); return pi.getThinkingLevel(); },
    models: () => registry?.getAvailable().map(m => ({ provider: m.provider, id: m.id })) ?? [],

    select: async ({ provider, id }) => { const found = registry?.find(provider, id); return found ? pi.setModel(found as never) : false; },
    remoteLogin,
    ...options,
    quickReply: options.quickReply && ((...said) => options.quickReply!(registry as unknown as ModelRegistry, ...said)),
    sideQuestion: options.sideQuestion && ((question, working) => options.sideQuestion!(registry as unknown as ModelRegistry, question, working, selected as Model<Api> | undefined, cwd)),
  });
  let unsubInvalidated: (() => void) | undefined;
  pi.on('session_start', (_event, ctx) => {
    abort = () => { if (ctx.isIdle()) return false; ctx.abort(); return true; };
    idle = () => ctx.isIdle();
    warn = text => ctx.ui.notify(text, 'warning');
    cwd = ctx.cwd;
    model = named(ctx.model); selected = ctx.model; registry = ctx.modelRegistry as typeof registry;
    unsubInvalidated?.();
    const unsub = pi.events?.on?.('pi:auth:invalidated:v1', payload => {
      void bridge.notifyAuthInvalidated((payload ?? {}) as { provider?: unknown; reason?: unknown; at?: unknown });
    });
    unsubInvalidated = typeof unsub === 'function' ? unsub : undefined;
    bridge.start();
  });

  pi.on('model_select', event => { model = named(event.model); selected = event.model; bridge.modelSelected(); });
  pi.on('session_shutdown', () => { unsubInvalidated?.(); unsubInvalidated = undefined; if (ownsLogin) remoteLogin.stop(); bridge.stop(); warn = () => {}; });
  pi.on('message_end', ({ message }) => {
    const text = promptText(message);
    if (text !== undefined) bridge.sawUserMessage(text, message);
    else if (message.role === 'custom' && message.customType === SLACK_EVENT_TYPE) return;
    else if (message.role === 'custom' && message.customType === REPORT_TYPE) bridge.sawReportNotice(textContent(message.content, false));
    else if (message.role === 'custom' && message.customType === RELOAD_RESUME) bridge.reloadResumed();
    else if (message.role === 'custom' && kindOf('', message.customType) === 'machine') void bridge.deliverReady('machine');
    else bridge.assistantSaid(message);
  });
  pi.on('agent_start', () => bridge.runStarted(options.deferEnd));
  pi.on('tool_execution_start', event => bridge.toolStarted(event.toolName, event.args, event.toolCallId));
  pi.on('tool_execution_end', event => bridge.toolEnded(event.toolName, textContent(event.result?.content, false), event.result?.details, event.toolCallId));
  pi.on('agent_end', event => { if (!options.deferEnd) return bridge.runEnded(event.messages); });
  pi.registerTool({
    name: 'slack_send', label: 'Message the operator on Slack', exposure: 'deferred', defaultActive: false,
    description: "Send a message to the operator on Slack; they read it on the phone. Use it to report finished work, progress on long tasks and blockers that need their decision, especially when they may be away; never post shell or subagent completions (commands, exit codes, test output), only what the work delivered. `channel` posts to a project channel by name, or `dm` for the DM. Omitted, it goes to the channel of the topic's area, else of the repos this run touched, else the DM; during a run started by his DM it answers there. Pass `dm` for general matters, urgent blockers and decisions. A post under a known topic replies in its thread and also shows in the conversation. A [Slack] or [Slack #channel] message that arrives while you are working: answer it here (same channel) and keep working, since a text-only reply ends the run. When the run started from a Slack message, its final answer goes back automatically: don't repeat it here. Keep each message within the channel's word budget (100 words by default); it always goes out whole, in one message. Style: open with the key outcome in **bold**, cite PRs and links as [PR #42](url) instead of bare URLs, at most 5 flat bullets, number options when asking for a choice; no Markdown tables.",
    parameters: Type.Object({
      text: Type.String({ minLength: 1, maxLength: 20000 }),
      channel: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9_-]{0,79}$', description: 'Project channel name without #, or dm; omit to follow the work.' })),
      files: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 4, description: 'Absolute paths of generated files (in /tmp, ~/projetos, ~/scratch, ~/Downloads or ~/Documents) (pictures, PDF, Markdown, CSV, ZIP...; 50 MB each; credential files and texts holding secrets are refused) to attach under the message.' })),
      choices: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 75 }), { minItems: 2, maxItems: 5, description: 'One-tap answer buttons under the message (2-5 short labels, the recommended one first; a denial such as "N\u00e3o" or "Parar" shows in red). The tap comes back as his reply. Use when you ask him to pick.' })),
      topic: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: 'Short key of the task this post belongs to (e.g. denta-106, gx-issue-701). The first post with a topic opens it; later posts with the same topic reply in its thread.' })),
    }, { additionalProperties: false }),
    async execute(_id, params) {
      const { channel, channelId, ts, thread, timestamps } = await bridge.report(params.text, params.channel, params.topic, params.files, params.choices);
      bridge.answered(channel);
      const meta = [channelId ? `channelId=${channelId}` : '', ts ? `ts=${ts}` : '', timestamps.length > 1 ? `timestamps=${timestamps.join(',')}` : ''].filter(Boolean);
      const suffix = meta.length ? ` (${meta.join(', ')})` : '';
      const follows = bridge.finalFollows(channel) ? ` This run's final answer is posted there too: put in it only what this message lacks, never that you sent it. With nothing to add, answer only ${NOTHING_NEW}.` : '';
      return {
        content: [{ type: 'text', text: `Sent to ${channel ? `Slack #${channel}` : "the operator's Slack DM"}${suffix}.${follows}` }],
        details: { channel, ...(channelId ? { channelId } : {}), ts, thread, timestamps },
      };
    },
  });
  pi.registerTool({
    name: 'slack_action', label: 'Manage Slack messages, reactions, pins, members, and emojis', exposure: 'deferred', defaultActive: false,
    description: 'Edit or delete a bot message, add/remove/list emoji reactions, pin/unpin/list pinned messages, look up a Slack member profile, or list custom workspace emojis. Pass action (edit, delete, react, unreact, reactions, pin, unpin, list_pins, member_info, emoji_list). Pass channel (Slack channel ID such as C0123..., G0123..., or D0123...) for channel-scoped actions (all except member_info and emoji_list), ts for message-targeted actions, text for edit, emoji (e.g. white_check_mark) for react/unreact, and user (Slack user ID such as U0123...) for member_info.',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('edit'), Type.Literal('delete'),
        Type.Literal('react'), Type.Literal('unreact'), Type.Literal('reactions'),
        Type.Literal('pin'), Type.Literal('unpin'), Type.Literal('list_pins'),
        Type.Literal('member_info'), Type.Literal('emoji_list'),
      ], { description: 'Slack action to perform.' }),
      channel: Type.Optional(Type.String({ pattern: SLACK_CHANNEL_ID.source, description: 'Slack channel ID (e.g. C01234567, G01234567, D01234567). Required for all actions except member_info and emoji_list.' })),
      ts: Type.Optional(Type.String({ pattern: SLACK_TS.source, description: 'Target Slack message timestamp (required for edit, delete, react, unreact, reactions, pin, and unpin).' })),
      text: Type.Optional(Type.String({ minLength: 1, maxLength: 4000, description: 'Replacement message text (required for edit).' })),
      emoji: Type.Optional(Type.String({ pattern: '^:?[a-zA-Z0-9_+-]{1,40}:?$', description: 'Emoji name (required for react and unreact).' })),
      user: Type.Optional(Type.String({ pattern: SLACK_USER_ID.source, description: 'Slack user ID (e.g. U01234567). Required for member_info.' })),
    }, { additionalProperties: false }),
    async execute(_id, params) {
      const result = await bridge.slackAction(params);
      let text: string;
      switch (result.action) {
        case 'edit': text = `Edited message ${result.ts} in ${result.channel}.`; break;
        case 'delete': text = `Deleted message ${result.ts} in ${result.channel}.`; break;
        case 'react': text = `Added :${result.emoji}: reaction to ${result.ts} in ${result.channel}.`; break;
        case 'unreact': text = `Removed :${result.emoji}: reaction from ${result.ts} in ${result.channel}.`; break;
        case 'reactions':
          text = result.reactions.length
            ? result.reactions.map(r => `- :${r.name}: (${r.count})${r.users.length ? `: ${r.users.join(', ')}` : ''}`).join('\n')
            : `No reactions on ${result.ts} in ${result.channel}.`;
          break;
        case 'pin': text = `Pinned message ${result.ts} in ${result.channel}.`; break;
        case 'unpin': text = `Unpinned message ${result.ts} in ${result.channel}.`; break;
        case 'list_pins':
          text = result.pins.length
            ? result.pins.map(p => `- [${p.ts}] ${p.user ? `<@${p.user}>: ` : ''}${clipText(p.text || '(no text)', 200)}`).join('\n')
            : `No pinned messages in ${result.channel}.`;
          break;
        case 'member_info': {
          const m = result.member;
          const label = m.realName ?? m.displayName ?? m.name ?? m.id;
          const meta = [m.name ? `@${m.name}` : '', m.id].filter(Boolean).join(', ');
          const lines = [`${label} (${meta})`];
          if (m.displayName && m.displayName !== label) lines.push(`Display name: ${m.displayName}`);
          if (m.title) lines.push(`Title: ${m.title}`);
          const status = [m.statusEmoji, m.statusText].filter(Boolean).join(' ').trim();
          if (status) lines.push(`Status: ${status}`);
          if (m.tz) lines.push(`Timezone: ${m.tz}`);
          const flags = [m.isBot ? 'bot' : '', m.isAdmin ? 'admin' : '', m.isOwner ? 'owner' : '', m.deleted ? 'deleted' : ''].filter(Boolean);
          if (flags.length) lines.push(`Flags: ${flags.join(', ')}`);
          text = lines.join('\n');
          break;
        }
        case 'emoji_list': {
          if (!result.emojis.length) {
            text = 'No custom emojis in this workspace.';
          } else {
            const shown = result.emojis.slice(0, EMOJI_LIST_MAX_LINES).map(entry =>
              entry.alias ? `- :${entry.name}: -> :${entry.alias}:` : `- :${entry.name}:`);
            const remaining = Math.max(0, result.total - shown.length);
            if (remaining > 0) {
              shown.push(`... and ${remaining} more custom emojis (${result.total} total; showing first ${shown.length}).`);
            }
            text = shown.join('\n');
          }
          break;
        }
      }
      return { content: [{ type: 'text', text }], details: result };
    },
  });
  pi.registerTool({
    name: 'slack_read', label: 'Read Slack channel or thread history', exposure: 'deferred', defaultActive: false,
    description: 'Read recent or historical messages from a Slack channel or thread (read-only, up to 200 messages per call). Pass channel (`dm`, a channel name, or a channel ID). Pass thread_ts to read a specific thread, or omit it for channel history. Use before and after (Slack ts or ISO-8601 timestamp) to page through older or newer messages.',
    parameters: Type.Object({
      channel: Type.String({ minLength: 1, maxLength: 81, description: '`dm`, a channel name (wakes or #wakes) or a channel ID (C01234567).' }),
      thread_ts: Type.Optional(Type.String({ pattern: SLACK_TS.source, description: 'Thread root timestamp to read replies in a thread; omit for channel history.' })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: READ_HISTORY_MAX, description: 'Maximum messages to return (1-200; default 50 for channel, 20 for thread).' })),
      before: Type.Optional(Type.String({ minLength: 1, maxLength: 40, description: 'Only return messages before this Slack ts or ISO-8601 timestamp.' })),
      after: Type.Optional(Type.String({ minLength: 1, maxLength: 40, description: 'Only return messages after this Slack ts or ISO-8601 timestamp.' })),
    }, { additionalProperties: false }),
    async execute(_id, asked) {
      const params = { ...asked, channel: await bridge.channelIdOf(asked.channel) };
      const { messages, hasMore } = await bridge.readHistory(params);
      if (!messages.length) {
        return { content: [{ type: 'text', text: `No messages found in ${params.thread_ts ? `thread ${params.thread_ts} of ` : ''}${params.channel}.` }], details: { channel: params.channel, ...(params.thread_ts ? { threadTs: params.thread_ts } : {}), count: 0, hasMore } };
      }
      const lines = messages.map(m => {
        const ts = typeof m.ts === 'string' ? m.ts : '?';
        const raw = typeof m.text === 'string' && m.text.trim() ? m.text.trim() : '(no text: attachment or blocks only)';
        const clipped = clipText(raw, READ_MESSAGE_MAX_CHARS).replace(/\n+/g, '\n  ');
        const files = Array.isArray(m.files) && m.files.length ? ` [files: ${m.files.map(formatFileRef).join(', ')}]` : '';
        const replies = typeof m.replyCount === 'number' && m.replyCount > 0 ? ` [${m.replyCount} replies]` : '';
        return `[${ts}] ${author(m)}: ${clipped}${files}${replies}`;
      });
      const firstTs = typeof messages[0]?.ts === 'string' ? messages[0].ts : undefined;
      const lastTs = typeof messages.at(-1)?.ts === 'string' ? messages.at(-1)!.ts : undefined;
      const footer = `\n\n(${messages.length} message(s), chronological; hasMore=${hasMore}${firstTs ? `; oldest=${firstTs}` : ''}${lastTs ? `; newest=${lastTs}` : ''})`;
      return { content: [{ type: 'text', text: lines.join('\n') + footer }], details: { channel: params.channel, ...(params.thread_ts ? { threadTs: params.thread_ts } : {}), count: messages.length, hasMore } };
    },
  });
  pi.registerTool({
    name: 'slack_channels', label: 'List readable Slack channels', exposure: 'deferred', defaultActive: false,
    description: 'List Slack channels readable by this bot (public, private, and DMs when permitted). Use this to discover Slack channel IDs before calling slack_read.',
    parameters: Type.Object({
      types: Type.Optional(Type.String({ pattern: '^(?:public_channel|private_channel|im|mpim)(?:,(?:public_channel|private_channel|im|mpim))*$', description: 'Comma-separated Slack conversation types (default: public_channel,private_channel,im).' })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: READ_HISTORY_MAX, description: 'Maximum channels to return (1-200, default 200).' })),
    }, { additionalProperties: false }),
    async execute(_id, params) {
      const { channels } = await bridge.listChannels(params);
      if (!channels.length) return { content: [{ type: 'text', text: 'No readable Slack channels found.' }], details: { channels } };
      const lines = channels.map(c => {
        const kind = c.isIm ? 'dm' : c.isPrivate ? 'private' : 'public';
        const membership = c.isMember ? 'member' : 'not-member';
        const note = c.topic || c.purpose;
        return `- #${c.name} (${c.id}) [${kind}, ${membership}]${note ? ` — ${clipText(note, 120)}` : ''}`;
      });
      return { content: [{ type: 'text', text: lines.join('\n') }], details: { channels } };
    },
  });
  pi.registerTool({
    name: 'slack_download', label: 'Download a Slack file attachment', exposure: 'deferred', defaultActive: false,
    description: 'Download a Slack attachment by its file ID (read-only) to the local Slack files directory. Pass file_id (e.g. F01234567 from slack_read, hydrated thread replies, or quoted messages) and optionally channel (Slack channel ID where the file was shared). Returns the local file path, byte size, filename, and MIME type without inline base64 payloads; inspect downloaded images with the read tool. Audio files are transcribed locally unless transcribe is set to false.',
    parameters: Type.Object({
      file_id: Type.String({ pattern: SLACK_FILE_ID.source, description: 'Slack file ID (e.g. F01234567).' }),
      channel: Type.Optional(Type.String({ pattern: SLACK_CHANNEL_ID.source, description: 'Optional Slack channel ID where the file was shared (e.g. C01234567, G01234567, D01234567).' })),
      transcribe: Type.Optional(Type.Boolean({ description: 'For audio attachments, run local transcription when true or omitted; set false to skip.' })),
    }, { additionalProperties: false }),
    async execute(_id, params) {
      const result = await bridge.downloadFile(params);
      const lines = [
        `Downloaded ${result.name} (${result.fileId}, ${result.mimetype}, ${result.bytes} bytes)`,
        `Path: ${result.path}`,
      ];
      if (result.mimetype.startsWith('image/')) {
        lines.push(`Hint: inspect this image with the read tool using "${result.path}".`);
      } else if (result.mimetype.startsWith('video/')) {
        lines.push('Hint: video attachment; transcribe its audio if needed.');
      } else if (result.transcript) {
        lines.push(`Transcript: "${result.transcript}"`);
      } else if (result.transcriptionNote) {
        lines.push(`Audio note: ${result.transcriptionNote}`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') }], details: result };
    },
  });
  return bridge;
}

export function registerBotHandoff(pi: Pick<ExtensionAPI, 'registerTool'>, owner: () => SlackOwner | undefined) {
  pi.registerTool({
    name: 'bot_handoff', label: 'Hand off a task to another bot',
    description: 'Queue a short structured task summary in another bot’s assistant inbox, or in the coordinator’s (`to` = the coordinator profile id) for work only it may do, such as deploys. Include only what the receiver needs, never your memory or credentials.',
    parameters: Type.Object({ to: Type.String({ pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' }), summary: Type.String({ minLength: 1, maxLength: HANDOFF_MAX_BYTES }) }, { additionalProperties: false }),
    async execute(_id, input) {
      const current = owner();
      if (!current) throw new Error('No bot profile is open.');
      await defaultRequest(current, '/v1/slack/handoff', input);
      return { content: [{ type: 'text', text: `Task queued for ${input.to}.` }], details: undefined };
    },
  });
}
