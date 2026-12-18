import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

// external: node:sqlite is optional; ship.mjs and the assistant service load this file as plain Node with no repo imports, build or install
const sqlite = (() => { try { return process.getBuiltinModule('node:sqlite'); } catch { return undefined; } })();

export type EffectState = 'reserved' | 'dispatching' | 'confirmed' | 'not_executed' | 'uncertain';
export type Intent = { action: string; target: string; intentId: string };
export type Viewer = { team: string; origin?: string };
export type Claim = { effectKey: string; targetKey: string; token: string };
export type EffectView = { action: string; state: EffectState; at: number; origin?: string };
export type Blocked = { status: 'in_flight' | 'confirmed' | 'uncertain'; at: number; origin?: string };
export type Reserved = { status: 'reserved'; claim: Claim; sameTarget: EffectView[] };
export type Unavailable = { status: 'unavailable' };
export type Invalid = { status: 'invalid' };
export type SettleResult = { status: 'ok'; state: EffectState } | { status: 'stale' } | { status: 'invalid_transition'; state: EffectState } | Invalid | Unavailable;
export type ObserveResult = { status: 'ok'; state: EffectState } | { status: 'unknown' } | { status: 'in_flight' } | { status: 'invalid_transition'; state: EffectState } | Invalid | Unavailable;
export type LookupResult = { status: 'ok'; effect?: EffectView; sameTarget: EffectView[] } | Invalid | Unavailable;

export interface TeamActions {
  /** Claims an effect. Only `reserved` lets the caller dispatch; every other status means do not. */
  reserve(intent: Intent, viewer: Viewer): Reserved | Blocked | Invalid | Unavailable;
  /** Moves a claim forward: reserved → dispatching (before the sink), then confirmed, not_executed (proven refusal before the effect) or uncertain. */
  settle(claim: Claim, state: Exclude<EffectState, 'reserved'>): SettleResult;
  /** Reconciles an uncertain effect from an independent read; `source` is a short label, never content. */
  observe(intent: Intent, state: 'confirmed' | 'not_executed', source: string): ObserveResult;
  /** Reads the effect and the recent effects on the same target. The origin shows only to a viewer of the same team. */
  lookup(intent: Intent, viewer: Viewer): LookupResult;
  close(): void;
}

export type Options = { dir?: string; now?: () => number };

const WINDOW_MS = 30 * 86_400_000;
/** A claim with no transition for this long turns uncertain, so a recycled pid cannot hold it forever. */
export const LEASE_MS = 6 * 3_600_000;
const NEIGHBORS = 5;
const LABEL = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i;
const ACTION = /^[a-z][a-z0-9_.-]{0,47}$/;
const BLOCKED: Record<string, Blocked['status']> = { reserved: 'in_flight', dispatching: 'in_flight', confirmed: 'confirmed', uncertain: 'uncertain' };
const NEXT: Record<string, readonly string[]> = { reserved: ['dispatching', 'not_executed', 'uncertain'], dispatching: ['confirmed', 'not_executed', 'uncertain'] };

export const teamActionsDir = () => process.env.OPTCHAT_TEAM_DIR ?? join(process.env.OPTCHAT_HOME ?? join(homedir(), '.optchat'), 'team');

type Row = { effect_key: string; target_key: string; action: string; state: EffectState; team: string; origin: string; owner_pid: number; owner_start: string; token: string; updated_at: number };

function quietly(work: () => unknown) {
  try { work(); } catch { return; }
}

function startOf(pid: number): string {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ')[19] ?? ''; } catch { return ''; }
}

function alive(pid: number, start: string): boolean {
  try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false; }
  const now = startOf(pid);
  return !(start && now && start !== now);
}

function valid(intent: Intent, viewer: Viewer): boolean {
  const text = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 2048;
  return ACTION.test(intent?.action ?? '') && text(intent.target) && text(intent.intentId)
    && LABEL.test(viewer?.team ?? '') && (viewer.origin === undefined || LABEL.test(viewer.origin));
}

