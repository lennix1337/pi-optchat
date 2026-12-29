import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readlink, realpath, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { slackProjectChannel } from '../../../src/bot-config.ts';
import { HANDOFF_MAX_BYTES } from '../../../src/handoff-envelope.ts';
import { scrubSecrets } from '../../../src/secret-scrub.ts';
import { Outbox, OutboxRefused, type OutboxOptions, type OutboxRow } from '../outbox/outbox.ts';
import { immediate } from '../store/transaction.ts';
import { renderCard } from './home-card.ts';
import { homeBlocks, plainText, type HomeBody } from './home-view.ts';
import type { PosterIdentity } from './persona.ts';
import { canCard, extractPlan, planBlocks, planPreview, withoutPlanTags } from './plan-card.ts';
import { isSlackChannelId, isSlackDmId, isSlackFileId, isSlackTs, isSlackUserId } from './slack-ids.ts';







/** A Slack file the operator sent: only Slack's own file host is a trusted download. */
export type SlackFile = { id: string; name: string; mimetype: string; url: string };
/** A Slack file downloaded to disk under `<dir>/slack-files`. */
export type SlackDownloadedFile = { id: string; name: string; mimetype: string; path: string; bytes: number };
/** A normalized message returned by Slack thread or channel history reads. */
export type SlackHistoryMessage = { ts: string; user: string; author: string; username?: string; text: string; threadTs?: string; replyCount?: number; files: SlackFile[] };
/** A Slack channel or conversation returned by channel listing. */
export type SlackChannelInfo = { id: string; name: string; isPrivate: boolean; isIm: boolean; isMember: boolean; topic?: string; purpose?: string };
/** A reaction entry on a Slack message returned by `reactions.get`. */
export type SlackReaction = { name: string; count: number; users: string[] };
/** A pinned Slack message returned by `pins.list`. */
export type SlackPin = { ts: string; channel: string; text: string; user?: string; createdBy?: string; created?: number; permalink?: string };
/** Normalized Slack member profile returned by `users.info`. */
export type SlackMemberInfo = { id: string; name?: string; realName?: string; displayName?: string; title?: string; statusText?: string; statusEmoji?: string; tz?: string; isBot: boolean; isAdmin: boolean; isOwner: boolean; deleted: boolean };
/** Normalized custom workspace emoji entry returned by `emoji.list` without CDN image URLs. */
export type SlackEmojiEntry = { name: string; alias?: string };
/** Parses a Slack timestamp (`1793000000.000100` or epoch seconds) or ISO-8601 timestamp into Slack epoch seconds. */
export function parseSlackTimestamp(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 40) return undefined;
  if (/^\d{1,12}(?:\.\d{1,8})?$/.test(trimmed)) return trimmed;
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(trimmed)) return undefined;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) && ms >= 0 ? (ms / 1000).toFixed(6) : undefined;
}
/** Structured Slack lifecycle event persisted alongside a relayed inbox row. */
export type SlackLifecycleEvent =
  | { kind: 'message_changed'; targetTs: string; text: string; previousText?: string; user: string; threadTs?: string }
  | { kind: 'message_deleted'; targetTs: string; previousText?: string; user?: string; threadTs?: string }
  | { kind: 'reaction_added' | 'reaction_removed'; emoji: string; targetTs: string; user: string; itemUser?: string }
  | { kind: 'pin_added' | 'pin_removed'; targetTs: string; user: string; text?: string; itemUser?: string; threadTs?: string }
  | { kind: 'member_joined_channel'; user: string; inviter?: string }
  | { kind: 'member_left_channel'; user: string }
  | { kind: 'channel_rename'; name: string };

export type RelayMessage = { seq: number; sender: string; channel: string; ts: string; thread: string | null; text: string; receivedAt: string; files?: SlackFile[]; operatorText?: { text: string; ts: string }; undoTs?: string; approvalAction?: ApprovalAnswer; slash?: true; responseUrl?: string; lifecycleEvent?: SlackLifecycleEvent };
export type QueuedMessage = { delivery: string; sender: string; channel: string; ts: string; thread?: string; text: string; files?: SlackFile[]; operatorText?: string; undoTs?: string; approvalAction?: ApprovalAnswer; silent?: boolean; slash?: boolean; responseUrl?: string; lifecycleEvent?: SlackLifecycleEvent };
export type RelayChannelScope = { only: readonly string[] } | { except: readonly string[] };
/** The relay's channel for a message the operator forwarded with the shortcut: answered in the DM, never in the source channel. */
export const FORWARD_CHANNEL = 'forward';
/** The relay's channel for a tap on an App Home button: answered in the DM. */
export const HOME_CHANNEL = 'home';
export function freeChannelKey(channels: Readonly<Record<string, string>>, base: string): string {
  let key = base;
  for (let n = 1; Object.hasOwn(channels, key); n++) key = `${base}:${n}`;
  return key;
}

export const HANDOFF_CHANNEL = 'optchat-handoff';
const FILE_HOST = /^https:\/\/files\.slack\.com\//;

function fileChannels(file: Record<string, unknown>): Set<string> {
  const channels = new Set<string>();
  const addList = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const item of value) if (isSlackChannelId(item)) channels.add(item);
  };
  addList(file.channels);
  addList(file.groups);
  addList(file.ims);
  const shares = file.shares as { public?: unknown; private?: unknown } | undefined;
  for (const bucket of [shares?.public, shares?.private]) {
    if (!bucket || typeof bucket !== 'object') continue;
    for (const key of Object.keys(bucket as Record<string, unknown>)) {
      if (isSlackChannelId(key)) channels.add(key);
    }
  }
  return channels;
}
/** Trusted Slack webhook host for slash-command `response_url` ephemeral replies. */
export const RESPONSE_URL_HOST = /^https:\/\/hooks\.slack\.com\//;

/** Slack's file objects reduced to what the chat needs; anything not hosted by Slack is dropped. */
export function slackFiles(value: unknown): SlackFile[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(f => {
    const url = typeof f?.url_private_download === 'string' ? f.url_private_download : f?.url_private;
    if (typeof f?.id !== 'string' || typeof url !== 'string' || !FILE_HOST.test(url)) return [];
    return [{ id: f.id, name: typeof f.name === 'string' ? f.name.slice(0, 200) : f.id, mimetype: typeof f.mimetype === 'string' ? f.mimetype : 'application/octet-stream', url }];
  }).slice(0, 10);
}

export const MAX_TEXT = 8000;

function boundLifecycleEvent(event: SlackLifecycleEvent): SlackLifecycleEvent {
  switch (event.kind) {
    case 'message_changed':
      return {
        ...event,
        text: event.text.slice(0, MAX_TEXT),
        ...(event.previousText !== undefined ? { previousText: event.previousText.slice(0, MAX_TEXT) } : {}),
      };
    case 'message_deleted':
      return {
        ...event,
        ...(event.previousText !== undefined ? { previousText: event.previousText.slice(0, MAX_TEXT) } : {}),
      };
    case 'pin_added':
    case 'pin_removed':
      return {
        ...event,
        ...(event.text !== undefined ? { text: event.text.slice(0, MAX_TEXT) } : {}),
      };
    default:
      return event;
  }
}

const READER_GRACE_MS = 2 * 60_000;
const OFFLINE_RECEIPT = 'Recebi. O OptChat não está aberto agora; sua mensagem ficou na fila e eu respondo assim que ele voltar.';
// external: Slack marks these refusals as retryable.
const RETRYABLE_SLACK_ERRORS = new Set(['ratelimited', 'internal_error', 'service_unavailable']);

/** Replaces an approval post with its decided text (no buttons), queued with the click that decided it. */
export type RetireRequest = { channel: string; ts: string; text: string; blocks?: unknown[] };

const SLACK_KEPT = 'CREATE TABLE IF NOT EXISTS slack_kept (channel TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (channel, id))';
const SLACK_ACTIVE_THREADS = 'CREATE TABLE IF NOT EXISTS slack_active_threads (channel TEXT NOT NULL, thread TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (channel, thread))';
const SLACK_ACTIVE_THREADS_AT = 'CREATE INDEX IF NOT EXISTS slack_active_threads_at ON slack_active_threads(at)';
const SLACK_ACKED = 'CREATE TABLE IF NOT EXISTS slack_acked (profile TEXT PRIMARY KEY, seq INTEGER NOT NULL)';
const SLACK_RELAY_PROFILE_SEQ = 'CREATE INDEX IF NOT EXISTS slack_relay_profile_seq ON slack_relay(profile, seq)';

function ensureSeen(db: DatabaseSync, now: number, rebuilt: boolean): void {
  const fresh = rebuilt || !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'slack_seen'").get();
  db.exec('CREATE TABLE IF NOT EXISTS slack_seen (profile TEXT NOT NULL, delivery TEXT NOT NULL, channel TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (profile, delivery, channel))');
  db.exec('CREATE INDEX IF NOT EXISTS slack_seen_at ON slack_seen(at)');
  if (fresh) db.prepare('INSERT OR IGNORE INTO slack_seen (profile, delivery, channel, at) SELECT profile, delivery, channel, ? FROM slack_relay').run(now);
  db.prepare('DELETE FROM slack_seen WHERE at < ?').run(now - SEEN_RETENTION_MS);
}

function ensureActiveThreads(db: DatabaseSync, now: number): void {
  const fresh = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'slack_active_threads'").get();
  db.exec(SLACK_ACTIVE_THREADS);
  db.exec(SLACK_ACTIVE_THREADS_AT);
  if (fresh) {
    const cutoff = new Date(now - SEEN_RETENTION_MS).toISOString();
    db.prepare(`INSERT OR IGNORE INTO slack_active_threads (channel, thread, at)
      SELECT channel, COALESCE(thread, ts), MAX(CAST(ROUND((julianday(received_at) - 2440587.5) * 86400000) AS INTEGER))
      FROM slack_relay
      WHERE (channel LIKE 'C%' OR channel LIKE 'G%') AND COALESCE(thread, ts) <> '' AND slash IS NULL AND undo_ts IS NULL AND lifecycle_event IS NULL AND julianday(received_at) >= julianday(?)
      GROUP BY channel, COALESCE(thread, ts)`).run(cutoff);
  }
}

const SEEN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function pruneRelay(db: DatabaseSync, now: number): void {
  const cutoff = new Date(now - SEEN_RETENTION_MS).toISOString();
  const acked = db.prepare('SELECT profile, seq FROM slack_acked').all() as { profile: string; seq: number }[];
  const remove = db.prepare('DELETE FROM slack_relay WHERE profile = ? AND seq <= ? AND julianday(received_at) < julianday(?)');
  for (const row of acked) remove.run(row.profile, row.seq, cutoff);
  db.prepare('DELETE FROM slack_kept WHERE at < ?').run(now - SEEN_RETENTION_MS);
  db.prepare('DELETE FROM slack_active_threads WHERE at < ?').run(now - SEEN_RETENTION_MS);
}

const IDENTICAL_ROW = 'profile, channel, delivery, sender, ts, thread, text, files, operator_text, undo_ts, approval_action, slash, response_url, lifecycle_event';

const RELAY_COLUMNS = 'seq, profile, delivery, sender, channel, ts, thread, text, received_at, files, operator_text, undo_ts, approval_action, slash, response_url, lifecycle_event';

function addRelayColumns(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(slack_relay)').all() as { name: string }[];
  for (const [name, type] of [['files', 'TEXT'], ['operator_text', 'TEXT'], ['undo_ts', 'TEXT'], ['approval_action', 'TEXT'], ['slash', 'INTEGER'], ['response_url', 'TEXT'], ['lifecycle_event', 'TEXT']]) {
    if (!columns.some(c => c.name === name)) db.exec(`ALTER TABLE slack_relay ADD COLUMN ${name} ${type}`);
  }
}

type Migrated = { dropped: number; renamed: number; lost: string[]; rebuilt: boolean };

