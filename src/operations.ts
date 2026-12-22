import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from './store.ts';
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
/** Durable intent is not proof of execution. A missing response requires independent reconciliation, never blind replay.
 * Arguments/results are deliberately not persisted here; original transcripts remain their source of truth. */
export class OperationJournal {
  private readonly file: string;
  private operations: Operation[];
  private readonly inFlight = new Set<string>();
  constructor(directory: string) {
    this.file = join(directory, 'operations.json');
    if (existsSync(this.file) && statSync(this.file).size > 4 * 1024 * 1024) throw new Error('Invalid operation journal; file exceeds safety limit');
    let saved: unknown = { version: 1, operations: [] };
    try { if (existsSync(this.file)) saved = JSON.parse(readFileSync(this.file, 'utf8')); }
    catch { throw new Error('Invalid operation journal; unreadable JSON requires inspection before recovery'); }
    const s = saved as { version?: unknown; operations?: unknown } | null;
    if (!s || Object.keys(s).some(k => k !== 'version' && k !== 'operations') || s.version !== 1 || !Array.isArray(s.operations) || s.operations.length > LIMIT || !s.operations.every(valid)
      || new Set(s.operations.map(o => o.id)).size !== s.operations.length) throw new Error('Invalid operation journal; refusing unsafe recovery');
    this.operations = s.operations;
  }
  snapshot(): readonly Readonly<Operation>[] { return this.operations.map(o => ({ ...o })); }
  pending() { return this.snapshot().filter(o => unsettled(o) && Date.now() - (o.startedAt ?? 0) < UNSETTLED_FOR_MS); }
  private save(next: Operation[]) {
    atomicWrite(this.file, JSON.stringify({ version: 1, operations: next }));
    this.operations = next;
  }
  /** Only the same call is refused: other work goes on while one outcome is unknown. A deploy, payment, message or other
   * effect that cannot be taken back is the same call in any shell and with any time limit. */
  blockReason(tool: string, args: unknown) {
    const once = onceOnlyCommand(tool, args), fingerprint = fingerprintOf(once ?? args);
    const same = this.pending().filter(o => !this.inFlight.has(o.id) && (once !== undefined || o.tool === tool) && o.fingerprint === fingerprint);
    if (same.length) return `Not executed: the outcome of this same ${once === undefined ? 'call' : 'command'} is uncertain: it was interrupted or timed out before (${listed(same)}) and may have taken effect. Check the real state with a read; if it did not happen, call operation_state with that id and the evidence, then repeat it. Any other call runs normally.`;
  }
  start(session: string, call: string, tool: string, args: unknown, trustedReadOnly = false, recoveryIncidentId?: string, dispatchObserved = false) {
    if (trustedReadOnly || READ_ONLY.has(tool) || isReadOnlyDiagnostic(tool, args)) return;
    const blocked = this.blockReason(tool, args);
    if (blocked) throw new Error(blocked);
    const id = `${session}:${call}`;
    if (!bounded(id, 1024) || !bounded(tool, 256)) throw new Error('Invalid operation identity');
    if (this.operations.some(o => o.id === id)) throw new Error('Duplicate operation intent; refusing replay');

    const next = this.operations.length < LIMIT ? [...this.operations] : this.operations.filter(unsettled).slice(1 - LIMIT);
    const fingerprint = fingerprintOf(onceOnlyCommand(tool, args) ?? args);
    if (recoveryIncidentId !== undefined && !/^[a-f0-9-]{36}$/i.test(recoveryIncidentId)) throw new Error('Invalid recovery incident ID');
    next.push({ id, tool, fingerprint, status: 'started', outcome: 'not_verified', startedAt: Date.now(), dispatchObserved, ...(recoveryIncidentId ? { recoveryIncidentId } : {}) });
    this.save(next);
    this.inFlight.add(id);
  }
  /** `error` marks a response that did not establish the outcome; such operations stay pending. */
  finish(session: string, call: string, error: boolean, dispatchObserved = false) {
    const id = `${session}:${call}`;
    if (!this.operations.some(o => o.id === id && o.status === 'started')) return;
    try { this.save(this.operations.map(o => o.id === id ? { ...o, status: 'response_recorded', error, responseAt: Date.now(), dispatchObserved: o.dispatchObserved || dispatchObserved } : o)); }
    finally { this.inFlight.delete(id); }
  }
  /** Ids are long (`session:entry:toolCallId`) and get truncated or shortened when copied, so a prefix or
   * suffix of at least 8 characters names an operation when no other one in the journal, settled or not,
   * shares it, as a short Git hash does. A bare session id therefore stays ambiguous. */
  private match(id: string) {
    const exact = this.operations.find(o => o.id === id);
    if (exact || id.length < 8) return exact ? [exact] : [];
    return this.operations.filter(o => o.id.startsWith(id) || o.id.endsWith(id));
  }
  resolve(id: string, evidence: string): { id: string; status: 'reconciled' | 'already_reconciled' | 'not_uncertain' } {
    const found = this.match(id), pending = this.pending();
    if (found.length > 1) throw new Error(`Ambiguous operation id ${id}: matches ${found.length} operations (${found.slice(0, 5).map(o => o.id).join(', ')}${found.length > 5 ? ', …' : ''}); pass the full id`);
    if (!found.length) throw new Error(`Unknown uncertain operation ${id}; ${pending.length ? `pending: ${listed(pending)}` : 'nothing is pending'}`);
    const target = found[0].id;
    if (found[0].status === 'reconciled') return { id: target, status: 'already_reconciled' };
    if (!pending.some(o => o.id === target)) return { id: target, status: 'not_uncertain' };
    if (this.inFlight.has(target)) throw new Error('Operation is still executing; wait for its response before reconciliation');
    if (!bounded(evidence.trim(), 1000)) throw new Error('Independent observation evidence reference is required');
    this.save(this.operations.map(o => o.id === target ? { ...o, status: 'reconciled', evidence: evidence.trim() } : o));
    return { id: target, status: 'reconciled' };
  }
  settled(session: string) {
    for (const id of this.inFlight) if (id.startsWith(`${session}:`)) this.inFlight.delete(id);
  }
  context() {
    const pending = this.pending().filter(o => !this.inFlight.has(o.id));
    return pending.length ? `\nOperational recovery (not an authorization): ${pending.length} tool outcomes uncertain. Do not repeat effects. Inspect operation_state; verify actual external state using read-only observations and record evidence before proceeding.\n` : '';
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
  pi.on('tool_call', (event, ctx) => {
    const current = journal();
    if (!current) return;
    try {


      const readOnly = pi.getAllTools().find(tool => tool.name === event.toolName)?.annotations?.readOnlyHint === true
        || isReadOnlyDiagnostic(event.toolName, event.input);
      const reason = readOnly || READ_ONLY.has(event.toolName) ? undefined : current.blockReason(event.toolName, event.input);
      if (reason) return { block: true, reason };
      const session = ctx.sessionManager.getSessionId();
      const call = `${ctx.sessionManager.getLeafId() ?? 'unbound'}:${event.toolCallId}`;
      current.start(session, call, event.toolName, event.input, readOnly, incident(session), observed.has(`${session}:${event.toolCallId}`));
      executions.set(`${session}:${event.toolCallId}`, call);
    } catch {

      executions.delete(`${ctx.sessionManager.getSessionId()}:${event.toolCallId}`);
      return { block: true, reason: 'Could not persist tool intent. Execution blocked; inspect the operation journal before retrying.' };
    }
  });
  pi.on('tool_execution_start', (event, ctx) => {
    const key = `${ctx.sessionManager.getSessionId()}:${event.toolCallId}`;
    observed.add(key);
  });
  pi.on('tool_result', (event, ctx) => {
    const session = ctx.sessionManager.getSessionId(), key = `${session}:${event.toolCallId}`, call = executions.get(key);
    if (!call) { observed.delete(key); return; }
    executions.delete(key);
    try { journal()?.finish(session, call, failedUnobserved(event), observed.has(key)); observed.delete(key); }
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
      const resolved = args.id !== undefined ? current.resolve(args.id, args.evidence ?? '') : undefined;
      if (args.id === undefined && args.evidence !== undefined) {
        const pending = current.pending();
        throw new Error(`Evidence requires an operation ID; ${pending.length ? `pending: ${listed(pending)}` : 'nothing is pending'}`);
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ...(resolved ? { resolved } : {}), uncertain: current.pending(), guidance: 'Response recorded does not mean external outcome verified. Resolve only with independent observation evidence.' }) }], details: {} };
    },
  });
}
