import { HANDOFF_MAX_BYTES } from '../../../src/handoff-envelope.ts';
import { scrubSecrets } from '../../../src/secret-scrub.ts';
import { COMMITMENT_ID, SCREEN_ACTIONS, screenLine, type ScreenTap } from '../../../src/pending-screen.ts';
import { profileId as validProfileId } from '../../../src/bot-config.ts';
import type { SlackBots } from '../channels/slack-bots.ts';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { parseTask, type TaskResponse, type TaskStatus } from '../contracts/tasks.ts';
import { boundedText, oneOf, optionalFields, positive, text, version } from '../contracts/validation.ts';
import { CHOICE_LABEL_MAX, CHOICE_MAX, CHOICE_MIN, HOME_CHANNEL, parseSlackTimestamp, PLAN_MAX, RESPONSE_URL_HOST, SESSION_ALLOW_MAX, validCommands, type SlackPoster, type SlackRelay } from '../channels/slack-relay.ts';
import { homeShape, type HomeBody } from '../channels/home-view.ts';
import { validPersona, type PosterIdentity } from '../channels/persona.ts';
import { isSlackChannelId, isSlackDmId, isSlackFileId, isSlackTs, isSlackUserId } from '../channels/slack-ids.ts';
import type { ChannelsHealthReport } from '../channels/health.ts';
import type { Event } from '../contracts/events.ts';
import { TaskStore } from '../store/db.ts';
import type { ExecutorStatus } from '../runtime/task-executor.ts';
import { authenticate } from './auth.ts';
import { hookRoute, type EventIntake } from './hooks.ts';
import { BadRequest, Conflict, mutation, numberParam, query, readBody, send, shape, taskIdParam } from './io.ts';


type Diagnostic = { category: 'internal'; operation: 'request'; cause?: string };
type ErrorObserver = (diagnostic: Diagnostic) => void | Promise<void>;
function safeLog(message: string): void {
  try { console.error(message); } catch {   }
}
const safeToken = (v: unknown) => typeof v === 'string' && /^[A-Za-z][\w.-]{0,60}$/.test(v) ? v : undefined;
function describeCause(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const parts = [safeToken(error.name), safeToken((error as { code?: unknown }).code)].filter(Boolean);
  return parts.length ? parts.join(' ') : undefined;
}
export function reportError(observer: ErrorObserver, error?: unknown): void {
  const cause = describeCause(error);
  try {
    Promise.resolve(observer({ category: 'internal', operation: 'request', ...(cause ? { cause } : {}) })).catch(() => safeLog('assistant HTTP diagnostic observer failed'));
  } catch { safeLog('assistant HTTP diagnostic observer failed'); }
}
const statuses = oneOf('suggested', 'queued', 'working', 'needs_input', 'ready_for_review', 'succeeded', 'failed', 'cancelled', 'resolved');
type Context = { sessionId: string; channelId: string; runId: string; sourceEventId: string; evidenceReference: string };

function event(store: TaskStore, profileId: string, taskId: string, context: Context): Event {
  return { version: 1, eventId: randomUUID(), correlationId: randomUUID(), profileId, taskId, sessionId: context.sessionId, channelId: context.channelId, runId: context.runId, source: { actorId: 'assistant-client', sourceKind: 'model', sourceEventId: context.sourceEventId }, observedAt: new Date().toISOString(), sequence: store.nextSequence(), evidence: { kind: 'observed', reference: context.evidenceReference } };
}
const contextSchema = { sessionId: text, channelId: text, runId: text, sourceEventId: text, evidenceReference: text };
const responseSchema = { version, profileId: text, taskId: text, revision: positive, inputRevision: positive, text };