function rebuildRelayWithChannelKey(db: DatabaseSync): Migrated {
  const columnsOf = (index: string) => (db.prepare(`PRAGMA index_info('${index}')`).all() as { name: string }[]).map(c => c.name);
  const uniques = (db.prepare('PRAGMA index_list(slack_relay)').all() as { name: string; unique: number }[]).filter(index => index.unique).map(index => ({ name: index.name, columns: columnsOf(index.name) }));
  const looser = (columns: string[]) => columns.includes('delivery') && !columns.includes('channel');
  if (uniques.some(index => index.columns.join() === 'profile,channel,delivery') && !uniques.some(index => looser(index.columns))) return { dropped: 0, renamed: 0, lost: [], rebuilt: false };
  addRelayColumns(db);
  const count = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
  const total = count('SELECT COUNT(*) AS n FROM slack_relay');
  const distinct = count(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM slack_relay GROUP BY ${IDENTICAL_ROW})`);
  const keys = count('SELECT COUNT(*) AS n FROM (SELECT 1 FROM slack_relay GROUP BY profile, channel, delivery)');
  const dropped = new Set(uniques.filter(index => looser(index.columns)).map(index => index.name));
  const kept = (db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'slack_relay' AND sql IS NOT NULL").all() as { name: string; sql: string }[])
    .filter(index => index.name !== 'slack_relay_delivery' && index.name !== 'slack_relay_profile_seq' && !dropped.has(index.name));
  const counter = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'slack_relay'").get() as { seq: number } | undefined;
  db.exec(`DROP TABLE IF EXISTS slack_relay_next;
    CREATE TABLE slack_relay_next (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, files TEXT, operator_text TEXT, undo_ts TEXT, approval_action TEXT, slash INTEGER, response_url TEXT, lifecycle_event TEXT, UNIQUE(profile, channel, delivery));
    INSERT INTO slack_relay_next (${RELAY_COLUMNS}) SELECT seq, profile, CASE WHEN n = 1 THEN delivery ELSE delivery || '~' || seq END, sender, channel, ts, thread, text, received_at, files, operator_text, undo_ts, approval_action, slash, response_url, lifecycle_event
      FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY profile, channel, delivery ORDER BY seq) AS n FROM slack_relay WHERE seq IN (SELECT MIN(seq) FROM slack_relay GROUP BY ${IDENTICAL_ROW})) ORDER BY seq;
    DROP TABLE slack_relay;
    ALTER TABLE slack_relay_next RENAME TO slack_relay;`);
  const lost: string[] = [];
  for (const { name, sql } of kept) {
    try { db.exec(sql.replace(/^CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/i, 'CREATE $1INDEX IF NOT EXISTS ')); } catch { lost.push(name); }
  }
  db.exec('CREATE INDEX IF NOT EXISTS slack_relay_delivery ON slack_relay(delivery, channel)');
  db.exec(SLACK_RELAY_PROFILE_SEQ);
  const restored = counter ? db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'slack_relay'").run(counter.seq).changes : 0;
  if (counter && !restored) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('slack_relay', ?)").run(counter.seq);
  return { dropped: total - distinct, renamed: distinct - keys, lost, rebuilt: true };
}

function migrationWarning({ dropped, renamed, lost }: Migrated): string | undefined {
  const notes = [
    dropped || renamed ? `migrating the old database dropped ${dropped} duplicate message row(s) that were identical copies${renamed ? `, and kept ${renamed} row(s) whose content differed under a delivery id ending in ~<seq>` : ''}` : '',
    lost.length ? `could not recreate the index ${lost.join(', ')}, so it is gone from the migrated table` : '',
  ].filter(Boolean);
  return notes.length ? `Slack relay: ${notes.join('; ')}.` : undefined;
}

/**
 * Moves unread rows to the current owner of their channel, and hands that owner the delivery ids the previous owners had seen on channels a bot ever owned (their retention restarts at the handoff), with fresh sequence numbers beyond its checkpoint. A channel with
 * no bot belongs to `main`, so a message hidden from a bot that lost its channel is never skipped by that bot's cursor; a
 * handoff to a bot that no longer exists also goes to `main`. Call it only before any bot of the fleet is launched: it reads each bot's cursor file inside
 * the write transaction, and a running bot could advance that cursor afterwards (`createSlackBots` is the one caller and a test pins the order).
 */
export function reconcileSlackInbox(databasePath: string, main: string, owners: ReadonlyMap<string, string>, bots: ReadonlySet<string>, checkpoint: (profile: string) => number, warn: (text: string) => void = console.warn): number {
  const db = new DatabaseSync(databasePath);
  try {
  db.exec('PRAGMA busy_timeout=5000');
  const target = `CASE WHEN r.channel = ? THEN CASE WHEN r.profile IN (SELECT value FROM json_each(?)) THEN r.profile ELSE ? END
    ELSE COALESCE((SELECT value FROM json_each(?) WHERE key = r.channel), ?) END`;
  const targetArgs = [HANDOFF_CHANNEL, JSON.stringify([...bots]), main, JSON.stringify(Object.fromEntries(owners)), main];
  const moved = `FROM slack_relay AS r WHERE r.profile <> ${target} AND NOT EXISTS (SELECT 1 FROM slack_kept AS k WHERE k.channel = r.channel AND k.id = r.delivery)`;
  let migrated: Migrated = { dropped: 0, renamed: 0, lost: [], rebuilt: false };
  const reconciled = immediate(db, () => {
    const legacy = !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'slack_assigned'").get();
    db.exec('CREATE TABLE IF NOT EXISTS slack_assigned (channel TEXT PRIMARY KEY)');
    db.exec('CREATE TABLE IF NOT EXISTS slack_adopted (channel TEXT PRIMARY KEY)');
    db.exec(SLACK_ACKED);
    db.exec(SLACK_KEPT);
    const ownerJson = JSON.stringify(Object.fromEntries(owners));
    db.prepare('INSERT OR IGNORE INTO slack_assigned (channel) SELECT key FROM json_each(?)').run(ownerJson);
    db.prepare('INSERT OR IGNORE INTO slack_adopted (channel) SELECT channel FROM slack_assigned WHERE channel NOT IN (SELECT key FROM json_each(?))').run(ownerJson);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'slack_relay'").get()) return 0;
    addRelayColumns(db);
    migrated = rebuildRelayWithChannelKey(db);
    const now = Date.now();
    ensureSeen(db, now, migrated.rebuilt);
    if (legacy) db.prepare('INSERT OR IGNORE INTO slack_assigned (channel) SELECT channel FROM slack_seen WHERE profile <> ? AND channel <> ?').run(main, HANDOFF_CHANNEL);
    const sources = db.prepare(`SELECT DISTINCT r.profile ${moved}`).all(...targetArgs) as { profile: string }[];
    const copySeen = () => {
      db.prepare(`INSERT OR IGNORE INTO slack_seen (profile, delivery, channel, at) SELECT ${target}, r.delivery, r.channel, ? FROM slack_seen AS r WHERE r.channel <> ? AND r.channel IN (SELECT channel FROM slack_assigned) AND r.profile <> ${target}`).run(...targetArgs, now, HANDOFF_CHANNEL, ...targetArgs);
    };
    if (!sources.length) { copySeen(); return 0; }
    const cursors = JSON.stringify(Object.fromEntries(sources.map(({ profile }) => [profile, Math.max(checkpoint(profile), (db.prepare('SELECT seq FROM slack_acked WHERE profile = ?').get(profile) as { seq: number } | undefined)?.seq ?? 0)])));
    const pending = `${moved} AND r.seq > (SELECT value FROM json_each(?) WHERE key = r.profile)`;
    const args = [...targetArgs, cursors];
    const inserted = db.prepare(`INSERT INTO slack_relay (profile, delivery, sender, channel, ts, thread, text, received_at, files, operator_text, undo_ts, approval_action, slash, response_url, lifecycle_event)
      SELECT ${target}, r.delivery, r.sender, r.channel, r.ts, r.thread, r.text, r.received_at, r.files, r.operator_text, r.undo_ts, r.approval_action, r.slash, r.response_url, r.lifecycle_event
      ${pending} AND NOT EXISTS (SELECT 1 FROM slack_seen AS s WHERE s.profile = ${target} AND s.delivery = r.delivery AND s.channel = r.channel) ORDER BY r.seq ON CONFLICT(profile, channel, delivery) DO NOTHING`).run(...targetArgs, ...args, ...targetArgs);
    copySeen();
    db.prepare(`DELETE FROM slack_seen WHERE (profile, delivery, channel) IN (SELECT r.profile, r.delivery, r.channel ${pending} AND EXISTS (SELECT 1 FROM slack_relay AS t WHERE t.profile = ${target} AND t.delivery = r.delivery AND t.channel = r.channel))`).run(...args, ...targetArgs);
    const removed = db.prepare(`DELETE FROM slack_relay WHERE seq IN (SELECT r.seq ${pending})`).run(...args);
    return Number(removed.changes) - Number(inserted.changes);
  });
  const notice = migrationWarning(migrated);
  if (notice) warn(notice);
  return reconciled;
  } finally {
    db.close();
  }
}

function inboxFilter(scope?: RelayChannelScope): [string, string[]] {
  if (!scope) return ['', []];
  const only = 'only' in scope;
  return [only ? ' AND channel IN (SELECT value FROM json_each(?))'
    : ' AND (channel NOT IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM slack_kept AS k WHERE k.channel = slack_relay.channel AND k.id = slack_relay.delivery))', [JSON.stringify(only ? scope.only : scope.except)]];
}

async function openedPath(fd: number): Promise<string | undefined> {
  try { return await readlink(`/proc/self/fd/${fd}`); } catch { return undefined; }
}

async function openedFileIsValidated(fd: number, real: string, info: { dev: number | bigint; ino: number | bigint }): Promise<boolean> {
  const opened = await openedPath(fd);
  if (opened !== undefined) return opened === real;
  try {
    const validated = await stat(real);
    return validated.dev === info.dev && validated.ino === info.ino;
  } catch { return false; }
}

export class SlackRelay {
  private readonly db: DatabaseSync;
  private readonly profileId: string;
  private readonly now: () => number;
  /** False for a bot relay: the bot starts on the message itself, so the offline receipt would be false. */
  private readonly receipts: boolean;
  /** Starts at construction: right after a service restart the open session has not polled yet, not gone away. */
  private lastRead: number;
  private poster: SlackPoster | undefined;
  private pending: Promise<unknown> = Promise.resolve();
  private retryTimer: NodeJS.Timeout | undefined;
  /** Readers held by `waitAfter`; each is ended by a new message or by its own deadline. */
  private readonly arrivals = new Set<() => void>();
  private closed = false;
  /** The relay's effects: receipts and retirements are staged with the message; HTTP writes are recorded by `record`. */
  readonly outbox: Outbox;

  constructor(options: { databasePath: string; profileId: string; now?: () => number; outbox?: OutboxOptions; warn?: (text: string) => void; receipts?: boolean }) {
    this.profileId = options.profileId; this.now = options.now ?? Date.now; this.receipts = options.receipts ?? true;
    this.lastRead = this.now();
    this.db = new DatabaseSync(options.databasePath);
    try {
      this.db.exec(`PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS slack_relay (seq INTEGER PRIMARY KEY AUTOINCREMENT, profile TEXT NOT NULL, delivery TEXT NOT NULL, sender TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, text TEXT NOT NULL, received_at TEXT NOT NULL, UNIQUE(profile, channel, delivery));`);
      const migrated = immediate(this.db, () => {
        addRelayColumns(this.db);
        const result = rebuildRelayWithChannelKey(this.db);
        const now = this.now();
        ensureSeen(this.db, now, result.rebuilt);
        this.db.exec(SLACK_ACKED);
        this.db.exec(SLACK_KEPT);
        this.db.exec(SLACK_RELAY_PROFILE_SEQ);
        ensureActiveThreads(this.db, now);
        pruneRelay(this.db, now);
        return result;
      });
      const notice = migrationWarning(migrated);
      if (notice) (options.warn ?? console.warn)(notice);
      const lookup = (this.db.prepare("PRAGMA index_info('slack_relay_delivery')").all() as { name: string }[]).map(c => c.name).join();
      if (lookup && lookup !== 'delivery,channel') this.db.exec('DROP INDEX slack_relay_delivery');
      this.db.exec('CREATE INDEX IF NOT EXISTS slack_relay_delivery ON slack_relay(delivery, channel)');
      this.outbox = new Outbox(this.db, options.profileId, { now: this.now, ...options.outbox });

      this.outbox.recover();
    } catch (error) { this.db.close(); throw error; }
  }

  /** The poster that delivers the outbox; optional, so intake works before a bot token is configured. Pending rows go out now. */
  attach(poster: SlackPoster): void { this.poster = poster; this.schedule(); }

  /** Whether a Slack poster is attached for direct interactive API calls such as `views.open`. */
  get hasPoster(): boolean { return this.poster !== undefined; }

  /** Opens a Slack modal directly using the interactive `trigger_id` without waiting on the outbox queue. */
  openModal(triggerId: string, view: Record<string, unknown>): Promise<void> {
    if (!this.poster) return Promise.reject(new OutboxRefused('poster_unavailable'));
    return this.poster.openModal(triggerId, view);
  }

  /** Sends a direct DM notice to the operator when an interactive modal action cannot open. */
  notifyOperator(text: string): Promise<void> {
    if (!this.poster) return Promise.reject(new OutboxRefused('poster_unavailable'));
    return this.poster.send(text).then(() => undefined);
  }

  private keep(channel: string, id: string): void { this.db.prepare('INSERT OR IGNORE INTO slack_kept (channel, id, at) VALUES (?, ?, ?)').run(channel, id, this.now()); }

  /** Remembers what the main profile posted in a bot's channel, and the thread it posted in, so what answers it comes back to the main profile. */
  opened(channel: string, posts: readonly string[]): void { for (const ts of posts) this.keep(channel, ts); }

  /** Whether a post or delivery id is kept by this relay without mutating `slack_kept`. */
  isKept(channel: string, post: string | undefined): boolean {
    return !!post && !!this.db.prepare('SELECT 1 FROM slack_kept WHERE channel = ? AND id = ?').get(channel, post);
  }

  /** Whether an inbound message answers such a post (a reply in its thread, a tap on its buttons, an undo of such an answer); it is then kept from the bot. */
  keeps(message: Pick<QueuedMessage, 'channel' | 'delivery' | 'ts'>, post: string | undefined): boolean {
    if (!this.isKept(message.channel, post)) return false;
    for (const id of [message.delivery, message.ts]) this.keep(message.channel, id);
    return true;
  }

  /** Remembers a thread root in a mention-gated channel (or refreshes its timestamp) across restarts. */
  rememberThread(channel: string, thread: string): void {
    if (!channel || !thread) return;
    this.db.prepare('INSERT INTO slack_active_threads (channel, thread, at) VALUES (?, ?, ?) ON CONFLICT(channel, thread) DO UPDATE SET at = MAX(at, excluded.at)').run(channel, thread, this.now());
  }

  /** Whether a thread root in a channel is active within the retention window. */
  isActiveThread(channel: string, thread: string): boolean {
    if (!channel || !thread) return false;
    return !!this.db.prepare('SELECT 1 FROM slack_active_threads WHERE channel = ? AND thread = ? AND at >= ?').get(channel, thread, this.now() - SEEN_RETENTION_MS);
  }

  /**
   * Queues an operator message. The message, its offline receipt and the `retire` update of the approval post it
   * answers commit in one transaction, so a crash after the commit still sends them, once, and a crash before it sends nothing.
   * A delivery is a duplicate for its profile and channel, also after its row is gone: every delivery is recorded in `slack_seen`
   * for thirty days. `reconcileSlackInbox` hands a new channel owner the ids the old owner had seen, so a redelivery after a move is still a duplicate. The same id in
   * another channel is a different message. An approval or plan click id carries its channel, post and action time, so a later click on the same post is new; a choice answer is one per question post, so a second tap on it is a duplicate. A handoff is addressed to one profile, so its id is a duplicate only in that profile.
   */
  enqueue(message: QueuedMessage, retire?: RetireRequest): 'relayed' | 'duplicate' {
    if (message.channel === HANDOFF_CHANNEL && Buffer.byteLength(message.text, 'utf8') > HANDOFF_MAX_BYTES) throw new Error(`A handoff cannot be larger than ${HANDOFF_MAX_BYTES} bytes.`);
    const files = message.files?.length ? JSON.stringify(message.files) : null;
    const lifecycleEvent = message.lifecycleEvent ? JSON.stringify(boundLifecycleEvent(message.lifecycleEvent)) : null;
    const relayed = immediate(this.db, () => {
      const handoff = message.channel === HANDOFF_CHANNEL;
      if (this.db.prepare('SELECT 1 FROM slack_seen WHERE profile = ? AND delivery = ? AND channel = ?').get(this.profileId, message.delivery, message.channel)) return false;
      const result = this.db.prepare('INSERT OR IGNORE INTO slack_relay (profile, delivery, sender, channel, ts, thread, text, received_at, files, operator_text, undo_ts, approval_action, slash, response_url, lifecycle_event) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(this.profileId, message.delivery, message.sender, message.channel, message.ts, message.thread ?? null, message.channel === HANDOFF_CHANNEL ? message.text : message.text.slice(0, MAX_TEXT), new Date(this.now()).toISOString(), files, message.operatorText ?? null, message.undoTs ?? null, message.approvalAction ?? null, message.slash ? 1 : null, message.responseUrl ?? null, lifecycleEvent);
      if (!result.changes) return false;
      this.db.prepare('INSERT OR IGNORE INTO slack_seen (profile, delivery, channel, at) VALUES (?, ?, ?, ?)').run(this.profileId, message.delivery, message.channel, this.now());
      this.stageReceipt(message);
      if (retire && this.poster) this.outbox.stage({ id: `retire:${message.delivery}`, channel: 'slack', kind: 'retire', payload: retire });
      return true;
    });
    if (!relayed) return 'duplicate';
    for (const arrived of [...this.arrivals]) arrived();
    this.schedule();
    return 'relayed';
  }

  /**
   * Says back, in the thread of the post, that a second tap on a question already answered was not taken, so it is not lost in
   * silence. A redelivery of the first tap (same action time) says nothing. Returns whether a notice was staged.
   */
  declineSecondAnswer(message: { delivery: string; channel: string; ts: string; thread: string }, text: string): boolean {
    const first = this.db.prepare('SELECT ts FROM slack_relay WHERE profile = ? AND delivery = ? AND channel = ?').get(this.profileId, message.delivery, message.channel) as { ts: string } | undefined;
    const poster = this.poster;
    if (!first || first.ts === message.ts || !poster) return false;
    const destination = this.receiptDestination(poster, message.channel);
    if (destination === null) return false;
    immediate(this.db, () => { this.outbox.stage({ id: `declined:${message.delivery}:${message.ts}`, channel: 'slack', kind: 'receipt', payload: { text, thread: message.thread, ...(destination ? { destination } : {}) } }); });
    this.schedule();
    return true;
  }

  private receiptDestination(poster: SlackPoster, channel: string): string | null | undefined {
    return channel.startsWith('D') || channel === FORWARD_CHANNEL || channel === HOME_CHANNEL ? undefined : poster.nameOf(channel);
  }

  /** Republishes the cached App Home view without the buttons for a tapped approval, so rapid duplicate taps do not pile up. */
  retireHomeApproval(thread: string): void {
    const poster = this.poster;
    if (!poster) return;
    this.pending = this.pending.then(() => poster.retireHomeApproval(thread)).catch(() => undefined);
  }

  /** Whether a reader has polled within the grace window (or receipts are disabled for an on-demand bot relay). */
  readerActive(): boolean {
    return !this.receipts || this.now() - this.lastRead <= READER_GRACE_MS;
  }

  /** Stages the automatic receipt for a DM or project-channel message when no reader has been present for a while. */
  private stageReceipt(message: QueuedMessage): void {
    const poster = this.poster;
    if (this.readerActive() || message.silent || message.lifecycleEvent || message.channel === HANDOFF_CHANNEL || message.undoTs || !poster) return;
    const destination = this.receiptDestination(poster, message.channel);
    if (destination === null) return;
    const thread = message.thread ?? (isSlackChannelId(message.channel) ? message.ts : undefined);
    this.outbox.stage({ id: `receipt:${message.delivery}`, channel: 'slack', kind: 'receipt', payload: { text: OFFLINE_RECEIPT, ...(thread ? { thread } : {}), ...(destination ? { destination } : {}) } });
  }

  /** An outbound Slack write requested over the loopback API: its intent commits before the call (see `Outbox.perform`). */
  record<T>(kind: string, payload: unknown, run: () => Promise<T>, audit?: (result: T) => unknown): Promise<T> { return this.outbox.perform('slack', kind, payload, run, audit); }

  /** Runs one dispatch pass; passes are serialized, and a pass schedules the next one when a retry comes due. */
  private schedule(): void { this.pending = this.pending.then(() => this.flush()).catch(() => undefined); }
  private async flush(): Promise<void> {
    const poster = this.poster;
    if (!poster) return;
    clearTimeout(this.retryTimer);
    await this.outbox.dispatch(row => this.deliver(poster, row));
    const next = this.outbox.nextDueAt();
    if (next !== null) { this.retryTimer = setTimeout(() => this.schedule(), Math.max(0, next - this.now())); this.retryTimer.unref(); }
  }
  private async deliver(poster: SlackPoster, row: OutboxRow): Promise<void> {
    const payload = row.payload as Record<string, string | undefined> & { blocks?: unknown };
    if (row.kind === 'receipt') { await poster.send(String(payload.text), payload.thread, payload.destination); return; }
    if (row.kind === 'retire') { await poster.update(String(payload.channel), String(payload.ts), String(payload.text), Array.isArray(payload.blocks) ? payload.blocks : []); return; }
    throw new OutboxRefused('unknown_outbox_kind');
  }

  /**
   * Messages after `seq`, oldest first, like `after`; when there are none, holds the read up to `waitMs` and answers as soon as
   * a message arrives. Nothing is polled in between: the arrival itself ends the wait.
   */
  async waitAfter(seq: number, limit: number, waitMs: number, scope?: RelayChannelScope): Promise<RelayMessage[]> {
    const rows = this.after(seq, limit, scope);
    if (rows.length || waitMs <= 0) return rows;
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); this.arrivals.delete(done); resolve(); };
      const timer = setTimeout(done, waitMs);
      this.arrivals.add(done);
    });

    return this.closed ? [] : this.after(seq, limit, scope);
  }

  /** Records, in the database the owner change reads, that `profile` has confirmed everything up to `seq`, never beyond that profile's own newest row. */
  acknowledge(profile: string, seq: number): void {
    this.db.prepare('INSERT INTO slack_acked (profile, seq) VALUES (?, MIN(?, COALESCE((SELECT MAX(seq) FROM slack_relay WHERE profile = ?), 0))) ON CONFLICT(profile) DO UPDATE SET seq = MAX(seq, excluded.seq)').run(profile, seq, profile);
  }

  /** Checks for unconsumed rows without marking a reader as present. */
  hasAfter(seq: number, scope?: RelayChannelScope): boolean {
    const [filter, args] = inboxFilter(scope);
    return !!this.db.prepare(`SELECT 1 FROM slack_relay WHERE profile = ? AND seq > ?${filter} LIMIT 1`).get(this.profileId, seq, ...args);
  }

  /**
   * Channels the coordinator inherited from a bot, recorded when the bot lost them; a channel a bot owns again is left out.
   * With `withAssigned` (no usable bots config, so nothing was reconciled) every channel ever assigned to a bot counts too,
   * read without writing, so a start that cannot fix or write the database still keeps them out of task intake. Channels
   * where another profile still holds rows count too, for a database that predates the assignment tables.
   */
  heldChannels(owned: ReadonlySet<string> = new Set(), withAssigned = false): string[] {
    const wanted = withAssigned ? "('slack_adopted', 'slack_assigned')" : "('slack_adopted')";
    const tables = (this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ${wanted}`).all() as { name: string }[]).map(t => t.name);
    const sources = tables.map(t => `SELECT channel FROM ${t}`);
    if (withAssigned && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'slack_relay'").get()) sources.push('SELECT channel FROM slack_relay WHERE profile <> ?');
    if (!sources.length) return [];
    const rows = this.db.prepare(`${sources.join(' UNION ')} ORDER BY channel`).all(...sources.length > tables.length ? [this.profileId] : []) as { channel: string }[];
    return rows.map(r => r.channel).filter(c => !owned.has(c) && slackProjectChannel(c));
  }

  /** Messages after `seq`, oldest first. Reading marks a reader as present. */
  after(seq: number, limit: number, scope?: RelayChannelScope): RelayMessage[] {
    this.lastRead = this.now();
    const [filter, args] = inboxFilter(scope);
    const rows = this.db.prepare(`SELECT seq, sender, channel, ts, thread, text, received_at, files, operator_text, undo_ts, approval_action, slash, response_url, lifecycle_event FROM slack_relay WHERE profile = ? AND seq > ?${filter} ORDER BY seq LIMIT ?`).all(this.profileId, seq, ...args, limit) as Record<string, string | number | null>[];
    return rows.map(row => ({ seq: Number(row.seq), sender: String(row.sender), channel: String(row.channel), ts: String(row.ts), thread: row.thread === null ? null : String(row.thread), text: String(row.text), receivedAt: String(row.received_at), ...(row.undo_ts ? { undoTs: String(row.undo_ts) } : {}), ...(row.approval_action ? { approvalAction: String(row.approval_action) as ApprovalAnswer } : {}), ...(row.files ? { files: JSON.parse(String(row.files)) as SlackFile[] } : {}), ...(row.operator_text !== null ? { operatorText: { text: String(row.operator_text), ts: String(row.ts) } } : {}), ...(row.slash ? { slash: true as const } : {}), ...(row.response_url ? { responseUrl: String(row.response_url) } : {}), ...(row.lifecycle_event ? { lifecycleEvent: JSON.parse(String(row.lifecycle_event)) as SlackLifecycleEvent } : {}) }));
  }

  /** Settles the running dispatch pass (tests, shutdown). */
  idle(): Promise<unknown> { return this.pending; }
  close(): void { this.closed = true; clearTimeout(this.retryTimer); for (const done of [...this.arrivals]) done(); this.db.close(); }
}

