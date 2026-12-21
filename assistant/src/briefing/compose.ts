import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Event, SourceKind } from '../contracts/events.ts';
import type { Task } from '../contracts/tasks.ts';
import type { CalendarEvent, DraftPreview, GoogleConnections, MailMessage } from '../connectors/google.ts';
import { isTimeZone, localDateTime } from '../connectors/google.ts';
import { boundedInteger, boundedText } from '../limits.ts';
import { sha256 } from '../hash.ts';
import { zonedInstant } from '../routines/schedule.ts';
import type { TaskStore } from '../store/db.ts';
import { immediate } from '../store/transaction.ts';
import { billTiming, daysUntil, detectBill, FUTURE_DAYS, OVERDUE_DAYS } from './bills.ts';
import { agendaInstant, buildMeetingCard, byMeetingStart, meetingId, type MeetingPrepCard } from './meeting-prep.ts';
import { MAX_LEARNED_RULES, parseRule, senderAddress, triage, type LearnedRule, type Triage, type TriageRules, type TriageSignal, type Uncertainty, type Urgency } from './triage.ts';

/**
 * Daily and on-demand briefings: the task inbox, today's agenda, triaged mail and what changed since the previous
 * briefing, with every source that could not be read listed as such. One daily briefing exists per profile and local
 * date however many clients ask; each on-demand briefing is its own. Message bodies are never stored, private
 * subjects are withheld. Only a new daily briefing can save a receipt-only reply draft; Start and sending are separate actions.
 * The weekly review is a third kind, one per profile and local date like the daily one but kept apart from it: open tasks,
 * threads whose last message is not the user's, and the next seven days of agenda with overlaps and back-to-back meetings
 * flagged. It is never the baseline for "changed since the last briefing" and `latest` does not return it.
 */
export type BriefingKind = 'daily' | 'on_demand' | 'weekly';
export type Section = 'tasks' | 'bills' | 'agenda' | 'messages' | 'changes';
export type BriefingStep = { kind: 'next'; text: string } | { kind: 'reply_draft'; draftId: string; subject: string };
export type BriefingItem = { itemId: string; section: Section; title: string; sourceRef: string; reason: string; urgency: Urgency; uncertainty: Uncertainty; untrusted: boolean; startable: boolean; step?: BriefingStep; dueDate?: string; amount?: string; billKey?: string };
export type RuleEffect = { ruleId: string; reason: string; hidden: number };
export type ReplyDraft = { draftId: string; subject: string; preview: DraftPreview };
const NEXT_STEP: Record<Section, string> = { tasks: 'Open the task to see its current status.', bills: 'Verify the bill in the original message.', agenda: 'Review the calendar event.', messages: 'Review the original message.', changes: 'Review what changed.' };
export type SourceState = { sourceId: string; state: 'ok' | 'partial' | 'unavailable'; error: string | null };
export type Briefing = {
  version: 1; briefingId: string; profileId: string; kind: BriefingKind; localDate: string; timeZone: string; createdAt: string;
  taskSequence: number; sources: SourceState[]; items: BriefingItem[]; distractions: number; meetingPrep?: MeetingPrepCard[]; ruleEffects?: RuleEffect[];
};
export type StartRequest = { requestId: string; sessionId: string; channelId: string; actorId: string; sourceKind: SourceKind };
export type ComposerOptions = {
  databasePath: string; profileId: string; operatorAuthority: object; timeZone: string; store: TaskStore; google: GoogleConnections;
  /** The connections to read, by name. There is no default: an unnamed account is never read. */
  connections: string[]; rules: TriageRules; retentionDays?: number; now?: () => number; meetingPrep?: boolean; bills?: boolean;
};

const DAY_MS = 86_400_000;
const NEVER_A_BILL: readonly TriageSignal[] = ['suspected_injection', 'executable_attachment'];
const PRIVATE_TITLE = '[private content withheld]';
const BLOCKED_THREAD_READS = new Set(['google_unauthorized', 'google_reauthorization_required', 'google_rate_limited', 'google_scope_missing', 'google_connection_revoked']);
const OPEN_STATUSES = new Set(['suggested', 'queued', 'working', 'needs_input', 'ready_for_review', 'failed']);
const NEEDS_OWNER = new Set(['needs_input', 'ready_for_review', 'failed']);
const URGENCY_ORDER: Record<Urgency, number> = { urgent: 0, normal: 1, low: 2 };
const SECTION_ORDER: Record<Section, number> = { tasks: 0, bills: 1, agenda: 2, messages: 3, changes: 4 };
const MAX_STORE_PAGES = 20;
const MAX_THREAD_CHECKS = 25;
const THREAD_CHECKS_AT_ONCE = 6;
const MAX_WEEKLY_TRIES = 3;
const MAX_UPGRADE_TRIES = 4;
const WEEK_LOOKBACK_DAYS = 7;
const BACK_TO_BACK_MS = 5 * 60_000;
const fail = (code: string): never => { throw new Error(code); };
const errorCode = (error: unknown) => error instanceof Error && /^[a-z][a-z_]{0,63}$/.test(error.message) ? error.message : 'source_failed';
type Item = Omit<BriefingItem, 'itemId'>;
type AgendaItem = Item & { at: string };

export class BriefingComposer {
  private readonly db: DatabaseSync;
  private readonly options: ComposerOptions;
  private readonly retentionDays: number;
  private readonly now: () => number;