export function isAllowedRemote(address: string | undefined): boolean {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address ?? '');
}
/** The Google briefing as the service keeps it; absent when the server config names no Google connection. */
export type BriefingProvider = { latest(): Promise<unknown | null>; latestWeekly?(): Promise<unknown | null>; refresh(): Promise<unknown> };
/** The operator's Slack DM and project channels (name -> id) as a chat: queued operator messages, posting back to them only. */
export type SlackBridge = { relay: SlackRelay; poster?: SlackPoster; channels?: Record<string, string>;   filesDir?: string; bots?: SlackBots | undefined };
/** The deterministic signal/outcome journal when `"signals":true`; every method validates its own input. */
export type JournalApi = {
  ingest(value: unknown): unknown;
  signals(after: number, limit: number): unknown;
  metrics(from: number, to: number): unknown;
  recordOutcome(value: unknown): unknown;
  outcomes(after: number, limit: number): unknown;
  review(now?: number): unknown;
  latestReview(): unknown;
  digest(day?: string): unknown;
};
const threadTs = (value: unknown) => value === null || isSlackTs(value);

const sendChoices = (v: unknown) => Array.isArray(v) && v.length >= CHOICE_MIN && v.length <= CHOICE_MAX && v.every(c => boundedText(CHOICE_LABEL_MAX)(c)) && new Set(v).size === v.length;