const POST_URL = 'https://slack.com/api/chat.postMessage';
const EPHEMERAL_URL = 'https://slack.com/api/chat.postEphemeral';
const UPDATE_URL = 'https://slack.com/api/chat.update';
const API = 'https://slack.com/api/';
const MAX_DOWNLOAD = 50 * 1024 * 1024;
const SECRET_NAME = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.npmrc|\.netrc|\.pgpass|\.pypirc|\.htpasswd|\.git-credentials|\.git[\\/]config|\.(?:bash|zsh)?(?:rc|_profile)|\.profile|shadow|\.s3cfg|\.boto|\.terraformrc|\.vault-token|wallet\.dat|\.[a-z]*_history|kubeconfig[^\\/]*|auth\.json|[^\\/]*(?:credential|secret|token|service[-_]?account|password|passwd)[^\\/]*|id_(?:rsa|dsa|ecdsa|ed25519)[^\\/]*|[^\\/]*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|gpg|p8|keytab|ovpn|tfstate(?:\.backup)?|db|sqlite3?))$/i;
const SECRET_DIR = /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|\.config[\\/](?:gcloud|gh))[\\/]/i;
const secretPath = (path: string) => SECRET_NAME.test(path) || SECRET_DIR.test(path);
const GENERATED_ROOTS = ['projetos', 'scratch', 'Downloads', 'Documents'];
async function generatedRoots(): Promise<string[]> {
  const candidates = [tmpdir(), '/tmp', '/var/tmp', ...GENERATED_ROOTS.map((folder) => join(homedir(), folder))];
  const resolved = await Promise.all(candidates.map(async (root) => {
    try { return await realpath(root); } catch { return undefined; }
  }));
  return resolved.filter((root): root is string => root !== undefined);
}
async function inGeneratedFolder(real: string): Promise<boolean> {
  return (await generatedRoots()).some((root) => real.startsWith(root + sep));
}
const MAX_UPLOAD = 50 * 1024 * 1024;
const isPicture = (bytes: Buffer) => bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) || bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) || bytes.subarray(0, 4).toString('latin1') === 'GIF8';
const PART = 3900;
const SESSION_SILENT_AFTER_MS = 5 * 60_000;
// external: Slack section block text is limited to 3,000 characters.
const SECTION_MAX = 3000;
/** The button ids `SlackChannel` turns into the operator's `aprovar`/`negar` in the post's thread. */
export type ApprovalAnswer = 'aprovar' | 'negar' | 'aprovar sessão';
export const APPROVAL_ACTIONS: Readonly<Record<string, ApprovalAnswer>> = { optchat_approve: 'aprovar', optchat_deny: 'negar', optchat_approve_session: 'aprovar sessão' };
/** The answer buttons of a question post: `optchat_choice_<n>`, each carrying its own label as value. */
export const CHOICE_ACTION = 'optchat_choice';
export const CHOICE_MIN = 2, CHOICE_MAX = 5, CHOICE_LABEL_MAX = 75, SESSION_ALLOW_MAX = 150;
/** The command buttons of a DM recovery post: `optchat_cmd_<n>`, each carrying an allowlisted raw command as value. */
export const COMMAND_ACTION = 'optchat_cmd';
export const COMMAND_MIN = 1, COMMAND_MAX = 5, COMMAND_LABEL_MAX = 75;
const ALLOWED_COMMAND = /^(?:status|login [a-z0-9][a-z0-9_-]{0,63})$/;