  constructor(options: ComposerOptions) {
    const valid = options?.operatorAuthority && typeof options.operatorAuthority === 'object' && typeof options.profileId === 'string' && options.profileId.length > 0
      && options.store?.matchesProfile(options.profileId) && options.google && Array.isArray(options.connections) && options.connections.length <= 10
      && options.connections.every(c => typeof c === 'string' && c.length > 0) && new Set(options.connections).size === options.connections.length
      && Array.isArray(options.rules?.trustedSenders) && options.rules.trustedSenders.every(s => typeof s === 'string') && isTimeZone(options.timeZone)
      && (options.bills === undefined || typeof options.bills === 'boolean');
    if (!valid) fail('invalid_options');
    this.retentionDays = boundedInteger(options.retentionDays, 14, 1, 90);
    this.options = { ...options, connections: [...options.connections], rules: { trustedSenders: [...options.rules.trustedSenders] } };
    this.now = options.now ?? Date.now;
    this.db = new DatabaseSync(options.databasePath);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS briefings (profile TEXT NOT NULL, briefing_id TEXT NOT NULL, kind TEXT NOT NULL, local_date TEXT NOT NULL, created INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (profile, briefing_id));
      CREATE UNIQUE INDEX IF NOT EXISTS briefings_daily ON briefings (profile, local_date) WHERE kind = 'daily';
      CREATE UNIQUE INDEX IF NOT EXISTS briefings_weekly ON briefings (profile, local_date) WHERE kind = 'weekly';
      CREATE TABLE IF NOT EXISTS weekly_attempts (profile TEXT NOT NULL, local_date TEXT NOT NULL, attempted INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 1, failures INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (profile, local_date));
      CREATE TABLE IF NOT EXISTS meeting_prep_announced (profile TEXT NOT NULL, card_id TEXT NOT NULL, start_ms INTEGER NOT NULL, PRIMARY KEY (profile, card_id));
      CREATE TABLE IF NOT EXISTS briefing_reply_drafts (profile TEXT NOT NULL, id TEXT NOT NULL, last_used INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (profile, id));
      CREATE TABLE IF NOT EXISTS briefing_triage_rules (profile TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (profile, id));`);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('weekly_attempts') WHERE name = 'failures'").get()) this.db.exec('ALTER TABLE weekly_attempts ADD COLUMN failures INTEGER NOT NULL DEFAULT 0');
  }

  /** Today's briefing for this profile; when another client already made it, that one is returned without reading again. */
  async daily(): Promise<Briefing> { return (await this.readDaily(this.now())).briefing; }

  /** Only a briefing composed in this pass is fresh enough to reuse for reminders. */
  async readDaily(now: number): Promise<{ briefing: Briefing; fresh: Briefing | null }> {
    const localDate = localDateTime(now, this.options.timeZone).date;
    const existing = this.dailyFor(localDate);
    if (existing) return { briefing: existing, fresh: null };
    const drafts: ReplyDraft[] = [];
    const fresh = await this.compose('daily', now, localDate, drafts);
    const { briefing, freshRead, won } = immediate(this.db, () => {
      const inserted = this.db.prepare('INSERT INTO briefings VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(this.options.profileId, fresh.briefingId, 'daily', localDate, now, JSON.stringify(fresh));
      if (!inserted.changes) return { briefing: this.dailyFor(localDate)!, freshRead: withoutDraftLinks(fresh), won: false };
      if (!drafts.length || this.trySaveDrafts(drafts, now)) return { briefing: fresh, freshRead: fresh, won: true };
      const briefing = withoutDraftLinks(fresh);
      this.db.prepare('UPDATE briefings SET body = ? WHERE profile = ? AND briefing_id = ?')
        .run(JSON.stringify(briefing), this.options.profileId, briefing.briefingId);
      return { briefing, freshRead: briefing, won: true };
    });
    if (won && briefing.sources.every(source => source.state !== 'unavailable')) {
      try { immediate(this.db, () => this.pruneExpired(now)); }
      catch { console.warn('Google briefing retention cleanup failed.'); }
    }
    return { briefing, fresh: freshRead };
  }

  /**
   * The weekly review due on `localDate`; `created` is false when it was already stored, so a caller announces it once. It is
   * stored under the boundary it was due, and reads the seven days after the day it is composed, so one recovered late is
   * labelled with the missed boundary and describes the coming week; its calendar starts the moment it is composed, so
   * what is still ahead on the days since the boundary is in and what is over is not. After three tries a review missing some sources is
   * stored with an urgent item for each, so its absence is stated, never silent; it is then `degraded` and each later call
   * re-reads it, replacing the stored review in place (same id, so no second announcement) once fewer sources are missing,
   * until a few more tries pass (its attempt then stays, as the proof it is final, until the next week prunes it). Before a review is stored only a source that is unavailable counts as a try; an exception counts as a failed attempt of its own, which `MAX_WEEKLY_FAILURES` caps. Once it is stored every re-read counts, exception or not, so none goes on forever.
   */
  async weekly(localDate = localDateTime(this.now(), this.options.timeZone).date): Promise<{ briefing: Briefing; created: boolean; complete: boolean; degraded: boolean }> {
    const profile = this.options.profileId;
    this.db.prepare('DELETE FROM weekly_attempts WHERE profile = ? AND local_date < ?').run(profile, localDate);
    const existing = this.weeklyFor(localDate);
    const held = existing ? unavailableSources(existing) : 0;
    const prior = this.weeklyAttempt(localDate)?.tries ?? 0;
    if (existing && (!held || prior >= MAX_WEEKLY_TRIES + MAX_UPGRADE_TRIES)) return { briefing: existing, created: false, complete: true, degraded: false };
    this.db.prepare('INSERT INTO weekly_attempts (profile, local_date, attempted, tries) VALUES (?, ?, ?, ?) ON CONFLICT (profile, local_date) DO UPDATE SET attempted = excluded.attempted, tries = excluded.tries').run(profile, localDate, this.now(), existing ? prior + 1 : prior);
    let fresh: Briefing;
    try { fresh = await this.composeWeekly(localDate); } catch (error) {
      this.db.prepare('UPDATE weekly_attempts SET failures = failures + 1 WHERE profile = ? AND local_date = ?').run(profile, localDate);
      throw error;
    }
    const down = unavailableSources(fresh);
    const tries = existing || down ? prior + 1 : prior;
    this.db.prepare('UPDATE weekly_attempts SET tries = ? WHERE profile = ? AND local_date = ?').run(tries, profile, localDate);
    if (!existing) {
      const google = fresh.sources.filter(source => source.sourceId !== 'tasks');
      const googleDown = google.filter(source => source.state === 'unavailable').length;
      if (down && (googleDown === google.length || tries < MAX_WEEKLY_TRIES)) return { briefing: fresh, created: false, complete: false, degraded: false };
      this.db.prepare('INSERT INTO briefings VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(profile, fresh.briefingId, 'weekly', localDate, Date.parse(fresh.createdAt), JSON.stringify(fresh));
    } else if (down < held) {
      const upgraded = { ...fresh, briefingId: existing.briefingId };
      this.db.prepare("UPDATE briefings SET body = ?, created = ? WHERE profile = ? AND kind = 'weekly' AND local_date = ?").run(JSON.stringify(upgraded), Date.parse(upgraded.createdAt), profile, localDate);
    }
    const stored = this.weeklyFor(localDate)!;
    const degraded = unavailableSources(stored) > 0 && tries < MAX_WEEKLY_TRIES + MAX_UPGRADE_TRIES;
    if (!unavailableSources(stored)) this.db.prepare('DELETE FROM weekly_attempts WHERE profile = ? AND local_date = ?').run(profile, localDate);
    return { briefing: stored, created: !existing && stored.briefingId === fresh.briefingId, complete: true, degraded };
  }

  async onDemand(): Promise<Briefing> {
    const now = this.now();
    const briefing = await this.compose('on_demand', now, localDateTime(now, this.options.timeZone).date);
    this.db.prepare('INSERT INTO briefings VALUES (?, ?, ?, ?, ?, ?)').run(this.options.profileId, briefing.briefingId, 'on_demand', briefing.localDate, Date.parse(briefing.createdAt), JSON.stringify(briefing));
    return briefing;
  }

  async upcomingMeetingPrep(now: number, leadMs: number, fresh: Briefing | null, canRead: (sourceId: string) => boolean = () => true): Promise<{ cards: MeetingPrepCard[]; sources: SourceState[] }> {
    const { google, timeZone, rules, profileId } = this.options;
    const end = now + leadMs;
    this.db.prepare('DELETE FROM meeting_prep_announced WHERE profile = ? AND start_ms <= ?').run(profileId, now);
    const rows = this.db.prepare('SELECT card_id FROM meeting_prep_announced WHERE profile = ? AND start_ms <= ?').all(profileId, end) as { card_id: string }[];
    const seen = new Set(rows.map(row => row.card_id));
    const due = (meeting: CalendarEvent | MeetingPrepCard) => {
      const start = agendaInstant(meeting.start, timeZone);
      return !meeting.allDay && start > now && start <= end && !seen.has('cardId' in meeting ? meeting.cardId : meetingId(meeting));
    };
    if (fresh) return { cards: (fresh.meetingPrep ?? []).filter(due), sources: fresh.sources };

    const range = { from: new Date(now).toISOString(), to: new Date(end + 1000).toISOString(), timeZone };
    const connections = this.options.connections.filter(id => canRead(`${id}:calendar`));
    const results = await Promise.all(connections.map(async id => {
      let events: CalendarEvent[] = [];
      const calendar = await readSource(`${id}:calendar`, async () => {
        const page = await google.listEvents(id, range);
        events = page.items.filter(event => event.attendees.length > 0 && due(event));
        return page.truncated;
      });
      const sources = [calendar];
      let messages: MailMessage[] = [];
      if (events.length && canRead(`${id}:mail`)) sources.push(await readSource(`${id}:mail`, async () => {
        const page = await google.listMessages(id);
        messages = page.items;
        return page.truncated;
      }));
      return { events, messages, sources };
    }));
    const tasks: Omit<BriefingItem, 'itemId'>[] = [];
    const sources = results.flatMap(result => result.sources);
    if (canRead('tasks') && results.some(result => result.events.length)) this.readTasks(null, sources, tasks);
    const cards = results.flatMap(({ events, messages }) => events.map(event => buildMeetingCard(event, messages, tasks, timeZone, rules)));
    return { cards: cards.sort(byMeetingStart), sources };
  }

  /** Claim before calling out: a throw or crash can leave delivery uncertain, so it must not be replayed. */
  claimMeetingPrep(cardId: string, start: number): boolean {
    const result = this.db.prepare('INSERT INTO meeting_prep_announced VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(this.options.profileId, cardId, start);
    return Number(result.changes) === 1;
  }

  /** The newest stored daily or on-demand briefing, or null when none is kept. */
  latest(): Briefing | null { return this.one("AND kind != 'weekly' ORDER BY created DESC LIMIT 1"); }

  /** When and how often this week's review was attempted without being stored, so a restart keeps the retry delay; cleared once it is saved. */
  weeklyAttempt(localDate: string): { at: number; tries: number; failures: number } | null {
    const row = this.db.prepare('SELECT attempted, tries, failures FROM weekly_attempts WHERE profile = ? AND local_date = ?').get(this.options.profileId, localDate) as { attempted: number; tries: number; failures: number } | undefined;
    return row ? { at: row.attempted, tries: row.tries, failures: row.failures } : null;
  }

  latestWeekly(): Briefing | null { return this.one("AND kind = 'weekly' ORDER BY created DESC LIMIT 1"); }

  get(briefingId: string): Briefing | null { return this.one('AND briefing_id = ?', briefingId); }

  draft(id: string): ReplyDraft | null {
    const row = this.db.prepare('SELECT body FROM briefing_reply_drafts WHERE profile = ? AND id = ? AND last_used >= ?').get(this.options.profileId, id, this.retentionCutoff(this.now()));
    return row ? JSON.parse(row.body as string) as ReplyDraft : null;
  }

  learnedRules(): LearnedRule[] {
    return this.db.prepare('SELECT body FROM briefing_triage_rules WHERE profile = ? ORDER BY rowid').all(this.options.profileId)
      .map(row => JSON.parse(row.body as string) as LearnedRule);
  }

  learnRule(text: string, authority: object): LearnedRule {
    if (authority !== this.options.operatorAuthority) fail('unauthorized');
    const rule: LearnedRule = { ruleId: randomUUID(), ...parseRule(text), createdAt: new Date(this.now()).toISOString() };
    const inserted = this.db.prepare(`INSERT INTO briefing_triage_rules (profile, id, body) SELECT ?, ?, ?
      WHERE (SELECT COUNT(*) FROM briefing_triage_rules WHERE profile = ?) < ?`)
      .run(this.options.profileId, rule.ruleId, JSON.stringify(rule), this.options.profileId, MAX_LEARNED_RULES);
    if (!inserted.changes) fail('triage_rules_full');
    return rule;
  }

  forgetRule(id: string, authority: object): boolean {
    if (authority !== this.options.operatorAuthority) fail('unauthorized');
    return this.db.prepare('DELETE FROM briefing_triage_rules WHERE profile = ? AND id = ?').run(this.options.profileId, id).changes !== 0;
  }

  /** Start turns one briefing item into a queued task in the store. Only the operator authority can call it; repeating it returns the same task. */
  start(briefingId: string, itemId: string, authority: object, request: StartRequest): Task {
    if (authority !== this.options.operatorAuthority) fail('unauthorized');
    const briefing = this.get(briefingId) ?? fail('briefing_unknown');
    const item = briefing.items.find(candidate => candidate.itemId === itemId) ?? fail('briefing_item_unknown');
    if (!item.startable) fail('briefing_item_not_startable');
    const store = this.options.store;

    const taskId = `briefing-${sha256(item.sourceRef).slice(0, 32)}`;
    const existing = store.get(taskId);
    if (existing) return existing;
    const task: Task = { version: 1, profileId: this.options.profileId, taskId, title: item.title, status: 'queued', verification: 'not_verified', revision: 1, inputRevision: 1, sourceEventId: request?.requestId };
    const event: Event = {
      version: 1, eventId: randomUUID(), profileId: this.options.profileId, sessionId: request?.sessionId, channelId: request?.channelId, taskId, runId: 'briefing-start',
      source: { actorId: request?.actorId, sourceKind: request?.sourceKind, sourceEventId: request?.requestId }, observedAt: new Date(this.now()).toISOString(),
      sequence: store.nextSequence(), correlationId: briefing.briefingId, evidence: { kind: 'observed', reference: `briefing:${briefing.briefingId}#${item.itemId}` },
    };
    try { return store.create(task, event); } catch (error) {

      const raced = store.get(taskId);
      if (raced) return raced;
      throw error;
    }
  }

  close(): void { this.db.close(); }

  private dailyFor(localDate: string): Briefing | null { return this.one("AND local_date = ? AND kind = 'daily'", localDate); }

  private weeklyFor(localDate: string): Briefing | null { return this.one("AND local_date = ? AND kind = 'weekly'", localDate); }

  /** One of this profile's briefings; `rest` is a fixed SQL suffix with placeholders for `args`, never input text. */
  private one(rest: string, ...args: (string | number)[]): Briefing | null {
    const row = this.db.prepare(`SELECT body FROM briefings WHERE profile = ? ${rest}`).get(this.options.profileId, ...args) as { body: string } | undefined;
    return row ? JSON.parse(row.body) as Briefing : null;
  }

  private retentionCutoff(now: number): number { return now - this.retentionDays * DAY_MS; }

  private pruneExpired(now: number): void {
    const cutoff = this.retentionCutoff(now);
    this.db.prepare('DELETE FROM briefings WHERE profile = ? AND created < ?').run(this.options.profileId, cutoff);
    this.db.prepare('DELETE FROM briefing_reply_drafts WHERE profile = ? AND last_used < ?').run(this.options.profileId, cutoff);
  }

  private async compose(kind: Exclude<BriefingKind, 'weekly'>, now: number, localDate: string, drafts?: ReplyDraft[]): Promise<Briefing> {
    const since = this.one("AND kind != 'weekly' AND created >= ? ORDER BY created DESC LIMIT 1", this.retentionCutoff(now));
    const rules = { ...this.options.rules, learned: this.learnedRules() };
    const effects = new Map(rules.learned.map(({ ruleId, reason }) => [ruleId, { ruleId, reason, hidden: 0 }]));
    const sources: SourceState[] = [];
    const items: Item[] = [];
    let distractions = 0;
    const taskSequence = this.readTasks(since, sources, items);
    const agenda: AgendaItem[] = [];
    const { timeZone, meetingPrep, connections } = this.options;
    const tasks = items.filter(item => item.section === 'tasks');
    const cards: MeetingPrepCard[] = [];
    const range = dayRange(localDate, timeZone);
    const reads = await Promise.all(connections.map(id => readConnection({ ...this.options, rules }, id, { ...range, localDate }, now, since, effects,
      (message, result, sourceRef) => drafts && this.replyStep(message, result, sourceRef, drafts))));
    const seenBills = new Set<string>();
    for (const found of reads) {
      for (const event of found.meetings) cards.push(buildMeetingCard(event, found.messages, tasks, timeZone, rules));
      sources.push(...found.sources);
      items.push(...found.mail, ...found.changes);
      for (const bill of found.bills) if (!seenBills.has(bill.billKey)) { seenBills.add(bill.billKey); items.push(bill); }
      agenda.push(...found.agenda);
      distractions += found.distractions;
    }
    if (this.options.bills && since) carryBills(since, localDate, items, seenBills);
    return {
      ...this.assemble(kind, localDate, now, taskSequence, sources, items, agenda, distractions),
      ruleEffects: [...effects.values()],
      ...(meetingPrep ? { meetingPrep: cards.sort(byMeetingStart) } : {}),
    };
  }

  /** Open tasks, mail threads still waiting for the user over the past week, and the next seven days of agenda; no model and no writes. */
  private async composeWeekly(localDate: string): Promise<Briefing> {
    const sources: SourceState[] = [];
    const items: Omit<BriefingItem, 'itemId'>[] = [];
    const now = this.now();
    const taskSequence = this.readTasks(null, sources, items);
    const today = localDateTime(now, this.options.timeZone).date;
    const range = weekRange(today, this.options.timeZone);
    const { to } = range;
    const from = today === localDate ? range.from : new Date(now).toISOString();
    let distractions = 0;
    const events: WeekEvent[] = [];
    const reads = await Promise.all(this.options.connections.map(async connectionId => {
      const found = { waiting: [] as Omit<BriefingItem, 'itemId'>[], events: [] as WeekEvent[], distractions: 0 };
      const [mail, calendar] = await Promise.all([
        readSource(`${connectionId}:mail`, async () => {
          const page = await this.options.google.listMessages(connectionId, { lookbackDays: WEEK_LOOKBACK_DAYS });
          const latest = new Map<string, MailMessage>();
          for (const message of page.items) {
            const seen = latest.get(message.threadId);
            if (!seen || Date.parse(message.receivedAt) > Date.parse(seen.receivedAt)) latest.set(message.threadId, message);
          }
          const candidates: { message: MailMessage; result: Triage }[] = [];
          for (const message of [...latest.values()].sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt))) {
            if (message.labels.includes('SENT') || message.labels.includes('DRAFT')) continue;
            const result = triage(message, this.options.rules);
            if (result.urgency === 'low') { found.distractions++; continue; }
            candidates.push({ message, result });
          }
          let uncertain = false, blocked = false, checked = 0;
          const pushWaiting = (message: MailMessage, result: Triage, unverified: boolean) => {
            if (unverified) uncertain = true;
            const who = senderAddress(message.from) || bounded(message.from);
            found.waiting.push({ section: 'messages', title: result.private ? PRIVATE_TITLE : bounded(`${who}: ${message.subject || '(no subject)'}`), sourceRef: `gmail:${connectionId}:${message.ref.id}`, reason: unverified ? 'awaiting_reply_unverified' : 'awaiting_reply', urgency: result.urgency, uncertainty: unverified ? 'high' : result.uncertainty, untrusted: true, startable: false });
          };
          const handleOutcome = ({ message, result }: { message: MailMessage; result: Triage }, outcome: PromiseSettledResult<number | null>) => {
            if (outcome.status === 'fulfilled') {
              if (outcome.value !== null && outcome.value >= Date.parse(message.receivedAt)) return;
              pushWaiting(message, result, false);
              return;
            }
            if (BLOCKED_THREAD_READS.has(errorCode(outcome.reason))) blocked = true;
            pushWaiting(message, result, true);
          };
          if (candidates.length > 0) {
            const [probe] = await Promise.allSettled([this.options.google.lastSentAt(connectionId, candidates[0].message.threadId)]);
            handleOutcome(candidates[0], probe);
            checked = 1;
            const limit = Math.min(candidates.length, MAX_THREAD_CHECKS);
            for (let start = 1; !blocked && start < limit; start += THREAD_CHECKS_AT_ONCE) {
              const batch = candidates.slice(start, Math.min(start + THREAD_CHECKS_AT_ONCE, limit));
              const outcomes = await Promise.allSettled(batch.map(({ message }) => this.options.google.lastSentAt(connectionId, message.threadId)));
              for (let i = 0; i < batch.length; i++) handleOutcome(batch[i], outcomes[i]);
              checked = start + batch.length;
            }
            for (let i = checked; i < candidates.length; i++) pushWaiting(candidates[i].message, candidates[i].result, true);
          }
          return page.truncated || uncertain;
        }),
        readSource(`${connectionId}:calendar`, async () => {
          const page = await this.options.google.listEvents(connectionId, { from, to, timeZone: this.options.timeZone });
          found.events.push(...page.items.map(event => ({ connectionId, event })));
          return page.truncated;
        }),
      ]);
      return { found, states: [mail, calendar] };
    }));
    for (const { found, states } of reads) {
      sources.push(...states);
      items.push(...found.waiting);
      events.push(...found.events);
      distractions += found.distractions;
    }
    for (const source of sources) {
      if (source.state !== 'unavailable') continue;
      const [connectionId, kind] = source.sourceId.split(':');
      items.push({ section: kind === 'calendar' ? 'agenda' : kind === 'mail' ? 'messages' : 'tasks', title: `${kind ? `${connectionId} ${kind}` : connectionId} is unavailable: not included in this review`, sourceRef: `source:${source.sourceId}`, reason: 'source_unavailable', urgency: 'urgent', uncertainty: 'high', untrusted: false, startable: false });
    }
    return this.assemble('weekly', localDate, now, taskSequence, sources, items, weekAgenda(events), distractions);
  }

  private assemble(kind: BriefingKind, localDate: string, now: number, taskSequence: number, sources: SourceState[], items: Omit<BriefingItem, 'itemId'>[], agenda: (Omit<BriefingItem, 'itemId'> & { at: string })[], distractions: number): Briefing {
    agenda.sort((a, b) => a.at.localeCompare(b.at));
    const ordered = [...items, ...agenda.map(({ at: _at, ...item }) => item)]
      .sort((a, b) => URGENCY_ORDER[a.urgency] - URGENCY_ORDER[b.urgency] || SECTION_ORDER[a.section] - SECTION_ORDER[b.section] || (a.dueDate ?? '').localeCompare(b.dueDate ?? ''));
    return {
      version: 1, briefingId: randomUUID(), profileId: this.options.profileId, kind, localDate, timeZone: this.options.timeZone, createdAt: new Date(now).toISOString(),
      taskSequence, sources, items: ordered.map(item => ({ itemId: sha256(`${item.section}\n${item.sourceRef}`).slice(0, 16), ...item,
        step: item.step ?? { kind: 'next', text: NEXT_STEP[item.section] } })), distractions,
    };
  }

  private replyStep(message: MailMessage, result: Triage, sourceRef: string, drafts: ReplyDraft[]): BriefingStep | undefined {
    if (result.private || result.suspectedInjection || message.bodyTruncated || message.attachments.some(a => a.executable)
      || !message.labels.includes('INBOX') || !message.labels.includes('UNREAD') || message.labels.includes('SENT') || message.labels.includes('DRAFT')) return;
    const draft = this.options.google.receiptReply(message);
    if (!draft) return;
    const draftId = `reply-${sha256(JSON.stringify([sourceRef, draft.preview.account, draft.preview.contentHash])).slice(0, 32)}`;
    drafts.push({ draftId, ...draft });
    return { kind: 'reply_draft', draftId, subject: draft.subject };
  }

  private trySaveDrafts(drafts: ReplyDraft[], now: number): boolean {
    this.db.exec('SAVEPOINT save_briefing_drafts');
    let saved = false;
    try {
      const save = this.db.prepare(`INSERT INTO briefing_reply_drafts (profile, id, last_used, body) VALUES (?, ?, ?, ?)
        ON CONFLICT(profile, id) DO UPDATE SET last_used = MAX(last_used, excluded.last_used)`);
      for (const draft of drafts) save.run(this.options.profileId, draft.draftId, now, JSON.stringify(draft));
      saved = true;
    } catch {
      this.db.exec('ROLLBACK TO save_briefing_drafts');
    }
    this.db.exec('RELEASE save_briefing_drafts');
    return saved;
  }

  /** Open tasks, and the last state of every task changed since the previous briefing. Returns the sequence read up to. */
  private readTasks(since: Briefing | null, sources: SourceState[], items: Omit<BriefingItem, 'itemId'>[]): number {
    const store = this.options.store;
    try {
      const upTo = store.nextSequence() - 1;
      let truncated = false;
      let cursor: string | null = null;
      for (let page = 0; ; page++) {
        if (page >= MAX_STORE_PAGES) { truncated = true; break; }
        const result = store.listOpen(cursor, 50);
        for (const task of result.tasks) {
          if (!OPEN_STATUSES.has(task.status)) continue;
          items.push({ section: 'tasks', title: task.title, sourceRef: `task:${task.taskId}`, reason: task.status, urgency: NEEDS_OWNER.has(task.status) ? 'urgent' : 'normal', uncertainty: 'low', untrusted: false, startable: false });
        }
        if (result.nextCursor === null) break;
        cursor = result.nextCursor;
      }
      if (since) {
        const changed = new Map<string, Task>();
        for (let after = since.taskSequence, page = 0; after < upTo; page++) {
          if (page >= MAX_STORE_PAGES) { truncated = true; break; }
          const events = store.events(after, 100).filter(entry => entry.event.sequence <= upTo);
          if (!events.length) break;
          for (const entry of events) changed.set(entry.task.taskId, entry.task);
          after = events.at(-1)!.event.sequence;
        }
        for (const task of changed.values()) items.push({ section: 'changes', title: bounded(`${task.title}: ${task.status}`), sourceRef: `task:${task.taskId}`, reason: 'changed_since_last_briefing', urgency: 'normal', uncertainty: 'low', untrusted: false, startable: false });
      }
      sources.push({ sourceId: 'tasks', state: truncated ? 'partial' : 'ok', error: truncated ? 'truncated' : null });
      return upTo;
    } catch (error) {
      sources.push({ sourceId: 'tasks', state: 'unavailable', error: errorCode(error) });
      return since?.taskSequence ?? 0;
    }
  }

}

