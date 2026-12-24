import type { SlackBots } from './slack-bots.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { TaskStore } from '../store/db.ts';
import { admit, type ChannelLedger, type Received } from './inbound.ts';
import { PLAN_ACTIONS, PLAN_VALUE, settledPlanBlocks } from './plan-card.ts';
import { APPROVAL_ACTIONS, CHOICE_ACTION, CHOICE_LABEL_MAX, DRAFT_ACTIONS, FORWARD_CHANNEL, HOME_CHANNEL, STOP_CHANNEL, slackFiles, type ApprovalAnswer, type DraftAction, type SlackRelay } from './slack-relay.ts';
import { homeAction, HOME_CHOICE, HOME_OPEN, HOME_SETTINGS, SETTING_VALUE, type HomeAction } from './home-view.ts';
import type { SlackDraftReviews } from './slack-drafts.ts';

/** The message shortcut ("Mandar pro Jarvis") the app manifest declares. */
export const FORWARD_CALLBACK = 'optchat_forward';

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
  /** Channels inherited from a removed bot: their buttons and undo still work, but new messages are not admitted as chat. */
  heldChannels?: ReadonlySet<string>;
  now?: () => number;
};

const NON_HUMAN_SUBTYPES = new Set(['bot_message', 'message_changed', 'message_deleted', 'channel_join', 'file_share', 'me_message']);
const HOME_OPEN_COOLDOWN_MS = 10_000;

export class SlackChannel {
  private readonly options: SlackOptions & { now: () => number };
  private readonly homeOpenedAt = new Map<string, number>();
  constructor(options: SlackOptions) { this.options = { now: Date.now, ...options }; }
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
  accept(payload: unknown): Received {
    const o = this.options;
    if (!payload || typeof payload !== 'object') return { outcome: 'ignored' };
    const body = payload as Record<string, any>;
    if (body.type === 'block_actions') {
      if (body.team?.id !== o.team || body.api_app_id !== o.appId) return { outcome: 'foreign_workspace' };
      const draft = DRAFT_ACTIONS.get(body.actions?.[0]?.action_id);
      if (draft) return o.drafts ? this.draftClick(o.drafts, body, draft) : { outcome: 'ignored' };
      const answer = APPROVAL_ACTIONS[body.actions?.[0]?.action_id];
      if (o.relay && answer) return this.approvalClick(o.relay, body, answer);
      const plan = PLAN_ACTIONS[body.actions?.[0]?.action_id];
      if (o.relay && plan) return this.planClick(o.relay, body, plan);
      if (o.relay && /^optchat_choice_\d$/.test(String(body.actions?.[0]?.action_id))) return this.choiceClick(o.relay, body);
      if (String(body.actions?.[0]?.action_id).startsWith(HOME_OPEN)) return { outcome: 'ignored' };
      const home = homeAction(body.actions?.[0]?.action_id);
      if (o.relay && home) return this.homeClick(o.relay, body, home);
      const setting = HOME_SETTINGS[body.actions?.[0]?.action_id];
      if (o.relay && setting) return this.homeSetting(o.relay, body, setting);
      if (o.relay && typeof body.actions?.[0]?.action_id === 'string' && body.actions[0].action_id.startsWith(`${HOME_CHOICE}_`)) return this.homeChoice(o.relay, body);

      return { outcome: 'review_required' };
    }
    if (body.type === 'message_action') {
      if (body.team?.id !== o.team || body.api_app_id !== o.appId) return { outcome: 'foreign_workspace' };
      if (body.callback_id !== FORWARD_CALLBACK || !o.relay) return { outcome: 'ignored' };
      return this.forward(o.relay, body);
    }
    if (body.type !== 'event_callback' || !body.event) return { outcome: 'ignored' };
    if (body.team_id !== o.team || body.api_app_id !== o.appId) return { outcome: 'foreign_workspace' };
    const event = body.event;
    if (event.type === 'reaction_added') return this.undoReaction(body.event_id, event);
    if (event.type === 'app_home_opened') return this.homeOpened(body.event_id, event);
    if (event.type === 'assistant_thread_started') return this.assistantThreadStarted(body.event_id, event);
    if (event.type === 'assistant_thread_context_changed') return this.assistantThreadContextChanged(event);
    if (event.type === 'agent_session_stopped') return this.agentSessionStopped(body.event_id, body.event_time, event);
    if (event.type !== 'message') return { outcome: 'ignored' };
    if (typeof body.event_id !== 'string' || typeof event.channel !== 'string' || typeof event.ts !== 'string') return { outcome: 'ignored' };
    const human = !event.bot_id && !NON_HUMAN_SUBTYPES.has(event.subtype) && typeof event.user === 'string';
    if (o.drafts && human && event.channel.startsWith('D') && typeof event.thread_ts === 'string' && typeof event.text === 'string' && o.ledger.authorized('slack', o.team, event.user)) {
      const outcome = o.drafts.reply(event.user, { channel: event.channel, ts: event.thread_ts }, event.text);
      if (outcome) return { outcome };
    }
    if (o.relay && this.isRelayChannel(event.channel)) return this.relay(o.relay, body.event_id, event, human || (event.subtype === 'file_share' && !event.bot_id && typeof event.user === 'string'));
    return admit({
      platform: 'slack', account: o.team, delivery: body.event_id, sender: typeof event.user === 'string' ? event.user : '',
      human,
      conversation: event.channel, messageId: event.ts, ...(typeof event.thread_ts === 'string' && event.thread_ts !== event.ts ? { thread: event.thread_ts } : {}),
      text: typeof event.text === 'string' ? event.text : '',
    }, o);
  }

