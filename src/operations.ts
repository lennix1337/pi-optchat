import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { appendJson, appendJsonAsync, atomicWrite, atomicWriteAsync } from './store.ts';
import { isReadOnlyDiagnostic } from './operation-diagnostics.ts';
import { classifyEffects, IRREVERSIBLE, noRepo } from './effect-classifier.ts';
import { withPipeStatus } from './pipe-status-guard.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

interface Operation {
  id: string;
  tool: string;
  fingerprint: string;
  status: 'started' | 'response_recorded' | 'reconciled';
  outcome: 'not_verified';
  error?: boolean;
  evidence?: string;
  recoveryIncidentId?: string;
  startedAt?: number;
  responseAt?: number;
  // external: Pi dispatch precedes argument validation and tool_call.
  dispatchObserved?: boolean;
}
const listed = (ops: readonly Readonly<Operation>[]) => ops.map(o => `${o.id} (${o.tool})`).join(', ');
const READ_ONLY = new Set(['read', 'grep', 'find', 'ls', 'zoom', 'date', 'search', 'operation_state', 'operational_state', 'catchup_report']);
const LIMIT = 1000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const WAL_MAX_BYTES = 512 * 1024;
const UNSETTLED_FOR_MS = 24 * 3_600_000;
const unsettled = (o: Readonly<Operation>) => o.status === 'started' || o.status === 'response_recorded' && !!o.error;
const fingerprintOf = (call: unknown) => createHash('sha256').update(JSON.stringify(call) ?? 'null').digest('hex');
const SHELLS = new Set(['bash', 'powershell', 'shell_start', 'vault_run']);
const ONCE = new Set<string>([...IRREVERSIBLE, 'paid']);
const TIME_LIMIT = /\btimeout\s+(?:-\S+\s+)*(?:\d+(?:\.\d+)?[smhd]?\s+)+/g;
function onceOnlyCommand(tool: string, args: unknown): string | undefined {
  const command = SHELLS.has(tool) ? (args as { command?: unknown } | null)?.command : undefined;
  if (typeof command !== 'string' || !classifyEffects({ tool: 'bash', input: { command }, cwd: '' }, noRepo).some(({ action }) => ONCE.has(action))) return;
  return withPipeStatus(command).replace(TIME_LIMIT, '').trim();
}
const bounded = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
function valid(value: unknown): value is Operation {
  if (!value || typeof value !== 'object') return false;
  const o = value as Record<string, unknown>;
  return Object.keys(o).every(k => ['id', 'tool', 'fingerprint', 'status', 'outcome', 'error', 'evidence', 'recoveryIncidentId', 'startedAt', 'responseAt', 'dispatchObserved'].includes(k))
    && bounded(o.id, 1024) && bounded(o.tool, 256) && typeof o.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(o.fingerprint)
    && ['started', 'response_recorded', 'reconciled'].includes(String(o.status)) && o.outcome === 'not_verified'
    && (o.recoveryIncidentId === undefined || typeof o.recoveryIncidentId === 'string' && /^[a-f0-9-]{36}$/i.test(o.recoveryIncidentId))
    && (o.startedAt === undefined || typeof o.startedAt === 'number' && Number.isFinite(o.startedAt) && o.startedAt >= 0)
    && (o.responseAt === undefined || typeof o.responseAt === 'number' && Number.isFinite(o.responseAt) && o.responseAt >= 0)
    && (o.dispatchObserved === undefined || typeof o.dispatchObserved === 'boolean')
    && (o.error === undefined || typeof o.error === 'boolean')
    && (o.evidence === undefined || bounded(o.evidence, 1000)) && (o.status !== 'reconciled' || bounded(o.evidence, 1000));
}
type StartDelta = Operation & { op: 'start'; status: 'started' };
interface FinishDelta { op: 'finish'; id: string; error: boolean; responseAt: number; dispatchObserved?: boolean }
interface ResolveDelta { op: 'resolve'; id: string; evidence: string }
type OperationDelta = StartDelta | FinishDelta | ResolveDelta;
function parseDelta(value: unknown): OperationDelta | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  if (o.op === 'start') {
    if (!Object.keys(o).every(k => ['op', 'id', 'tool', 'fingerprint', 'status', 'outcome', 'recoveryIncidentId', 'startedAt', 'dispatchObserved'].includes(k))) return undefined;
    const { op: _op, ...rest } = o;
    return valid(rest) && rest.status === 'started' ? o as unknown as StartDelta : undefined;
  }
  if (o.op === 'finish') {
    if (!Object.keys(o).every(k => ['op', 'id', 'error', 'responseAt', 'dispatchObserved'].includes(k))) return undefined;
    if (!bounded(o.id, 1024) || typeof o.error !== 'boolean'
      || typeof o.responseAt !== 'number' || !Number.isFinite(o.responseAt) || o.responseAt < 0
      || (o.dispatchObserved !== undefined && typeof o.dispatchObserved !== 'boolean')) return undefined;
    return o as unknown as FinishDelta;
  }
  if (o.op === 'resolve') {
    if (!Object.keys(o).every(k => ['op', 'id', 'evidence'].includes(k))) return undefined;
    if (!bounded(o.id, 1024) || !bounded(o.evidence, 1000)) return undefined;
    return o as unknown as ResolveDelta;
  }
  return undefined;
}
class OperationBlockedError extends Error {}
/** Optional hooks for observing command classification and call fingerprinting in tests. */
export interface OperationJournalHooks {
  onceOnlyCommand?: (tool: string, args: unknown) => string | undefined;
  fingerprintOf?: (call: unknown) => string;
}
/** Durable intent is not proof of execution. A missing response requires independent reconciliation, never blind replay.
 * Arguments/results are deliberately not persisted here; original transcripts remain their source of truth. */