/** Strict allowlist for one-tap DM command buttons: safe recovery and status commands only. */
export const isAllowedCommand = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= COMMAND_LABEL_MAX && ALLOWED_COMMAND.test(value);

/** Validates a list of 1..5 unique allowlisted DM command button payloads. */
export const validCommands = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length >= COMMAND_MIN && value.length <= COMMAND_MAX
  && value.every(isAllowedCommand) && new Set(value).size === value.length;
/** The longest text of a plan card. */
export const PLAN_MAX = 12_000;

const approvalButton = (action_id: string, label: string, extra: Record<string, unknown> = {}) => ({ type: 'button', action_id, value: action_id, text: plainText(label), ...extra });

export const DRAFT_ACTIONS: ReadonlyMap<string, DraftAction> = new Map([
  ['optchat_draft_approve', 'approve'], ['optchat_draft_edit', 'edit'], ['optchat_draft_discard', 'discard'],
] as const);
export type DraftAction = 'approve' | 'edit' | 'discard';

function approvalBlocks(text: string, sessionAllow?: string): unknown[] {
  const button = approvalButton;
  const session = sessionAllow ? [button('optchat_approve_session', 'Aprovar nesta sessão', { confirm: { title: plainText('Liberar nesta sessão?'), text: plainText(`Libera só: ${sessionAllow}. Vale até a sessão reiniciar; qualquer outra chamada continua pedindo aprovação.`.slice(0, 300)), confirm: plainText('Liberar'), deny: plainText('Cancelar') } })] : [];
  return [
    { type: 'section', text: { type: 'mrkdwn', text } },
    { type: 'actions', elements: [button('optchat_approve', 'Aprovar', { style: 'primary' }), ...session, button('optchat_deny', 'Negar', { style: 'danger' })] },
  ];
}

const tableCells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
const tableRow = (line: string | undefined): boolean => line !== undefined && /^\s*\|.*\|\s*$/.test(line);
const tableRule = (line: string | undefined): boolean => tableRow(line) && tableCells(line!).every(cell => /^:?-{3,}:?$/.test(cell));

function tablesToRecords(markdown: string): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!tableRow(lines[i]) || !tableRule(lines[i + 1])) { out.push(lines[i]!); continue; }
    const heads = tableCells(lines[i]!);
    const records: string[] = [];
    for (i += 2; tableRow(lines[i]); i++) {
      const cells = tableCells(lines[i]!);
      records.push([`*${cells[0] ?? ''}*`, ...heads.slice(1).map((head, at) => `${head}: ${cells[at + 1] ?? ''}`)].join('\n'));
    }
    i--;
    out.push(records.join('\n\n'));
  }
  return out.join('\n');
}


const DENIAL = /^(?:negar|nega|n[aã]o|parar|pare|cancelar|cancela|deny|stop|no)\b/i;
const choiceStyle = (label: string, index: number) => DENIAL.test(label) ? 'danger' : index === 0 ? 'primary' : undefined;

/** The question's text with 2..5 one-tap answers under it, the recommended one first. */
export function choiceBlocks(text: string, choices: readonly string[]): unknown[] {
  return [
    { type: 'section', text: { type: 'mrkdwn', text } },
    { type: 'actions', elements: choices.map((label, index) => ({ type: 'button', action_id: `${CHOICE_ACTION}_${index}`, value: label, text: plainText(label), ...(choiceStyle(label, index) ? { style: choiceStyle(label, index) } : {}) })) },
  ];
}

/** A DM post with 1..5 one-tap allowlisted command buttons under it, the first highlighted as primary. */
export function commandBlocks(text: string, commands: readonly string[]): unknown[] {
  return [
    { type: 'section', text: { type: 'mrkdwn', text } },
    { type: 'actions', elements: commands.map((command, index) => ({ type: 'button', action_id: `${COMMAND_ACTION}_${index}`, value: command, text: plainText(command), ...(index === 0 ? { style: 'primary' } : {}) })) },
  ];
}

const validChoices = (choices: readonly string[]) => choices.length >= CHOICE_MIN && choices.length <= CHOICE_MAX
  && choices.every(c => typeof c === 'string' && c.trim().length > 0 && c.length <= CHOICE_LABEL_MAX) && new Set(choices).size === choices.length;

function fileLink(url: string): string {
  const [location = '', fragment] = url.slice('file://'.length).split('#');
  let path = location;
  try { path = decodeURIComponent(location); } catch {   }
  const line = /^L(\d+)/.exec(fragment ?? '')?.[1];
  return `\`${path.replace(/^\/(?=[A-Za-z]:)/, '')}${line ? `:${line}` : ''}\``;
}

function inlineMrkdwn(text: string): string {
  return text
    .replace(/^(\s*)[-*] \[( |x|X)\] /gm, (_, indent: string, mark: string) => `${indent}${mark === ' ' ? '\u2610' : '\u2611'} `)
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/~~(.+?)~~/g, '~$1~')
    .replace(/\[([^\]\n]+)\]\((file:\/\/[^)\s]+)\)/g, (_, _label: string, url: string) => fileLink(url))
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<$2|$1>');
}

/**
 * What the phone's lock screen shows when a post carries blocks: Slack reads the top-level `text`, so it opens with the
 * subject or outcome (first line, link targets dropped), never with the whole body.
 */
export function preview(text: string, max = 120): string {
  const line = (text.split('\n').map(l => l.trim()).find(Boolean) ?? '').replace(/<([^|>]+)\|([^>]+)>/g, '$2').replace(/<([^>]+)>/g, '$1').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}\u2026` : line;
}

const outsideInlineCode = (text: string): string => {
  const code: string[] = [], held = text.replace(/`[^`\n]+`/g, piece => `\uE000${code.push(piece) - 1}\uE001`);
  return inlineMrkdwn(held).replace(/\uE000(\d+)\uE001/g, (_, at: string) => code[Number(at)]!);
};

/**
 * Markdown from the agent to Slack mrkdwn: bold, headings, links, strikethrough, task lists, file links and tables as
 * records; fenced and inline code pass through untouched.
 */
export function slackText(markdown: string): string {
  return markdown.split(/(^```[^\n]*\n[\s\S]*?(?:^```[ \t]*$|$(?![\s\S])))/m).map((piece, at) => at % 2 ? piece : outsideInlineCode(tablesToRecords(piece))).join('');
}

function parts(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > PART) {
    const cut = rest.lastIndexOf('\n', PART) > PART / 2 ? rest.lastIndexOf('\n', PART) : PART;
    out.push(rest.slice(0, cut)); rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.trim()) out.push(rest);
  return out;
}

const USER_CACHE_TTL_MS = 15 * 60_000;
const USER_CACHE_MAX = 500;
const VISIBILITY_CACHE_TTL_MS = 60_000;
const VISIBILITY_CACHE_MAX = 500;
const MEMBER_CACHE_TTL_MS = 60_000;
const MEMBER_CACHE_MAX = 500;
const EMOJI_CACHE_TTL_MS = 10 * 60_000;
const EMOJI_LIST_DEFAULT_LIMIT = 50;
const EMOJI_LIST_MAX_LIMIT = 200;
const MEMBER_CHECK_CONCURRENCY = 5;
const USER_CONVERSATIONS_MAX_PAGES = 10;
const USER_CONVERSATIONS_FALLBACK_ERRORS = new Set([
  'slack_missing_scope',
  'slack_not_allowed_token_type',
  'slack_unknown_method',
  'slack_method_deprecated',
  'slack_access_denied',
]);
const EPHEMERAL_DM_FALLBACK_ERRORS = new Set([
  'slack_not_in_channel',
  'slack_channel_not_found',
  'slack_user_not_in_channel',
  'slack_is_archived',
]);
const DELAYED_SLASH_DM_PREFIX = '_(Resposta atrasada do `/optchat` entregue na sua DM)_\n\n';
const SLACK_READ_MAX = 200;
const THREAD_PAGES_MAX = 10;
const ALLOWED_CHANNEL_TYPES = new Set(['public_channel', 'private_channel', 'im', 'mpim']);

