import { DatabaseSync } from 'node:sqlite';
import { boundedInteger } from '../limits.ts';
import { immediate } from '../store/transaction.ts';

/**
 * Human-facing local/web notifications. A notification carries only a category and an opaque reference: the
 * transport (lock screen, toast, browser) receives fixed text per category, never task titles, content or secrets.
 * Pushing needs operator consent per channel and waits out quiet hours. Transport acceptance (`accepted`) is not
 * human reading (`read`); only `markRead` from a human surface records that. Dispatch is claimed durably before
 * transport; an uncertain outcome is never automatically replayed. A flood is capped per channel: past `burstLimit`
 * pushes inside `burstWindowMs` the rest are recorded `suppressed` with reason `burst`, and one `tasks_burst` summary
 * is pushed instead (once per window). The window is durable, so a restart does not hand the flood a fresh budget.
 */
export type NotificationChannel = 'local' | 'web';
export type NotificationCategory = keyof typeof lockScreenText;
export type NotificationState = 'pending' | 'suppressed' | 'accepted' | 'read' | 'failed' | 'uncertain';
export type NotificationInput = { id: string; channel: NotificationChannel; category: NotificationCategory; ref: string };
export type NotificationRecord = NotificationInput & {
  state: NotificationState; reason: string | null; attempts: number; createdAt: number; acceptedAt: number | null; readAt: number | null;
};
export type DeliveredNotification = { id: string; text: string; ref: string };
export type QuietHours = { start: string; end: string; timeZone: string };
export type NotificationCenterOptions = {
  databasePath: string; operatorAuthority: object; now?: () => number;
  /** Most pushes per channel per window (default 3) and the window length in ms (default 60 000). */
  burstLimit?: number; burstWindowMs?: number;
  /** Test seam: called after each durable boundary so a test can fail exactly there. */
  boundary?: (name: string, id: string) => void;
};
type BurstWindow = { start: number; count: number; summarized: boolean };
type Row = { seq: number; id: string; channel: NotificationChannel; category: NotificationCategory; ref: string; state: NotificationState; reason: string | null;
  attempts: number; created: number; accepted: number | null; read: number | null };

const lockScreenText = {
  task_suggested: 'A new task was suggested to the assistant.',
  task_needs_input: 'An assistant task needs your input.',
  task_ready_for_review: 'An assistant task is ready for review.',
  task_finished: 'An assistant task finished.',
  task_failed: 'An assistant task failed.',
  briefing_ready: 'Your daily briefing is ready.',
  meeting_prep_ready: 'A meeting starts soon. Use /assistant briefing now for prep.',
  weekly_review_ready: 'Your weekly review is ready.',
  weekly_review_degraded: 'Your weekly review is ready, but some sources were unavailable.',
  approval_pending: 'An assistant action is waiting for your review.',
  effect_uncertain: 'An assistant action needs reconciliation.',
  tasks_burst: 'Several assistant tasks changed; check the inbox.',
  routine_paused: 'An assistant routine was paused.',
  signal_attention: 'A monitored signal needs your attention.',
  signal_cleared: 'A monitored signal recovered.',
} as const;
const channels: readonly string[] = ['local', 'web'];
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

function parseInput(value: unknown): NotificationInput {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== 'object' || Object.keys(v).sort().join(',') !== 'category,channel,id,ref' || typeof v.id !== 'string' || !OPAQUE_ID.test(v.id)
    || typeof v.ref !== 'string' || !OPAQUE_ID.test(v.ref) || !channels.includes(v.channel as string) || typeof v.category !== 'string'
    || !Object.hasOwn(lockScreenText, v.category)) throw new Error('invalid_notification');
  return { id: v.id, channel: v.channel as NotificationChannel, category: v.category as NotificationCategory, ref: v.ref };
}
function minutes(clock: string): number { const [, h, m] = CLOCK.exec(clock)!; return Number(h) * 60 + Number(m); }
function parseQuietHours(value: QuietHours): QuietHours {
  if (!value || typeof value !== 'object' || typeof value.start !== 'string' || typeof value.end !== 'string' || !CLOCK.test(value.start)
    || !CLOCK.test(value.end) || value.start === value.end || typeof value.timeZone !== 'string') throw new Error('invalid_quiet_hours');
  try { new Intl.DateTimeFormat('en-US', { timeZone: value.timeZone }); } catch { throw new Error('invalid_quiet_hours'); }
  return { start: value.start, end: value.end, timeZone: value.timeZone };
}
function localMinutes(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(instant);
  return Number(parts.find(p => p.type === 'hour')!.value) * 60 + Number(parts.find(p => p.type === 'minute')!.value);
}

function inQuietHours(quiet: QuietHours, instant: number): boolean {
  const now = localMinutes(instant, quiet.timeZone), start = minutes(quiet.start), end = minutes(quiet.end);
  return start < end ? now >= start && now < end : now >= start || now < end;
}