async function slackRoute(req: IncomingMessage, res: ServerResponse, url: URL, slack: SlackBridge, profileId: string, bot?: string, coordinator?: SlackBridge['relay']): Promise<void> {
  if (req.method === 'POST' && url.pathname === '/v1/slack/handoff' && slack.bots) {
    query(url, []);
    const body = await readBody(req);
    shape(body, { to: v => typeof v === 'string' && validProfileId(v), summary: boundedText(HANDOFF_MAX_BYTES) });
    const { to, summary } = body as { to: string; summary: string };
    if (!slack.bots.handoff(bot, to, summary, coordinator)) throw new BadRequest();
    send(res, 200, { queued: true }); return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/slack/inbox') {
    query(url, ['after', 'limit', 'wait', 'busy']);
    const names = new Map(Object.entries(slack.channels ?? {}).map(([name, id]) => [id, name]));

    const after = numberParam(url, 'after', 0, 0, Number.MAX_SAFE_INTEGER);
    slack.relay.acknowledge(bot ?? profileId, after);
    if (bot !== undefined) slack.bots?.seen(bot, url.searchParams.get('busy') === '1');
    else slack.poster?.seen();
    const messages = await slack.relay.waitAfter(after, numberParam(url, 'limit', 20, 1, 100), numberParam(url, 'wait', 0, 0, 15_000), slack.bots?.inboxScope(bot));
    send(res, 200, { messages: messages.map(m => ({ ...m, channelName: slack.poster?.nameOf(m.channel) ?? names.get(m.channel) ?? null })) }); return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/slack/pending') {
    query(url, []);
    const body = await readBody(req);
    shape(body, { key: v => typeof v === 'string' && /^[\w-]{8,64}$/.test(v), action: oneOf(...SCREEN_ACTIONS), id: v => typeof v === 'string' && COMMITMENT_ID.test(v), text: v => typeof v === 'string' && v.length <= 2_000 });
    const { key, ...tap } = body as ScreenTap & { key: string };
    if (tap.action === 'responder' && !tap.text.trim()) throw new BadRequest();
    send(res, 200, { outcome: slack.relay.enqueue({ delivery: `tela:${key}`, sender: 'tela', channel: HOME_CHANNEL, ts: `${Math.floor(Date.now() / 1000)}.000000`, text: screenLine(tap) }) }); return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/slack/say') {
    query(url, []);
    const body = await readBody(req);
    shape(body, { key: v => typeof v === 'string' && /^[\w-]{8,64}$/.test(v), text: boundedText(4_000) });
    const { key, text } = body as { key: string; text: string };
    send(res, 200, { outcome: slack.relay.enqueue({ delivery: `tela:${key}`, sender: 'tela', channel: HOME_CHANNEL, ts: `${Math.floor(Date.now() / 1000)}.000000`, text }) }); return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/slack/send') {
    query(url, []);
    const body = await readBody(req);

    const known = (value: unknown) => typeof value === 'string' && (Object.hasOwn(slack.channels ?? {}, value) || slack.poster?.canSend(value) === true);
    shape(body, { text: boundedText(40_000), threadTs, ...optionalFields(body, { channel: known, approval: (v: unknown) => typeof v === 'boolean', broadcast: (v: unknown) => typeof v === 'boolean', sessionAllow: boundedText(SESSION_ALLOW_MAX), choices: sendChoices, commands: validCommands, persona: validPersona }) });
    if (!slack.poster) { send(res, 503, { error: 'Slack bot token not configured' }); return; }
    const input = body as { text: string; threadTs: string | null; channel?: string; approval?: boolean; broadcast?: boolean; sessionAllow?: string; choices?: string[]; commands?: string[]; persona?: PosterIdentity };
    if (input.commands && (input.channel !== undefined || input.approval === true || input.choices !== undefined || bot !== undefined)) throw new BadRequest();
    if (bot !== undefined && (!input.channel || slack.bots?.owners.get(slack.poster.channelId(input.channel) ?? '') !== bot)) throw new BadRequest();
    const destination = input.channel ?? 'dm', as = input.persona?.name ?? slack.poster.name;
    try {
      const sent = await slack.relay.record('send', { destination, text: input.text, thread: input.threadTs, ...(as ? { as } : {}) }, () => slack.poster!.send(input.text, input.threadTs ?? undefined, input.channel, { approval: input.approval === true, ...(input.broadcast === true ? { broadcast: true } : {}), ...(input.sessionAllow ? { sessionAllow: input.sessionAllow } : {}), ...(input.choices ? { choices: input.choices } : {}), ...(input.commands ? { commands: input.commands } : {}), ...(input.persona ? { persona: input.persona } : {}) }));
      const targetChannel = input.channel ? (slack.poster.channelId?.(input.channel) ?? (Object.hasOwn(slack.channels ?? {}, input.channel) ? slack.channels![input.channel] : undefined)) : undefined;
      if (targetChannel && typeof slack.relay.rememberThread === 'function') {
        const roots = input.threadTs ? [input.threadTs] : [sent.ts, ...sent.timestamps ?? []];
        for (const root of new Set(roots)) {
          if (root) slack.relay.rememberThread(targetChannel, root);
        }
      }
      const owned = slack.bots && bot === undefined && targetChannel ? targetChannel : undefined;
      if (owned && slack.bots?.owners.has(owned)) slack.relay.opened(owned, [...input.threadTs ? [input.threadTs] : [], sent.ts, ...sent.timestamps ?? []]);
      send(res, 200, sent);
    } catch (error) { send(res, 502, { error: error instanceof Error && /^[a-z][\w.-]{0,80}$/.test(error.message) ? error.message : 'slack_failed' }); }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/slack/ephemeral') {
    query(url, []);
    const body = await readBody(req);
    shape(body, {
      text: boundedText(40_000),
      ...optionalFields(body, {
        channel: channelId,
        user: isSlackUserId,
        responseUrl: (v: unknown) => typeof v === 'string' && v.length <= 2000 && RESPONSE_URL_HOST.test(v),
        choices: sendChoices,
      }),
    });
    if (!slack.poster) { send(res, 503, { error: 'Slack bot token not configured' }); return; }
    const input = body as { text: string; channel?: string; user?: string; responseUrl?: string; choices?: string[] };
    if (!input.responseUrl && !input.channel) throw new BadRequest();
    if (bot !== undefined && (!input.channel || slack.bots?.owners.get(input.channel) !== bot)) throw new BadRequest();
    const scrubbed = scrubSecrets(input.text);
    const destination = input.channel ?? 'response_url';
    try {
      const sent = await slack.relay.record('ephemeral', { destination, text: scrubbed }, () => slack.poster!.sendEphemeral(scrubbed, {
        ...(input.channel ? { channel: input.channel } : {}),
        ...(input.user ? { user: input.user } : {}),
        ...(input.responseUrl ? { responseUrl: input.responseUrl } : {}),
        ...(input.choices ? { choices: input.choices } : {}),
      }));
      send(res, 200, sent);
    } catch (error) { send(res, 502, { error: error instanceof Error && /^[a-z][\w.-]{0,80}$/.test(error.message) ? error.message : 'slack_failed' }); }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/slack/update') {
    query(url, []);
    const body = await readBody(req);
    // external: Slack refuses edits to another sender's message.
    shape(body, { channel: channelId, ts: messageTs, text: boundedText(4_000) });
    const input = body as { channel: string; ts: string; text: string };
    if (bot !== undefined && slack.bots?.owners.get(input.channel) !== bot) { send(res, 403, { error: 'Forbidden' }); return; }
    if (!slack.poster) { send(res, 503, { error: 'Slack bot token not configured' }); return; }
    const scrubbed = scrubSecrets(input.text);
    try { await slack.relay.record('update', { channel: input.channel, ts: input.ts, text: scrubbed }, () => slack.poster!.update(input.channel, input.ts, scrubbed)); send(res, 200, { ok: true }); }
    catch (error) { send(res, 502, { error: error instanceof Error && /^[a-z][\w.-]{0,80}$/.test(error.message) ? error.message : 'slack_failed' }); }
    return;
  }
  const extra = SLACK_EXTRA[url.pathname];
  if (req.method === 'POST' && extra) {
    query(url, []);
    const body = await readBody(req);
    shape(body, typeof extra.shape === 'function' ? extra.shape(body) : extra.shape);
    const input = body as Record<string, any>;
    if ((url.pathname === '/v1/slack/thread' || url.pathname === '/v1/slack/history') && typeof input.before === 'string' && typeof input.after === 'string') {
      if (Number(parseSlackTimestamp(input.after)) > Number(parseSlackTimestamp(input.before))) throw new BadRequest();
    }
    if (url.pathname === '/v1/slack/thread' && ((input.tail === true && (input.before !== undefined || input.after !== undefined)) || (input.excludeTs !== undefined && input.tail !== true))) {
      throw new BadRequest();
    }
    if (bot !== undefined) {
      if (url.pathname === '/v1/slack/download') {
        if (typeof input.fileId === 'string') {
          if (typeof input.channel === 'string' && slack.bots?.owners.get(input.channel) !== bot) { send(res, 403, { error: 'Forbidden' }); return; }
        } else {
          if (typeof input.channel !== 'string') throw new BadRequest();
          if (slack.bots?.owners.get(input.channel) !== bot) { send(res, 403, { error: 'Forbidden' }); return; }
        }
      } else if (BOT_OWNED_CHANNEL_ROUTES.has(url.pathname)) {
        if (slack.bots?.owners.get(input.channel) !== bot) { send(res, 403, { error: 'Forbidden' }); return; }
      }
    }
    if (!slack.poster) { send(res, 503, { error: 'Slack bot token not configured' }); return; }
    try { send(res, 200, (await (extra.write ? slack.relay.record(extra.write, body, () => extra.run(slack.poster!, input, slack, bot)) : extra.run(slack.poster, input, slack, bot))) ?? { ok: true }); }
    catch (error) {
      const code = error instanceof Error && /^[a-z][\w.-]{0,80}$/.test(error.message) ? error.message : 'slack_failed';
      if (code === 'slack_missing_pin_scope') {
        send(res, 502, { error: code, message: MISSING_PIN_SCOPE_MESSAGE });
        return;
      }
      if (code === 'slack_missing_emoji_scope') {
        send(res, 502, { error: code, message: MISSING_EMOJI_SCOPE_MESSAGE });
        return;
      }
      const status = code === 'channel_not_visible' || code === 'file_not_visible' || code === 'slack_file_forbidden' ? 403
        : code === 'slack_file_not_found' || code === 'slack_file_deleted' || code === 'slack_user_not_found' ? 404
          : code === 'file_too_large' ? 413
            : code === 'invalid_file_id' || code === 'invalid_user_id' ? 400
              : 502;
      send(res, status, { error: code });
    }
    return;
  }
  send(res, 404, { error: 'Not found' });
}