function profileDisplayName(profile: unknown): string | undefined {
  if (!profile || typeof profile !== 'object') return undefined;
  const p = profile as Record<string, unknown>;
  for (const key of ['display_name_normalized', 'display_name', 'real_name_normalized', 'real_name', 'name']) {
    if (typeof p[key] === 'string' && p[key].trim()) return p[key].trim();
  }
  return undefined;
}

/** Posts to the operator’s DM or a configured project channel. */
export class SlackPoster {
  private options: { botToken: string; operator: string; channels: Record<string, string>; fetch: typeof fetch; now: () => number; dotPath?: string; imageRetryMs?: number; silentMs?: number; persona?: PosterIdentity };
  private cardCache: { key: string; file: string } | undefined;
  /** This workspace refused the Home's container block: its details go out laid open. */
  private flatHome = false;
  private home: HomeBody | undefined;
  private silentSince: number | undefined;
  private lastSeen = 0;
  private silence: NodeJS.Timeout | undefined;
  private readonly userCache = new Map<string, { name: string; expiresAt: number }>();
  private readonly visibilityCache = new Map<string, { visible: boolean; expiresAt: number }>();
  private readonly memberCache = new Map<string, { member: boolean; expiresAt: number }>();
  private emojiCache: { emojis: readonly SlackEmojiEntry[]; expiresAt: number } | undefined;
  constructor(options: { botToken: string; operator: string; channels?: Record<string, string>; fetch?: typeof fetch; now?: () => number; dotPath?: string; imageRetryMs?: number; silentMs?: number; persona?: PosterIdentity }) {
    if (!/^xoxb-[\x21-\x7e]+$/.test(options.botToken)) throw new Error('invalid_bot_token');
    if (!/^[UW][A-Z0-9]{2,20}$/.test(options.operator)) throw new Error('invalid_operator');
    this.options = { fetch: globalThis.fetch, now: Date.now, channels: {}, ...options };
  }

  get operator(): string { return this.options.operator; }

  /** The name a post carries when it brings none of its own. */
  get name(): string | undefined { return this.options.persona?.name; }

  /** The configured name of a project channel id, or null. */
  nameOf(id: string): string | null {
    return Object.entries(this.options.channels).find(([, value]) => value === id)?.[0] ?? null;
  }

  private destination(name: string): string | undefined {
    return Object.hasOwn(this.options.channels, name) ? this.options.channels[name] : undefined;
  }

  canSend(name: string): boolean { return this.destination(name) !== undefined; }

  /** The Slack id a configured channel name posts to, or undefined for a name this poster does not know. */
  channelId(name: string): string | undefined { return this.destination(name); }

  /** Lets replies reach channels whose messages moved here from a removed bot, by their raw Slack id. */
  adopt(ids: readonly string[]): void {
    const channels = { ...this.options.channels };
    for (const id of ids) {
      if (Object.values(channels).includes(id)) continue;
      channels[freeChannelKey(channels, Object.hasOwn(channels, id) ? `adopted:${id}` : id)] = id;
    }
    this.options.channels = channels;
  }

  /**
   * With `approval`, a one-part post also carries Aprovar/Negar buttons (and, with `sessionAllow`, the session button);
   * with `choices`, its last part carries one answer button each.
   * `persona` is the name and icon of this post; what it leaves out stays the poster's own.
   * Also returns the conversation id Slack posted to (the DM's `D…` id), which `update` needs.
   */
  async send(text: string, threadTs?: string, channel?: string, options: { approval?: boolean; broadcast?: boolean; sessionAllow?: string; choices?: readonly string[]; commands?: readonly string[]; persona?: PosterIdentity } = {}): Promise<{ parts: number; ts: string; channel?: string; timestamps?: string[] }> {
    const identity = this.identity(options.persona);
    const destination = channel !== undefined ? this.destination(channel) : Object.keys(identity).length ? await this.operatorDm() : this.options.operator;
    if (!destination) throw new OutboxRefused('unknown_channel');
    const plan = options.approval || options.choices || options.commands ? undefined : extractPlan(text);
    if (plan && canCard(plan)) {
      const body = await this.call(POST_URL, { ...identity, channel: destination, text: planPreview(plan.plan), blocks: planBlocks(plan, { actions: channel === undefined }), ...(threadTs ? { thread_ts: threadTs, ...(options.broadcast ? { reply_broadcast: true } : {}) } : {}), unfurl_links: false }) as { ts?: unknown; channel?: unknown };
      const ts = typeof body.ts === 'string' ? body.ts : '';
      return { parts: 1, ts, ...(typeof body.channel === 'string' ? { channel: body.channel } : {}) };
    }
    const chunks = parts(slackText(withoutPlanTags(text)));
    if (!chunks.length) throw new OutboxRefused('empty_message');
    const commands = options.commands;
    if (commands && (channel !== undefined || options.approval || options.choices || !validCommands(commands))) throw new OutboxRefused('invalid_commands');
    const choices = options.choices;
    if (choices && (options.approval || !validChoices(choices))) throw new OutboxRefused('invalid_choices');
    if (choices && chunks.at(-1)!.length > SECTION_MAX) chunks.push('Escolha uma opção:');
    if (commands && chunks.at(-1)!.length > SECTION_MAX) chunks.push('Escolha um comando:');
    const buttons = options.approval && chunks.length === 1 && chunks[0]!.length <= SECTION_MAX;
    let ts = '', posted: string | undefined;
    const timestamps: string[] = [];
    for (const [index, chunk] of chunks.entries()) {
      let body: { ts?: unknown; channel?: unknown };
      try { body = await this.call(POST_URL, { ...identity, channel: destination, text: buttons ? preview(chunk) : chunk, ...(buttons ? { blocks: approvalBlocks(chunk, options.sessionAllow) } : choices && index === chunks.length - 1 ? { blocks: choiceBlocks(chunk, choices) } : commands && index === chunks.length - 1 ? { blocks: commandBlocks(chunk, commands) } : {}), ...(threadTs ? { thread_ts: threadTs, ...(options.broadcast ? { reply_broadcast: true } : {}) } : {}), unfurl_links: false }); }

      catch (error) { throw index === 0 ? error : new Error('slack_partial_post'); }
      ts = typeof body.ts === 'string' ? body.ts : ts;
      if (typeof body.ts === 'string') timestamps.push(body.ts);
      posted = typeof body.channel === 'string' ? body.channel : posted;
    }
    return { parts: chunks.length, ts, ...(posted ? { channel: posted } : {}), ...(chunks.length > 1 ? { timestamps } : {}) };
  }

