import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * One versioned checklist per Slack thread, replacing the free-text mission. The id comes from profile/channel/thread_ts and is
 * bound to one owner. Every version is an immutable file `missions/<id>/<revision>.json`, created with a hard link so the file
 * system itself settles who wrote revision N: a writer that lost the race gets `MissionConflict`, rereads and retries, so an
 * update never overwrites another one. Undo is a new version restoring the previous one, never reopening what it closed, allowed only while the version it
 * undoes is still the newest. Nothing here sends messages, starts workers or touches external effects.
 */
export const ITEM_STATUSES = ['todo', 'doing', 'waiting_you', 'done', 'dropped'] as const;
export type ItemStatus = typeof ITEM_STATUSES[number];
export interface MissionItem {
  id: string;
  text: string;
  status: ItemStatus;
  claimedBy?: string;
  claimedAt?: string;
  /** Required for `done`: what proves it. */
  evidence?: string;
  /** Required for `dropped`. */
  reason?: string;
  /** Existing commitment id that tracks the wait, for `waiting_you`. */
  commitment?: string;
}
export interface MissionNote { text: string; source: 'legacy'; at: string }
export interface MissionChange { author: string; at: string; summary: string; undoOf?: number }
export interface MissionPlan {
  id: string;
  profile: string;
  channel: string;
  threadTs: string;
  owner: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  /** Last added item, claim or status change; undo and notes do not count. */
  progressAt: string;
  /** Never reused, so an undone item cannot share its id with a later one. */
  nextItem: number;
  items: MissionItem[];
  notes: MissionNote[];
  change: MissionChange;
}
export type PlanChange = { add: string } | { item: string; status: ItemStatus; evidence?: string; reason?: string; commitment?: string };
export interface Receipt { mission: string; revision: number; author: string; at: string; summary: string; undo: string }
export interface MissionRef { profile: string; channel: string; threadTs: string; owner: string; items?: readonly string[]; legacyText?: string }

export class MissionConflict extends Error {
  readonly expected: number;
  readonly current: number;
  constructor(expected: number, current: number) {
    super(`Mission changed: you read revision ${expected}, it is now ${current}. Read it again and retry; nothing was written.`);
    this.name = 'MissionConflict';
    this.expected = expected;
    this.current = current;
  }
}

const ID = /^m_[0-9a-f]{12}$/;
const REVISION_FILE = /^(\d{8})\.json$/;
const TEXT_MAX = 300;
const NO_PROGRESS_MS = 30 * 60_000;
const CLAIM_TRIES = 5;

export function missionId(profile: string, channel: string, threadTs: string): string {
  for (const part of [profile, channel, threadTs]) if (!part || part.length > 200 || part.includes('\0')) throw new Error('invalid mission reference: profile, channel and thread_ts must be short non-empty text.');
  return `m_${createHash('sha256').update([profile, channel, threadTs].join('\0')).digest('hex').slice(0, 12)}`;
}

const folder = (dir: string, id: string) => {
  if (!ID.test(id)) throw new Error(`invalid mission id ${id}`);
  return join(dir, 'missions', id);
};
const revisionFile = (revision: number) => `${String(revision).padStart(8, '0')}.json`;
const iso = (now: number) => new Date(now).toISOString();