class Store implements TeamActions {
  private readonly db: DatabaseSync | undefined;
  private readonly now: () => number;
  private readonly key: Buffer | undefined;

  constructor(options: Options) {
    this.now = options.now ?? Date.now;
    const dir = resolve(options.dir ?? teamActionsDir());
    try {
      if (!sqlite || dir.split(sep).some((part) => part === 'profiles' || part === 'worktrees' || part === '.worktrees')) return;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, 'team-actions.db');
      writeFileSync(file, '', { flag: 'a', mode: 0o600 });
      const db = new sqlite.DatabaseSync(file, { timeout: 5000 });
      try {
        this.immediate(db, () => {
          db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS effects (effect_key TEXT PRIMARY KEY, target_key TEXT NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL,
              team TEXT NOT NULL, origin TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_start TEXT NOT NULL, token TEXT NOT NULL,
              attempts INTEGER NOT NULL, evidence TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS effects_target ON effects (target_key, updated_at)`);
          db.prepare('INSERT OR IGNORE INTO meta VALUES (?, ?)').run('hmac', randomBytes(32).toString('hex'));
        });
        this.key = Buffer.from((db.prepare('SELECT value FROM meta WHERE key = ?').get('hmac') as { value: string }).value, 'hex');
        this.db = db;
      } catch (error) { db.close(); throw error; }
    } catch { this.db = undefined; }
  }

  reserve(intent: Intent, viewer: Viewer): Reserved | Blocked | Invalid | Unavailable {
    if (!valid(intent, viewer)) return { status: 'invalid' };
    return this.run((db, key) => {
      const { effectKey, targetKey } = this.keys(key, intent);
      this.sweep(db);
      const now = this.now();
      const row = this.row(db, effectKey);
      if (row && row.state !== 'not_executed') return this.blocked(row, viewer);
      const sameTarget = this.neighbors(db, targetKey, effectKey, viewer);
      const token = randomBytes(16).toString('hex');
      const pid = process.pid, start = startOf(pid);
      if (row) {
        db.prepare("UPDATE effects SET state = 'reserved', team = ?, origin = ?, owner_pid = ?, owner_start = ?, token = ?, attempts = attempts + 1, evidence = NULL, updated_at = ? WHERE effect_key = ?")
          .run(viewer.team, viewer.origin ?? '', pid, start, token, now, effectKey);
      } else {
        db.prepare("INSERT INTO effects VALUES (?, ?, ?, 'reserved', ?, ?, ?, ?, ?, 1, NULL, ?, ?)")
          .run(effectKey, targetKey, intent.action, viewer.team, viewer.origin ?? '', pid, start, token, now, now);
      }
      return { status: 'reserved', claim: { effectKey, targetKey, token }, sameTarget } as Reserved;
    });
  }

  settle(claim: Claim, state: Exclude<EffectState, 'reserved'>): SettleResult {
    if (!claim || typeof claim.token !== 'string' || typeof claim.effectKey !== 'string') return { status: 'invalid' };
    return this.run((db) => {
      this.sweep(db);
      const row = this.row(db, claim.effectKey);
      if (!row || row.token !== claim.token || row.target_key !== claim.targetKey) return { status: 'stale' } as const;
      if (!NEXT[row.state]?.includes(state)) return { status: 'invalid_transition', state: row.state } as const;
      db.prepare('UPDATE effects SET state = ?, updated_at = ? WHERE effect_key = ?').run(state, this.now(), claim.effectKey);
      return { status: 'ok', state } as const;
    });
  }

  observe(intent: Intent, state: 'confirmed' | 'not_executed', source: string): ObserveResult {
    if (!valid(intent, { team: 'x' }) || !LABEL.test(source ?? '') || (state !== 'confirmed' && state !== 'not_executed')) return { status: 'invalid' };
    return this.run((db, key) => {
      this.sweep(db);
      const row = this.row(db, this.keys(key, intent).effectKey);
      if (!row) return { status: 'unknown' } as const;
      if (row.state === 'reserved' || row.state === 'dispatching') return { status: 'in_flight' } as const;
      if (row.state !== 'uncertain') return { status: 'invalid_transition', state: row.state } as const;
      db.prepare('UPDATE effects SET state = ?, evidence = ?, updated_at = ? WHERE effect_key = ?').run(state, source, this.now(), row.effect_key);
      return { status: 'ok', state } as const;
    });
  }

  lookup(intent: Intent, viewer: Viewer): LookupResult {
    if (!valid(intent, viewer)) return { status: 'invalid' };
    return this.run((db, key) => {
      const { effectKey, targetKey } = this.keys(key, intent);
      this.sweep(db);
      const row = this.row(db, effectKey);
      return { status: 'ok', effect: row ? this.view(row, viewer) : undefined, sameTarget: this.neighbors(db, targetKey, effectKey, viewer) } as const;
    });
  }

  close() { quietly(() => this.db?.close()); }

  private run<T>(work: (db: DatabaseSync, key: Buffer) => T): T | Unavailable {
    const { db, key } = this;
    if (!db || !key) return { status: 'unavailable' };
    try { return this.immediate(db, () => work(db, key)); } catch { return { status: 'unavailable' }; }
  }

  private immediate<T>(db: DatabaseSync, fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); db.exec('COMMIT'); return value; }
    catch (error) { quietly(() => db.exec('ROLLBACK')); throw error; }
  }

  private keys(key: Buffer, intent: Intent) {
    const mac = (parts: string[]) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
    return { effectKey: mac(['effect', intent.action, intent.target, intent.intentId]), targetKey: mac(['target', intent.target]) };
  }

  private row(db: DatabaseSync, effectKey: string) {
    return db.prepare('SELECT * FROM effects WHERE effect_key = ?').get(effectKey) as Row | undefined;
  }

  private sweep(db: DatabaseSync) {
    const open = db.prepare("SELECT effect_key, owner_pid, owner_start, updated_at FROM effects WHERE state IN ('reserved', 'dispatching')").all() as Pick<Row, 'effect_key' | 'owner_pid' | 'owner_start' | 'updated_at'>[];
    for (const row of open) {
      if (this.now() - row.updated_at > LEASE_MS || !alive(row.owner_pid, row.owner_start)) db.prepare("UPDATE effects SET state = 'uncertain', updated_at = ? WHERE effect_key = ?").run(this.now(), row.effect_key);
    }
  }

  private view(row: Row, viewer: Viewer): EffectView {
    const view: EffectView = { action: row.action, state: row.state, at: row.updated_at };
    if (row.team === viewer.team && row.origin) view.origin = row.origin;
    return view;
  }

  private blocked(row: Row, viewer: Viewer): Blocked {
    const blocked: Blocked = { status: BLOCKED[row.state], at: row.updated_at };
    if (row.team === viewer.team && row.origin) blocked.origin = row.origin;
    return blocked;
  }

  private neighbors(db: DatabaseSync, targetKey: string, effectKey: string, viewer: Viewer): EffectView[] {
    const rows = db.prepare("SELECT * FROM effects WHERE target_key = ? AND effect_key != ? AND state != 'not_executed' AND updated_at >= ? ORDER BY updated_at DESC LIMIT ?")
      .all(targetKey, effectKey, this.now() - WINDOW_MS, NEIGHBORS) as Row[];
    return rows.map((row) => this.view(row, viewer));
  }
}

/** Opens the team's effect record. Never throws: when the store cannot open, every call answers `unavailable` and the caller must not dispatch. One host only: liveness is a pid on this machine (plus its /proc start time on Linux), so a recycled pid keeps a claim in_flight until its LEASE_MS lease ends and a pid from another namespace reads as dead (uncertain); both err toward no dispatch. A state directory under a `profiles` or `worktrees` path segment is refused. */
export function openTeamActions(options: Options = {}): TeamActions {
  return new Store(options);
}