  /**
   * Sends an ephemeral reply visible only to the invoking operator, trying Slack's `response_url` (strictly validated
   * against `https://hooks.slack.com/`) first, falling back to `chat.postEphemeral` if the first chunk fails with a
   * non-OK HTTP status, and finally falling back to the operator DM if the bot cannot post ephemerally to that channel.
   * Secrets are scrubbed before delivery.
   */
  async sendEphemeral(text: string, options: { channel?: string; user?: string; responseUrl?: string; choices?: readonly string[] } = {}): Promise<{ parts: number; via: 'response_url' | 'ephemeral' | 'dm' }> {
    const clean = scrubSecrets(text);
    const rendered = slackText(withoutPlanTags(clean));
    const chunks = parts(rendered);
    if (!chunks.length) throw new OutboxRefused('empty_message');
    const choices = options.choices;
    if (choices && !validChoices(choices)) throw new OutboxRefused('invalid_choices');
    if (choices && chunks.at(-1)!.length > SECTION_MAX) chunks.push('Escolha uma opção:');
    if (options.responseUrl !== undefined) {
      if (!RESPONSE_URL_HOST.test(options.responseUrl)) throw new OutboxRefused('invalid_response_url');
      let fallbackToApi = false;
      for (const [index, chunk] of chunks.entries()) {
        const response = await this.options.fetch(options.responseUrl, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ response_type: 'ephemeral', text: chunk, ...(choices && index === chunks.length - 1 ? { blocks: choiceBlocks(chunk, choices) } : {}) }),
        });
        if (!response.ok) {
          if (index === 0 && isSlackChannelId(options.channel) && isSlackUserId(options.user)) {
            fallbackToApi = true;
            break;
          }
          throw new OutboxRefused(`slack_http_${response.status}`, response.status === 429 || response.status >= 500);
        }
      }
      if (!fallbackToApi) return { parts: chunks.length, via: 'response_url' };
    }
    const channel = options.channel;
    const user = options.user ?? this.options.operator;
    if (!isSlackChannelId(channel)) throw new OutboxRefused('unknown_channel');
    if (!isSlackUserId(user)) throw new OutboxRefused('invalid_user');
    let fallbackToDm = false;
    for (const [index, chunk] of chunks.entries()) {
      try {
        await this.call(EPHEMERAL_URL, { channel, user, text: chunk, ...(choices && index === chunks.length - 1 ? { blocks: choiceBlocks(chunk, choices) } : {}), unfurl_links: false });
      } catch (error) {
        if (index === 0 && user === this.options.operator && error instanceof OutboxRefused && EPHEMERAL_DM_FALLBACK_ERRORS.has(error.message)) {
          fallbackToDm = true;
          break;
        }
        throw error;
      }
    }
    if (!fallbackToDm) return { parts: chunks.length, via: 'ephemeral' };
    const dm = await this.operatorDm();
    const dmChunks = parts(`${DELAYED_SLASH_DM_PREFIX}${rendered}`);
    if (choices && dmChunks.at(-1)!.length > SECTION_MAX) dmChunks.push('Escolha uma opção:');
    for (const [index, chunk] of dmChunks.entries()) {
      await this.call(POST_URL, { channel: dm, text: chunk, ...(choices && index === dmChunks.length - 1 ? { blocks: choiceBlocks(chunk, choices) } : {}), unfurl_links: false });
    }
    return { parts: dmChunks.length, via: 'dm' };
  }

  async postDraftReview(id: string, preview: string, expiresAt: number): Promise<{ ts: string; channel: string }> {
    const sections = preview.match(/.{1,1400}/gsu) ?? [];
    if (!sections.length || sections.length > 48) throw new OutboxRefused('draft_preview_too_long');
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: `Revise este rascunho. Prazo: <!date^${Math.floor(expiresAt / 1000)}^{date_short} {time}|${new Date(expiresAt).toISOString()}>` } },
      ...sections.map(text => ({ type: 'section', text: plainText(text) })),
      { type: 'actions', elements: [
        approvalButton('optchat_draft_approve', 'Aprovar', { value: id, style: 'primary' }),
        approvalButton('optchat_draft_edit', 'Editar', { value: id }),
        approvalButton('optchat_draft_discard', 'Descartar', { value: id, style: 'danger' }),
      ] },
    ];
    const body = await this.call(POST_URL, { channel: this.options.operator, text: 'Rascunho de e-mail para revisar', blocks, unfurl_links: false, unfurl_media: false });
    if (!isSlackDmId(body.channel) || !isSlackTs(body.ts)) throw new Error('draft_dm_not_confirmed');
    return { ts: body.ts, channel: body.channel };
  }

  async replyToDraftReview(post: { channel: string; ts: string }, text: string): Promise<void> {
    await this.call(POST_URL, { channel: post.channel, thread_ts: post.ts, text, unfurl_links: false, unfurl_media: false });
  }

  /** Opens a Block Kit modal view directly via `views.open` using an interactive `trigger_id`. */
  async openModal(triggerId: string, view: Record<string, unknown>): Promise<void> {
    if (typeof triggerId !== 'string' || !triggerId.trim()) throw new OutboxRefused('invalid_trigger_id');
    await this.call(`${API}views.open`, { trigger_id: triggerId.trim(), view });
  }

  /** Attaches any local generated file (PDF, Markdown, CSV, ZIP, pictures...) up to 50 MB to the operator's DM or a configured channel (Slack's external upload flow; needs `files:write`). */
  async upload(path: string, options: { channel?: string; threadTs?: string } = {}): Promise<{ file: string }> {
    const destination = options.channel === undefined ? undefined : this.destination(options.channel) ?? null;
    if (destination === null) throw new OutboxRefused('unknown_channel');
    if (!isAbsolute(path)) throw new OutboxRefused('file_type_not_allowed');
    let real: string;
    try { real = await realpath(path); } catch { throw new OutboxRefused('file_not_found'); }
    if (!await inGeneratedFolder(real)) throw new OutboxRefused('file_outside_generated_folders');
    if (secretPath(path) || secretPath(real)) throw new OutboxRefused('file_is_credential');
    let bytes: Buffer;
    let handle: FileHandle;
    try { handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch (error) { throw new OutboxRefused((error as NodeJS.ErrnoException).code === 'ELOOP' ? 'file_changed' : 'file_not_found'); }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new OutboxRefused('file_not_regular');
      if (!await openedFileIsValidated(handle.fd, real, info)) throw new OutboxRefused('file_changed');
      if (info.size === 0 || info.size > MAX_UPLOAD) throw new OutboxRefused('file_size_not_allowed');
      bytes = await handle.readFile();
    } finally { await handle.close(); }
    const text = bytes.toString('latin1');
    const scrubbed = scrubSecrets(text, bytes.includes(0) ? { skipEntropy: true } : undefined);
    if (scrubbed !== text) throw new OutboxRefused('file_has_secret');
    const name = basename(path);
    const target = destination ?? String((await this.call(`${API}conversations.open`, { users: this.options.operator }, true) as { channel?: { id?: unknown } }).channel?.id ?? '');
    if (!isSlackChannelId(target)) throw new OutboxRefused('unknown_channel');
    const identity = this.identity();
    if (!Object.keys(identity).length || !isPicture(bytes)) return { file: await this.uploadBytes(bytes, name, target, options.threadTs) };
    // external: a shared file always shows the app's own name and picture; a picture in an image block keeps the persona.
    const file = await this.uploadBytes(bytes, name);
    const thread = options.threadTs ? { thread_ts: options.threadTs } : {};
    for (let attempt = 0; attempt < 6; attempt++) {
      // external: Slack refuses a just-uploaded file as invalid_blocks until it finishes processing (about 3 s).
      if (attempt) await new Promise(resolve => setTimeout(resolve, this.options.imageRetryMs ?? 1500));
      try {
        await this.call(POST_URL, { ...identity, channel: target, text: name, blocks: [{ type: 'image', alt_text: name, title: { type: 'plain_text', text: name.slice(0, 2000) }, slack_file: { id: file } }], ...thread });
        return { file };
      } catch (error) {
        if (!(error instanceof OutboxRefused)) throw error;
        if (!/^slack_invalid_(?:arguments|blocks)$/.test(error.message)) break;
      }
    }
    await this.call(`${API}files.delete`, { file }).catch(() => console.warn('Slack upload: unshown picture not deleted'));
    return { file: await this.uploadBytes(bytes, name, target, options.threadTs) };
  }

  private identity(persona?: PosterIdentity): { username?: string; icon_emoji?: string; icon_url?: string } {
    const { name, icon } = { ...this.options.persona, ...persona };
    return { ...(name ? { username: name } : {}), ...(icon ? icon.startsWith(':') ? { icon_emoji: icon } : { icon_url: icon } : {}) };
  }

  private async uploadBytes(bytes: Buffer, name: string, target?: string, threadTs?: string): Promise<string> {
    const slot = await this.call(`${API}files.getUploadURLExternal`, { filename: name, length: bytes.length }, true) as { upload_url?: unknown; file_id?: unknown };
    if (typeof slot.upload_url !== 'string' || !isSlackFileId(slot.file_id) || !FILE_HOST.test(slot.upload_url)) throw new OutboxRefused('slack_upload_slot');
    const put = await this.options.fetch(slot.upload_url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000), body: new Uint8Array(bytes) });
    if (!put.ok) throw new Error('slack_upload_failed');
    await this.call(`${API}files.completeUploadExternal`, { files: [{ id: slot.file_id, title: name }], ...(target ? { channel_id: target } : {}), ...(threadTs ? { thread_ts: threadTs } : {}) });
    return slot.file_id;
  }

  private assertWritableChannel(channel: string): void {
    if (!isSlackDmId(channel) && !this.nameOf(channel)) throw new OutboxRefused('unknown_channel');
  }

  /** Rewrites one of the bot's own posts (in the DM or a configured project channel) as plain text, dropping its buttons unless `blocks` is given. */
  async update(channel: string, ts: string, text: string, blocks: unknown[] = []): Promise<void> {
    this.assertWritableChannel(channel);
    await this.call(UPDATE_URL, { channel, ts, text: slackText(text), blocks });
  }

  /** Deletes one of the bot's own posts in the DM or a configured project channel. */
  async deleteMessage(channel: string, ts: string): Promise<void> {
    this.assertWritableChannel(channel);
    await this.call(`${API}chat.delete`, { channel, ts });
  }

  /** Redraws a plan card in the DM with its live N/M; an update never brings the buttons back. */
  async updatePlan(channel: string, ts: string, text: string): Promise<void> {
    if (!isSlackDmId(channel)) throw new OutboxRefused('unknown_channel');
    const plan = extractPlan(text);
    if (!plan || !canCard(plan)) throw new OutboxRefused('not_a_plan');
    await this.call(UPDATE_URL, { channel, ts, text: planPreview(plan.plan), blocks: planBlocks(plan, { actions: false }) });
  }

  /** Marks a message the operator wrote (DM or a configured channel) with an emoji: seen, done. */
  async react(channel: string, ts: string, name: string, remove = false): Promise<void> {
    this.assertWritableChannel(channel);
    try { await this.call(`${API}reactions.${remove ? 'remove' : 'add'}`, { channel, timestamp: ts, name }); }
    catch (error) { if (!/already_reacted|no_reaction/.test((error as Error).message)) throw error; }
  }

  /** Lists emoji reactions on a message in a channel visible to the operator. */
  async getReactions(channel: string, ts: string): Promise<{ reactions: SlackReaction[] }> {
    if (!isSlackChannelId(channel)) throw new Error('unknown_channel');
    if (!isSlackTs(ts)) throw new Error('invalid_ts');
    if (!await this.operatorSees(channel)) throw new Error('channel_not_visible');
    const body = await this.call(`${API}reactions.get`, { channel, timestamp: ts, full: true }, true) as { message?: { reactions?: unknown[] } };
    const raw = Array.isArray(body.message?.reactions) ? body.message.reactions : [];
    const reactions: SlackReaction[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const r = item as { name?: unknown; count?: unknown; users?: unknown };
      if (typeof r.name !== 'string' || !r.name) continue;
      const users = Array.isArray(r.users) ? r.users.filter((u): u is string => typeof u === 'string' && u.length > 0) : [];
      const count = typeof r.count === 'number' && Number.isFinite(r.count) ? r.count : users.length;
      reactions.push({ name: r.name, count, users });
    }
    return { reactions };
  }

  /** Pins a message in the DM or a configured project channel; ignores `already_pinned` idempotently. */
  async pin(channel: string, ts: string): Promise<void> {
    this.assertWritableChannel(channel);
    try { await this.call(`${API}pins.add`, { channel, timestamp: ts }); }
    catch (error) {
      if (error instanceof OutboxRefused && error.message === 'slack_already_pinned') return;
      if (error instanceof OutboxRefused && error.message === 'slack_missing_scope') throw new OutboxRefused('slack_missing_pin_scope');
      throw error;
    }
  }

  /** Unpins a message in the DM or a configured project channel; ignores `no_pin` idempotently. */
  async unpin(channel: string, ts: string): Promise<void> {
    this.assertWritableChannel(channel);
    try { await this.call(`${API}pins.remove`, { channel, timestamp: ts }); }
    catch (error) {
      if (error instanceof OutboxRefused && error.message === 'slack_no_pin') return;
      if (error instanceof OutboxRefused && error.message === 'slack_missing_scope') throw new OutboxRefused('slack_missing_pin_scope');
      throw error;
    }
  }

  /** Lists pinned messages in a channel visible to the operator. */
  async listPins(channel: string): Promise<{ pins: SlackPin[] }> {
    if (!isSlackChannelId(channel)) throw new Error('unknown_channel');
    if (!await this.operatorSees(channel)) throw new Error('channel_not_visible');
    let body: { items?: unknown[] };
    try { body = await this.call(`${API}pins.list`, { channel }, true) as { items?: unknown[] }; }
    catch (error) {
      if (error instanceof OutboxRefused && error.message === 'slack_missing_scope') throw new OutboxRefused('slack_missing_pin_scope');
      throw error;
    }
    const items = Array.isArray(body.items) ? body.items : [];
    const pins: SlackPin[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as { type?: unknown; channel?: unknown; created?: unknown; created_by?: unknown; message?: Record<string, unknown> };
      if (entry.type !== 'message' || !entry.message || typeof entry.message !== 'object') continue;
      const ts = typeof entry.message.ts === 'string' ? entry.message.ts : '';
      if (!ts) continue;
      pins.push({
        ts,
        channel: typeof entry.channel === 'string' ? entry.channel : channel,
        text: typeof entry.message.text === 'string' ? entry.message.text : '',
        ...(typeof entry.message.user === 'string' && entry.message.user ? { user: entry.message.user } : {}),
        ...(typeof entry.created_by === 'string' && entry.created_by ? { createdBy: entry.created_by } : {}),
        ...(typeof entry.created === 'number' && Number.isFinite(entry.created) ? { created: entry.created } : {}),
        ...(typeof entry.message.permalink === 'string' && entry.message.permalink ? { permalink: entry.message.permalink } : {}),
      });
    }
    return { pins };
  }

  /** Reads one message the operator linked (read-only) in a channel visible to the operator. */
  async fetchMessage(channel: string, ts: string, thread = ts): Promise<{ user: string; username?: string; text: string; files: SlackFile[] }> {
    if (!isSlackChannelId(channel)) throw new Error('unknown_channel');
    if (!isSlackTs(ts)) throw new Error('invalid_ts');
    if (!isSlackTs(thread)) throw new Error('invalid_thread_ts');
    if (!await this.operatorSees(channel)) throw new Error('channel_not_visible');

    const body = await this.call(`${API}conversations.replies`, { channel, ts: thread, oldest: ts, latest: ts, inclusive: true, limit: 2 }, true) as { messages?: Record<string, unknown>[] };
    const message = body.messages?.find(m => m.ts === ts);
    if (!message) throw new Error('message_not_found');
    return { user: typeof message.user === 'string' ? message.user : '', ...(!message.user && typeof message.username === 'string' ? { username: message.username } : {}), text: typeof message.text === 'string' ? message.text : '', files: slackFiles(message.files) };
  }

  /** Resolves a Slack user id to a display name with an in-memory TTL cache; returns undefined on lookup failure. */
  async resolveUser(userId: string): Promise<string | undefined> {
    if (!isSlackUserId(userId)) return undefined;
    const now = this.options.now();
    const cached = this.userCache.get(userId);
    if (cached && cached.expiresAt > now) return cached.name;
    if (cached) this.userCache.delete(userId);
    try {
      const body = await this.call(`${API}users.info`, { user: userId }, true) as { user?: Record<string, unknown> };
      const user = body.user;
      const name = profileDisplayName(user?.profile) ?? (typeof user?.real_name === 'string' && user.real_name.trim() ? user.real_name.trim() : typeof user?.name === 'string' && user.name.trim() ? user.name.trim() : undefined);
      if (name) {
        if (this.userCache.size >= USER_CACHE_MAX) {
          const oldest = this.userCache.keys().next().value;
          if (oldest !== undefined) this.userCache.delete(oldest);
        }
        this.userCache.set(userId, { name, expiresAt: now + USER_CACHE_TTL_MS });
      }
      return name;
    } catch { return undefined; }
  }

  /** Fetches normalized profile metadata for a Slack member via `users.info`. */
  async getMemberInfo(userId: string): Promise<{ member: SlackMemberInfo }> {
    if (!isSlackUserId(userId)) throw new Error('invalid_user_id');
    const body = await this.call(`${API}users.info`, { user: userId }, true) as { user?: Record<string, unknown> };
    const user = body.user;
    if (!user || typeof user !== 'object') throw new Error('slack_user_not_found');
    const profile = user.profile && typeof user.profile === 'object' ? user.profile as Record<string, unknown> : undefined;
    const trimmed = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const name = trimmed(user.name);
    const realName = trimmed(profile?.real_name_normalized) ?? trimmed(profile?.real_name) ?? trimmed(user.real_name);
    const displayName = trimmed(profile?.display_name_normalized) ?? trimmed(profile?.display_name);
    const title = trimmed(profile?.title);
    const statusText = trimmed(profile?.status_text);
    const statusEmoji = trimmed(profile?.status_emoji);
    const tz = trimmed(user.tz);
    return {
      member: {
        id: trimmed(user.id) ?? userId,
        ...(name ? { name } : {}),
        ...(realName ? { realName } : {}),
        ...(displayName ? { displayName } : {}),
        ...(title ? { title } : {}),
        ...(statusText ? { statusText } : {}),
        ...(statusEmoji ? { statusEmoji } : {}),
        ...(tz ? { tz } : {}),
        isBot: user.is_bot === true,
        isAdmin: user.is_admin === true,
        isOwner: user.is_owner === true,
        deleted: user.deleted === true,
      },
    };
  }

  /** Lists custom emojis configured in the Slack workspace via `emoji.list`, cached with a 10-minute TTL and returned as a bounded name-only slice. */
  async listEmojis(options: { limit?: number } = {}): Promise<{ emojis: SlackEmojiEntry[]; total: number; truncated: boolean }> {
    const rawLimit = typeof options.limit === 'number' && Number.isFinite(options.limit) ? Math.trunc(options.limit) : EMOJI_LIST_DEFAULT_LIMIT;
    const limit = Math.max(1, Math.min(EMOJI_LIST_MAX_LIMIT, rawLimit));
    const now = this.options.now();
    let all = this.emojiCache && this.emojiCache.expiresAt > now ? this.emojiCache.emojis : undefined;
    if (!all) {
      this.emojiCache = undefined;
      let body: { emoji?: unknown };
      try { body = await this.call(`${API}emoji.list`, {}, true) as { emoji?: unknown }; }
      catch (error) {
        if (error instanceof OutboxRefused && error.message === 'slack_missing_scope') throw new OutboxRefused('slack_missing_emoji_scope');
        throw error;
      }
      const entries: SlackEmojiEntry[] = [];
      if (body.emoji && typeof body.emoji === 'object' && !Array.isArray(body.emoji)) {
        for (const [key, value] of Object.entries(body.emoji as Record<string, unknown>)) {
          if (!key || typeof value !== 'string' || !value) continue;
          if (value.startsWith('alias:')) {
            const alias = value.slice(6);
            entries.push(alias ? { name: key, alias } : { name: key });
          } else {
            entries.push({ name: key });
          }
        }
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      this.emojiCache = { emojis: entries, expiresAt: now + EMOJI_CACHE_TTL_MS };
      all = entries;
    }
    const emojis = all.slice(0, limit);
    return { emojis, total: all.length, truncated: all.length > emojis.length };
  }

  private async normalizeMessages(raw: readonly Record<string, unknown>[]): Promise<SlackHistoryMessage[]> {
    const needed = new Set<string>();
    for (const m of raw) {
      if (isSlackUserId(m.user) && !profileDisplayName(m.user_profile)) needed.add(m.user);
    }
    const resolved = new Map<string, string>();
    await Promise.all([...needed].map(async id => {
      const name = await this.resolveUser(id);
      if (name) resolved.set(id, name);
    }));
    const out: SlackHistoryMessage[] = [];
    for (const m of raw) {
      if (!isSlackTs(m.ts)) continue;
      const user = typeof m.user === 'string' ? m.user : '';
      const username = typeof m.username === 'string' && m.username.trim() ? m.username.trim() : undefined;
      const botName = typeof (m.bot_profile as Record<string, unknown> | undefined)?.name === 'string' ? String((m.bot_profile as Record<string, unknown>).name).trim() || undefined : undefined;
      const author = profileDisplayName(m.user_profile) ?? (user ? resolved.get(user) : undefined) ?? username ?? botName ?? (user ? `<@${user}>` : 'unknown');
      out.push({
        ts: m.ts,
        user,
        author,
        ...(username ? { username } : {}),
        text: typeof m.text === 'string' ? m.text : '',
        ...(typeof m.thread_ts === 'string' ? { threadTs: m.thread_ts } : {}),
        ...(typeof m.reply_count === 'number' && Number.isFinite(m.reply_count) ? { replyCount: m.reply_count } : {}),
        files: slackFiles(m.files),
      });
    }
    return out;
  }

  private historyBounds(options: { limit?: number; before?: string; after?: string }, fallbackLimit: number): { limit: number; oldest?: string; latest?: string; inclusive?: boolean } {
    const rawLimit = options.limit ?? fallbackLimit;
    const limit = Math.max(1, Math.min(SLACK_READ_MAX, Math.trunc(rawLimit)));
    const latest = options.before !== undefined ? parseSlackTimestamp(options.before) : undefined;
    const oldest = options.after !== undefined ? parseSlackTimestamp(options.after) : undefined;
    if (options.before !== undefined && latest === undefined) throw new Error('invalid_before');
    if (options.after !== undefined && oldest === undefined) throw new Error('invalid_after');
    if (oldest !== undefined && latest !== undefined && Number(oldest) > Number(latest)) throw new Error('invalid_time_range');
    return { limit, ...(oldest !== undefined ? { oldest } : {}), ...(latest !== undefined ? { latest } : {}), ...(oldest !== undefined || latest !== undefined ? { inclusive: false } : {}) };
  }

  private async fetchOperatorMembership(channel: string): Promise<boolean> {
    for (let cursor = '', page = 0; page < 10; page++) {
      const body = await this.call(`${API}conversations.members`, { channel, limit: 1000, ...(cursor ? { cursor } : {}) }, true) as { members?: unknown; response_metadata?: { next_cursor?: unknown } };
      if (Array.isArray(body.members) && body.members.includes(this.options.operator)) return true;
      const next = body.response_metadata?.next_cursor;
      if (typeof next !== 'string' || !next) break;
      cursor = next;
    }
    return false;
  }

  private async operatorInChannelCached(channel: string): Promise<boolean> {
    const now = this.options.now();
    const cached = this.memberCache.get(channel);
    if (cached && cached.expiresAt > now) return cached.member;
    if (cached) this.memberCache.delete(channel);
    const member = await this.fetchOperatorMembership(channel);
    if (this.memberCache.size >= MEMBER_CACHE_MAX) {
      const oldest = this.memberCache.keys().next().value;
      if (oldest !== undefined) this.memberCache.delete(oldest);
    }
    this.memberCache.set(channel, { member, expiresAt: this.options.now() + MEMBER_CACHE_TTL_MS });
    return member;
  }

  private async operatorPrivateChannels(types: string): Promise<Set<string> | null> {
    const visible = new Set<string>();
    try {
      for (let cursor = '', page = 0; page < USER_CONVERSATIONS_MAX_PAGES; page++) {
        const body = await this.call(`${API}users.conversations`, {
          user: this.options.operator,
          types,
          exclude_archived: true,
          limit: SLACK_READ_MAX,
          ...(cursor ? { cursor } : {}),
        }, true) as { channels?: unknown; response_metadata?: { next_cursor?: unknown } };
        if (!Array.isArray(body.channels)) return null;
        for (const ch of body.channels) {
          const id = typeof (ch as Record<string, unknown> | null)?.id === 'string' ? (ch as { id: string }).id : '';
          if (id) visible.add(id);
        }
        const next = body.response_metadata?.next_cursor;
        if (typeof next !== 'string' || !next) break;
        cursor = next;
      }
      return visible;
    } catch (error) {
      if (error instanceof OutboxRefused && USER_CONVERSATIONS_FALLBACK_ERRORS.has(error.message)) return null;
      throw error;
    }
  }

  private async visiblePrivateChannelsFallback(ids: readonly string[]): Promise<Set<string>> {
    const visible = new Set<string>();
    const queue = [...new Set(ids)];
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(MEMBER_CHECK_CONCURRENCY, queue.length) }, async () => {
      while (nextIndex < queue.length) {
        const id = queue[nextIndex++]!;
        if (await this.operatorInChannelCached(id)) visible.add(id);
      }
    });
    await Promise.all(workers);
    return visible;
  }

  /** The bot token reads every conversation the bot is in, DMs of other people included: history is read only where the operator can see it too. */
  private async operatorSees(channel: string): Promise<boolean> {
    const now = this.options.now();
    const cached = this.visibilityCache.get(channel);
    if (cached && cached.expiresAt > now) return cached.visible;
    if (cached) this.visibilityCache.delete(channel);
    let visible = false;
    const info = (await this.call(`${API}conversations.info`, { channel }, true)).channel as { is_im?: unknown; is_channel?: unknown; is_private?: unknown; user?: unknown } | undefined;
    if (info?.is_im === true) visible = info.user === this.options.operator;
    else if (info?.is_channel === true && info.is_private === false) visible = true;
    else visible = await this.fetchOperatorMembership(channel);
    if (this.visibilityCache.size >= VISIBILITY_CACHE_MAX) {
      const oldest = this.visibilityCache.keys().next().value;
      if (oldest !== undefined) this.visibilityCache.delete(oldest);
    }
    this.visibilityCache.set(channel, { visible, expiresAt: now + VISIBILITY_CACHE_TTL_MS });
    return visible;
  }

  /** Reads replies in a Slack thread in chronological order with resolved author names. */
  async fetchThread(channel: string, threadTs: string, options: { limit?: number; before?: string; after?: string; tail?: boolean; excludeTs?: string } = {}): Promise<{ messages: SlackHistoryMessage[]; hasMore: boolean }> {
    if (!isSlackChannelId(channel)) throw new Error('unknown_channel');
    if (!isSlackTs(threadTs)) throw new Error('invalid_thread_ts');
    if (options.tail === true) {
      if (options.before !== undefined || options.after !== undefined) throw new Error('invalid_tail_options');
      if (options.excludeTs !== undefined && !isSlackTs(options.excludeTs)) throw new Error('invalid_exclude_ts');
      const limit = Math.max(1, Math.min(SLACK_READ_MAX, Math.trunc(options.limit ?? 20)));
      if (!await this.operatorSees(channel)) throw new Error('channel_not_visible');
      const isValidMessage = (m: Record<string, unknown>): m is Record<string, unknown> & { ts: string } => isSlackTs(m.ts);
      let body = await this.call(`${API}conversations.replies`, { channel, ts: threadTs, limit: SLACK_READ_MAX }, true) as { messages?: Record<string, unknown>[]; has_more?: unknown; response_metadata?: { next_cursor?: unknown } };
      const firstPage = (Array.isArray(body.messages) ? body.messages : []).filter(isValidMessage);
      const root = firstPage.find(m => m.ts === threadTs) ?? firstPage[0];
      const rootTs = root?.ts;
      let tailReplies = firstPage.filter(m => m.ts !== rootTs && m.ts !== options.excludeTs).slice(-limit);
      let lastTs = firstPage.at(-1)?.ts;
      let nextCursor = typeof body.response_metadata?.next_cursor === 'string' && body.response_metadata.next_cursor ? body.response_metadata.next_cursor : '';
      let hasMore = body.has_more === true || Boolean(nextCursor);
      // external: Slack pages a thread oldest first: scan raw pages server-side and normalize only the root and tail slice.
      for (let page = 1; page < THREAD_PAGES_MAX && hasMore; page++) {
        const params: Record<string, unknown> = nextCursor
          ? { channel, ts: threadTs, limit: SLACK_READ_MAX, cursor: nextCursor }
          : lastTs ? { channel, ts: threadTs, limit: SLACK_READ_MAX, oldest: lastTs, inclusive: false } : {};
        if (!('channel' in params)) { hasMore = false; break; }
        body = await this.call(`${API}conversations.replies`, params, true) as { messages?: Record<string, unknown>[]; has_more?: unknown; response_metadata?: { next_cursor?: unknown } };
        const rawMore = (Array.isArray(body.messages) ? body.messages : []).filter(isValidMessage).filter(m => m.ts !== threadTs && m.ts !== rootTs);
        if (!rawMore.length) { hasMore = false; break; }
        lastTs = rawMore.at(-1)!.ts;
        const kept = options.excludeTs ? rawMore.filter(m => m.ts !== options.excludeTs) : rawMore;
        if (kept.length) tailReplies = [...tailReplies, ...kept].slice(-limit);
        nextCursor = typeof body.response_metadata?.next_cursor === 'string' && body.response_metadata.next_cursor ? body.response_metadata.next_cursor : '';
        hasMore = body.has_more === true || Boolean(nextCursor);
      }
      const messages = await this.normalizeMessages(root ? [root, ...tailReplies] : tailReplies);
      return { messages, hasMore };
    }
    if (options.excludeTs !== undefined) throw new Error('invalid_tail_options');
    const bounds = this.historyBounds(options, 20);
    if (!await this.operatorSees(channel)) throw new Error('channel_not_visible');
    const body = await this.call(`${API}conversations.replies`, { channel, ts: threadTs, ...bounds }, true) as { messages?: Record<string, unknown>[]; has_more?: unknown };
    const messages = await this.normalizeMessages(Array.isArray(body.messages) ? body.messages : []);
    return { messages, hasMore: body.has_more === true };
  }

  /** Reads messages in a Slack channel in chronological order with resolved author names. */
  async fetchHistory(channel: string, options: { limit?: number; before?: string; after?: string } = {}): Promise<{ messages: SlackHistoryMessage[]; hasMore: boolean }> {
    if (!isSlackChannelId(channel)) throw new Error('unknown_channel');
    const bounds = this.historyBounds(options, 50);
    if (!await this.operatorSees(channel)) throw new Error('channel_not_visible');
    const body = await this.call(`${API}conversations.history`, { channel, ...bounds }, true) as { messages?: Record<string, unknown>[]; has_more?: unknown };
    const raw = Array.isArray(body.messages) ? [...body.messages].reverse() : [];
    const messages = await this.normalizeMessages(raw);
    return { messages, hasMore: body.has_more === true };
  }

  /** Lists readable Slack channels, optionally restricted to a specific set of channel IDs. */
  async listChannels(options: { types?: string; limit?: number; onlyIds?: ReadonlySet<string> } = {}): Promise<{ channels: SlackChannelInfo[] }> {
    const rawTypes = (options.types ?? (options.onlyIds ? 'public_channel,private_channel' : 'public_channel,private_channel,im')).split(',').map(t => t.trim()).filter(Boolean);
    if (!rawTypes.length || !rawTypes.every(t => ALLOWED_CHANNEL_TYPES.has(t))) throw new Error('invalid_channel_types');
    const uniqueTypes = [...new Set(rawTypes)];
    const limit = Math.max(1, Math.min(SLACK_READ_MAX, Math.trunc(options.limit ?? SLACK_READ_MAX)));
    const body = await this.call(`${API}conversations.list`, { types: uniqueTypes.join(','), exclude_archived: true, limit }, true) as { channels?: Record<string, unknown>[] };
    const candidates: { id: string; raw: Record<string, unknown> }[] = [];
    const privateIds: string[] = [];
    for (const c of Array.isArray(body.channels) ? body.channels : []) {
      const id = typeof c.id === 'string' ? c.id : '';
      if (!isSlackChannelId(id)) continue;
      if (options.onlyIds && !options.onlyIds.has(id)) continue;
      if (c.is_im === true) {
        if (c.user !== this.options.operator) continue;
      } else if (c.is_private === true) {
        privateIds.push(id);
      }
      candidates.push({ id, raw: c });
    }
    let visiblePrivate: ReadonlySet<string> | undefined;
    if (privateIds.length > 0) {
      const privateTypes = uniqueTypes.filter(t => t === 'private_channel' || t === 'mpim');
      const userConvTypes = privateTypes.length ? privateTypes.join(',') : 'private_channel';
      visiblePrivate = await this.operatorPrivateChannels(userConvTypes) ?? await this.visiblePrivateChannelsFallback(privateIds);
    }
    const channels: SlackChannelInfo[] = [];
    for (const { id, raw: c } of candidates) {
      if (c.is_im !== true && c.is_private === true && !visiblePrivate?.has(id)) continue;
      const name = typeof c.name === 'string' && c.name.trim() ? c.name.trim() : this.nameOf(id) ?? id;
      const topic = typeof (c.topic as Record<string, unknown> | undefined)?.value === 'string' ? String((c.topic as Record<string, unknown>).value).trim() : '';
      const purpose = typeof (c.purpose as Record<string, unknown> | undefined)?.value === 'string' ? String((c.purpose as Record<string, unknown>).value).trim() : '';
      channels.push({
        id,
        name,
        isPrivate: c.is_private === true,
        isIm: c.is_im === true,
        isMember: c.is_member === true || c.is_im === true,
        ...(topic ? { topic } : {}),
        ...(purpose ? { purpose } : {}),
      });
    }
    return { channels };
  }

  /**
   * The operator's App Home. The card is drawn and uploaded only when it changes. When Slack refuses the view, it goes out without
   * the picture, then without the container block, so one part it does not take never costs him the whole screen.
   */
  async publishHome(body: HomeBody, silentSince?: number): Promise<void> {
    if (!silentSince) { this.home = body; this.silentSince = undefined; this.seen(); }
    else this.silentSince = silentSince;
    await this.renderHome(body, silentSince);
  }

  /** Strips the approval buttons for `thread` from the cached Home view and republishes it immediately. */
  async retireHomeApproval(thread: string): Promise<boolean> {
    if (!this.home || !this.home.items.some(item => item.approval === thread)) return false;
    const items = this.home.items.map(item => {
      if (item.approval !== thread) return item;
      const { approval: _approval, sessionAllow: _sessionAllow, ...rest } = item;
      return rest;
    });
    this.home = { ...this.home, items };
    await this.renderHome(this.home, this.silentSince);
    return true;
  }

  private async renderHome(body: HomeBody, silentSince?: number): Promise<void> {
    let image: string | undefined, replaced: string | undefined;
    if (body.card) {
      const key = JSON.stringify(body.card);
      try {
        if (this.cardCache?.key === key) image = this.cardCache.file;
        else {
          const png = await renderCard(body.card, this.options.dotPath);
          if (png) { image = await this.uploadBytes(png, 'home.png'); replaced = this.cardCache?.file; this.cardCache = { key, file: image }; }
        }
      } catch (error) { console.warn('App Home card unavailable:', error instanceof Error ? error.message.slice(0, 120) : 'render_or_upload_failed'); }
    }
    const publish = async (picture: string | undefined, flat: boolean) => {
      const blocks = homeBlocks(body, { image: picture, flat, ...silentSince ? { silentSince } : {} });
      try { await this.call(`${API}views.publish`, { user_id: this.options.operator, view: { type: 'home', blocks } }); }
      catch (error) { if (error instanceof OutboxRefused && /^slack_invalid_(?:arguments|blocks)$/.test(error.message)) return false; throw error; }
      console.info(`${new Date().toISOString()} App Home published, ${body.card ? `card ${picture ? 'attached' : 'in words'}, ` : ''}${blocks.length} blocks${silentSince ? ', session silent' : ''}`);
      return true;
    };
    // external: Slack refuses a just-uploaded file as invalid_arguments until it finishes processing (about 3 s).
    let shown = false;
    for (let attempt = 0; image && !shown && attempt < 6; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, this.options.imageRetryMs ?? 1500));
      shown = await publish(image, this.flatHome);
    }
    if (!shown) {
      if (await publish(undefined, this.flatHome)) { if (image) this.cardCache = undefined; }
      else if (!this.flatHome && await publish(undefined, true)) this.flatHome = true;
      else throw new OutboxRefused('slack_invalid_blocks');
    }
    if (replaced) await this.call(`${API}files.delete`, { file: replaced }).catch(() => console.warn('App Home: previous card not deleted'));
  }

  /** The session read its inbox: it is alive. When it stops, the Home it published says so instead of staying green. */
  seen(): void {
    this.lastSeen = Date.now();
    this.silence ??= setTimeout(() => { if (this.home) this.publishHome(this.home, this.lastSeen).catch(() => console.warn('App Home: silent session not shown')); }, this.options.silentMs ?? SESSION_SILENT_AFTER_MS).unref();
    this.silence.refresh();
  }

  /** Saves a Slack-hosted file under `<dir>/slack-files`, so the agent can read an image or transcribe audio. */
  async download(url: string, name: string, dir: string): Promise<{ path: string; bytes: number }> {
    if (!FILE_HOST.test(url)) throw new Error('invalid_file_url');
    const response = await this.options.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000), headers: { authorization: `Bearer ${this.options.botToken}` } });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`slack_http_${response.status}`);
    }
    // external: Slack may return an HTML login page without files:read.
    if (/^text\/html/.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('slack_file_forbidden');
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_DOWNLOAD) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('file_too_large');
    }
    const folder = join(dir, 'slack-files');
    await mkdir(folder, { recursive: true });
    const safe = basename(name.replace(/\\/g, '/')).replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').slice(-120) || 'file';
    const tempPath = join(folder, `.tmp-${Date.now()}-${randomUUID()}-${safe}`);
    const handle = await open(tempPath, 'w');
    let closed = false;
    let bytes = 0;
    try {
      if (response.body) {
        const reader = response.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            bytes += value.byteLength;
            if (bytes > MAX_DOWNLOAD) throw new Error('file_too_large');
            let offset = 0;
            while (offset < value.byteLength) {
              const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
              offset += bytesWritten;
            }
          }
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          throw error;
        } finally {
          reader.releaseLock();
        }
      }
      await handle.close();
      closed = true;
      const path = join(folder, `${Date.now()}-${safe}`);
      await rename(tempPath, path);
      return { path, bytes };
    } catch (error) {
      if (!closed) await handle.close().catch(() => undefined);
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  /** Resolves a Slack file ID via `files.info`, verifies operator visibility and optional bot channel ownership, and saves it under `<dir>/slack-files`. */
  async downloadById(fileId: string, dir: string, options: { channel?: string; onlyChannels?: ReadonlySet<string> } = {}): Promise<SlackDownloadedFile> {
    if (!isSlackFileId(fileId)) throw new Error('invalid_file_id');
    if (options.channel !== undefined) {
      if (!isSlackChannelId(options.channel)) throw new Error('unknown_channel');
      if (options.onlyChannels && !options.onlyChannels.has(options.channel)) throw new Error('channel_not_visible');
    }
    const body = await this.call(`${API}files.info`, { file: fileId }, true) as { file?: Record<string, unknown> };
    const file = body.file;
    if (!file || typeof file !== 'object') throw new Error('slack_file_not_found');
    const shared = fileChannels(file);
    let candidates: string[];
    if (options.channel !== undefined) {
      if (!shared.has(options.channel)) throw new Error('file_not_visible');
      candidates = [options.channel];
    } else {
      candidates = [...shared];
      if (options.onlyChannels) candidates = candidates.filter(ch => options.onlyChannels!.has(ch));
    }
    if (!candidates.length) throw new Error('file_not_visible');
    let visible = false;
    for (const ch of candidates) {
      try {
        if (await this.operatorSees(ch)) { visible = true; break; }
      } catch {
        // external: Slack conversations.info can fail for channels the bot cannot inspect; check remaining shared channels.
      }
    }
    if (!visible) throw new Error('channel_not_visible');
    if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size > MAX_DOWNLOAD) throw new Error('file_too_large');
    const url = typeof file.url_private_download === 'string' && file.url_private_download
      ? file.url_private_download
      : typeof file.url_private === 'string' ? file.url_private : '';
    if (!url || !FILE_HOST.test(url)) throw new Error('invalid_file_url');
    const name = typeof file.name === 'string' && file.name.trim()
      ? file.name.trim().slice(0, 200)
      : typeof file.title === 'string' && file.title.trim()
        ? file.title.trim().slice(0, 200)
        : fileId;
    const mimetype = typeof file.mimetype === 'string' && file.mimetype.trim()
      ? file.mimetype.trim()
      : 'application/octet-stream';
    const { path, bytes } = await this.download(url, name, dir);
    return { id: fileId, name, mimetype, path, bytes };
  }

  private dm?: Promise<string>;

  private operatorDm(): Promise<string> {
    this.dm ??= this.openOperatorDm().catch((error) => { this.dm = undefined; throw error; });
    return this.dm;
  }

  private async openOperatorDm(): Promise<string> {
    const id = (await this.call(`${API}conversations.open`, { users: this.options.operator }, true) as { channel?: { id?: unknown } }).channel?.id;
    if (!isSlackDmId(id)) throw new OutboxRefused('unknown_channel');
    return id;
  }

  private async call(url: string, payload: Record<string, unknown>, form = false): Promise<{ ts?: unknown; channel?: unknown }> {
    const response = await this.options.fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${this.options.botToken}`, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8' },
      // external: Slack read methods take form fields.
      body: form ? new URLSearchParams(Object.entries(payload).map(([k, v]) => [k, String(v)])).toString() : JSON.stringify(payload),
    });
    const body = await response.json() as { ok?: boolean; ts?: unknown; channel?: unknown; error?: unknown };
    // external: Slack ok:false indicates the post or edit was refused.
    if (!body.ok) {
      const code = typeof body.error === 'string' ? body.error.replace(/[^\w.-]/g, '').slice(0, 60) : `http_${response.status}`;
      throw new OutboxRefused(`slack_${code}`, RETRYABLE_SLACK_ERRORS.has(code));
    }
    return body;
  }
}