function withoutDraftLinks(briefing: Briefing): Briefing {
  return { ...briefing, items: briefing.items.map(item => item.step?.kind === 'reply_draft'
    ? { ...item, startable: true, step: { kind: 'next', text: 'Review the original message; no local reply draft was saved.' } }
    : item) };
}

async function readConnection({ google, timeZone, meetingPrep, rules, bills: showBills }: ComposerOptions, id: string, { from, to, localDate }: { from: string; to: string; localDate: string }, now: number, since: Briefing | null,
  effects: Map<string, RuleEffect>, replyStep: (message: MailMessage, result: Triage, sourceRef: string) => BriefingStep | undefined) {
  const mail: Item[] = [], bills: (Item & { billKey: string })[] = [], changes: Item[] = [], agenda: AgendaItem[] = [], meetings: CalendarEvent[] = [];
  let messages: MailMessage[] = [], distractions = 0;
  const prepEnd = now + DAY_MS;
  const dayStart = Date.parse(from), dayEnd = Date.parse(to);
  const calendarTo = meetingPrep && prepEnd > dayEnd ? new Date(prepEnd).toISOString() : to;
  const sources = await Promise.all([
    readSource(`${id}:mail`, async () => {
      const page = await google.listMessages(id);
      if (meetingPrep) messages = page.items;
      for (const message of page.items) {
        const result = triage(message, rules);
        const effect = result.hiddenBy ? effects.get(result.hiddenBy) : undefined;
        if (effect) { effect.hidden++; distractions++; continue; }
        const sourceRef = `gmail:${id}:${message.ref.id}`;
        const bill = showBills ? toBillItem(message, result, sourceRef, localDate) : null;
        if (bill) { bills.push(bill); continue; }
        if (result.urgency === 'low') { distractions++; continue; }
        const step = replyStep(message, result, sourceRef);
        mail.push({ section: 'messages', title: result.private ? PRIVATE_TITLE : bounded(message.subject || '(no subject)'), sourceRef, reason: result.reason, urgency: result.urgency, uncertainty: result.uncertainty, untrusted: true, startable: !step, ...(step ? { step } : {}) });
      }
      return page.truncated;
    }),
    readSource(`${id}:calendar`, async () => {
      const page = await google.listEvents(id, { from, to: calendarTo, timeZone });
      for (const event of page.items) {
        if (meetingPrep) {
          const start = agendaInstant(event.start, timeZone);
          const end = agendaInstant(event.end, timeZone);
          const inPrep = start < prepEnd && (event.allDay ? end > now : start >= now);
          if (inPrep && event.attendees.length) meetings.push(event);
          if (start >= dayEnd || end <= dayStart) continue;
        }
        agenda.push({ at: event.allDay ? '' : event.start, section: 'agenda', title: bounded(`${event.localStart ?? 'All day'} ${event.title}`), sourceRef: `calendar:${id}:${event.ref.id}`, reason: event.recurring ? 'recurring_event' : 'event', urgency: 'normal', uncertainty: 'low', untrusted: true, startable: true });
        if (since && updatedSince(event, since.createdAt)) changes.push({ section: 'changes', title: bounded(`${event.title} (updated)`), sourceRef: `calendar:${id}:${event.ref.id}`, reason: 'changed_since_last_briefing', urgency: 'normal', uncertainty: 'low', untrusted: true, startable: false });
      }
      return page.truncated;
    }),
  ]);
  return { mail, bills, changes, agenda, meetings, messages, distractions, sources };
}

