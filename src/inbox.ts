import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { record } from './cache.ts';
import { atomicWriteAsync } from './store.ts';
import type { Memory } from './memory.ts';

interface Arrival { id: string; text: string; date: string }
/** Durable arrivals bridge the period before a new turn's old-history snapshot is ready. */
export class Inbox {
  private readonly file: string;
  private readonly warn: (s: string) => void;
  private items: Arrival[];
  private readonly claimed = new Set<string>();
  /** Typed while a run was going: Pi holds these until a turn boundary, and Esc or dequeue hands them back to the editor without telling extensions. */
  private readonly queued = new Set<string>();
  private readonly pendingAck = new Map<string, Arrival>();
  private readonly gates = new Set<Promise<void>>();
  private writing?: Promise<void>;
  private dirty = false;
  constructor(directory: string, warn: (s: string) => void = console.error) {
    this.file = join(directory, 'pending-inputs.json');
    this.warn = warn;
    const saved: unknown = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : [];
    if (!Array.isArray(saved) || !saved.every(v => record(v) && typeof v.id === 'string' && typeof v.text === 'string' && typeof v.date === 'string'))
      throw new Error('Invalid pending input journal.');
    this.items = saved;
  }
  private snapshot() {
    return JSON.stringify([...this.pendingAck.values(), ...this.items]);
  }
  private save() {
    this.dirty = true;
    if (this.writing) return;
    const drain = async () => {
      while (this.dirty) {
        this.dirty = false;
        const payload = this.snapshot();
        try { await atomicWriteAsync(this.file, payload); }
        catch (error) { this.warn(`Could not save pending inputs: ${error instanceof Error ? error.message : String(error)}`); }
      }
    };
    const run = drain().finally(() => { if (this.writing === run) this.writing = undefined; });
    this.writing = run;
  }
  record(text: string, queued = false) {
    const item = { id: randomUUID(), text, date: new Date().toISOString() };
    this.items.push(item); this.save();
    if (queued) this.queued.add(item.id);
    return item.id;
  }
  /** Call once a run settles: Pi has delivered everything it still held, so a queued input nobody claimed went back to the editor. */
  dropReturned() {
    const returned = new Set([...this.queued].filter(id => !this.claimed.has(id)));
    this.queued.clear();
    if (!returned.size) return;
    this.items = this.items.filter(i => !returned.has(i.id)); this.save();
  }
  claim(text: string) { return this.claimWhere(i => i.text === text); }
  /** Pi expands `/skill:name args` after the input is journaled; match the expansion back to that input. */
  claimSkill(name: string, args = '') {
    const command = `/skill:${name}`;
    return this.claimWhere(i => i.text.startsWith(command) && /^(\s|$)/.test(i.text.slice(command.length)) && i.text.slice(command.length).trim() === args);
  }
  private claimWhere(match: (item: Arrival) => boolean) {
    const item = this.items.find(i => !this.claimed.has(i.id) && match(i));
    if (!item) return undefined;
    this.claimed.add(item.id); return item.id;
  }
  acknowledge(id: string, after?: Promise<unknown>) {
    const item = this.items.find(i => i.id === id);
    this.items = this.items.filter(i => i.id !== id); this.claimed.delete(id);
    if (after && item) {
      this.pendingAck.set(id, item);
      const gate = after.then(
        () => { this.pendingAck.delete(id); this.save(); },
        () => {},
      ).finally(() => { this.gates.delete(gate); });
      this.gates.add(gate);
      return;
    }
    this.save();
  }
  recover(memory: Memory) {
    if (!this.items.length) { this.claimed.clear(); this.queued.clear(); return 0; }
    let count = 0;
    const receipts = new Set<string>();
    for (const e of memory.root) if (e.receipt) receipts.add(e.receipt);
    const replayed: Arrival[] = [];
    for (const item of this.items) {
      if (!receipts.has(item.id)) { memory.append('user', item.text, item.date, item.id); replayed.push(item); count++; }
    }
    const hadAlreadyLogged = replayed.length < this.items.length;
    this.items = []; this.claimed.clear(); this.queued.clear();
    const persisted = count > 0 ? memory.appended() : undefined;
    if (persisted) {
      for (const item of replayed) this.pendingAck.set(item.id, item);
      const gate = persisted.then(
        () => { for (const item of replayed) this.pendingAck.delete(item.id); this.save(); },
        () => {},
      ).finally(() => { this.gates.delete(gate); });
      this.gates.add(gate);
      if (hadAlreadyLogged) this.save();
    } else {
      this.save();
    }
    return count;
  }
  /** Waits for all gated acknowledgments and queued `pending-inputs.json` writes to finish on disk. */
  async flush(): Promise<void> {
    while (this.gates.size || this.writing) {
      if (this.gates.size) await Promise.all([...this.gates]);
      if (this.writing) await this.writing;
    }
  }
}
