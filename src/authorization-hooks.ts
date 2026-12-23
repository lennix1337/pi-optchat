import type { ExtensionAPI, ExtensionContext, InputEventResult } from '@earendil-works/pi-coding-agent';
import { EffectApprovals, touchesContract, touchesMissionCommand, type ApprovalMode, type PendingApproval, type Settled } from './authorization.ts';
import { classifyEffectsAsync, describeDecision, logReported, type Action, type AsyncRepo, type Decision, type Effect } from './autonomy.ts';
import { recordAutonomyOutcome } from './autonomy-ladder.ts';
import { readProfileEffectPolicy } from './effect-policy.ts';
import { judgeSelfEdit } from './autonomy-self-edit.ts';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { worktreeRemovalRefusal } from './worktree-guard.ts';
import { discardRefusal } from './discard-guard.ts';
import { withPipeStatus } from './pipe-status-guard.ts';
import { killRefusal } from './kill-guard.ts';
import { sleepPollRefusal } from './sleep-poll-guard.ts';
import { registerRepeatStop } from './repeat-stop-guard.ts';
import { winPathRefusal } from './winpath-guard.ts';
import { notifyDesktop } from './terminal-notify.ts';
import { withProductionHosts } from './external-effects.ts';
import { toolVerdict, type RunContext } from './run-policy.ts';

const WIDGET = 'optchat-approval';
type UiContext = Pick<ExtensionContext, 'sessionManager' | 'ui'>;
/** Where the operator's autonomy.json lives (the open profile), or undefined when no profile is open. */
export type ContractDir = () => string | undefined;

// external: BEL flashes the taskbar or beeps in Windows Terminal.
const terminalBell = (summary?: string) => { if (process.stdout.isTTY) process.stdout.write('\x07'); if (summary) notifyDesktop('Aprovação pendente', summary); };

const label = ({ kind, tool }: PendingApproval) => kind ?? tool;
const summaries = (pending: PendingApproval[]) => pending.map(p => p.summary).join('; ');

function widgetLines([latest, ...older]: PendingApproval[]) {
  return [
    `\u23f8 Waiting for your approval \u2014 ${label(latest)}: ${latest.summary}`,
    `  /approve  run it once     /deny  drop it${older.length ? `     (${older.length} older pending: ${older.map(label).join(', ')})` : ''}`,
  ];
}


function pendingDisplay(gate: EffectApprovals) {
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const show = (ctx: UiContext) => {
    const pending = gate.pendingFor(ctx.sessionManager.getSessionId());
    ctx.ui.setWidget?.(WIDGET, pending.length ? widgetLines(pending) : undefined);
    clearTimeout(expiry);
    if (!pending.length) return;
    expiry = setTimeout(() => show(ctx), Math.max(0, Math.min(...pending.map(p => p.expires)) - Date.now()) + 50);
    expiry.unref?.();
  };
  const hide = (ctx: UiContext) => { clearTimeout(expiry); ctx.ui.setWidget?.(WIDGET, undefined); };
  return { show, hide };
}


function operatorCommand(gate: EffectApprovals, text: string, source: string, ctx: UiContext): InputEventResult | undefined | 'pass' {
  const command = text.trim().toLowerCase();
  if (command !== '/approve' && command !== '/deny') return 'pass';
  if (source !== 'interactive') return;
  const session = ctx.sessionManager.getSessionId();
  if (command === '/approve') {
    const approved = gate.approveLatest(session, source);
    if (!approved) { ctx.ui.notify('Nothing is pending approval.', 'info'); return { action: 'handled' }; }
    ctx.ui.notify(`Approved once: ${approved.summary}`, 'info');

    return { action: 'transform', text: `approve-effect ${approved.token}` };
  }
  const dropped = gate.deny(session, source);
  if (!dropped.length) { ctx.ui.notify('Nothing is pending approval.', 'info'); return { action: 'handled' }; }
  ctx.ui.notify(`Dropped: ${summaries(dropped)}`, 'info');
  return { action: 'transform', text: `Denied by the operator, do not run or retry: ${summaries(dropped)}` };
}