const MISSING_PIN_SCOPE_MESSAGE = 'Slack app is missing pins:read / pins:write scopes. Reinstall the updated Slack app manifest (assistant/slack-manifest.json) to enable pin actions.';
const MISSING_EMOJI_SCOPE_MESSAGE = 'Slack app is missing the emoji:read scope. Reinstall the updated Slack app manifest (assistant/slack-manifest.json) to enable custom emoji listing.';
const channelId = isSlackChannelId;
const fileId = isSlackFileId;
const messageTs = isSlackTs;
const historyLimit = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= 200;
const slackBound = (v: unknown) => typeof v === 'string' && parseSlackTimestamp(v) !== undefined;
const channelTypes = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 80 && v.split(',').every(t => ['public_channel', 'private_channel', 'im', 'mpim'].includes(t));
const BOT_SLACK_ROUTES = new Set([
  '/v1/slack/inbox', '/v1/slack/send', '/v1/slack/ephemeral', '/v1/slack/handoff',
  '/v1/slack/fetch', '/v1/slack/thread', '/v1/slack/history', '/v1/slack/channels', '/v1/slack/download',
  '/v1/slack/update', '/v1/slack/react', '/v1/slack/delete', '/v1/slack/reactions',
  '/v1/slack/pin', '/v1/slack/unpin', '/v1/slack/pins',
  '/v1/slack/member', '/v1/slack/emojis',
]);
const BOT_OWNED_CHANNEL_ROUTES = new Set([
  '/v1/slack/fetch', '/v1/slack/thread', '/v1/slack/history',
  '/v1/slack/react', '/v1/slack/delete', '/v1/slack/reactions',
  '/v1/slack/pin', '/v1/slack/unpin', '/v1/slack/pins',
]);

