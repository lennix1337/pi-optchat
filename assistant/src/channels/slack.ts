import type { SlackBots } from './slack-bots.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { TaskStore } from '../store/db.ts';
import { admit, type ChannelLedger, type Received } from './inbound.ts';
import { PLAN_ACTIONS, PLAN_VALUE, settledPlanBlocks } from './plan-card.ts';
import { APPROVAL_ACTIONS, CHOICE_ACTION, CHOICE_LABEL_MAX, COMMAND_ACTION, DRAFT_ACTIONS, FORWARD_CHANNEL, HOME_CHANNEL, isAllowedCommand, MAX_TEXT, RESPONSE_URL_HOST, slackFiles, type ApprovalAnswer, type DraftAction, type SlackLifecycleEvent, type SlackRelay } from './slack-relay.ts';
import { homeAction, HOME_CHOICE, HOME_INSTRUCTION, HOME_OPEN, HOME_SETTINGS, SETTING_VALUE, type HomeAction } from './home-view.ts';
import type { SlackDraftReviews } from './slack-drafts.ts';
import { isSlackChannelId, isSlackTs } from './slack-ids.ts';
import { buildHomeInstructionModal, buildPlanAdjustModal, modalSubmissionErrorAck, modalValidationAck, parseModalClose, parseModalSubmission } from './slack-modals.ts';

/** The message shortcut ("Mandar pro Jarvis") the app manifest declares. */
export const FORWARD_CALLBACK = 'optchat_forward';
/** The single slash command (`/optchat`) the app manifest declares. */
export const SLASH_COMMAND = '/optchat';

const WINDOW_SECONDS = 300;
type Headers = Record<string, string | string[] | undefined>;
const header = (headers: Headers, name: string) => { const value = headers[name]; return typeof value === 'string' ? value : undefined; };

/** Slack v0 request signing over the exact raw body, within a 5-minute window. */
export function verifySlack(headers: Headers, rawBody: string, signingSecret: string, now: number): boolean {
  const ts = header(headers, 'x-slack-request-timestamp'); const signature = header(headers, 'x-slack-signature');
  if (!ts || !/^\d{1,12}$/.test(ts) || !signature || !signingSecret) return false;
  if (Math.abs(now / 1000 - Number(ts)) > WINDOW_SECONDS) return false;
  const expected = Buffer.from(`v0=${createHmac('sha256', signingSecret).update(`v0:${ts}:${rawBody}`).digest('hex')}`);
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export type SlackOptions = {
  store: TaskStore; ledger: ChannelLedger; profileId: string; team: string; appId: string;
  /** Events API only; without it `receive` refuses every request and only `accept` (Socket Mode) admits. */
  signingSecret?: string;
  /** With a relay, operator DMs are a chat with the OptChat session instead of suggested tasks. */
  relay?: SlackRelay;
  bots?: SlackBots;
  drafts?: SlackDraftReviews;
  /** Project channels (ids) whose operator messages join the same chat as the DM. */
  relayChannels?: ReadonlySet<string>;
  /** Relay channels (ids) that require an explicit `@OptChat` mention or an active bot thread. */
  mentionChannels?: ReadonlySet<string>;
  /** Bot user id used to recognize explicit `<@BOT>` mentions on `message` events. */
  botUserId?: string;
  /** Channels inherited from a removed bot: their buttons and undo still work, but new messages are not admitted as chat. */
  heldChannels?: ReadonlySet<string>;
  now?: () => number;
  log?: (line: string) => void;
};

const HOME_MODAL_FALLBACK_NOTICE = 'Não foi possível abrir o modal de nova instrução no App Home. Envie sua instrução diretamente aqui no DM.';

const NON_HUMAN_SUBTYPES = new Set(['bot_message', 'message_changed', 'message_deleted', 'channel_join', 'file_share', 'me_message']);
const HOME_OPEN_COOLDOWN_MS = 10_000;
const DEDUP_LIMIT = 2000;
const LEADING_MENTION = /^\s*<@[UW][A-Z0-9]+(?:\|[^>]*)?>\s*[,:-]?\s*/;

function hasBotMention(text: string, botUserId: string | undefined): boolean {
  if (!botUserId) return false;
  return new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`).test(text);
}

function stripBotMention(text: string, botUserId: string | undefined, isAppMention: boolean): string {
  if (botUserId) {
    return text.replace(new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`, 'g'), '').replace(/^\s*[,:-]?\s*/, '').trim();
  }
  return isAppMention ? text.replace(LEADING_MENTION, '').trim() : text.trim();
}

export class SlackChannel {
  private readonly options: SlackOptions & { now: () => number; log: (line: string) => void };
  private readonly homeOpenedAt = new Map<string, number>();
  private readonly seenEvents = new Map<string, 'message' | 'app_mention'>();
  private readonly pendingPlans = new Map<string, { original: string; blocks: unknown }>();
  constructor(options: SlackOptions) { this.options = { now: Date.now, log: () => {}, ...options }; }
  /** Events API over HTTPS: the v0 signature authenticates the request. */
  receive(headers: Headers, rawBody: string): Received {
    if (!verifySlack(headers, rawBody, this.options.signingSecret ?? '', this.options.now())) return { outcome: 'unauthenticated' };
    let body: unknown;
    try { body = JSON.parse(rawBody); } catch { return { outcome: 'ignored' }; }
    return this.accept(body);
  }