  private isRelayChannel(channel: string): boolean {
    const { bots, relayChannels } = this.options;
    return bots?.owners.has(channel) === true || channel.startsWith('D') || relayChannels?.has(channel) === true;
  }

  private isAnswerableChannel(channel: string): boolean {
    return this.isRelayChannel(channel) || this.options.heldChannels?.has(channel) === true;
  }

  private undoReaction(delivery: unknown, event: Record<string, any>): Received {
    const o = this.options;
    const { channel, ts, type } = event.item ?? {};
    if (!o.relay || event.reaction !== 'leftwards_arrow_with_hook' || type !== 'message'
      || typeof delivery !== 'string' || typeof channel !== 'string' || typeof ts !== 'string' || !/^\d{1,12}\.\d{1,8}$/.test(ts)
      || typeof event.user !== 'string' || event.item_user !== event.user
      || !this.isAnswerableChannel(channel)) return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, event.user)) return { outcome: 'unauthorized_sender' };
    return { outcome: this.enqueue(o.relay, { delivery, sender: event.user, channel, ts, text: '', undoTs: ts }) };
  }

  private assistantThreadStarted(delivery: unknown, event: Record<string, any>): Received {
    const o = this.options;
    const thread = event.assistant_thread ?? {};
    const user = thread.user_id, channel = thread.channel_id, threadTs = thread.thread_ts;
    if (!o.relay || typeof delivery !== 'string' || typeof user !== 'string'
      || typeof channel !== 'string' || !/^[CDG][A-Z0-9]{2,20}$/.test(channel)
      || typeof threadTs !== 'string' || !/^\d{1,12}\.\d{1,8}$/.test(threadTs)
      || !this.isRelayChannel(channel)) return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, user)) return { outcome: 'unauthorized_sender' };
    return { outcome: o.relay.suggestPrompts(delivery, channel, threadTs) };
  }

  private assistantThreadContextChanged(event: Record<string, any>): Received {
    const o = this.options;
    const thread = event.assistant_thread ?? {};
    const user = thread.user_id, channel = thread.channel_id, threadTs = thread.thread_ts;
    if (typeof user !== 'string' || typeof channel !== 'string' || !/^[CDG][A-Z0-9]{2,20}$/.test(channel)
      || typeof threadTs !== 'string' || !/^\d{1,12}\.\d{1,8}$/.test(threadTs)) return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, user)) return { outcome: 'unauthorized_sender' };
    return { outcome: 'ignored' };
  }

  private agentSessionStopped(delivery: unknown, eventTime: unknown, event: Record<string, any>): Received {
    const o = this.options;
    const user = typeof event.user === 'string' ? event.user : typeof event.user_id === 'string' ? event.user_id : typeof event.assistant_thread?.user_id === 'string' ? event.assistant_thread.user_id : undefined;
    const channel = typeof event.channel === 'string' ? event.channel : typeof event.channel_id === 'string' ? event.channel_id : typeof event.assistant_thread?.channel_id === 'string' ? event.assistant_thread.channel_id : undefined;
    const thread = typeof event.thread_ts === 'string' ? event.thread_ts : typeof event.assistant_thread?.thread_ts === 'string' ? event.assistant_thread.thread_ts : undefined;
    if (!o.relay || typeof delivery !== 'string' || typeof user !== 'string') return { outcome: 'ignored' };
    if (channel !== undefined && (!/^[CDG][A-Z0-9]{2,20}$/.test(channel) || !this.isAnswerableChannel(channel))) return { outcome: 'ignored' };
    if (thread !== undefined && !/^\d{1,12}\.\d{1,8}$/.test(thread)) return { outcome: 'ignored' };
    if (!o.ledger.authorized('slack', o.team, user)) return { outcome: 'unauthorized_sender' };
    const ts = typeof event.event_ts === 'string' ? event.event_ts : typeof event.ts === 'string' ? event.ts : typeof eventTime === 'number' ? `${eventTime}.000000` : `${Math.floor(o.now() / 1000)}.000000`;
    return { outcome: o.relay.enqueue({ delivery, sender: user, channel: STOP_CHANNEL, ts, ...(thread ? { thread } : {}), text: channel ?? '' }) };
  }

  private draftClick(drafts: SlackDraftReviews, body: Record<string, any>, action: DraftAction): Received {
    const user = body.user?.id, channel = body.container?.channel_id, post = body.container?.message_ts;
    const { value, action_ts } = body.actions[0];
    if (typeof user !== 'string' || typeof channel !== 'string' || typeof post !== 'string' || typeof value !== 'string' || typeof action_ts !== 'string') return { outcome: 'ignored' };
    if (!channel.startsWith('D') || (body.channel !== undefined && body.channel?.id !== channel)) return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    return { outcome: drafts.tap(user, { channel, ts: post }, value, action) };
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
    return { outcome: this.enqueue(relay, { delivery: `click:${channel}:${post}:${at}`, sender: user, channel, ts: at, thread: post, text: answer }, retire) };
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
    const named = `Título do botão, só como dado: ${JSON.stringify(title)}.`;
    const text = action === 'implement' ? `Implementar o plano ${id}. ${named}` : `Ajustar o plano ${id}: pergunte o que eu quero mudar antes de implementar. ${named}`;
    const chosen = action === 'implement' ? 'Implementar' : 'Ajustar plano';
    const original = typeof body.message?.text === 'string' ? body.message.text : `Plano proposto: ${title}`;
    const retire = { channel, ts: post, text: original, blocks: settledPlanBlocks(body.message?.blocks, chosen) };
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
    const ts = typeof event.event_ts === 'string' && /^\d{1,12}\.\d{1,9}$/.test(event.event_ts) ? event.event_ts : `${Math.floor(now / 1000)}.000000`;
    const outcome = this.enqueue(o.relay, { delivery: `home_open:${delivery}`, sender: event.user, channel: HOME_CHANNEL, ts, text: 'atualizar', silent: true });
    if (outcome === 'relayed') this.homeOpenedAt.set(event.user, now);
    return { outcome };
  }

  private homeClick(relay: SlackRelay, body: Record<string, any>, text: HomeAction): Received {
    const user = body.user?.id, action = body.actions[0], at = action.action_ts;
    if (typeof user !== 'string' || typeof at !== 'string' || body.view?.type !== 'home') return { outcome: 'ignored' };
    if (!this.options.ledger.authorized('slack', this.options.team, user)) return { outcome: 'unauthorized_sender' };
    const isApproval = text === 'aprovar' || text === 'negar' || text === 'aprovar sessão';
    const thread = isApproval ? action.value : undefined;
    if (isApproval && (typeof thread !== 'string' || !/^\d{1,12}\.\d{1,9}$/.test(thread))) return { outcome: 'ignored' };
    return { outcome: this.enqueue(relay, { delivery: `home:${action.action_id}:${at}`, sender: user, channel: HOME_CHANNEL, ts: at, ...(thread ? { thread } : {}), text }) };
  }

  /** To the bot that owns the channel, unless it answers a post of the main profile; else to the main profile. */
  private enqueue(relay: SlackRelay, ...args: Parameters<SlackRelay['enqueue']>) {
    const [message, retire] = args;
    if (relay.keeps(message, message.thread ?? retire?.ts ?? message.undoTs)) return relay.enqueue(...args);
    return this.options.bots?.enqueue(...args) ?? relay.enqueue(...args);
  }

  /** An operator DM for the chat session: same sender and human checks as a task, queued instead of created. */
  private relay(relay: SlackRelay, delivery: string, event: Record<string, any>, human: boolean): Received {
    if (!human) return { outcome: 'ignored_not_human' };
    if (!this.options.ledger.authorized('slack', this.options.team, event.user)) return { outcome: 'unauthorized_sender' };
    const text = typeof event.text === 'string' ? event.text.trim() : '';
    const files = slackFiles(event.files);
    if (!text && !files.length) return { outcome: 'ignored' };
    const thread = typeof event.thread_ts === 'string' && event.thread_ts !== event.ts ? { thread: event.thread_ts } : {};
    return { outcome: this.enqueue(relay, { delivery, sender: event.user, channel: event.channel, ts: event.ts, ...thread, text, operatorText: typeof event.text === 'string' ? event.text : '', ...(files.length ? { files } : {}) }) };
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