function toBillItem(message: MailMessage, result: Triage, sourceRef: string, localDate: string): (Item & { billKey: string }) | null {
  if (NEVER_A_BILL.some(signal => result.signals.includes(signal))) return null;
  const promotional = result.signals.includes('promotional_label') || result.signals.includes('promotional');
  const trusted = result.signals.includes('trusted_sender');
  if (promotional && !trusted) return null;
  const bill = detectBill(message, localDate);
  if (!bill) return null;
  const doubtful = promotional || bill.amountsDiffer === true;
  const marker = message.labels.includes('CATEGORY_PROMOTIONS') ? ' (Gmail: promoções)' : '';
  const base = result.private ? PRIVATE_TITLE : bounded(message.subject || '(no subject)').slice(0, 120);
  return {
    section: 'bills', title: bounded(`${base} - due ${bill.dueDate}${bill.amount ? ` - ${bill.amount}` : ''}${marker}`), sourceRef,
    ...billTiming(bill.daysLeft), uncertainty: doubtful ? 'high' : 'medium', untrusted: true, startable: !doubtful && trusted && message.senderVerified === true,
    dueDate: bill.dueDate, billKey: billKey(message, bill.dueDate, bill.amount), ...(bill.amount ? { amount: bill.amount } : {}),
  };
}