const SLACK_EXTRA: Record<string, { shape: Record<string, (v: unknown) => boolean> | ((body: unknown) => Record<string, (v: unknown) => boolean>);   write?: string; run: (poster: SlackPoster, body: Record<string, any>, slack: SlackBridge, bot?: string) => Promise<unknown> }> = {
  '/v1/slack/plan': { shape: { channel: isSlackDmId, ts: messageTs, text: boundedText(PLAN_MAX) }, write: 'plan', run: (p, b) => p.updatePlan(b.channel, b.ts, b.text) },
  '/v1/slack/delete': { shape: { channel: channelId, ts: messageTs }, write: 'delete', run: (p, b) => p.deleteMessage(b.channel, b.ts) },
  '/v1/slack/react': { shape: { channel: channelId, ts: messageTs, name: (v: unknown) => typeof v === 'string' && /^[a-z0-9_+-]{1,40}$/.test(v), remove: (v: unknown) => typeof v === 'boolean' }, write: 'react', run: (p, b) => p.react(b.channel, b.ts, b.name, b.remove) },
  '/v1/slack/reactions': { shape: { channel: channelId, ts: messageTs }, run: (p, b) => p.getReactions(b.channel, b.ts) },
  '/v1/slack/pin': { shape: { channel: channelId, ts: messageTs }, write: 'pin', run: (p, b) => p.pin(b.channel, b.ts) },
  '/v1/slack/unpin': { shape: { channel: channelId, ts: messageTs }, write: 'unpin', run: (p, b) => p.unpin(b.channel, b.ts) },
  '/v1/slack/pins': { shape: { channel: channelId }, run: (p, b) => p.listPins(b.channel) },
  '/v1/slack/member': { shape: { user: isSlackUserId }, run: (p, b) => p.getMemberInfo(b.user) },
  '/v1/slack/emojis': {
    shape: body => ({ ...optionalFields(body, { limit: historyLimit }) }),
    run: (p, b) => p.listEmojis(b.limit !== undefined ? { limit: b.limit } : {}),
  },
  '/v1/slack/fetch': { shape: { channel: channelId, ts: messageTs, thread: messageTs }, run: (p, b) => p.fetchMessage(b.channel, b.ts, b.thread) },
  '/v1/slack/thread': {
    shape: body => ({ channel: channelId, thread: messageTs, ...optionalFields(body, { limit: historyLimit, before: slackBound, after: slackBound, tail: (v: unknown) => typeof v === 'boolean', excludeTs: messageTs }) }),
    run: (p, b) => p.fetchThread(b.channel, b.thread, { ...(b.limit !== undefined ? { limit: b.limit } : {}), ...(b.before !== undefined ? { before: b.before } : {}), ...(b.after !== undefined ? { after: b.after } : {}), ...(b.tail !== undefined ? { tail: b.tail } : {}), ...(b.excludeTs !== undefined ? { excludeTs: b.excludeTs } : {}) }),
  },
  '/v1/slack/history': {
    shape: body => ({ channel: channelId, ...optionalFields(body, { limit: historyLimit, before: slackBound, after: slackBound }) }),
    run: (p, b) => p.fetchHistory(b.channel, { ...(b.limit !== undefined ? { limit: b.limit } : {}), ...(b.before !== undefined ? { before: b.before } : {}), ...(b.after !== undefined ? { after: b.after } : {}) }),
  },
  '/v1/slack/channels': {
    shape: body => ({ ...optionalFields(body, { limit: historyLimit, types: channelTypes }) }),
    run: (p, b, slack, bot) => {
      const onlyIds = bot !== undefined ? new Set([...(slack.bots?.owners ?? [])].filter(([, owner]) => owner === bot).map(([id]) => id)) : undefined;
      return p.listChannels({ ...(b.limit !== undefined ? { limit: b.limit } : {}), ...(b.types !== undefined ? { types: b.types } : {}), ...(onlyIds ? { onlyIds } : {}) });
    },
  },
  '/v1/slack/home': { shape: homeShape, run: (p, b) => p.publishHome(b as HomeBody) },
  '/v1/slack/upload': { shape: body => ({ path: boundedText(500), ...optionalFields(body, { channel: (v: unknown) => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(v), threadTs: messageTs }) }), write: 'upload', run: (p, b) => p.upload(b.path, { ...(b.channel ? { channel: b.channel } : {}), ...(b.threadTs ? { threadTs: b.threadTs } : {}) }) },
  '/v1/slack/download': {
    shape: body => {
      const byId = body !== null && typeof body === 'object' && 'fileId' in body;
      return byId
        ? { fileId, ...optionalFields(body, { channel: channelId }) }
        : { url: (v: unknown) => typeof v === 'string' && v.length < 2000, name: boundedText(200), ...optionalFields(body, { channel: channelId }) };
    },
    run: (p, b, slack, bot) => {
      if (!slack.filesDir) throw new Error('no_files_dir');
      if (typeof b.fileId === 'string') {
        const onlyChannels = bot !== undefined
          ? new Set([...(slack.bots?.owners ?? [])].filter(([, owner]) => owner === bot).map(([id]) => id))
          : undefined;
        return p.downloadById(b.fileId, slack.filesDir, {
          ...(typeof b.channel === 'string' ? { channel: b.channel } : {}),
          ...(onlyChannels ? { onlyChannels } : {}),
        });
      }
      return p.download(b.url, b.name, slack.filesDir);
    },
  },
};