function readRevision(dir: string, id: string, revision: number): MissionPlan | undefined {
  try { return JSON.parse(readFileSync(join(folder(dir, id), revisionFile(revision)), 'utf8')) as MissionPlan; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/** The newest version, or undefined when the mission does not exist. A temp file from a crashed writer is ignored. */
export function readMission(dir: string, id: string): MissionPlan | undefined {
  let names: string[];
  try { names = readdirSync(folder(dir, id)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  const latest = Math.max(0, ...names.map(name => Number(REVISION_FILE.exec(name)?.[1] ?? 0)));
  return latest ? readRevision(dir, id, latest) : undefined;
}

function publishIfFirst(dir: string, plan: MissionPlan): boolean {
  const where = folder(dir, plan.id);
  mkdirSync(where, { recursive: true, mode: 0o700 });
  const temporary = join(where, `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  const fd = openSync(temporary, 'w', 0o600);
  try { writeFileSync(fd, JSON.stringify(plan)); fsyncSync(fd); } finally { closeSync(fd); }
  try { linkSync(temporary, join(where, revisionFile(plan.revision))); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
  finally { rmSync(temporary, { force: true }); }
}

function receiptFor(plan: MissionPlan): Receipt {
  return { mission: plan.id, revision: plan.revision, author: plan.change.author, at: plan.change.at, summary: plan.change.summary, undo: `${plan.id}@${plan.revision}` };
}

function commit(dir: string, from: MissionPlan, next: Omit<MissionPlan, 'revision' | 'updatedAt' | 'change'>, change: MissionChange): { plan: MissionPlan; receipt: Receipt } {
  const plan: MissionPlan = { ...next, revision: from.revision + 1, updatedAt: change.at, change };
  if (!publishIfFirst(dir, plan)) throw new MissionConflict(from.revision, readMission(dir, from.id)?.revision ?? from.revision + 1);
  return { plan, receipt: receiptFor(plan) };
}

function itemText(text: string): string {
  const clean = String(text ?? '').trim();
  if (!clean || clean.length > TEXT_MAX) throw new Error(`An item needs 1 to ${TEXT_MAX} characters of text.`);
  return clean;
}

/** Opens the mission of a thread, creating it on first use. Reopening changes nothing, except that a legacy text not yet
 * imported is added as one note: free text proves no step done, so it never becomes an item. */
export function openMission(dir: string, ref: MissionRef, now: number): MissionPlan {
  const id = missionId(ref.profile, ref.channel, ref.threadTs);
  if (!ref.owner) throw new Error('A mission needs an owner.');
  const legacy = ref.legacyText?.trim();
  for (let tries = 0; tries < CLAIM_TRIES; tries++) {
    const existing = readMission(dir, id);
    if (existing) {
      if (existing.owner !== ref.owner) throw new Error(`Mission ${id} belongs to another owner.`);
      if (!legacy || existing.notes.some(note => note.text === legacy)) return existing;
      const { revision: _revision, updatedAt: _updatedAt, change: _change, ...rest } = existing;
      try {
        return commit(dir, existing, { ...rest, notes: [...existing.notes, { text: legacy, source: 'legacy', at: iso(now) }] }, { author: ref.owner, at: iso(now), summary: 'import legacy note' }).plan;
      } catch (error) { if (!(error instanceof MissionConflict)) throw error; continue; }
    }
    const at = iso(now);
    const items = (ref.items ?? []).map((text, index): MissionItem => ({ id: `i${index + 1}`, text: itemText(text), status: 'todo' }));
    const plan: MissionPlan = {
      id, profile: ref.profile, channel: ref.channel, threadTs: ref.threadTs, owner: ref.owner, revision: 1, createdAt: at, updatedAt: at, progressAt: at,
      nextItem: items.length + 1, items, notes: legacy ? [{ text: legacy, source: 'legacy', at }] : [], change: { author: ref.owner, at, summary: 'create' },
    };
    if (publishIfFirst(dir, plan)) return plan;
  }
  throw new Error(`Could not open mission ${id}.`);
}

function applyChanges(plan: MissionPlan, actor: string, changes: readonly PlanChange[], now: number) {
  if (!changes.length) throw new Error('An update needs at least one change.');
  const items = plan.items.map(item => ({ ...item }));
  let nextItem = plan.nextItem, progressAt = plan.progressAt;
  const summary: string[] = [];
  const owner = actor === plan.owner;
  for (const change of changes) {
    if ('add' in change) {
      if (!owner) throw new Error(`${actor} is not allowed to add items to ${plan.id}.`);
      items.push({ id: `i${nextItem++}`, text: itemText(change.add), status: 'todo' });
      progressAt = iso(now);
      summary.push(`add ${itemText(change.add)}`);
      continue;
    }
    if (!ITEM_STATUSES.includes(change.status)) throw new Error(`Unknown status ${String(change.status)}; use ${ITEM_STATUSES.join(', ')}.`);
    const item = items.find(candidate => candidate.id === change.item);
    if (!item) throw new Error(`Mission ${plan.id} has no item ${change.item}.`);
    if (change.status === 'doing' && item.status === 'doing' && item.claimedBy !== actor) throw new Error(`${item.id} is already taken by ${item.claimedBy}; release it to todo first.`);
    if (!owner && item.claimedBy !== actor) throw new Error(`${actor} is not allowed to change ${item.id}.`);
    if (item.status === 'done' || item.status === 'dropped') throw new Error(`${item.id} is closed (${item.status}); add a new item instead.`);
    const evidence = change.evidence?.trim(), reason = change.reason?.trim(), commitment = change.commitment?.trim();
    if (change.status === 'done' && !evidence) throw new Error(`${item.id}: done needs evidence.`);
    if (change.status === 'dropped' && !reason) throw new Error(`${item.id}: dropped needs a reason.`);
    if (commitment && change.status !== 'waiting_you') throw new Error(`${item.id}: a commitment belongs only to waiting_you.`);
    item.status = change.status;
    if (change.status === 'doing') { item.claimedBy = actor; item.claimedAt = iso(now); }
    if (change.status === 'todo') { delete item.claimedBy; delete item.claimedAt; }
    if (change.status === 'done') item.evidence = evidence;
    if (change.status === 'dropped') item.reason = reason;
    if (commitment) item.commitment = commitment;
    progressAt = iso(now);
    summary.push(`${item.id} ${change.status}`);
  }
  return { items, nextItem, progressAt, summary: summary.join('; ') };
}

/** Compare-and-set update: applies `changes` only on top of `expected`, else throws `MissionConflict`. A refused update writes nothing. */
export function updateMission(dir: string, id: string, expected: number, actor: string, changes: readonly PlanChange[], now: number): { plan: MissionPlan; receipt: Receipt } {
  const current = readMission(dir, id);
  if (!current) throw new Error(`No mission ${id}.`);
  if (current.revision !== expected) throw new MissionConflict(expected, current.revision);
  const { items, nextItem, progressAt, summary } = applyChanges(current, actor, changes, now);
  const { revision: _revision, updatedAt: _updatedAt, change: _change, ...rest } = current;
  return commit(dir, current, { ...rest, items, nextItem, progressAt }, { author: actor, at: iso(now), summary });
}

/** Gives the first todo item to `claimer`, or undefined when nothing is eligible. Items that are doing, waiting_you, done or
 * dropped are never handed out, so a restart cannot run a step again; independent items are not blocked by a waiting one. */
export function claimNext(dir: string, id: string, claimer: string, now: number): { plan: MissionPlan; item: MissionItem; receipt: Receipt } | undefined {
  if (!claimer.trim() || claimer.length > 200 || claimer.includes('\0')) throw new Error('A claim needs a claimer name of 1 to 200 characters.');
  for (let tries = 0; tries < CLAIM_TRIES; tries++) {
    const current = readMission(dir, id);
    if (!current) throw new Error(`No mission ${id}.`);
    const target = current.items.find(item => item.status === 'todo');
    if (!target) return undefined;
    const items = current.items.map(item => item === target ? { ...item, status: 'doing' as const, claimedBy: claimer, claimedAt: iso(now) } : item);
    const { revision: _revision, updatedAt: _updatedAt, change: _change, ...rest } = current;
    try {
      const done = commit(dir, current, { ...rest, items, progressAt: iso(now) }, { author: claimer, at: iso(now), summary: `${target.id} claimed` });
      return { ...done, item: items.find(item => item.id === target.id)! };
    } catch (error) { if (!(error instanceof MissionConflict)) throw error; }
  }
  return undefined;
}

/** Restores the version before the one named by the token `<mission>@<revision>`, as a new version. Refused unless that
 * version is still the newest, and unless the caller wrote it or owns the mission. */
export function undoMission(dir: string, token: string, actor: string, now: number): { plan: MissionPlan; receipt: Receipt } {
  const parsed = /^(m_[0-9a-f]{12})@(\d+)$/.exec(token);
  if (!parsed) throw new Error(`invalid undo token ${token}`);
  const id = parsed[1], revision = Number(parsed[2]);
  const current = readMission(dir, id);
  if (!current) throw new Error(`No mission ${id}.`);
  if (revision > current.revision) throw new Error(`No such version: ${token}.`);
  if (revision < current.revision) throw new Error(`Undo refused: a newer version exists (revision ${current.revision}).`);
  if (revision === 1) throw new Error('Undo refused: the creation cannot be undone.');
  if (current.change.undoOf !== undefined) throw new Error('Undo refused: an undo of an undo would restore claims nobody made again.');
  if (actor !== current.change.author && actor !== current.owner) throw new Error(`${actor} is not allowed to undo ${token}.`);
  const before = readRevision(dir, id, revision - 1);
  if (!before) throw new Error(`Undo refused: revision ${revision - 1} of ${id} is gone.`);
  if (current.items.some(item => (item.status === 'done' || item.status === 'dropped') && before.items.find(old => old.id === item.id)?.status !== item.status))
    throw new Error('Undo refused: that version closed an item, and a closed item stays closed.');
  return commit(dir, current, {
    ...before, nextItem: current.nextItem, progressAt: current.progressAt, notes: before.notes,
  }, { author: actor, at: iso(now), summary: `undo revision ${revision}`, undoOf: revision });
}

export type StopReason = 'stopped' | 'budget' | 'all_done' | 'empty' | 'waiting_you' | 'in_progress' | 'no_progress';
export interface StopContext { now: number; stopped?: boolean; budget?: { used: number; limit: number }; noProgressMs?: number }

/** Whether the next continuation must not start. Waiting on a person stops only when no independent todo item remains. */
export function shouldStop(plan: Pick<MissionPlan, 'items' | 'progressAt'>, context: StopContext): { stop: false } | { stop: true; reason: StopReason } {
  const stop = (reason: StopReason) => ({ stop: true as const, reason });
  if (context.stopped) return stop('stopped');
  if (context.budget && context.budget.used >= context.budget.limit) return stop('budget');
  const count = (status: ItemStatus) => plan.items.filter(item => item.status === status).length;
  if (!plan.items.length) return stop('empty');
  if (count('done') + count('dropped') === plan.items.length) return stop('all_done');
  const idle = context.now - Date.parse(plan.progressAt) >= (context.noProgressMs ?? NO_PROGRESS_MS);
  if (count('todo')) return idle ? stop('no_progress') : { stop: false };
  if (count('waiting_you')) return stop('waiting_you');
  return stop(idle ? 'no_progress' : 'in_progress');
}