function billKey(message: MailMessage, dueDate: string, amount: string | null): string {
  const sender = senderAddress(message.from);
  const identity = sender && (amount ?? message.rfcMessageId) ? `${sender}\n${amount ? '' : message.rfcMessageId}` : `${message.ref.connectionId}:${message.ref.id}`;
  return sha256(`${identity}\n${dueDate}\n${amount ?? ''}`).slice(0, 16);
}

function carryBills(since: Briefing, today: string, items: Item[], seen: Set<string>): void {
  for (const { itemId: _id, ...old } of since.items) {
    const left = old.section === 'bills' && old.dueDate ? daysUntil(today, old.dueDate) : null;
    if (left === null || left < -OVERDUE_DAYS || left > FUTURE_DAYS || !old.billKey || seen.has(old.billKey)) continue;
    items.push({ ...old, ...billTiming(left), startable: false });
    seen.add(old.billKey);
  }
}

async function readSource(sourceId: string, work: () => Promise<boolean>): Promise<SourceState> {
  try {
    const truncated = await work();
    return { sourceId, state: truncated ? 'partial' : 'ok', error: truncated ? 'truncated' : null };
  } catch (error) {
    return { sourceId, state: 'unavailable', error: errorCode(error) };
  }
}

function unavailableSources(briefing: Briefing): number { return briefing.sources.filter(source => source.state === 'unavailable').length; }