const NOTICES = {
  embedded: ['Not approved: approve-effect only counts as a message on its own. Type /approve to run the pending call once.', 'warning'],
  invalid: ['Effect approval refused: token expired or used, another session, or not `approve-standing push-main <absolute root>...` / `approve-standing paid-subagents`. No execution occurred. Type /approve for the call pending now.', 'warning'],
  standing: ['Standing grant active until session reset: only the granted class (exact `git -C <listed root> push origin main`, or direct `subagent` tool calls). Force, other refs, tags, nested/codemode calls and other commands still need exact approval.', 'info'],
  approved: ['Exact invocation approved once. Nested calls and retries still require their own approval.', 'info'],
} as const;
const RESULTS = { embedded: undefined, invalid: { action: 'handled' }, standing: { action: 'handled' },

  approved: { action: 'continue' } } as const satisfies Record<keyof typeof NOTICES, InputEventResult | undefined>;

/** The operator's typed order covering an effect (a line for the log), or undefined; see `orderGrantFor`. */
export type OrderGrant = (effect: Effect) => string | undefined;

interface ContractSource { dir: ContractDir; repo?: AsyncRepo; orderGrant?: OrderGrant; productionHosts?: () => readonly string[] | undefined }

function reportEffect(dir: string, decision: Decision, pending: PendingApproval, ctx: ExtensionContext) {
  const { effect } = decision;
  try { logReported(dir, { at: Date.now(), action: effect?.action ?? 'unclassified', targets: effect?.targets ?? [], summary: pending.summary, rule: decision.rule?.note }); }
  catch (error) { ctx.ui.notify(`Could not record a reported effect in autonomy-log.jsonl: ${error instanceof Error ? error.message : String(error)}`, 'warning'); }
  ctx.ui.notify(`Ran under autonomy.json (report) \u2014 ${describeDecision(decision)}: ${pending.summary}`, 'info');
}





function liftOrdered(dir: string, effects: Effect[], orderGrant: OrderGrant, pending: PendingApproval, ctx: ExtensionContext): 'run' | Decision | undefined {
  const orders = effects.map(effect => [effect, orderGrant(effect)] as const);
  const rest = orders.filter(([, line]) => !line).map(([effect]) => effect);
  if (rest.length === effects.length) return undefined;
  const remaining = rest.length ? readProfileEffectPolicy(dir, () => rest) : undefined;
  if (remaining?.level === 'ask') return undefined;
  for (const [effect, line] of orders) if (line) reportEffect(dir, { level: 'report', effect, rule: { action: effect.action, scope: ['*'], level: 'report', note: line } }, pending, ctx);
  return remaining ?? 'run';
}

/** For an action a typed order can lift: how to record the order he already gave, so the gate runs it without a per-call approval. */
export function orderHint(action: string | undefined) {
  if (action !== 'merge' && action !== 'deploy' && action !== 'publish') return '';
  return `If his message already orders this ${action}, do not ask him to approve the call: record it with operational_state {kind:"authorization", sourceMessageId:"<his message id or latest>", text:"<his exact words>", grant:{action:"${action}", scope:"<repo root, e.g. C:/projetos/dentai-mono>", allow:true, until:"done"}} and rerun the call; the order then covers its retries for 12 h. `;
}


type PendingEffect = { action: Action; targets: string[]; summary: string; rule?: string; notify?: (message: string, type: 'info' | 'warning') => void };
type ContractVerdictResult = 'run' | { note: string; effect?: Effect; rule?: string } | undefined;