  /**
   * A payload whose origin the transport already authenticated: a signed HTTPS request, or a Socket Mode envelope
   * received on the connection opened with this app's token. Workspace and app are still checked.
   */
  accept(payload: unknown, envelopeType?: string): Received {
    const o = this.options;
    if (!payload || typeof payload !== 'object') return { outcome: 'ignored' };
    const body = payload as Record<string, any>;
    if (envelopeType === 'slash_commands') return this.slashCommand(body);
    if (body.type === 'block_actions') {
      if (body.team?.id !== o.team || body.api_app_id !== o.appId) return { outcome: 'foreign_workspace' };
      const draft = DRAFT_ACTIONS.get(body.actions?.[0]?.action_id);
      if (draft) return o.drafts ? this.draftClick(o.drafts, body, draft) : { outcome: 'ignored' };
      const answer = APPROVAL_ACTIONS[body.actions?.[0]?.action_id];
      if (o.relay && answer) return this.approvalClick(o.relay, body, answer);
      const plan = PLAN_ACTIONS[body.actions?.[0]?.action_id];
      if (o.relay && plan) return this.planClick(o.relay, body, plan);
      if (o.relay && /^optchat_choice_\d$/.test(String(body.actions?.[0]?.action_id))) return this.choiceClick(o.relay, body);
      if (o.relay && /^optchat_cmd_\d$/.test(String(body.actions?.[0]?.action_id))) return this.commandClick(o.relay, body);
      if (String(body.actions?.[0]?.action_id).startsWith(HOME_OPEN)) return { outcome: 'ignored' };
      if (o.relay && body.actions?.[0]?.action_id === HOME_INSTRUCTION) return this.homeInstructionClick(o.relay, body);
      const home = homeAction(body.actions?.[0]?.action_id);
      if (o.relay && home) return this.homeClick(o.relay, body, home);
      const setting = HOME_SETTINGS[body.actions?.[0]?.action_id];
      if (o.relay && setting) return this.homeSetting(o.relay, body, setting);
      if (o.relay && typeof body.actions?.[0]?.action_id === 'string' && body.actions[0].action_id.startsWith(`${HOME_CHOICE}_`)) return this.homeChoice(o.relay, body);

      return { outcome: 'review_required' };
    }
    if (body.type === 'view_submission') return this.viewSubmission(body);
    if (body.type === 'view_closed') return this.viewClosed(body);
    if (body.type === 'message_action') {
      if (body.team?.id !== o.team || body.api_app_id !== o.appId) return { outcome: 'foreign_workspace' };
      if (body.callback_id !== FORWARD_CALLBACK || !o.relay) return { outcome: 'ignored' };
      return this.forward(o.relay, body);
    }
    if (body.type !== 'event_callback' || !body.event) return { outcome: 'ignored' };
    if (body.team_id !== o.team || body.api_app_id !== o.appId) return { outcome: 'foreign_workspace' };
    const event = body.event;
    if (event.type === 'reaction_added' || event.type === 'reaction_removed') return this.reactionEvent(body.event_id, event);
    if (event.type === 'pin_added' || event.type === 'pin_removed') return this.pinEvent(body.event_id, event);
    if (event.type === 'member_joined_channel' || event.type === 'member_left_channel') return this.membershipEvent(body.event_id, event);
    if (event.type === 'channel_rename') return this.channelRenameEvent(body.event_id, event);
    if (event.type === 'app_home_opened') return this.homeOpened(body.event_id, event);
    if (event.type !== 'message' && event.type !== 'app_mention') return { outcome: 'ignored' };
    if (typeof body.event_id !== 'string' || typeof event.channel !== 'string' || typeof event.ts !== 'string') return { outcome: 'ignored' };
    const eventType: 'message' | 'app_mention' = event.type;
    const dedupKey = `${event.channel}:${event.ts}`;
    const priorType = this.seenEvents.get(dedupKey);
    if (priorType !== undefined && priorType !== eventType) return { outcome: 'duplicate' };
    const human = !event.bot_id && !NON_HUMAN_SUBTYPES.has(event.subtype) && typeof event.user === 'string';
    const rawText = typeof event.text === 'string' ? event.text : '';
    // external: Slack names the bot user the event was delivered to in `authorizations`.
    const auth = body.authorizations?.[0];
    const botUserId = o.botUserId ?? (auth?.is_bot === true && typeof auth.user_id === 'string' && /^[UW][A-Z0-9]{2,20}$/.test(auth.user_id) ? auth.user_id : undefined);
    const wasMentioned = eventType === 'app_mention' || hasBotMention(rawText, botUserId);
    if (o.drafts && human && eventType === 'message' && event.channel.startsWith('D') && typeof event.thread_ts === 'string' && typeof event.text === 'string' && o.ledger.authorized('slack', o.team, event.user)) {
      const outcome = o.drafts.reply(event.user, { channel: event.channel, ts: event.thread_ts }, event.text);
      if (outcome) return { outcome };
    }
    if (o.relay && this.isRelayChannel(event.channel)) {
      if (eventType === 'message' && event.subtype === 'message_changed') return this.messageChanged(o.relay, body.event_id, event, botUserId);
      if (eventType === 'message' && event.subtype === 'message_deleted') return this.messageDeleted(o.relay, body.event_id, event);
      const isMentionGated = this.requiresMention(event.channel);
      const inActiveThread = isMentionGated && typeof event.thread_ts === 'string' && (o.relay.isActiveThread(event.channel, event.thread_ts) || o.relay.keeps({ channel: event.channel, delivery: body.event_id, ts: event.ts }, event.thread_ts));
      if (isMentionGated && !wasMentioned && !inActiveThread) return { outcome: 'ignored' };
      const result = this.relay(o.relay, body.event_id, event, human || (event.subtype === 'file_share' && !event.bot_id && typeof event.user === 'string'), wasMentioned, eventType === 'app_mention', botUserId);
      if (result.outcome === 'relayed') {
        this.rememberEvent(dedupKey, eventType);
        if (isMentionGated && (wasMentioned || inActiveThread)) o.relay.rememberThread(event.channel, typeof event.thread_ts === 'string' ? event.thread_ts : event.ts);
      }
      return result;
    }
    const admitted = admit({
      platform: 'slack', account: o.team, delivery: body.event_id, sender: typeof event.user === 'string' ? event.user : '',
      human,
      conversation: event.channel, messageId: event.ts, ...(typeof event.thread_ts === 'string' && event.thread_ts !== event.ts ? { thread: event.thread_ts } : {}),
      text: wasMentioned ? stripBotMention(rawText, botUserId, eventType === 'app_mention') : rawText,
    }, o);
    if (admitted.outcome === 'task_created' || admitted.outcome === 'responded') this.rememberEvent(dedupKey, eventType);
    return admitted;
  }