export type WeekEvent = { connectionId: string; event: CalendarEvent };

function sameInvitation(a: CalendarEvent, b: CalendarEvent): boolean {
  if (a.start !== b.start || a.end !== b.end) return false;
  return a.uid !== null && b.uid !== null ? a.uid === b.uid : a.title === b.title;
}

/** The week's agenda items: copies of one meeting on several calendars merged, overlaps and back-to-back meetings flagged. */
export function weekAgenda(found: WeekEvent[]): (Omit<BriefingItem, 'itemId'> & { at: string })[] {
  const unique: WeekEvent[] = [];
  const absorbed = new Map<WeekEvent, Set<string>>();
  for (const entry of found) {
    const copyOf = unique.find(kept => kept.connectionId !== entry.connectionId && !absorbed.get(kept)?.has(entry.connectionId) && sameInvitation(kept.event, entry.event));
    if (copyOf) absorbed.set(copyOf, (absorbed.get(copyOf) ?? new Set()).add(entry.connectionId)); else unique.push(entry);
  }
  unique.sort((a, b) => a.event.start.localeCompare(b.event.start));
  const flag = new Map<WeekEvent, 'conflict' | 'back_to_back'>();
  const timed = unique.filter(({ event }) => !event.allDay);
  for (const [i, later] of timed.entries()) {
    for (const earlier of timed.slice(0, i)) {
      if (Date.parse(later.event.start) >= Date.parse(earlier.event.end)) continue;
      flag.set(earlier, 'conflict');
      flag.set(later, 'conflict');
    }
    const before = timed.slice(0, i).reduce<WeekEvent | null>((latest, entry) => !latest || Date.parse(entry.event.end) > Date.parse(latest.event.end) ? entry : latest, null);
    const gap = before ? Date.parse(later.event.start) - Date.parse(before.event.end) : -1;
    if (before && gap >= 0 && gap <= BACK_TO_BACK_MS) for (const entry of [before, later]) if (!flag.has(entry)) flag.set(entry, 'back_to_back');
  }
  return unique.map(entry => {
    const { connectionId, event } = entry;
    const reason = flag.get(entry) ?? (event.recurring ? 'recurring_event' : 'event');
    return { at: event.allDay ? '' : event.start, section: 'agenda', title: bounded(`${event.localDate} ${event.localStart ?? 'All day'} ${event.title}`), sourceRef: `calendar:${connectionId}:${event.ref.id}`, reason,
      urgency: reason === 'conflict' ? 'urgent' : 'normal', uncertainty: 'low', untrusted: true, startable: false };
  });
}

function bounded(text: string): string { return boundedText(text, 200); }

function updatedSince(event: CalendarEvent, createdAt: string): boolean {
  return event.updated !== null && Date.parse(event.updated) > Date.parse(createdAt);
}


function midnight(localDate: string, plusDays: number, timeZone: string): string {
  const [year, month, day] = localDate.split('-').map(Number);
  const at = new Date(Date.UTC(year, month - 1, day + plusDays));
  return new Date(zonedInstant(at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate(), 0, 0, timeZone)).toISOString();
}

function dayRange(localDate: string, timeZone: string): { from: string; to: string } {
  return { from: midnight(localDate, 0, timeZone), to: midnight(localDate, 1, timeZone) };
}

function weekRange(localDate: string, timeZone: string): { from: string; to: string } {
  return { from: midnight(localDate, 1, timeZone), to: midnight(localDate, 8, timeZone) };
}