async function contractVerdict({ dir: contractDir, repo, orderGrant, productionHosts }: ContractSource, pending: PendingApproval, call: { tool: string; input: unknown; cwd: string }, ctx: ExtensionContext): Promise<ContractVerdictResult> {
  if (touchesContract(call, contractDir())) {
    const self = judgeSelfEdit(contractDir(), call);
    if (self?.ok) {
      const dir = contractDir()!;
      try { appendFileSync(join(dir, 'autonomy-log.jsonl'), `${JSON.stringify({ at: Date.now(), action: 'contract-self-edit', targets: [join(dir, 'autonomy.json')], summary: self.summary, rule: 'operator 03/11: the daily retro adjusts autonomy.json outside the protected rules' })}\n`); }
      catch (error) { ctx.ui.notify(`Could not log the autonomy.json self-edit: ${error instanceof Error ? error.message : String(error)}`, 'warning'); }
      ctx.ui.notify(self.summary, 'info');
      return 'run';
    }
    return { note: `Only the operator changes autonomy.json here${self ? ` (${self.reason})` : ''}: the contract cannot approve it. An edit/write of the file that leaves the protected rules and the default alone runs by itself. ` };
  }
  if (touchesMissionCommand(call, contractDir())) {
    return { note: 'Only the operator changes mission command fields (Numbers, Brief, Home) in mission.md; configure them as argv arrays in config.json instead. ' };
  }
  const dir = contractDir(), effects = await withProductionHosts(productionHosts?.(), () => classifyEffectsAsync(call, repo));
  let decision = readProfileEffectPolicy(dir, () => effects);
  if (decision?.level === 'ask' && !decision.problem && orderGrant && dir) {
    const lifted = liftOrdered(dir, effects, orderGrant, pending, ctx);
    if (lifted === 'run') return 'run';
    decision = lifted ?? decision;
  }
  if (!decision) return undefined;
  if (decision.level === 'ask') return {
    note: decision.problem ? `autonomy.json is unreadable (${decision.problem}), so every high-impact call waits for the operator. `
      : `autonomy.json says this waits for the operator: ${describeDecision(decision)}. ${orderHint(decision.effect?.action)}`,
    ...(!decision.problem && decision.effect ? { effect: decision.effect, rule: decision.rule?.note } : {}),
  };

  if (decision.level === 'report' && dir && (decision.effect || pending.kind)) reportEffect(dir, decision, pending, ctx);
  return 'run';
}


function contractAdmission(gate: EffectApprovals, contract: ContractSource) {
  const pendingEffects = new Map<string, PendingEffect>();

  const decide = async (pending: PendingApproval, call: { session: string; cwd: string; tool: string; input: unknown }, ctx: ExtensionContext) => {
    const verdict = await contractVerdict(contract, pending, call, ctx);
    if (verdict === 'run') { pendingEffects.delete(pending.token); gate.approveByContract(call.session, pending.token); return undefined; }
    if (verdict?.effect) {
      pendingEffects.set(pending.token, {
        action: verdict.effect.action,
        targets: verdict.effect.targets,
        summary: pending.summary,
        ...(verdict.rule ? { rule: verdict.rule } : {}),
        notify: (message, type) => ctx.ui.notify(message, type),
      });
    }
    return verdict ? verdict.note : '';
  };
  return {
    async admit(call: { session: string; cwd: string; tool: string; input: unknown }, ctx: ExtensionContext) {
      const refusal = withProductionHosts(contract.productionHosts?.(), () => gate.admit(call));
      const pending = refusal?.token ? gate.pendingFor(call.session).find(p => p.token === refusal.token) : undefined;
      if (!pending) return { refusal, note: '' };
      const note = await decide(pending, call, ctx);

      if (note === undefined) return { refusal: withProductionHosts(contract.productionHosts?.(), () => gate.admit(call)), note: '' };
      return { refusal, note };
    },
    take: (token: string) => { const entry = pendingEffects.get(token); pendingEffects.delete(token); return entry; },
    clear: () => pendingEffects.clear(),
  };
}





function heldUntilRunEnds(gate: EffectApprovals, announce: (pending: PendingApproval, session: string) => void, holdMs: number) {
  const held = new Map<string, { session: string; timer: ReturnType<typeof setTimeout> }>();
  const release = (token: string) => {
    const entry = held.get(token);
    if (!entry) return;
    clearTimeout(entry.timer);
    held.delete(token);
    const pending = gate.pendingFor(entry.session).find(p => p.token === token);
    if (pending) announce(pending, entry.session);
  };
  return {
    hold(pending: PendingApproval, session: string) {
      const timer = setTimeout(() => release(pending.token), holdMs);
      timer.unref?.();
      held.set(pending.token, { session, timer });
    },
    flush: () => [...held.keys()].forEach(release),
    clear: () => { held.forEach(({ timer }) => clearTimeout(timer)); held.clear(); },
  };
}