  private rememberEvent(key: string, type: 'message' | 'app_mention'): void {
    this.seenEvents.set(key, type);
    if (this.seenEvents.size > DEDUP_LIMIT) this.seenEvents.delete(this.seenEvents.keys().next().value!);
  }

  private rememberPlan(key: string, entry: { original: string; blocks: unknown }): void {
    this.pendingPlans.set(key, entry);
    if (this.pendingPlans.size > DEDUP_LIMIT) this.pendingPlans.delete(this.pendingPlans.keys().next().value!);
  }

  private requiresMention(channel: string): boolean {
    return !channel.startsWith('D') && this.options.mentionChannels?.has(channel) === true;
  }

  private inMentionScope(relay: SlackRelay, channel: string, targetTs: string, threadTs?: string): boolean {
    if (!this.requiresMention(channel)) return true;
    const root = threadTs ?? targetTs;
    return relay.isActiveThread(channel, root) || relay.isKept(channel, root) || (threadTs !== undefined && relay.isKept(channel, targetTs));
  }

  private slashCommand(body: Record<string, any>): Received {
    const o = this.options;
    if (body.team_id !== o.team || body.api_app_id !== o.appId) return { outcome: 'foreign_workspace' };
    if (body.command !== SLASH_COMMAND || !o.relay || typeof body.user_id !== 'string' || !isSlackChannelId(body.channel_id)) return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, body.user_id)) {
      return { outcome: 'unauthorized_sender', ack: { response_type: 'ephemeral', text: 'Você não tem autorização para usar /optchat.' } };
    }
    const rawText = typeof body.text === 'string' ? body.text.trim() : '';
    const text = rawText || 'comandos';
    const responseUrl = typeof body.response_url === 'string' && RESPONSE_URL_HOST.test(body.response_url) ? body.response_url : undefined;
    const trigger = typeof body.trigger_id === 'string' && body.trigger_id.trim() ? body.trigger_id.trim() : `${body.channel_id}:${body.user_id}:${o.now()}`;
    const ts = `${Math.floor(o.now() / 1000)}.000000`;
    const outcome = this.enqueue(o.relay, {
      delivery: `slash:${trigger}`, sender: body.user_id, channel: body.channel_id, ts, text,
      silent: true, slash: true, ...(responseUrl ? { responseUrl } : {}),
    });
    const botId = o.bots?.owners.get(body.channel_id);
    const targetRelay = (botId ? o.bots?.byId.get(botId)?.relay : undefined) ?? o.relay;
    if (outcome === 'relayed' && !targetRelay.readerActive()) {
      return { outcome, ack: { response_type: 'ephemeral', text: 'O OptChat não está aberto agora; seu comando ficou na fila e será respondido assim que ele voltar.' } };
    }
    return { outcome };
  }

  private isRelayChannel(channel: string): boolean {
    const { bots, relayChannels } = this.options;
    return bots?.owners.has(channel) === true || channel.startsWith('D') || relayChannels?.has(channel) === true;
  }

  private isAnswerableChannel(channel: string): boolean {
    return this.isRelayChannel(channel) || this.options.heldChannels?.has(channel) === true;
  }

  private reactionEvent(delivery: unknown, event: Record<string, any>): Received {
    if (event.type === 'reaction_added' && event.reaction === 'leftwards_arrow_with_hook') {
      return this.undoReaction(delivery, event);
    }
    const o = this.options;
    const { channel, ts, type } = event.item ?? {};
    const emoji = typeof event.reaction === 'string' ? event.reaction.trim() : '';
    if (!o.relay || type !== 'message' || !emoji
      || typeof delivery !== 'string' || typeof channel !== 'string' || !isSlackTs(ts)
      || typeof event.user !== 'string' || !this.isAnswerableChannel(channel)) return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, event.user)) return { outcome: 'unauthorized_sender' };
    const threadTs = isSlackTs(event.item?.thread_ts) && event.item.thread_ts !== ts ? event.item.thread_ts : undefined;
    if (!this.inMentionScope(o.relay, channel, ts, threadTs)) return { outcome: 'ignored' };
    const eventTs = isSlackTs(event.event_ts) ? event.event_ts : ts;
    const lifecycleEvent: SlackLifecycleEvent = {
      kind: event.type === 'reaction_removed' ? 'reaction_removed' : 'reaction_added',
      emoji, targetTs: ts, user: event.user,
      ...(typeof event.item_user === 'string' ? { itemUser: event.item_user } : {}),
    };
    return { outcome: this.enqueue(o.relay, { delivery, sender: event.user, channel, ts: eventTs, ...(threadTs ? { thread: threadTs } : {}), text: '', silent: true, lifecycleEvent }) };
  }

  private pinEvent(delivery: unknown, event: Record<string, any>): Received {
    const o = this.options;
    const channel = typeof event.channel_id === 'string' ? event.channel_id : typeof event.item?.channel === 'string' ? event.item.channel : undefined;
    const msg = event.item?.message && typeof event.item.message === 'object' ? event.item.message : undefined;
    const targetTs = typeof msg?.ts === 'string' ? msg.ts : typeof event.item?.ts === 'string' ? event.item.ts : undefined;
    if (!o.relay || typeof delivery !== 'string' || !channel || !isSlackTs(targetTs)
      || typeof event.user !== 'string' || !this.isRelayChannel(channel)) return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, event.user)) return { outcome: 'unauthorized_sender' };
    const threadTs = isSlackTs(msg?.thread_ts) && msg.thread_ts !== targetTs ? msg.thread_ts : undefined;
    if (!this.inMentionScope(o.relay, channel, targetTs, threadTs)) return { outcome: 'ignored' };
    const text = typeof msg?.text === 'string' && msg.text.trim() ? msg.text.trim().slice(0, MAX_TEXT) : undefined;
    const eventTs = isSlackTs(event.event_ts) ? event.event_ts : targetTs;
    const lifecycleEvent: SlackLifecycleEvent = {
      kind: event.type === 'pin_removed' ? 'pin_removed' : 'pin_added',
      targetTs, user: event.user,
      ...(text ? { text } : {}),
      ...(typeof msg?.user === 'string' ? { itemUser: msg.user } : {}),
      ...(threadTs ? { threadTs } : {}),
    };
    return { outcome: this.enqueue(o.relay, { delivery, sender: event.user, channel, ts: eventTs, ...(threadTs ? { thread: threadTs } : {}), text: '', silent: true, lifecycleEvent }) };
  }

  private membershipEvent(delivery: unknown, event: Record<string, any>): Received {
    const o = this.options;
    const channel = typeof event.channel === 'string' ? event.channel : undefined;
    if (!o.relay || typeof delivery !== 'string' || !channel || typeof event.user !== 'string' || !this.isRelayChannel(channel)) return { outcome: 'ignored' };
    const eventTs = isSlackTs(event.event_ts) ? event.event_ts : `${Math.floor(o.now() / 1000)}.000000`;
    const lifecycleEvent: SlackLifecycleEvent = event.type === 'member_left_channel'
      ? { kind: 'member_left_channel', user: event.user }
      : { kind: 'member_joined_channel', user: event.user, ...(typeof event.inviter === 'string' ? { inviter: event.inviter } : {}) };
    return { outcome: this.enqueue(o.relay, { delivery, sender: event.user, channel, ts: eventTs, text: '', silent: true, lifecycleEvent }) };
  }

  private channelRenameEvent(delivery: unknown, event: Record<string, any>): Received {
    const o = this.options;
    const channel = typeof event.channel?.id === 'string' ? event.channel.id : undefined;
    const name = typeof event.channel?.name === 'string' ? event.channel.name.trim().slice(0, 200) : '';
    if (!o.relay || typeof delivery !== 'string' || !channel || !name) return { outcome: 'ignored' };
    if (o.bots?.owners.has(channel) !== true && o.relayChannels?.has(channel) !== true) return { outcome: 'ignored' };
    const eventTs = isSlackTs(event.event_ts) ? event.event_ts : `${Math.floor(o.now() / 1000)}.000000`;
    const lifecycleEvent: SlackLifecycleEvent = { kind: 'channel_rename', name };
    return { outcome: this.enqueue(o.relay, { delivery, sender: 'system', channel, ts: eventTs, text: '', silent: true, lifecycleEvent }) };
  }

  private messageChanged(relay: SlackRelay, delivery: string, event: Record<string, any>, botUserId?: string): Received {
    const msg = event.message && typeof event.message === 'object' ? event.message : undefined;
    if (!msg || msg.bot_id || NON_HUMAN_SUBTYPES.has(msg.subtype) || typeof msg.user !== 'string' || !isSlackTs(msg.ts)) {
      return { outcome: 'ignored_not_human' };
    }
    const editor = typeof msg.edited?.user === 'string' ? msg.edited.user : msg.user;
    if (!this.options.ledger.authorized('slack', this.options.team, msg.user)
      || (editor !== msg.user && !this.options.ledger.authorized('slack', this.options.team, editor))) {
      return { outcome: 'unauthorized_sender' };
    }
    const rawNew = typeof msg.text === 'string' ? msg.text : '';
    const rawPrev = typeof event.previous_message?.text === 'string' ? event.previous_message.text : undefined;
    if (!rawNew.trim() || (rawPrev !== undefined && rawNew.trim() === rawPrev.trim())) return { outcome: 'ignored' };
    const threadTs = isSlackTs(msg.thread_ts) && msg.thread_ts !== msg.ts ? msg.thread_ts : undefined;
    if (!this.inMentionScope(relay, event.channel, msg.ts, threadTs)) return { outcome: 'ignored' };
    const text = (hasBotMention(rawNew, botUserId) ? stripBotMention(rawNew, botUserId, false) : rawNew.trim()).slice(0, MAX_TEXT);
    if (!text) return { outcome: 'ignored' };
    const previousText = rawPrev !== undefined
      ? (hasBotMention(rawPrev, botUserId) ? stripBotMention(rawPrev, botUserId, false) : rawPrev.trim()).slice(0, MAX_TEXT)
      : undefined;
    const lifecycleEvent: SlackLifecycleEvent = {
      kind: 'message_changed', targetTs: msg.ts, text, user: msg.user,
      ...(previousText !== undefined ? { previousText } : {}),
      ...(threadTs ? { threadTs } : {}),
    };
    return {
      outcome: this.enqueue(relay, {
        delivery, sender: msg.user, channel: event.channel, ts: msg.ts,
        ...(threadTs ? { thread: threadTs } : {}),
        text, silent: true, lifecycleEvent,
      }),
    };
  }

  private messageDeleted(relay: SlackRelay, delivery: string, event: Record<string, any>): Received {
    const prev = event.previous_message && typeof event.previous_message === 'object' ? event.previous_message : undefined;
    if (prev && (prev.bot_id || NON_HUMAN_SUBTYPES.has(prev.subtype))) return { outcome: 'ignored_not_human' };
    const targetTs = isSlackTs(event.deleted_ts)
      ? event.deleted_ts
      : isSlackTs(prev?.ts) ? prev.ts : undefined;
    if (!targetTs) return { outcome: 'ignored_not_human' };
    const user = typeof prev?.user === 'string' ? prev.user : typeof event.user === 'string' ? event.user : undefined;
    if (!user) return { outcome: 'ignored_not_human' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    const threadTs = isSlackTs(prev?.thread_ts) && prev.thread_ts !== targetTs ? prev.thread_ts : undefined;
    if (!this.inMentionScope(relay, event.channel, targetTs, threadTs)) return { outcome: 'ignored' };
    const previousText = typeof prev?.text === 'string' && prev.text.trim() ? prev.text.trim().slice(0, MAX_TEXT) : undefined;
    const lifecycleEvent: SlackLifecycleEvent = {
      kind: 'message_deleted', targetTs, user,
      ...(previousText !== undefined ? { previousText } : {}),
      ...(threadTs ? { threadTs } : {}),
    };
    return {
      outcome: this.enqueue(relay, {
        delivery, sender: user, channel: event.channel, ts: event.ts,
        ...(threadTs ? { thread: threadTs } : {}),
        text: '', silent: true, lifecycleEvent,
      }),
    };
  }

  private undoReaction(delivery: unknown, event: Record<string, any>): Received {
    const o = this.options;
    const { channel, ts, type } = event.item ?? {};
    if (!o.relay || event.reaction !== 'leftwards_arrow_with_hook' || type !== 'message'
      || typeof delivery !== 'string' || typeof channel !== 'string' || !isSlackTs(ts)
      || typeof event.user !== 'string' || event.item_user !== event.user
      || !this.isAnswerableChannel(channel)) return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, event.user)) return { outcome: 'unauthorized_sender' };
    return { outcome: this.enqueue(o.relay, { delivery, sender: event.user, channel, ts, text: '', undoTs: ts }) };
  }

  private draftClick(drafts: SlackDraftReviews, body: Record<string, any>, action: DraftAction): Received {
    const user = body.user?.id, channel = body.container?.channel_id, post = body.container?.message_ts;
    const { value, action_ts } = body.actions[0];
    if (typeof user !== 'string' || typeof channel !== 'string' || typeof post !== 'string' || typeof value !== 'string' || typeof action_ts !== 'string') return { outcome: 'ignored' };
    if (!channel.startsWith('D') || (body.channel !== undefined && body.channel?.id !== channel)) return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    const triggerId = typeof body.trigger_id === 'string' && body.trigger_id.trim() ? body.trigger_id.trim() : undefined;
    return { outcome: drafts.tap(user, { channel, ts: post }, value, action, triggerId) };
  }

  /**
   * A tap on Aprovar/Negar under an OptChat approval post in the operator's DM: the same authority as typing
   * `aprovar`/`negar` in that post's thread, so it is queued as exactly that reply. The OptChat session still checks
   * that the thread is a pending approval it posted; the post loses its buttons so it cannot be tapped twice.
   */
  private approvalClick(relay: SlackRelay, body: Record<string, any>, answer: ApprovalAnswer): Received {
    const user = body.user?.id, channel = body.channel?.id ?? body.container?.channel_id, post = body.container?.message_ts, at = body.actions[0].action_ts;
    if (typeof user !== 'string' || typeof channel !== 'string' || typeof post !== 'string' || typeof at !== 'string') return { outcome: 'ignored' };
    if (!channel.startsWith('D')) return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    const original = typeof body.message?.text === 'string' ? body.message.text : 'Aprovação';

    const retire = { channel, ts: post, text: `${original}\n→ Você tocou em *${answer === 'aprovar' ? 'Aprovar' : answer === 'negar' ? 'Negar' : 'Aprovar nesta sessão'}*; o resultado vem nesta thread.` };
    return { outcome: this.enqueue(relay, { delivery: `click:${channel}:${post}:${at}`, sender: user, channel, ts: at, thread: post, text: answer, approvalAction: answer }, retire) };
  }

  /**
   * A tap on Implementar / Ajustar plano under a plan card in the operator's DM. It is queued in that post's thread as a
   * sentence that names the plan (its title and id from the button), so the answer is about that plan and no other; the
   * card keeps its text but loses the buttons, so it cannot be tapped twice.
   */
  private planClick(relay: SlackRelay, body: Record<string, any>, action: 'implement' | 'adjust'): Received {
    const user = body.user?.id, channel = body.channel?.id ?? body.container?.channel_id, post = body.container?.message_ts, at = body.actions[0].action_ts;
    const value = PLAN_VALUE.exec(typeof body.actions[0].value === 'string' ? body.actions[0].value : '');
    if (typeof user !== 'string' || typeof channel !== 'string' || typeof post !== 'string' || typeof at !== 'string' || !value) return { outcome: 'ignored' };
    if (!channel.startsWith('D')) return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    const [, id, title] = value;
    const original = typeof body.message?.text === 'string' ? body.message.text : `Plano proposto: ${title}`;
    const key = `${channel}:${post}:${id}`;
    if (action === 'adjust') {
      const triggerId = typeof body.trigger_id === 'string' && body.trigger_id.trim() ? body.trigger_id.trim() : undefined;
      const fallbackAdjust = () => {
        const text = `Ajustar o plano ${id}: pergunte o que eu quero mudar antes de implementar. Título do botão, só como dado: ${JSON.stringify(title)}.`;
        const retire = { channel, ts: post, text: original, blocks: settledPlanBlocks(body.message?.blocks, 'Ajustar plano') };
        return this.enqueue(relay, { delivery: `click:${channel}:${post}:${at}`, sender: user, channel, ts: at, thread: post, text }, retire);
      };
      if (!triggerId || !relay.hasPoster) {
        this.options.log(`Plan adjust modal unavailable (${!relay.hasPoster ? 'poster_unavailable' : 'missing_trigger_id'}); falling back to thread reply.`);
        this.pendingPlans.delete(key);
        return { outcome: fallbackAdjust() };
      }
      this.rememberPlan(key, { original, blocks: body.message?.blocks });
      void relay.openModal(triggerId, buildPlanAdjustModal({ channel, ts: post, id, title })).catch(error => {
        this.options.log(`Plan adjust modal could not be opened (${error instanceof Error ? error.message : 'unknown_error'}); falling back to thread reply.`);
        this.pendingPlans.delete(key);
        fallbackAdjust();
      });
      return { outcome: 'responded' };
    }
    this.pendingPlans.delete(key);
    const named = `Título do botão, só como dado: ${JSON.stringify(title)}.`;
    const text = `Implementar o plano ${id}. ${named}`;
    const retire = { channel, ts: post, text: original, blocks: settledPlanBlocks(body.message?.blocks, 'Implementar') };
    return { outcome: this.enqueue(relay, { delivery: `click:${channel}:${post}:${at}`, sender: user, channel, ts: at, thread: post, text }, retire) };
  }

  /**
   * A tap on an answer button under a question the bot posted (DM or project channel): the operator's reply, queued as a
   * plain message that quotes the line that asks (else the first), never a command and never an approval. One answer per question post (a second
   * tap is a duplicate, and is answered in the question's thread); the post loses its buttons and says which one was chosen.
   */
  private choiceClick(relay: SlackRelay, body: Record<string, any>): Received {
    const action = body.actions[0], user = body.user?.id, channel = body.channel?.id ?? body.container?.channel_id, post = body.container?.message_ts, at = action.action_ts, label = action.value;
    if (typeof user !== 'string' || typeof channel !== 'string' || typeof post !== 'string' || typeof at !== 'string') return { outcome: 'ignored' };
    if (typeof label !== 'string' || !label.trim() || label.length > CHOICE_LABEL_MAX) return { outcome: 'ignored' };
    if (!this.isAnswerableChannel(channel)) return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    const question = typeof body.message?.text === 'string' ? body.message.text : '';
    const lines: string[] = question.trim().split('\n'), lead = (lines.findLast(line => /\?(?!\w)/.test(line)) ?? lines[0]!).slice(0, 300);
    const thread = typeof body.container?.thread_ts === 'string' ? body.container.thread_ts : undefined;
    const retire = { channel, ts: post, text: `${question}\n→ Escolhido: *${label}*` };
    const delivery = `${CHOICE_ACTION}:${channel}:${post}`;
    const outcome = this.enqueue(relay, { delivery, sender: user, channel, ts: at, ...(thread ? { thread } : {}), text: `Sobre "${lead}": ${label}` }, retire);
    if (outcome === 'duplicate') {
      const declined = [{ delivery, channel, ts: at, thread: thread ?? post }, `Esta pergunta já tem resposta (${label} não foi registrada). Para mudar, mande uma mensagem normal.`] as const;
      (relay.keeps(declined[0], thread ?? post) ? undefined : this.options.bots?.declineSecondAnswer(...declined)) ?? relay.declineSecondAnswer(...declined);
    }
    return { outcome };
  }

  private commandClick(relay: SlackRelay, body: Record<string, any>): Received {
    const action = body.actions[0], user = body.user?.id, channel = body.channel?.id ?? body.container?.channel_id, post = body.container?.message_ts, at = action.action_ts, command = action.value;
    if (typeof user !== 'string' || typeof channel !== 'string' || typeof post !== 'string' || typeof at !== 'string') return { outcome: 'ignored' };
    if (!channel.startsWith('D') || (body.channel !== undefined && body.container?.channel_id !== undefined && body.channel?.id !== body.container?.channel_id)) return { outcome: 'ignored' };
    if (!isAllowedCommand(command)) return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    const original = typeof body.message?.text === 'string' ? body.message.text : '';
    const thread = typeof body.container?.thread_ts === 'string' ? body.container.thread_ts : undefined;
    const retire = { channel, ts: post, text: `${original}\n→ Executado: *${command}*` };
    const delivery = `${COMMAND_ACTION}:${channel}:${post}`;
    return { outcome: this.enqueue(relay, { delivery, sender: user, channel, ts: at, ...(thread ? { thread } : {}), text: command }, retire) };
  }

  /**
   * A tap on an App Home button: only the operator sees his Home, and the sender is still checked like a DM. Atualizar
   * and Parar become those words; Aprovar becomes `aprovar` in the thread of the approval post the Home named, so the
   * OptChat session decides it exactly as a tap on that post (one pending call, once).
   */
  /**
   * An answer tapped under an item that waits on him: the button's value ("Sobre "<item>": <answer>", written by this
   * service when it published the Home) is queued as his DM reply, a plain message to the chat: never a command,
   * never an approval (no thread), and bounded like a DM.
   */
  private homeChoice(relay: SlackRelay, body: Record<string, any>): Received {
    const user = body.user?.id, action = body.actions[0], at = action.action_ts, text = action.value;
    if (typeof user !== 'string' || typeof at !== 'string' || body.view?.type !== 'home') return { outcome: 'ignored' };
    if (typeof text !== 'string' || !/^Sobre "/.test(text) || text.length > 400) return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    return { outcome: this.enqueue(relay, { delivery: `home:${action.action_id}:${at}`, sender: user, channel: HOME_CHANNEL, ts: at, text }) };
  }

  /** A pick in the Home's model or thinking menu: queued as the DM command he could have typed, which the session answers. */
  private homeSetting(relay: SlackRelay, body: Record<string, any>, command: 'modelo' | 'thinking'): Received {
    const user = body.user?.id, action = body.actions[0], at = action.action_ts, value = action.selected_option?.value;
    if (typeof user !== 'string' || typeof at !== 'string' || body.view?.type !== 'home') return { outcome: 'ignored' };
    if (typeof value !== 'string' || !SETTING_VALUE.test(value)) return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    return { outcome: this.enqueue(relay, { delivery: `home:${action.action_id}:${at}`, sender: user, channel: HOME_CHANNEL, ts: at, text: `${command} ${value}` }) };
  }

  private homeOpened(delivery: unknown, event: Record<string, any>): Received {
    const o = this.options;
    if (!o.relay || event.tab !== 'home' || typeof delivery !== 'string' || typeof event.user !== 'string') return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, event.user)) return { outcome: 'unauthorized_sender' };
    const now = o.now(), last = this.homeOpenedAt.get(event.user);
    if (last !== undefined && now - last < HOME_OPEN_COOLDOWN_MS) return { outcome: 'ignored' };
    const ts = isSlackTs(event.event_ts) ? event.event_ts : `${Math.floor(now / 1000)}.000000`;
    const outcome = this.enqueue(o.relay, { delivery: `home_open:${delivery}`, sender: event.user, channel: HOME_CHANNEL, ts, text: 'atualizar', silent: true });
    if (outcome === 'relayed') this.homeOpenedAt.set(event.user, now);
    return { outcome };
  }

  private homeInstructionClick(relay: SlackRelay, body: Record<string, any>): Received {
    const user = body.user?.id, action = body.actions[0], at = action.action_ts;
    if (typeof user !== 'string' || typeof at !== 'string' || body.view?.type !== 'home') return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    const notifyFallback = () => {
      void relay.notifyOperator(HOME_MODAL_FALLBACK_NOTICE).catch(error => {
        this.options.log(`Home instruction modal DM fallback failed (${error instanceof Error ? error.message : 'unknown_error'}).`);
      });
    };
    if (!relay.hasPoster) {
      this.options.log('Home instruction modal could not be opened (poster_unavailable).');
      return { outcome: 'ignored' };
    }
    const triggerId = typeof body.trigger_id === 'string' && body.trigger_id.trim() ? body.trigger_id.trim() : undefined;
    if (!triggerId) {
      this.options.log('Home instruction modal could not be opened (missing_trigger_id); notifying operator in DM.');
      notifyFallback();
      return { outcome: 'responded' };
    }
    void relay.openModal(triggerId, buildHomeInstructionModal({ ts: at })).catch(error => {
      this.options.log(`Home instruction modal could not be opened (${error instanceof Error ? error.message : 'unknown_error'}); notifying operator in DM.`);
      notifyFallback();
    });
    return { outcome: 'responded' };
  }

  private viewSubmission(body: Record<string, any>): Received {
    const o = this.options;
    if (body.team?.id !== o.team || body.api_app_id !== o.appId) return { outcome: 'foreign_workspace' };
    const user = body.user?.id;
    if (typeof user !== 'string') return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, user)) return { outcome: 'unauthorized_sender' };
    const parsed = parseModalSubmission(body.view);
    if (!parsed.ok) return 'errors' in parsed ? { outcome: 'ignored', ack: modalValidationAck(parsed.errors) } : { outcome: 'ignored' };
    if (parsed.kind === 'draft_edit') {
      if (!o.drafts) return { outcome: 'ignored', ack: modalSubmissionErrorAck('draft_edit', 'unavailable') };
      const outcome = o.drafts.submitEdit(user, { channel: parsed.metadata.channel, ts: parsed.metadata.ts }, parsed.metadata.id, parsed.body);
      if (outcome === 'responded' || outcome === 'unauthorized_sender') return { outcome };
      return { outcome, ack: modalSubmissionErrorAck('draft_edit', outcome === 'stale' ? 'stale' : 'ignored') };
    }
    if (parsed.kind === 'draft_discard') {
      if (!o.drafts) return { outcome: 'ignored', ack: modalSubmissionErrorAck('draft_discard', 'unavailable') };
      const outcome = o.drafts.submitDiscard(user, { channel: parsed.metadata.channel, ts: parsed.metadata.ts }, parsed.metadata.id, parsed.reason);
      if (outcome === 'responded' || outcome === 'unauthorized_sender') return { outcome };
      return { outcome, ack: modalSubmissionErrorAck('draft_discard', outcome === 'stale' ? 'stale' : 'ignored') };
    }
    if (!o.relay) return { outcome: 'ignored', ack: modalSubmissionErrorAck(parsed.kind, 'unavailable') };
    if (parsed.kind === 'plan_adjust') {
      const { channel, ts, id, title } = parsed.metadata;
      const key = `${channel}:${ts}:${id}`;
      const cached = this.pendingPlans.get(key);
      const named = `Título do botão, só como dado: ${JSON.stringify(title)}.`;
      const text = `Ajustar o plano ${id}. ${named}\nAlterações solicitadas:\n${parsed.changes}`;
      const retire = cached && { channel, ts, text: cached.original, blocks: settledPlanBlocks(cached.blocks, 'Ajustar plano') };
      const submittedAt = `${Math.floor(o.now() / 1000)}.000000`;
      const delivery = `modal:plan_adjust:${channel}:${ts}:${id}:${parsed.viewId ?? String(o.now())}`;
      const outcome = this.enqueue(o.relay, { delivery, sender: user, channel, ts: submittedAt, thread: ts, text }, retire);
      if (outcome === 'relayed') {
        this.pendingPlans.delete(key);
        return { outcome };
      }
      return { outcome, ack: modalSubmissionErrorAck('plan_adjust', outcome === 'duplicate' ? 'duplicate' : 'ignored') };
    }
    const delivery = `modal:home_instruction:${parsed.viewId ?? parsed.metadata.ts}`;
    const outcome = this.enqueue(o.relay, { delivery, sender: user, channel: HOME_CHANNEL, ts: parsed.metadata.ts, text: parsed.instruction });
    if (outcome === 'relayed') return { outcome };
    return { outcome, ack: modalSubmissionErrorAck('home_instruction', outcome === 'duplicate' ? 'duplicate' : 'ignored') };
  }

  private viewClosed(body: Record<string, any>): Received {
    const o = this.options;
    if (body.team?.id !== o.team || body.api_app_id !== o.appId) return { outcome: 'foreign_workspace' };
    const user = body.user?.id;
    if (typeof user !== 'string') return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, user)) return { outcome: 'unauthorized_sender' };
    return parseModalClose(body.view) ? { outcome: 'responded' } : { outcome: 'ignored' };
  }

  private homeClick(relay: SlackRelay, body: Record<string, any>, text: HomeAction): Received {
    const user = body.user?.id, action = body.actions[0], at = action.action_ts;
    if (typeof user !== 'string' || typeof at !== 'string' || body.view?.type !== 'home') return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    const isApproval = text === 'aprovar' || text === 'negar' || text === 'aprovar sessão';
    const thread = isApproval ? action.value : undefined;
    if (isApproval && !isSlackTs(thread)) return { outcome: 'ignored' };
    const outcome = this.enqueue(relay, { delivery: `home:${action.action_id}:${at}`, sender: user, channel: HOME_CHANNEL, ts: at, ...(thread ? { thread } : {}), ...(isApproval ? { approvalAction: text } : {}), text });
    if (isApproval && outcome === 'relayed') relay.retireHomeApproval(thread);
    return { outcome };
  }

  /** To the bot that owns the channel, unless it answers a post of the main profile; else to the main profile. */
  private enqueue(relay: SlackRelay, ...args: Parameters<SlackRelay['enqueue']>) {
    const [message, retire] = args;
    const lifecycleTarget = message.lifecycleEvent && 'targetTs' in message.lifecycleEvent ? message.lifecycleEvent.targetTs : undefined;
    if (relay.keeps(message, message.thread ?? retire?.ts ?? message.undoTs ?? lifecycleTarget)) return relay.enqueue(...args);
    return this.options.bots?.enqueue(...args) ?? relay.enqueue(...args);
  }

  /** An operator DM for the chat session: same sender and human checks as a task, queued instead of created. */
  private relay(relay: SlackRelay, delivery: string, event: Record<string, any>, human: boolean, wasMentioned = false, isAppMention = false, botUserId?: string): Received {
    if (!human) return { outcome: 'ignored_not_human' };
    if (!this.options.ledger.authorized('slack', this.options.team, event.user)) return { outcome: 'unauthorized_sender' };
    const raw = typeof event.text === 'string' ? event.text : '';
    const text = wasMentioned ? stripBotMention(raw, botUserId, isAppMention) : raw.trim();
    const files = slackFiles(event.files);
    if (!text && !files.length) return { outcome: 'ignored' };
    const thread = typeof event.thread_ts === 'string' && event.thread_ts !== event.ts ? { thread: event.thread_ts } : {};
    return { outcome: this.enqueue(relay, { delivery, sender: event.user, channel: event.channel, ts: event.ts, ...thread, text, operatorText: raw, ...(files.length ? { files } : {}) }) };
  }

  /**
   * "Mandar pro Jarvis" on any message the operator can see: it joins the DM chat with its author, place, link and
   * files. The shortcut is the operator's own act (checked like a DM sender); the forwarded text is someone else's
   * words, quoted as such.
   */
  private forward(relay: SlackRelay, body: Record<string, any>): Received {
    const user = body.user?.id, channel = body.channel?.id, message = body.message;
    if (typeof user !== 'string' || typeof channel !== 'string' || typeof message?.ts !== 'string' || typeof body.action_ts !== 'string') return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    const author = typeof message.user === 'string' ? `<@${message.user}>` : typeof message.username === 'string' ? message.username : 'um app';
    const domain = typeof body.team?.domain === 'string' && /^[\w-]{1,80}$/.test(body.team.domain) ? body.team.domain : 'app';
    const link = `https://${domain}.slack.com/archives/${channel}/p${message.ts.replace('.', '')}`;
    const original = typeof message.text === 'string' && message.text.trim() ? message.text.trim().split('\n').map((line: string) => `> ${line}`).join('\n') : '> (sem texto)';
    const text = `\u21aa Encaminhada por você (atalho Mandar pro Jarvis) · mensagem de ${author} em <#${channel}> · ${link}\n${original}`;
    const files = slackFiles(message.files);
    return { outcome: this.enqueue(relay, { delivery: `forward:${channel}:${message.ts}:${body.action_ts}`, sender: user, channel: FORWARD_CHANNEL, ts: body.action_ts, text, ...(files.length ? { files } : {}) }) };
  }
}