const fleetStatus = (profileId: string, slack: SlackBridge | undefined) => ({ coordinator: profileId, bots: slack?.bots?.status() ?? [] });
/** Reads live channel health for `GET /v1/health/channels`; `probe: true` enables bounded external checks. */
export type ChannelsHealthProvider = (options?: { probe?: boolean }) => Promise<ChannelsHealthReport> | ChannelsHealthReport;
type OptionalRoutes = { briefings?: BriefingProvider | undefined; slack?: SlackBridge | undefined; channelsHealth?: ChannelsHealthProvider | undefined; executor?: (() => ExecutorStatus) | undefined; journal?: JournalApi | undefined; events?: EventIntake | undefined };
async function handle(req: IncomingMessage, res: ServerResponse, store: TaskStore, token: string, profileId: string, onError: ErrorObserver, { briefings, slack, channelsHealth, executor, journal, events }: OptionalRoutes): Promise<void> {
  try {
    if (!isAllowedRemote(req.socket.remoteAddress)) { send(res, 403, { error: 'Forbidden' }); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.headers.origin !== undefined) { send(res, 403, { error: 'Forbidden' }); return; }
    if (events && url.pathname.startsWith('/v1/hooks/')) { await hookRoute(req, res, url, events); return; }
    const bot = req.headers['x-optchat-bot'];
    if (bot !== undefined) {
      const fleet = slack?.bots;
      const route = typeof bot === 'string' ? fleet?.byId.get(bot) : undefined;
      if (!route || typeof bot !== 'string' || !authenticate(req.headers.authorization, route.token)) { send(res, 401, { error: 'Unauthorized' }); return; }
      if (!BOT_SLACK_ROUTES.has(url.pathname)) { send(res, 404, { error: 'Not found' }); return; }
      await slackRoute(req, res, url, { ...route, filesDir: slack?.filesDir, bots: fleet }, profileId, bot, slack!.relay); return;
    }
    if (!authenticate(req.headers.authorization, token)) { send(res, 401, { error: 'Unauthorized' }); return; }
    if (url.pathname === '/v1/briefing' && briefings && (req.method === 'GET' || req.method === 'POST')) {
      query(url, req.method === 'GET' ? ['kind'] : []);
      if (req.method === 'POST') { shape(await readBody(req), {}); send(res, 200, await briefings.refresh()); return; }
      const kind = url.searchParams.get('kind');
      if (kind !== null && (kind !== 'weekly' || !briefings.latestWeekly)) throw new BadRequest();
      const latest = kind === 'weekly' ? await briefings.latestWeekly!() : await briefings.latest();
      send(res, latest ? 200 : 404, latest ?? { error: 'Not found' }); return;
    }
    if (url.pathname.startsWith('/v1/slack/') && slack) { await slackRoute(req, res, url, slack, profileId); return; }
    if (req.method === 'GET' && url.pathname === '/v1/health/channels') {
      query(url, ['probe']);
      const probeParam = url.searchParams.get('probe');
      if (probeParam !== null && probeParam !== '1' && probeParam !== '0') throw new BadRequest();
      const report: ChannelsHealthReport = channelsHealth
        ? await channelsHealth({ probe: probeParam === '1' })
        : { ok: true, state: 'healthy', slack: { configured: false, state: 'unconfigured' } };
      send(res, 200, report);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/fleet') { query(url, []); send(res, 200, fleetStatus(profileId, slack)); return; }
    if (req.method === 'GET' && url.pathname === '/v1/executor' && executor) { query(url, []); send(res, 200, executor()); return; }
    if (journal && url.pathname === '/v1/signals' && (req.method === 'GET' || req.method === 'POST')) {
      query(url, req.method === 'GET' ? ['after', 'limit'] : []);
      if (req.method === 'GET') { send(res, 200, journal.signals(numberParam(url, 'after', 0, 0, Number.MAX_SAFE_INTEGER), numberParam(url, 'limit', 50, 1, 100))); return; }
      try { send(res, 200, journal.ingest(await readBody(req))); } catch (error) { if (error instanceof TypeError) throw new BadRequest(); throw error; }
      return;
    }
    if (journal && req.method === 'GET' && url.pathname === '/v1/signals/metrics') {
      query(url, ['from', 'to']);
      send(res, 200, journal.metrics(numberParam(url, 'from', 0, 0, Number.MAX_SAFE_INTEGER), numberParam(url, 'to', Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER)));
      return;
    }
    if (journal && url.pathname === '/v1/outcomes' && (req.method === 'GET' || req.method === 'POST')) {
      query(url, req.method === 'GET' ? ['after', 'limit'] : []);
      if (req.method === 'GET') { send(res, 200, journal.outcomes(numberParam(url, 'after', 0, 0, Number.MAX_SAFE_INTEGER), numberParam(url, 'limit', 50, 1, 100))); return; }
      try { send(res, 200, journal.recordOutcome(await readBody(req))); } catch (error) { if (error instanceof TypeError) throw new BadRequest(); throw error; }
      return;
    }
    if (journal && url.pathname === '/v1/review' && (req.method === 'GET' || req.method === 'POST')) {
      query(url, []);
      if (req.method === 'POST') { shape(await readBody(req), {}); send(res, 200, journal.review()); return; }
      const review = journal.latestReview();
      send(res, review ? 200 : 404, review ?? { error: 'Not found' }); return;
    }
    if (journal && req.method === 'GET' && url.pathname === '/v1/journal/digest') {
      query(url, ['day']);
      const day = url.searchParams.get('day') ?? undefined;
      if (day !== undefined && !/^\d{4}-\d\d-\d\d$/.test(day)) throw new BadRequest();
      try { send(res, 200, journal.digest(day)); } catch (error) { if (error instanceof TypeError) throw new BadRequest(); throw error; }
      return;
    }
    const match = /^\/v1\/tasks\/([^/]+)(?:\/(transition|respond))?$/.exec(url.pathname);
    const id = match ? taskIdParam(match[1]) : undefined;
    if (req.method === 'GET' && url.pathname === '/v1/tasks') {
      query(url, ['cursor', 'limit']); const cursor = url.searchParams.get('cursor');
      if (cursor !== null && !text(cursor)) throw new BadRequest();
      send(res, 200, store.list(cursor, numberParam(url, 'limit', 50, 1, 100))); return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/events') {
      query(url, ['after', 'limit']); send(res, 200, store.events(numberParam(url, 'after', 0, 0, Number.MAX_SAFE_INTEGER), numberParam(url, 'limit', 50, 1, 100))); return;
    }
    if (req.method === 'GET' && match && !match[2]) {
      query(url, []); const task = store.get(id!); send(res, task ? 200 : 404, task ?? { error: 'Not found' }); return;
    }
    if (req.method !== 'POST' || !(url.pathname === '/v1/tasks' || (match && match[2]))) { send(res, 404, { error: 'Not found' }); return; }
    query(url, []);
    const body = await readBody(req);
    if (url.pathname === '/v1/tasks') {
      shape(body, { task: value => { try { parseTask(value); return true; } catch (error) { if (error instanceof TypeError) return false; throw error; } }, context: contextSchema });
      const input = body as { task: ReturnType<typeof parseTask>; context: Context };
      if (input.task.profileId !== profileId || input.task.sourceEventId !== input.context.sourceEventId) throw new BadRequest();
      const entry = event(store, profileId, input.task.taskId, input.context);
      send(res, 200, mutation(() => store.create(input.task, entry))); return;
    }
    if (match![2] === 'transition') {
      shape(body, { expectedRevision: positive, nextStatus: statuses, context: contextSchema });
      const input = body as { expectedRevision: number; nextStatus: TaskStatus; context: Context };
      const entry = event(store, profileId, id!, input.context);
      send(res, 200, mutation(() => store.transition(id!, input.expectedRevision, input.nextStatus, entry))); return;
    }
    shape(body, { response: responseSchema, context: contextSchema });
    const input = body as { response: TaskResponse; context: Context };
    if (input.response.profileId !== profileId || input.response.taskId !== id) throw new BadRequest();
    const entry = event(store, profileId, id!, input.context);
    send(res, 200, mutation(() => store.respond(input.response, entry)));
  } catch (error) {
    if (error instanceof BadRequest) send(res, 400, { error: 'Bad request' });
    else if (error instanceof Conflict) send(res, 409, { error: 'Conflict' });
    else { reportError(onError, error); send(res, 500, { error: 'Internal error' }); }
  }
}
/** Optional surfaces are fields here, so adding one does not change the server's signature. */
export type AssistantServerOptions = OptionalRoutes & {
  store: TaskStore; token: string; profileId: string; onError?: ErrorObserver;
};

export function createAssistantServer({ store, token, profileId, journal, briefings, slack, channelsHealth, executor, events, onError = diagnostic => safeLog(diagnostic.cause ? `assistant HTTP internal request failure (${diagnostic.cause})` : 'assistant HTTP internal request failure') }: AssistantServerOptions): Server {
  if (!text(token) || !text(profileId) || !store.matchesProfile(profileId)) throw new TypeError('Invalid server binding');
  const server = createServer((req, res) => { void handle(req, res, store, token, profileId, onError, { briefings, slack, channelsHealth, executor, journal, events }).catch(error => { reportError(onError, error); res.destroy(); }); });
  server.requestTimeout = 15_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 10_000; // external: Node's default 5-second timeout can cause ECONNRESET for stalled clients.
  return server;
}