/** All grants are user-input provenance checked; no model-callable grant tool exists. `OPTCHAT_EFFECT_APPROVALS=1` gates every effect, `=risk` only the high-impact classes. The wake fence is a second line over the existing classifier, not a sandbox: arbitrary code can hide effects from it. */
export function registerEffectApprovals(pi: ExtensionAPI, { enabled = undefined as boolean | undefined, grant = true, mode = undefined as ApprovalMode | undefined, bell = terminalBell,
  contractDir = (() => undefined) as ContractDir, repo = undefined as AsyncRepo | undefined,
  productionHosts = undefined as (() => readonly string[] | undefined) | undefined,
  /** The operator's typed order that lifts an `ask` rule for one effect (see `orderGrantFor`). */
  orderGrant = undefined as OrderGrant | undefined,
  unattendedWake = (() => false) as () => boolean,
  /** The run's context as the runtime derived it (see run-policy.ts); its table answers before any guard, grant or approval. */
  runContext = undefined as (() => RunContext | undefined) | undefined,
  /** The agent's own powers (a bot's allow and deny lists), which a person's run must also satisfy. */
  agentAllows = undefined as ((tool: string) => boolean) | undefined,
  wakeOrderGrant = undefined as OrderGrant | undefined,
  /** Called once per call that waits for the operator (after the contract), e.g. to ask on Slack. */
  onPending = undefined as ((pending: PendingApproval, session: string, gate: EffectApprovals) => void) | undefined,
  /** Called when such a call stops waiting (approved, denied, superseded or expired), wherever it was decided. */
  onSettled = undefined as ((token: string, outcome: Settled) => void) | undefined,
  /** Longest a pending call is held back from `onPending` while the run goes on. */
  holdMs = 3 * 60_000 } = {}) {
  const env = process.env.OPTCHAT_EFFECT_APPROVALS;
  const repeatStop = registerRepeatStop(pi);
  const policy = (event: { toolName: string; input: unknown }) => {
    const context = runContext?.();
    const verdict = context && toolVerdict(context, event.toolName, event.input, agentAllows);
    return verdict && !verdict.allow ? { block: true as const, reason: verdict.reason } : undefined;
  };
  const guard = async (event: { toolName: string; input: unknown }, cwd: string, session: string) => {
    if (event.toolName !== 'bash' || !event.input || typeof event.input !== 'object' || !('command' in event.input) || typeof event.input.command !== 'string') return;
    const command = event.input.command = withPipeStatus(event.input.command);
    const reason = repeatStop(session, command) ?? sleepPollRefusal(command) ?? (process.env.OPTCHAT_WINPATH_GUARD === 'off' ? undefined : winPathRefusal(command)) ?? await worktreeRemovalRefusal(command, cwd) ?? await discardRefusal(command, cwd) ?? await killRefusal(command, cwd);
    if (reason) return { block: true as const, reason };
  };
  const wakeVerdict = async (event: { toolName: string; input: unknown }, cwd: string) => {
    if (!unattendedWake()) return undefined;
    if (touchesMissionCommand({ tool: event.toolName, input: event.input, cwd }, contractDir())) {
      return { refusal: { block: true as const, reason: 'Unattended wake: changing mission command fields (Numbers, Brief, Home) in mission.md is blocked without operator approval.' }, granted: false };
    }
    const effects = await withProductionHosts(productionHosts?.(), () => classifyEffectsAsync({ tool: event.toolName, input: event.input, cwd }, repo));
    const risky = effects.filter(effect => ['deploy', 'publish', 'paid', 'production-write', 'message', 'consent'].includes(effect.action));
    const wakeGrant = wakeOrderGrant ?? orderGrant;
    const refused = risky.find(effect => ['production-write', 'message', 'consent'].includes(effect.action) || !wakeGrant?.(effect));
    return { refusal: refused ? { block: true as const, reason: `Unattended wake: ${refused.action} is blocked without a valid operator grant (production writes, messages and account changes are always blocked).` } : undefined,
      granted: effects.length > 0 && effects.every(effect => ['deploy', 'publish', 'paid'].includes(effect.action) && !!wakeGrant?.(effect)) };
  };
  if (!(enabled ?? (env === '1' || env === 'risk'))) {
    pi.on('tool_call', async (event, ctx) => policy(event) ?? await guard(event, ctx.cwd, ctx.sessionManager.getSessionId()) ?? (await wakeVerdict(event, ctx.cwd))?.refusal);
    return;
  }
  let admission: ReturnType<typeof contractAdmission> | undefined;
  const gate = new EffectApprovals({
    mode: mode ?? (env === 'risk' ? 'risk' : 'all'),
    contractDir,
    onSettled: (token, outcome) => {
      const meta = admission?.take(token);
      const dir = contractDir();
      if (meta && dir && (outcome === 'approved' || outcome === 'denied')) {
        try {
          const result = recordAutonomyOutcome(dir, {
            action: meta.action,
            targets: meta.targets,
            summary: meta.summary,
            outcome,
            rule: meta.rule,
          });
          if (result.demoted) meta.notify?.(`Auto-demoted ${meta.action} (${result.from} -> ${result.to}) in autonomy.json after operator denial.`, 'info');
          else if (result.error) meta.notify?.(`Could not update autonomy.json on denial: ${result.error}`, 'warning');
        } catch (error) {
          meta.notify?.(`Could not record autonomy outcome: ${error instanceof Error ? error.message : String(error)}`, 'warning');
        }
      }
      onSettled?.(token, outcome);
    },
  });
  const display = pendingDisplay(gate);
  const alerted = new Set<string>();
  admission = contractAdmission(gate, { dir: contractDir, repo, orderGrant: effect => unattendedWake() ? (wakeOrderGrant ?? orderGrant)?.(effect) : orderGrant?.(effect), productionHosts });
  const phone = heldUntilRunEnds(gate, (pending, session) => onPending?.(pending, session, gate), holdMs);
  // external: Pi child SDK prompt and steer calls default to interactive.
  if (grant) pi.on('input', (event, ctx) => {
    const command = operatorCommand(gate, event.text, event.source, ctx);
    if (command !== 'pass') { display.show(ctx); return command; }
    const result = gate.approve(ctx.sessionManager.getSessionId(), event.source, event.text);
    if (result === 'ignored') return;
    const [message, type] = NOTICES[result];
    ctx.ui.notify(message, type);
    display.show(ctx);
    return RESULTS[result];
  });
  pi.on('tool_call', async (event, ctx) => {
    const denied = policy(event);
    if (denied) return denied;
    const blocked = await guard(event, ctx.cwd, ctx.sessionManager.getSessionId());
    if (blocked) return blocked;
    const wakeBlock = await wakeVerdict(event, ctx.cwd);
    if (wakeBlock?.refusal) return wakeBlock.refusal;
    const session = ctx.sessionManager.getSessionId();
    const call = { session, cwd: ctx.cwd, tool: event.toolName, input: event.input };
    if (!grant) {
      const refusal = withProductionHosts(productionHosts?.(), () => gate.admit(call));
      if (refusal && wakeBlock?.granted && refusal.token) { gate.approveByContract(session, refusal.token); return withProductionHosts(productionHosts?.(), () => gate.admit(call)) && { block: true, reason: 'Not executed: delegated session approval could not be verified.' }; }
      return refusal && { block: true, reason: 'Not executed: delegated sessions cannot grant effect approvals. Ask the operator to perform this action in the owning interactive session; do not relay approval tokens through agents.' };
    }
    const { refusal, note } = await admission.admit(call, ctx);
    display.show(ctx);
    if (!refusal) return;
    const pending = gate.pendingFor(session).find(p => p.token === refusal.token);
    if (pending && !alerted.has(pending.token)) {
      alerted.add(pending.token);
      ctx.ui.notify(`Approval needed \u2014 ${label(pending)}. Type /approve to run it once, /deny to drop it.\n${pending.detail}`, 'warning');
      bell(pending.summary);
      if (onPending) phone.hold(pending, session);
    }
    return { block: true, reason: note + refusal.reason };
  });


  pi.on('agent_end', () => phone.flush());
  const reset = (ctx: UiContext) => { gate.clear(); alerted.clear(); admission.clear(); phone.clear(); if (grant) display.hide(ctx); };
  pi.on('session_start', (_event, ctx) => reset(ctx));
  pi.on('session_shutdown', (_event, ctx) => reset(ctx));
  return gate;
}