export class NotificationCenter {
  private readonly db: DatabaseSync;
  private readonly options: NotificationCenterOptions;
  private readonly now: () => number;
  private readonly burstLimit: number;
  private readonly burstWindowMs: number;
  constructor(options: NotificationCenterOptions) {
    if (!options?.operatorAuthority || typeof options.operatorAuthority !== 'object') throw new Error('invalid_options');
    this.options = { ...options };
    this.now = options.now ?? Date.now;
    this.burstLimit = boundedInteger(options.burstLimit, 3, 1, 500);
    this.burstWindowMs = boundedInteger(options.burstWindowMs, 60_000, 1, 86_400_000);
    this.db = new DatabaseSync(options.databasePath);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS notification_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL, changed INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS notifications (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, channel TEXT NOT NULL, category TEXT NOT NULL,
        ref TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, attempts INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, accepted INTEGER, read INTEGER,
        UNIQUE (id, channel));
      CREATE INDEX IF NOT EXISTS notifications_channel_state_seq ON notifications (channel, state, seq);`);
  }
  private authorize(authority: object): void { if (authority !== this.options.operatorAuthority) throw new Error('unauthorized'); }
  private setting(name: string, value: unknown): void {
    this.db.prepare('INSERT INTO notification_settings VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, changed = excluded.changed')
      .run(name, JSON.stringify(value), this.now());
  }
  private read<T>(name: string): T | null {
    const row = this.db.prepare('SELECT value FROM notification_settings WHERE name = ?').get(name) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as T : null;
  }

  /** Consent to push on one channel; revoking stops further pushes. Only the operator authority may change it. */
  setConsent(channel: NotificationChannel, granted: boolean, authority: object): void {
    this.authorize(authority);
    if (!channels.includes(channel) || typeof granted !== 'boolean') throw new Error('invalid_consent');
    this.setting(`consent:${channel}`, granted);
  }
  setQuietHours(quiet: QuietHours | null, authority: object): void {
    this.authorize(authority);
    this.setting('quiet_hours', quiet === null ? null : parseQuietHours(quiet));
  }

  /** A producer's resume point (for example the last task event it turned into notifications); null before its first run. */
  cursor(name: string): number | null {
    const value = this.read<number>(`cursor:${name}`);
    return typeof value === 'number' ? value : null;
  }
  setCursor(name: string, value: number): void {
    if (typeof name !== 'string' || !OPAQUE_ID.test(name) || !Number.isSafeInteger(value) || value < 0) throw new Error('invalid_cursor');
    this.setting(`cursor:${name}`, value);
  }

  /** Same id, channel, category and ref is a no-op; reusing an id for different content is `notification_conflict`. */
  notify(input: NotificationInput): void {
    const note = parseInput(input);
    immediate(this.db, () => {
      const existing = this.db.prepare('SELECT category, ref FROM notifications WHERE id = ? AND channel = ?').get(note.id, note.channel) as { category: string; ref: string } | undefined;
      if (existing && (existing.category !== note.category || existing.ref !== note.ref)) throw new Error('notification_conflict');
      if (!existing) this.db.prepare("INSERT INTO notifications (id, channel, category, ref, state, created) VALUES (?, ?, ?, ?, 'pending', ?)")
        .run(note.id, note.channel, note.category, note.ref, this.now());
    });
  }

  /** The channel's current push budget window: a new one when none is open, it has expired or the clock went back. */
  private burstWindow(channel: NotificationChannel): BurstWindow {
    const at = this.now(), open = this.read<BurstWindow>(`burst:${channel}`);
    return open && at >= open.start && at - open.start < this.burstWindowMs ? open : { start: at, count: 0, summarized: false };
  }
  private consented(channel: NotificationChannel): boolean { return this.read<boolean>(`consent:${channel}`) === true; }
  private quiet(): boolean { const quiet = this.read<QuietHours>('quiet_hours'); return !!quiet && inQuietHours(quiet, this.now()); }

  private claim(row: Row): 'skipped' | 'suppressed' | 'deferred' | 'burst' | 'claimed' {
    const channel = row.channel;
    return immediate(this.db, () => {
      const current = this.db.prepare('SELECT state FROM notifications WHERE id = ? AND channel = ?').get(row.id, channel) as { state: NotificationState } | undefined;
      if (current?.state !== 'pending') return 'skipped';
      if (!this.consented(channel)) {
        this.db.prepare("UPDATE notifications SET state = 'suppressed', reason = 'no_consent' WHERE id = ? AND channel = ? AND state = 'pending'").run(row.id, channel);
        return 'suppressed';
      }
      if (this.quiet()) return 'deferred';
      const window = this.burstWindow(channel);
      if (window.count >= this.burstLimit) {
        this.db.prepare("UPDATE notifications SET state = 'suppressed', reason = 'burst' WHERE id = ? AND channel = ? AND state = 'pending'").run(row.id, channel);
        return 'burst';
      }
      this.setting(`burst:${channel}`, { ...window, count: window.count + 1 });
      this.db.prepare("UPDATE notifications SET state = 'uncertain', reason = 'dispatch_in_flight', attempts = attempts + 1 WHERE id = ? AND channel = ? AND state = 'pending'").run(row.id, channel);
      return 'claimed';
    });
  }

  /** Claims the window's one summary notice, recorded durably as already dispatched; null when it was sent, or consent or quiet hours say no. */
  private claimSummary(channel: NotificationChannel, firstSeq: number): DeliveredNotification | null {
    return immediate(this.db, () => {
      const window = this.burstWindow(channel);
      if (window.summarized || !this.consented(channel) || this.quiet()) return null;
      const id = `burst:${firstSeq}`;
      const made = this.db.prepare("INSERT OR IGNORE INTO notifications (id, channel, category, ref, state, reason, attempts, created) VALUES (?, ?, 'tasks_burst', ?, 'uncertain', 'dispatch_in_flight', 1, ?)")
        .run(id, channel, `burst-${firstSeq}`, this.now());
      if (!made.changes) return null;
      this.setting(`burst:${channel}`, { ...window, summarized: true });
      return { id, text: lockScreenText.tasks_burst, ref: `burst-${firstSeq}` };
    });
  }

  /** Transport boundary shared by notices and the summary: a failure stays `uncertain` and is never replayed. */
  private async push(channel: NotificationChannel, note: DeliveredNotification, transport: (note: DeliveredNotification) => void | Promise<void>): Promise<boolean> {
    this.options.boundary?.('dispatch_claimed', note.id);
    try { await transport(note); }
    catch {
      this.db.prepare("UPDATE notifications SET reason = 'transport_uncertain' WHERE id = ? AND channel = ? AND state = 'uncertain'").run(note.id, channel);
      return false;
    }
    this.options.boundary?.('transport_accepted', note.id);
    this.db.prepare("UPDATE notifications SET state = 'accepted', reason = NULL, accepted = ? WHERE id = ? AND channel = ? AND state = 'uncertain'").run(this.now(), note.id, channel);
    return true;
  }

  /**
   * Pushes pending notifications of one channel. Without consent they become `suppressed` (still listed, never pushed);
   * during quiet hours they stay pending. A claimed dispatch or transport failure remains uncertain and is not retried.
   * Past the channel's burst budget notices become `suppressed` (reason `burst`, counted in `suppressed`) and one summary push
   * (counted in `accepted` or `failed`) stands in for them.
   */
  async deliver(channel: NotificationChannel, transport: (note: DeliveredNotification) => void | Promise<void>, limit = 50): Promise<{ accepted: number; deferred: number; suppressed: number; failed: number }> {
    if (!channels.includes(channel)) throw new Error('invalid_channel');
    const rows = this.db.prepare("SELECT * FROM notifications WHERE channel = ? AND state = 'pending' ORDER BY seq LIMIT ?").all(channel, boundedInteger(limit, 50, 1, 500)) as Row[];
    const result = { accepted: 0, deferred: 0, suppressed: 0, failed: 0 };
    let firstBurst: number | null = null;
    for (const row of rows) {
      const decision = this.claim(row);
      if (decision === 'suppressed') { result.suppressed++; continue; }
      if (decision === 'burst') { result.suppressed++; firstBurst ??= row.seq; continue; }
      if (decision === 'deferred') { result.deferred++; continue; }
      if (decision !== 'claimed') continue;
      if (await this.push(channel, { id: row.id, text: lockScreenText[row.category], ref: row.ref }, transport)) result.accepted++; else result.failed++;
    }
    const summary = firstBurst === null ? null : this.claimSummary(channel, firstBurst);
    if (summary) { if (await this.push(channel, summary, transport)) result.accepted++; else result.failed++; }
    return result;
  }

  /** A human surface (terminal, authenticated web session) reports that the person opened it. Idempotent. */
  markRead(id: string, channel: NotificationChannel): void {
    immediate(this.db, () => {
      const row = this.db.prepare('SELECT state FROM notifications WHERE id = ? AND channel = ?').get(id, channel) as { state: NotificationState } | undefined;
      if (!row || (row.state !== 'accepted' && row.state !== 'read')) throw new Error('not_delivered');
      this.db.prepare("UPDATE notifications SET state = 'read', read = COALESCE(read, ?) WHERE id = ? AND channel = ?").run(this.now(), id, channel);
    });
  }

  /** With a limit, bound the SQL work to recent rows, still returned chronologically. */
  list(limit?: number): NotificationRecord[] {
    const rows = limit === undefined ? this.db.prepare('SELECT * FROM notifications ORDER BY seq').all()
      : this.db.prepare('SELECT * FROM notifications ORDER BY seq DESC LIMIT ?').all(boundedInteger(limit, 50, 1, 500)).reverse();
    return (rows as Row[]).map(r => ({
      id: r.id, channel: r.channel, category: r.category, ref: r.ref, state: r.state, reason: r.reason, attempts: r.attempts,
      createdAt: r.created, acceptedAt: r.accepted, readAt: r.read,
    }));
  }
  close(): void { this.db.close(); }
}

export function createNotificationCenter(options: NotificationCenterOptions): NotificationCenter { return new NotificationCenter(options); }