export class OperationJournal {
  private readonly directory: string;
  private readonly file: string;
  private readonly walFile: string;
  private readonly byId = new Map<string, Operation>();
  private readonly unsettledById = new Map<string, Operation>();
  private readonly inFlight = new Set<string>();
  private readonly pendingStartIds = new Set<string>();
  private readonly classifyOnce: (tool: string, args: unknown) => string | undefined;
  private readonly hashCall: (call: unknown) => string;
  private walRecords = 0;
  private walBytes = 0;
  private mutationSeq = 0;
  private asyncActive = 0;
  private queue: Promise<void> = Promise.resolve();
  constructor(directory: string, hooks?: OperationJournalHooks) {
    this.directory = directory;
    this.file = join(directory, 'operations.json');
    this.walFile = join(directory, 'operations.jsonl');
    this.classifyOnce = hooks?.onceOnlyCommand ?? onceOnlyCommand;
    this.hashCall = hooks?.fingerprintOf ?? fingerprintOf;
    if (existsSync(this.file) && statSync(this.file).size > MAX_FILE_BYTES) throw new Error('Invalid operation journal; file exceeds safety limit');
    let saved: unknown = { version: 1, operations: [] };
    try { if (existsSync(this.file)) saved = JSON.parse(readFileSync(this.file, 'utf8')); }
    catch { throw new Error('Invalid operation journal; unreadable JSON requires inspection before recovery'); }
    const s = saved as { version?: unknown; operations?: unknown } | null;
    if (!s || Object.keys(s).some(k => k !== 'version' && k !== 'operations') || s.version !== 1 || !Array.isArray(s.operations) || s.operations.length > LIMIT || !s.operations.every(valid)
      || new Set(s.operations.map(o => o.id)).size !== s.operations.length) throw new Error('Invalid operation journal; refusing unsafe recovery');
    for (const op of s.operations) {
      this.byId.set(op.id, op);
      if (unsettled(op)) this.unsettledById.set(op.id, op);
    }
    this.replayWal();
  }
  private replayWal() {
    if (!existsSync(this.walFile)) return;
    const size = statSync(this.walFile).size;
    if (size > MAX_FILE_BYTES) throw new Error('Invalid operation journal; WAL exceeds safety limit');
    const raw = readFileSync(this.walFile, 'utf8');
    const lastNewline = raw.lastIndexOf('\n');
    const committed = lastNewline < 0 ? '' : raw.slice(0, lastNewline);
    if (committed.length > 0) {
      for (const line of committed.split('\n')) {
        let parsed: unknown;
        try { parsed = JSON.parse(line); }
        catch { throw new Error('Invalid operation journal; unreadable WAL JSON requires inspection before recovery'); }
        const delta = parseDelta(parsed);
        if (!delta) throw new Error('Invalid operation journal; refusing unsafe WAL recovery');
        this.applyDelta(delta);
        this.walRecords++;
      }
    }
    this.walBytes = size;
  }
  private applyDelta(delta: OperationDelta) {
    if (delta.op === 'start') {
      const { op: _op, ...operation } = delta;
      const existing = this.byId.get(operation.id);
      if (existing) {
        if (existing.tool !== operation.tool || existing.fingerprint !== operation.fingerprint) {
          throw new Error('Invalid operation journal; conflicting WAL record');
        }
        return;
      }
      this.byId.set(operation.id, operation);
      this.unsettledById.set(operation.id, operation);
      return;
    }
    if (delta.op === 'finish') {
      const existing = this.byId.get(delta.id);
      if (!existing || existing.status !== 'started') return;
      const updated: Operation = {
        ...existing,
        status: 'response_recorded',
        error: delta.error,
        responseAt: delta.responseAt,
        dispatchObserved: Boolean(existing.dispatchObserved || delta.dispatchObserved),
      };
      this.byId.set(delta.id, updated);
      if (unsettled(updated)) this.unsettledById.set(delta.id, updated);
      else this.unsettledById.delete(delta.id);
      return;
    }
    const existing = this.byId.get(delta.id);
    if (!existing || existing.status === 'reconciled') return;
    const updated: Operation = { ...existing, status: 'reconciled', evidence: delta.evidence };
    this.byId.set(delta.id, updated);
    this.unsettledById.delete(delta.id);
  }
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      this.asyncActive++;
      try { return await task(); }
      finally { this.asyncActive--; }
    });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }
  private identify(tool: string, args: unknown) {
    const once = this.classifyOnce(tool, args);
    return { once, fingerprint: this.hashCall(once ?? args) };
  }
  private blockReasonFor(tool: string, once: string | undefined, fingerprint: string) {
    const now = Date.now();
    const same: Operation[] = [];
    for (const o of this.unsettledById.values()) {
      if (now - (o.startedAt ?? 0) >= UNSETTLED_FOR_MS) continue;
      if (!this.inFlight.has(o.id) && (once !== undefined || o.tool === tool) && o.fingerprint === fingerprint) same.push(o);
    }
    if (same.length) return `Not executed: the outcome of this same ${once === undefined ? 'call' : 'command'} is uncertain: it was interrupted or timed out before (${listed(same)}) and may have taken effect. Check the real state with a read; if it did not happen, call operation_state with that id and the evidence, then repeat it. Any other call runs normally.`;
  }
  private shouldCompact() {
    return this.walRecords > LIMIT || this.walBytes > WAL_MAX_BYTES;
  }
  private prunedOperations(): Operation[] {
    if (this.byId.size <= LIMIT) return [...this.byId.values()];
    const all = [...this.byId.values()];
    let unsettledCount = 0;
    for (const op of all) if (unsettled(op)) unsettledCount++;
    if (unsettledCount >= LIMIT) return all.filter(unsettled).slice(-LIMIT);
    let settledToDrop = all.length - LIMIT;
    const kept: Operation[] = [];
    for (const op of all) {
      if (!unsettled(op) && settledToDrop > 0) {
        settledToDrop--;
        continue;
      }
      kept.push(op);
    }
    return kept;
  }
  private resetFromCompacted(kept: Operation[]) {
    this.byId.clear();
    this.unsettledById.clear();
    for (const op of kept) {
      this.byId.set(op.id, op);
      if (unsettled(op)) this.unsettledById.set(op.id, op);
    }
    this.walRecords = 0;
    this.walBytes = 0;
  }
  private appendSync(delta: OperationDelta) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.walBytes = Math.max(this.walBytes, appendJson(this.walFile, delta));
    this.walRecords++;
  }
  private async appendAsync(delta: OperationDelta) {
    this.walBytes = Math.max(this.walBytes, await appendJsonAsync(this.walFile, delta));
    this.walRecords++;
  }
  private truncateWalSync() {
    try { truncateSync(this.walFile, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  private maybeCompactSync() {
    if (this.asyncActive > 0 || !this.shouldCompact()) return;
    const kept = this.prunedOperations();
    atomicWrite(this.file, JSON.stringify({ version: 1, operations: kept }));
    this.truncateWalSync();
    this.resetFromCompacted(kept);
  }
  private async maybeCompactAsync() {
    for (let attempt = 0; attempt < 4 && this.shouldCompact(); attempt++) {
      const seqBefore = this.mutationSeq;
      const kept = this.prunedOperations();
      await atomicWriteAsync(this.file, JSON.stringify({ version: 1, operations: kept }));
      if (this.mutationSeq !== seqBefore) continue;
      this.truncateWalSync();
      this.resetFromCompacted(kept);
      return;
    }
  }
  snapshot(): readonly Readonly<Operation>[] {
    const out: Operation[] = [];
    for (const o of this.byId.values()) out.push({ ...o });
    return out;
  }
  pending() {
    const now = Date.now();
    const out: Readonly<Operation>[] = [];
    for (const o of this.unsettledById.values()) {
      if (now - (o.startedAt ?? 0) < UNSETTLED_FOR_MS) out.push({ ...o });
    }
    return out;
  }
  /** Only the same call is refused: other work goes on while one outcome is unknown. A deploy, payment, message or other
   * effect that cannot be taken back is the same call in any shell and with any time limit. */
  blockReason(tool: string, args: unknown) {
    const { once, fingerprint } = this.identify(tool, args);
    return this.blockReasonFor(tool, once, fingerprint);
  }
  private prepareStart(session: string, call: string, tool: string, once: string | undefined, fingerprint: string, recoveryIncidentId?: string, dispatchObserved = false): Operation {
    const blocked = this.blockReasonFor(tool, once, fingerprint);
    if (blocked) throw new OperationBlockedError(blocked);
    const id = `${session}:${call}`;
    if (!bounded(id, 1024) || !bounded(tool, 256)) throw new Error('Invalid operation identity');
    if (this.byId.has(id) || this.pendingStartIds.has(id)) throw new Error('Duplicate operation intent; refusing replay');
    if (recoveryIncidentId !== undefined && !/^[a-f0-9-]{36}$/i.test(recoveryIncidentId)) throw new Error('Invalid recovery incident ID');
    return { id, tool, fingerprint, status: 'started', outcome: 'not_verified', startedAt: Date.now(), dispatchObserved, ...(recoveryIncidentId ? { recoveryIncidentId } : {}) };
  }
  start(session: string, call: string, tool: string, args: unknown, trustedReadOnly = false, recoveryIncidentId?: string, dispatchObserved = false) {
    if (trustedReadOnly || READ_ONLY.has(tool) || isReadOnlyDiagnostic(tool, args)) return;
    const { once, fingerprint } = this.identify(tool, args);
    const op = this.prepareStart(session, call, tool, once, fingerprint, recoveryIncidentId, dispatchObserved);
    this.appendSync({ op: 'start', ...op, status: 'started' });
    this.byId.set(op.id, op);
    this.unsettledById.set(op.id, op);
    this.inFlight.add(op.id);
    this.mutationSeq++;
    this.maybeCompactSync();
  }
  /** Persists tool intent asynchronously on the serialized journal queue before execution proceeds. */
  async startAsync(session: string, call: string, tool: string, args: unknown, trustedReadOnly = false, recoveryIncidentId?: string, dispatchObserved = false): Promise<void> {
    if (trustedReadOnly || READ_ONLY.has(tool) || isReadOnlyDiagnostic(tool, args)) return;
    const { once, fingerprint } = this.identify(tool, args);
    await this.enqueue(async () => {
      const op = this.prepareStart(session, call, tool, once, fingerprint, recoveryIncidentId, dispatchObserved);
      this.pendingStartIds.add(op.id);
      try {
        await this.appendAsync({ op: 'start', ...op, status: 'started' });
        this.byId.set(op.id, op);
        this.unsettledById.set(op.id, op);
        this.inFlight.add(op.id);
        this.mutationSeq++;
      } finally {
        this.pendingStartIds.delete(op.id);
      }
      await this.maybeCompactAsync();
    });
  }
  /** `error` marks a response that did not establish the outcome; such operations stay pending. */
  finish(session: string, call: string, error: boolean, dispatchObserved = false) {
    const id = `${session}:${call}`;
    const existing = this.byId.get(id);
    if (!existing || existing.status !== 'started') return;
    const responseAt = Date.now();
    const mergedDispatch = Boolean(existing.dispatchObserved || dispatchObserved);
    try {
      this.appendSync({ op: 'finish', id, error, responseAt, dispatchObserved: mergedDispatch });
      const updated: Operation = { ...existing, status: 'response_recorded', error, responseAt, dispatchObserved: mergedDispatch };
      this.byId.set(id, updated);
      if (unsettled(updated)) this.unsettledById.set(id, updated);
      else this.unsettledById.delete(id);
      this.mutationSeq++;
      this.maybeCompactSync();
    } finally { this.inFlight.delete(id); }
  }
  /** Persists tool response metadata asynchronously on the serialized journal queue. */
  async finishAsync(session: string, call: string, error: boolean, dispatchObserved = false): Promise<void> {
    const id = `${session}:${call}`;
    await this.enqueue(async () => {
      const existing = this.byId.get(id);
      if (!existing || existing.status !== 'started') return;
      const responseAt = Date.now();
      const mergedDispatch = Boolean(existing.dispatchObserved || dispatchObserved);
      try {
        await this.appendAsync({ op: 'finish', id, error, responseAt, dispatchObserved: mergedDispatch });
        const current = this.byId.get(id);
        if (current && current.status === 'started') {
          const updated: Operation = { ...current, status: 'response_recorded', error, responseAt, dispatchObserved: Boolean(current.dispatchObserved || mergedDispatch) };
          this.byId.set(id, updated);
          if (unsettled(updated)) this.unsettledById.set(id, updated);
          else this.unsettledById.delete(id);
          this.mutationSeq++;
        }
        await this.maybeCompactAsync();
      } finally { this.inFlight.delete(id); }
    });
  }
  /** Ids are long (`session:entry:toolCallId`) and get truncated or shortened when copied, so a prefix or
   * suffix of at least 8 characters names an operation when no other one in the journal, settled or not,
   * shares it, as a short Git hash does. A bare session id therefore stays ambiguous. */
  private match(id: string) {
    const exact = this.byId.get(id);
    if (exact || id.length < 8) return exact ? [exact] : [];
    const matches: Operation[] = [];
    for (const o of this.byId.values()) if (o.id.startsWith(id) || o.id.endsWith(id)) matches.push(o);
    return matches;
  }
  private prepareResolve(id: string, evidence: string): { result: { id: string; status: 'reconciled' | 'already_reconciled' | 'not_uncertain' } } | { target: string; existing: Operation; trimmed: string } {
    const found = this.match(id);
    if (found.length > 1) throw new Error(`Ambiguous operation id ${id}: matches ${found.length} operations (${found.slice(0, 5).map(o => o.id).join(', ')}${found.length > 5 ? ', …' : ''}); pass the full id`);
    if (!found.length) {
      const pending = this.pending();
      throw new Error(`Unknown uncertain operation ${id}; ${pending.length ? `pending: ${listed(pending)}` : 'nothing is pending'}`);
    }
    const existing = found[0];
    const target = existing.id;
    if (existing.status === 'reconciled') return { result: { id: target, status: 'already_reconciled' } };
    if (!unsettled(existing) || Date.now() - (existing.startedAt ?? 0) >= UNSETTLED_FOR_MS) return { result: { id: target, status: 'not_uncertain' } };
    if (this.inFlight.has(target)) throw new Error('Operation is still executing; wait for its response before reconciliation');
    const trimmed = evidence.trim();
    if (!bounded(trimmed, 1000)) throw new Error('Independent observation evidence reference is required');
    return { target, existing, trimmed };
  }
  resolve(id: string, evidence: string): { id: string; status: 'reconciled' | 'already_reconciled' | 'not_uncertain' } {
    const prepared = this.prepareResolve(id, evidence);
    if ('result' in prepared) return prepared.result;
    const { target, existing, trimmed } = prepared;
    this.appendSync({ op: 'resolve', id: target, evidence: trimmed });
    const updated: Operation = { ...existing, status: 'reconciled', evidence: trimmed };
    this.byId.set(target, updated);
    this.unsettledById.delete(target);
    this.mutationSeq++;
    this.maybeCompactSync();
    return { id: target, status: 'reconciled' };
  }
  /** Records independent reconciliation evidence asynchronously on the serialized journal queue. */
  async resolveAsync(id: string, evidence: string): Promise<{ id: string; status: 'reconciled' | 'already_reconciled' | 'not_uncertain' }> {
    return this.enqueue(async () => {
      const prepared = this.prepareResolve(id, evidence);
      if ('result' in prepared) return prepared.result;
      const { target, existing, trimmed } = prepared;
      await this.appendAsync({ op: 'resolve', id: target, evidence: trimmed });
      const current = this.byId.get(target);
      if (current && current.status !== 'reconciled') {
        const updated: Operation = { ...current, status: 'reconciled', evidence: trimmed };
        this.byId.set(target, updated);
        this.unsettledById.delete(target);
        this.mutationSeq++;
      }
      await this.maybeCompactAsync();
      return { id: target, status: 'reconciled' };
    });
  }
  settled(session: string) {
    for (const id of this.inFlight) if (id.startsWith(`${session}:`)) this.inFlight.delete(id);
  }
  context() {
    const now = Date.now();
    let count = 0;
    for (const o of this.unsettledById.values()) {
      if (!this.inFlight.has(o.id) && now - (o.startedAt ?? 0) < UNSETTLED_FOR_MS) count++;
    }
    return count ? `\nOperational recovery (not an authorization): ${count} tool outcomes uncertain. Do not repeat effects. Inspect operation_state; verify actual external state using read-only observations and record evidence before proceeding.\n` : '';
  }
}

const INTERRUPTED = /timed? ?out|timeout|abort|interrupt|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|connection (?:reset|closed)|\b50[234]\b|SIG(?:KILL|TERM|INT|HUP)|terminated|outcome uncertain/i;



const CUT_OFF = /timed? out|ETIMEDOUT|ECONNRESET|EPIPE|socket hang up|connection (?:reset|closed)|SIG(?:KILL|TERM|INT|HUP)|abort|interrupt|terminated|\b50[234]\b/i;
const REFUSED_BEFORE_RUNNING = /^(?:Invalid timeout: [\w.-]+$|Prior check active or outcome uncertain\.(?:\s|$))/;
function completedCheckOutcome(text: string): boolean | undefined {
  try {
    const receipt = JSON.parse(text);
    if (receipt?.schema === 'pi-ripwire/v1' && receipt.kind === 'check'
      && ['passed', 'failed'].includes(receipt.status) && Number.isInteger(receipt.exitCode)
      && receipt.exitCode >= 0) return [124, 137, 143].includes(receipt.exitCode);
  } catch {   }
  return undefined;
}


function declaredNotDelivered(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { error?: { disposition?: { delivery?: unknown } } } | null;
    return parsed?.error?.disposition?.delivery === 'not_delivered';
  } catch { return false; }
}

function refusedBeforeRunning(text: string): boolean {
  let message = text;
  try {
    const parsed = JSON.parse(text) as { status?: unknown; message?: unknown } | null;
    if (parsed && typeof parsed === 'object' && parsed.status === 'error' && typeof parsed.message === 'string') message = parsed.message;
  } catch {   }
  return REFUSED_BEFORE_RUNNING.test(message.trim()) && !CUT_OFF.test(text);
}

/** An ordinary failure (non-zero exit, validation error, HTTP 4xx) is an observed outcome the model can read.
 * Only an empty, interrupted, timed-out or gateway-failed response leaves external state unknown. */
export function outcomeUnknown(content: readonly unknown[] | undefined): boolean {
  const text = (content ?? []).map(part => (part as { type?: string; text?: string }).type === 'text' ? (part as { text: string }).text : '').join('\n');
  // external: Pi bash appends a completion exit code; 124, 137 and 143 can indicate interruption.


  const exit = /Command exited with code (\d+)\s*$/.exec(text);
  if (exit) return ['124', '137', '143'].includes(exit[1]);


  if (!text.trim()) return true;

  const completed = completedCheckOutcome(text);
  if (completed !== undefined) return completed;
  if (refusedBeforeRunning(text) || declaredNotDelivered(text)) return false;
  return INTERRUPTED.test(text.slice(-400));
}
const failedUnobserved = (event: { isError: boolean; content?: readonly unknown[] }) => event.isError && outcomeUnknown(event.content);

/** Installed on each session, including child sessions; intent persistence failure blocks execution. */
export function registerOperationSafety(pi: ExtensionAPI, journal: () => OperationJournal | undefined, incident: (sessionId: string) => string | undefined = () => undefined) {
  // external: Providers can reuse tool call IDs in later turns.
  const executions = new Map<string, string>();
  const observed = new Set<string>();
  pi.on('tool_call', async (event, ctx) => {
    const current = journal();
    if (!current) return;
    const session = ctx.sessionManager.getSessionId();
    const key = `${session}:${event.toolCallId}`;
    try {
      const readOnly = pi.getAllTools().find(tool => tool.name === event.toolName)?.annotations?.readOnlyHint === true
        || READ_ONLY.has(event.toolName)
        || isReadOnlyDiagnostic(event.toolName, event.input);
      if (readOnly) return;
      const call = `${ctx.sessionManager.getLeafId() ?? 'unbound'}:${event.toolCallId}`;
      await current.startAsync(session, call, event.toolName, event.input, false, incident(session), observed.has(key));
      executions.set(key, call);
    } catch (error) {
      executions.delete(key);
      if (error instanceof OperationBlockedError) return { block: true, reason: error.message };
      return { block: true, reason: 'Could not persist tool intent. Execution blocked; inspect the operation journal before retrying.' };
    }
  });
  pi.on('tool_execution_start', (event, ctx) => {
    const key = `${ctx.sessionManager.getSessionId()}:${event.toolCallId}`;
    observed.add(key);
  });
  pi.on('tool_result', async (event, ctx) => {
    const session = ctx.sessionManager.getSessionId(), key = `${session}:${event.toolCallId}`, call = executions.get(key);
    if (!call) { observed.delete(key); return; }
    executions.delete(key);
    try { await journal()?.finishAsync(session, call, failedUnobserved(event), observed.has(key)); observed.delete(key); }
    catch { ctx.abort(); ctx.ui.notify('Could not persist tool response. Outcome remains uncertain; reconcile before repeating effects.', 'error'); }
  });
  // external: Pi skips tool_result for a call another extension blocked; it never ran.
  pi.on('tool_execution_end', (event, ctx) => {
    const session = ctx.sessionManager.getSessionId(), key = `${session}:${event.toolCallId}`, call = executions.get(key);
    executions.delete(key); observed.delete(key);
    if (call) try { journal()?.finish(session, call, false); } catch {   }
  });
  pi.on('agent_settled', (_event, ctx) => {
    const session = ctx.sessionManager.getSessionId();
    journal()?.settled(session);
    for (const key of executions.keys()) if (key.startsWith(`${session}:`)) executions.delete(key);
    for (const key of observed) if (key.startsWith(`${session}:`)) observed.delete(key);
  });
  pi.registerTool({ name: 'operation_state', label: 'Operation recovery',
    description: 'Inspect uncertain tool outcomes after interruption. Resolve only after independent read-only observation; supply an evidence reference, never assume success or repeat the operation to check. This records an observation, not authorization or verified success.',
    parameters: Type.Object({ id: Type.Optional(Type.String()), evidence: Type.Optional(Type.String({ maxLength: 1000 })) }, { additionalProperties: false }),
    async execute(_id, args) {
      const current = journal();
      if (!current) throw new Error('No active operation journal');
      const resolved = args.id !== undefined ? await current.resolveAsync(args.id, args.evidence ?? '') : undefined;
      if (args.id === undefined && args.evidence !== undefined) {
        const pending = current.pending();
        throw new Error(`Evidence requires an operation ID; ${pending.length ? `pending: ${listed(pending)}` : 'nothing is pending'}`);
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ...(resolved ? { resolved } : {}), uncertain: current.pending(), guidance: 'Response recorded does not mean external outcome verified. Resolve only with independent observation evidence.' }) }], details: {} };
    },
  });
}
