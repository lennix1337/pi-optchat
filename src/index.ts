import { registerMemoryUndo } from './memory-undo.ts';
import { ciBackToWorker, SUBSCRIBER_NOTICE_CHANNEL } from './ci-back-to-worker.ts';
import { WakeWorkers, WORKER_DELIVERY_MS, WORKER_RECOVERY, WORKER_UNVERIFIED } from './wake-workers.ts';
import { registerAssistant } from './assistant-client.ts';
import { registerAssistantMemory } from './assistant-memory.ts';
import { botAllowsTool, runtimeBot } from './bot-config.ts';
import { finalText, memoryShapedFinal, registerBotHandoff, registerSlackBridge, type RunAbortCause } from './slack-bridge.ts';
import { CLAIM_CHECK_PREFIX, branchEvidenceMessages, claimRetryText, evidenceText, abandonedCauses, questionHold, uncheckedAdmissions, utcTimes, unbackedClaims, unbackedNote, unbackedPromises } from './claim-check.ts';
import { clipWords, NO_WORK, readHomeWork, readWatch, repoOf, stillWaiting } from './home-items.ts';
import { plainStep } from './orders.ts';
import { createRemoteSupervision } from './remote-supervision.ts';
import { scrubSecrets } from './secret-scrub.ts';
import { classify, registerWorkTracker } from './work-tracker.ts';
import { registerLiveResources } from './live-resources.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { registerSkillStocktake } from './skill-stocktake.ts';
import { registerToolInventory } from './tool-inventory.ts';
import { lazyLoadout, lazySet } from './lazy-tools.ts';
import { readManyTool } from './read-many.ts';
import { registerInOrder } from './in-order.ts';
import { logSent, readDay, registerSlackReports } from './slack-reports.ts';
import { briefNote, briefWriter } from './morning-brief.ts';
import { quickReply, QUICK_REPLY_TIMEOUT_MS } from './quick-reply.ts';
import { recordSideQuestionUsage, runSideQuestion, SideQuestionLimiter } from './side-question.ts';
import { registerProdHealth } from './prod-health.ts';
import { newModelsNotice } from './new-models.ts';
import { cachedEconomy, sampleQuotaRound } from './quota-load.ts';
import { readQuotaHistory } from './quota-history.ts';
import { paceForecasts, paceWakeMinutes, paceWakeNote } from './quota-pace.ts';
import { registerQuotaCommand } from './quota-command.ts';
import { projectLocalInbox } from './assistant-projection.ts';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { getCurrentSystemMessage, getSupportedThinkingLevels, type Api, type Model } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { getAgentDir, parseSkillBlock, type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { COLD_MS, DEFER, Memory, type Compression } from './memory.ts';
import { automaticTurn, briefView, viewUpTo } from './brief-view.ts';
import { fromMachine, kindOf } from './message-kind.ts';
import { Focus } from './focus.ts';
import { atomicWrite, storeFor } from './store.ts';
import { quotaPlan, readQuotaState, routeBlock } from './quota-health.ts';
import { QuotaOutage } from './quota-hold.ts';
import { REPORT_GATHER_MS, ReportDispatcher } from './report-dispatch.ts';
import { packReports } from './report-bundle.ts';
import { knownProviders, pickWakeRoute } from './wake-route.ts';
import { createCompressor, resolveModel, type ModelChoice } from './compactor.ts';
import { realChoice } from './model-family.ts';
import { writeCacheDiagnostic, writeCompactorDiagnostic, writeRecoveryDiagnostic, sanitizeRecoveryDiagnostic } from './compactor-diagnostics.ts';
import { createProfile, dataHome, ensureProfile, holdProfile, instructions, isWindows, lastProfile, listProfiles, loadConfig, compactorFor, modelFor, profilePath, rememberProfile, roleModel, saveConfig, wakeModelFor, workerRoutes, wakeRoutes, ProfileBusyError, type MainModel, type ProfileConfig } from './profiles.ts';
import { LEAN_PROMPT, PROMPT, TURN_PROMPT } from './recipe-prompt.ts';
import { skillsList } from './skills-list.ts';
import { allowSearch, CONTINUITY, IMPORT_GUIDANCE, NAVIGATION_DOC, SEARCH_DOC, TURN_REFRESHED } from './prompts.ts';
import { cachePayload, coldAfter, prefixRetention, record, ViewEntries } from './cache.ts';
import { nativeHead, StableHead, type SavedHead } from './stable-head.ts';
import { saveImages } from './images.ts';
import { machineWakeOn, wakeOff, wakeOn, type WakeHost } from './wake-model.ts';
import { quietGhTelemetry } from './gh-quiet.ts';
import { basicPythonRepl } from './python-repl.ts';
import { reportsBlockReload } from './pending-reports.ts';
import { asUser, boundedMessage, atWork, budgetContext, buildContext, carriedTurns, coldBudget, logMessage, memoryViewBudget, messageChars, previousExchange, refreshedRun, refreshBudget, refreshFraction, refreshPoint, refreshTokens, lastStep, reportReceipt, REPORT_RECEIPT, REPORT_TYPE, RUN_BOUNDARY, SLACK_EVENT_TYPE, stateless, stripTruncationContent, textContent, typedText, viewFromContext } from './transcript.ts';
import { assertContextFits, charsPerToken, inputTokenBudget, PI_CHARS_PER_TOKEN, priceTierBudget, recordContextFault, reservedOutput } from './run-context.ts';
import { registerReportRenderer, type ReportDetails } from './report-message.ts';
import { memoryTools, result, searchTool } from './tools.ts';
import { Children, loadedBuiltins } from './agents.ts';
import { childToolSchemas } from './child-resources.ts';
import { retargetTool } from './retarget-tool.ts';
import { selfModelTool } from './self-model-tool.ts';
import { isActiveRun, type RunInfo } from './runs.ts';
import { exportBrowser } from './browser.ts';
import { registerWhatsAppBridge, type WhatsAppBridge } from './whatsapp-bridge.ts';
import { RemoteLoginManager, type AuthStorageLike } from './remote-login.ts';
import { Inbox } from './inbox.ts';
import { activeRefusals } from './wake-refusal.ts';
import { OperationJournal, registerOperationSafety } from './operations.ts';
import { registerBashHints } from './bash-hints.ts';
import { shipCalls } from './ship-call.ts';
import { DeployWatch, registerDeployGuard, workerHooks } from './deploy.ts';
import { registerReadChainHint } from './read-chain.ts';
import { Crew, MANAGER_DOC, choicesFor, crewTool, crewWakeNote, goalOf, modelTable, pauseOnApiKey, routeFor } from './crew.ts';
import { lastRunsOf, preTriage, type Signal } from './wake-signals.ts';
import { areaNamed } from './projects.ts';
import { collectWakeSweep } from '../scripts/wake-sweep.mjs';
import { createPatrol, escalationNote } from './patrol.ts';
import { registerPowerShellQuotingGuard } from './powershell-quoting.ts';
import { registerBashTimezoneGuard } from './bash-timezone.ts';
import { registerRecursiveGrepNarrowing } from './bash-recursive-grep.ts';
import { registerMergeCiGuard } from './merge-ci-guard.ts';
import { registerBrowserPages } from './external-effects.ts';
import { registerEffectApprovals } from './authorization-hooks.ts';
import { registerRepeatBrake } from './repeat-brake.ts';
import { clarityLines } from './clarity.ts';
import { registerCauseClaimGuard } from './cause-claim-guard.ts';
import { registerAttachmentGuard } from './attachment-guard.ts';
import { registerSendClaimGuard } from './send-claim-guard.ts';
import { lastWords, registerLook } from './look.ts';
import { registerConfigProtectGuard } from './config-protect-guard.ts';
import { registerPackagePiiGuard } from './package-pii-guard.ts';
import { registerSuiteOnceGuard } from './suite-once-guard.ts';
import { renderSelf, vaultNames } from './self.ts';
import { Heartbeat, beatSnapshot, checkBeat, heartbeatPlan, previousWake, runRadarFresh, parkedTakeoverNote, signalWakeText, wakeText, wakeTurn, composeWakeBody, withWakeNotes } from './heartbeat.ts';
import { liveObligations } from './obligations.ts';
import { readUnansweredMessages } from './slack-metrics.ts';
import { archiveDone, creditResults, hasOpenTask, MISSION_MINUTES, missionFile, missionGrants, missionNote, missionRetry, missionWakeText, readMission, readNumbers } from './mission.ts';
import { DayFrozenLessons, morningSummary } from './dream-lessons.ts';
import { afterRetry, heartbeatBudget, heartbeatCommand, MAX_EMPTY_RETRIES, MAX_MORE_RETRIES, MEMORY_REPLY_RETRY, MORE_WAKE_RETRY, silentWake, summarizeTurn, wakeRetry, type WakeRetried } from './heartbeat-report.ts';
import { catchupSource, registerCatchup } from './catchup-integration.ts';
import { orderGrantFor, readOperationalState, renderOperationalContext } from './operational-state.ts';
import { withoutBridgeNotes } from './slack-policy.ts';
import { operationalStateTool } from './operational-tool.ts';
import { boardWaiting, readCommitments, registerCommitments, waitingItems } from './commitments.ts';
import { latestOperatorMessage, operatorSaid } from './operator-words.ts';
import { frictionOfDay, registerCorrections } from './corrections.ts';
import { SKILL_INVOCATION_TYPE, skillInvocationNote } from './skill-invocation.ts';
import { cleanClosedOnce, closedConflictsOf, misattributed } from './closed-conflicts.ts';
import { retrySummary } from './summary-retry.ts';
import { checkpoint } from './checkpoint.ts';
import { registerStallPhases, spanHooks, spanned } from './loop-stalls.ts';
import { memoryDirectory, pendingImport, prepareImport, runImport, discardImport } from './import/job.ts';
import { chooseImport, showProgress } from './import/ui.ts';
import { UsageLedger } from './usage.ts';
import { oneLine, showInspector, type InspectorPage } from './inspector.ts';
import { showAgentView } from './agent-view.ts';
import { SESSION_ROTATE_DELAY_MS, parentCommand, rotationDue, rotationLimitMb } from './session-rotation.ts';
import { runsForever } from './long-commands.ts';
import { ShellJobs, adoptShells, handOffShells, longCommandMover, registerShells, resumeDurableShells, runningShells, shellReporter, shellTitle, workingShells } from './shells.ts';
import { deriveRunContext, isUnattended, policyToolSet, RUN_CONTEXT, savedRunContext, type Identity, type Observed, type RunContext } from './run-policy.ts';
import { ROUTER_DOC, syncBotTools, syncRouterTools } from './router-mode.ts';
import { recordShellOutcome } from './journal-spool.ts';
import { registerReapingBash } from './shell-reaper.ts';
import { BoardNavigation, inspectorShortcut, mountNavigation, mountWaitingBoard } from './navigation.ts';
import { mountFooter } from './footer.ts';
import { mountToolGroups } from './tool-groups.ts';
import { WaitingBoard, type WaitItem } from './waiting-board.ts';
import { joinHeadless, listAttachableAgents, serveWindows } from './window-bridge.ts';
import { openConnectedWindow, registerConnectedRenderer } from './connected-window.ts';
import { createHandoffSummarizer } from './handoff.ts';
import { mainTitle, TabTitle } from './title.ts';
import { showFallbacks, showModelPicker, showSettings } from './settings-page.ts';
import { showMenu } from './menu.ts';
import { Sync } from './sync.ts';
import { OutputStore } from './output-store.ts';
import { OutputContext, outputReadTool } from './output-context.ts';
import { PerformanceMetrics, registerPerformance, performanceTool } from './performance.ts';
import { heapReportTool, noteReload, reloadCount } from './heap-report.ts';
import { logBackgroundFailure, readExecLog, registerExecLog } from './exec-log.ts';
import { worktreeOf } from './crew-accept.ts';
import { profilePhase, type ProfilePhase } from './profile-phase.ts';
import { housekeepingBoundary } from './housekeeping.ts';
import { loadedCodeProbe, mergedCode, pullPackages } from './loaded-code-health.ts';
import { HOLD_MAX_MS, RELOAD_RESUME, registerSelfReload, reloadLease } from './self-reload.ts';
import { blockedOfDay, markRetro, prepareRetroForge, retroDue, retroPrompt } from './daily-retro.ts';
import { ladderProposalLines } from './autonomy-ladder.ts';
import { machineDir, MACHINE_PLATFORMS, MachineService, machineService, machineTool } from './machine/service.ts';
import { Collector, Situation } from './situation.ts';
import { realSources } from './situation-sources.ts';

const binding = 'optchat.profile';
const STARTS_WORKERS = new Set(['spawn', 'tell', 'retarget', 'crew']);


const HEAD_ENTRY = 'optchat.head';
const HEAD_FILE = 'head.json';
const VIEW_ENTRIES_FILE = 'cache-entries.json';
const CONNECT_MODES = ['auto', 'join', 'off'] as const;
// external: Pi print mode redirects process.stdout to stderr.
async function printReply(text: string) {
  const bytes = Buffer.from(`${text}\n`);
  for (let at = 0; at < bytes.length;) {
    try { at += writeSync(1, bytes, at); }
    catch (error) { if (!record(error) || error.code !== 'EAGAIN') throw error; await new Promise(resolve => setTimeout(resolve, 10)); }
  }
}
function readHeadFile(dir: string, sessionId: string): unknown {
  try {
    const saved = JSON.parse(readFileSync(join(dir, HEAD_FILE), 'utf8')) as { sessionId?: unknown; head?: unknown } | null;
    return saved?.sessionId === sessionId ? saved.head : undefined;
  } catch { return undefined; }
}
function writeHeadFile(dir: string, sessionId: string, head: SavedHead) {
  try { atomicWrite(join(dir, HEAD_FILE), JSON.stringify({ sessionId, head })); }
  catch { console.error(`OptChat could not write ${HEAD_FILE}; after /reload the request head is built again.`); }
}
const toggle = (prompt: string, line: string, on: boolean, after: string) => on === prompt.includes(line) ? prompt : on ? prompt.replace(after, after + line) : prompt.replace(line, '');

const turnPrompt = (config: Pick<ProfileConfig, 'compactorFullPrompt'>) => config.compactorFullPrompt ? PROMPT : TURN_PROMPT;
const promptFor = (prompt: string, config: ProfileConfig) => {
  const { previousExchange, memorySearch } = config, base = prompt.startsWith(TURN_PROMPT) ? TURN_PROMPT : PROMPT;
  return allowSearch(toggle(toggle(prompt, CONTINUITY, previousExchange, base), SEARCH_DOC, memorySearch, previousExchange ? base + CONTINUITY : base), memorySearch);
};
interface Active { name: string; dir: string; config: ProfileConfig; memory: Memory; focus: Focus; inbox: Inbox; children: Children; crew: Crew; usage: UsageLedger; operations: OperationJournal; sessionId: string; sync: Sync; outputs: OutputContext; metrics: PerformanceMetrics; unlock: () => Promise<void> }

/** OptChat's own version, read from the package.json beside src/ (in the checkout and the npm package alike); none if unreadable. */
export const version = ((): string | undefined => {
  try {
    const data: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return data && typeof data === 'object' && 'version' in data && typeof data.version === 'string' ? data.version : undefined;
  } catch { return undefined; }
})();
const brand = version ? `OptChat v${version}` : 'OptChat';

export default function optchat(host: ExtensionAPI) {
  const pi = spanHooks(host);
  const bot = runtimeBot();
  const syncTools = (config: ProfileConfig) => {
    syncRouterTools(pi, config.routerMode);
    if (bot?.tools) syncBotTools(pi, bot.tools);
  };
  if (bot?.tools) pi.on('tool_call', event => {
    if (!botAllowsTool(bot.tools!, event.toolName)) return { block: true, reason: 'Tool not permitted for this bot.' };
  });
  registerStallPhases(pi);
  quietGhTelemetry();
  basicPythonRepl();

  const adopted = adoptShells();
  const shells = adopted?.jobs ?? new ShellJobs();
  let adoptedProfile = adopted?.profile;

  const canStartShell = () => { required(); if (stopping) throw new Error('Profile is closing'); };
  const shellSettings = { notifyDefault: () => active?.config.shellNotify ?? 'end', durableDir: () => active && join(active.dir, 'shells'), wake: () => runContext?.sourceRef === 'wake' };
  registerReapingBash(pi, longCommandMover(pi, shells, shellSettings, () => active !== undefined && !stopping));
  registerShells(pi, shells, canStartShell, shellSettings);
  let active: Active | undefined;
  let operatorTurn = false, pendingOperatorInput: string | undefined;
  /** Who this run acts for (run-policy.ts): derived at each prompt from what the runtime observed, never from its text. A report or notice keeps the context it arrives in. */
  let runContext: RunContext | undefined;
  const agentAllows = bot?.tools ? (name: string) => botAllowsTool(bot.tools!, name) : undefined;
  const identity = (): Identity => ({ teamId: active?.name ?? 'optchat', agentId: bot?.name ?? 'main', accountableOwner: 'operator', budget: { runs: active?.config.maxAgents ?? 8 } });
  let policyHidden: string[] = [];
  const syncPolicyTools = () => {
    if (!runContext) return;
    const next = policyToolSet(pi.getActiveTools(), policyHidden, runContext, pi.getAllTools().map(tool => tool.name), agentAllows);
    policyHidden = next.hidden;
    const active = pi.getActiveTools();
    if (next.active.length !== active.length || next.active.some((name, index) => name !== active[index])) pi.setActiveTools(next.active);
  };


  shells.setEndObserver(job => { const current = active; if (!current || stopping) return; recordShellOutcome(current.dir, current.sessionId, job); });
  registerExecLog(pi, () => active?.dir);
  registerRepeatBrake(pi);
  mountToolGroups(pi);
  registerPerformance(pi, () => active?.metrics, (timestamp, latency) => active?.usage.timing(timestamp, latency));
  const recoveryIncidents = new Map<string, string>();
  const recoveryEvent = (event: unknown) => {
    const diagnostic = sanitizeRecoveryDiagnostic(event);
    if (!active || !diagnostic) return;
    const sessionId = diagnostic.sessionId ?? active.sessionId;
    if (!/^[a-f0-9-]{36}$/i.test(diagnostic.incidentId)) return;
    if (diagnostic.phase === 'started' || diagnostic.phase === 'recovering') recoveryIncidents.set(sessionId, diagnostic.incidentId);
    else if (recoveryIncidents.get(sessionId) === diagnostic.incidentId) recoveryIncidents.delete(sessionId);
    try { writeRecoveryDiagnostic(active.dir, { ...diagnostic, sessionId }); }
    catch { console.error('OptChat could not persist recovery diagnostics; incident metadata may be incomplete. Recovery decisions are unchanged.'); }
  };
  const unsubscribeRecovery = pi.events.on('optchat:recovery', recoveryEvent);

  const unsubscribeCiBack = pi.events.on(SUBSCRIBER_NOTICE_CHANNEL, ciBackToWorker({
    info: id => active?.children.info(id), notice: (id, text) => active ? active.children.shellNotice(id, text) : Promise.resolve(false),
    toManager: text => deliverReport(text, { once: true }) }) as (claim: unknown) => void);


  registerPowerShellQuotingGuard(pi);
  registerBashTimezoneGuard(pi);
  registerRecursiveGrepNarrowing(pi);

  registerMergeCiGuard(pi);

  registerBrowserPages(pi);

  let approvalVia: string | undefined;
  registerSuiteOnceGuard(pi);
  registerConfigProtectGuard(pi);
  registerCauseClaimGuard(pi);
  registerAttachmentGuard(pi);
  const questions = questionHold();
  registerSendClaimGuard(pi, questions);
  registerLook(pi, () => { const a = active; return a && { dir: a.dir, said: () => { flush(); return lastWords(a.memory.root, i => a.memory.isHidden(i)); },
    choice: modelFor(a.config, 'compactor', main), used: message => a.usage.compression(message, 'advisor', a.sessionId) }; });
  registerPackagePiiGuard(pi);
  const grantFor = (effect: import('./autonomy.ts').Effect, allowPaid = false) => {
    const profile = active;
    if (!profile) return undefined;
    const said = (id: string) => {
      const source = /^(0|[1-9]\d*)$/.test(id) ? profile.memory.root[Number(id)] : undefined;
      return source?.kind === 'user' && !source.origin ? withoutBridgeNotes(source.text) : undefined;
    };
    try { return orderGrantFor(readOperationalState(join(profile.dir, 'operational-state.json')), effect, said, Date.now(), undefined, allowPaid); }
    catch { return undefined;   }
  };
  const approvals = registerEffectApprovals(pi, { contractDir: () => active?.dir, productionHosts: () => active?.config.productionHosts,
    unattendedWake: () => isUnattended(runContext, !!heartbeat?.waking), runContext: () => runContext, agentAllows, orderGrant: effect => grantFor(effect), wakeOrderGrant: effect => grantFor(effect, true),
  onPending: (pending, session, gate) => {
    const request = { token: pending.token, summary: pending.summary, detail: pending.detail, label: pending.kind ?? pending.tool, expires: pending.expires };
    void slack.askApproval({ ...request, ...(pending.reason ? { reason: pending.reason } : {}), ...(pending.targets ? { targets: pending.targets } : {}),
      ...(pending.sessionAllow ? { sessionAllow: pending.sessionAllow, allowSession: () => gate.allowSessionFromPhone(session, pending.token) } : {}),
      decide: approve => gate.decideFromPhone(session, pending.token, approve) });
    pi.events.emit('optchat:approval', { type: 'pending', ...request, decide: (approve: boolean) => {
      approvalVia = 'WhatsApp';
      try { return gate.decideFromPhone(session, pending.token, approve); } finally { approvalVia = undefined; }
    } });
  },
  onSettled: (token, outcome) => { void slack.settled(token, outcome, approvalVia); pi.events.emit('optchat:approval', { type: 'settled', token, outcome }); } });
  registerOperationSafety(pi, () => active?.operations, sessionId => recoveryIncidents.get(sessionId));
  registerBashHints(pi);

  const deploy = new DeployWatch({ shells: () => runningShells(shells), extra: () => active?.config.deployCommands ?? [] }, workerHooks(() => active?.children));
  registerDeployGuard(pi, deploy, listener => shells.subscribe(listener));
  registerReadChainHint(pi);
  let main: MainModel | undefined;
  let remote: Awaited<ReturnType<typeof openConnectedWindow>> | undefined;
  /** `pi -p` on a profile another Pi owns: the prompt goes to a subagent in that Pi (--optchat-connect). */
  let joined: Awaited<ReturnType<typeof joinHeadless>> | undefined;
  let closeWindows: (() => Promise<void>) | undefined;
  let recovery: Promise<void> | undefined;
  let run: AgentMessage[] = [];
  let previous: AgentMessage[] = [];
  let logged = 0;
  /** After a mid-turn refresh (#146), the run is sent from here on, after its task; 0 sends it whole. */
  let keep = 0;
  /** The last request's messages after its head, and how many of the run's they told: the next turn may go on from them. */
  let sent: { messages: AgentMessage[]; told: number; model: string; chars: number; at: number } | undefined;
  /** The earlier turns this one goes on from, exactly as sent; the first holds the view. `state` is this turn's own, once built. */
  let carried: { turns: AgentMessage[]; from: number; outside: string; state?: { operations: string; text: string } } | undefined;
  /** Memory lines the runs did not write (a worker's quiet message, a Slack event) and no view or turn has told yet. */
  let outside: number[] = [], noticed = 0;
  const noticeOutside = (memory: Memory) => { for (; noticed < memory.root.length; noticed++) outside.push(noticed); };
  let view: string | undefined;
  /** While an automatic turn runs on the brief view (brief-view.ts), the message it began after; `viewed` is how many messages the last view told. */
  let brief: number | undefined, viewed = 0;
  const captureView = (memory: Memory, count = memory.root.length) => { viewed = count; noticeOutside(memory); outside = outside.filter(i => i >= count); return brief === undefined ? viewUpTo(memory, count) : briefView(memory, brief, count); };
  /** The first memory message of the run's last model reply: a refresh sends that step whole, so its view ends here and waits for no summary past it. */
  let stepAt = 0;
  /** The status line sent after each input of this run. It stays there: a line taken back changes what came before the reply that
   * followed it, and Anthropic then drops that reply's reasoning. */
  const statusLines = new Map<AgentMessage, string>();
  /** The operator spoke inside an automatic turn: from here on the run sees what a turn of his sees. */
  const widenView = (memory: Memory) => {
    if (brief === undefined) return;
    brief = undefined;
    if (carried) { viewed = carried.from; carried = undefined; }
    if (view !== undefined) { view = viewUpTo(memory, viewed); viewEpoch++; }
  };

  let focusView: string | undefined;
  /** When this profile last sent the main model a request: a turn starting long after it may merge the view (DEFER). */
  let lastRequestAt: number | undefined;
  /** The cache entries the main requests' view marks wrote, and the system head those requests keep (see their modules). */
  const viewEntries = new ViewEntries(undefined, report => {
    if (!active) return;
    writeCacheDiagnostic(active.dir, report);
    try { atomicWrite(join(active.dir, VIEW_ENTRIES_FILE), JSON.stringify(viewEntries.snapshot())); }
    catch { console.error(`OptChat could not write ${VIEW_ENTRIES_FILE}; after /reload the view is written to the cache again.`); }
  }), stableHead = new StableHead();
  let savedHead: SavedHead | undefined;
  /** Counts view captures (turn starts and refreshes): after one, the request is new from the view on. */
  let viewEpoch = 0;
  /** The operational records as rendered at the view's capture. They sit in the message that holds the view, so re-rendering
   * them mid-turn rewrote the turn's whole run; a record made since then is in its operational_state result. */
  let records: { epoch: number; text: string } | undefined;
  /** The situation digest (src/situation.ts) and the run it was last asked for: a run says it once, however often the view is rebuilt. */
  let situation: Situation | undefined;
  let situationWarmTimer: ReturnType<typeof setTimeout> | undefined;
  let runSeq = 0;
  let prompt = '';
  /** A compaction is a call like a turn (recipe §4): once a turn has built them, it gets the turns' system prompt and tools. */
  const shared = () => {
    if (active && !active.config.compactorFullPrompt) return { systemPrompt: LEAN_PROMPT, lean: true };
    if (!active || !prompt) return undefined;
    const on = new Set(pi.getActiveTools()), full = prompt.startsWith(TURN_PROMPT) ? PROMPT + prompt.slice(TURN_PROMPT.length) : prompt;
    return { systemPrompt: stateless(promptFor(full, active.config)).prompt,
      tools: pi.getAllTools().filter(tool => on.has(tool.name)).map(({ name, description, parameters }) => ({ name, description, parameters })),
      ...(main ? { model: main } : {}) };
  };
  let runStarted = false;
  let runAbortCause: RunAbortCause | undefined;
  let fault: string | undefined;
  /** Reports not yet in memory. `count`: how many subagent reports the text joins. `batch`: held while the rest of that spawn runs, not sent yet.
   * `steered`: last sent into a running turn, where Esc or a dequeue can clear it from Pi's queue unseen. `solo`: always sent as a message of
   * its own. `fromWake`: from a shell a wake started, so the turn it starts runs under the wake's fence, whoever spoke last. `members`: only on the transient bundle that carries several reports in one message; the reports stay here, each with its own receipt. */
  let reports: { text: string; count?: number; batch?: string; steered?: boolean; sentAt?: number; runIds?: string[]; workerRecovery?: boolean; awaitingProcessing?: boolean; observed?: boolean; responded?: boolean; solo?: boolean; fromWake?: boolean; members?: Report[] }[] = [];
  type Report = (typeof reports)[number];
  /** While every model the main agent could run on is out of quota, reports wait here instead of starting turns that would fail (see quota-hold.ts). */
  let outage: QuotaOutage<Report> | undefined;
  /** Sends reports to Pi one turn start at a time (src/report-dispatch.ts). */
  let reportDispatch: ReportDispatcher<Report> | undefined;
  let idle = () => true;
  const receipts = new Map<AgentMessage, string>();
  /** The bundles sent (text -> the reports it carries) and, for a bundle's message in this run, those reports: logged one by one, each under its own receipt. */
  const bundles = new Map<string, Report[]>();
  const BUNDLES_KEPT = 50;
  const bundled = new WeakMap<AgentMessage, Report[]>();
  /** Keep the original result for durable memory; `run` retains the bounded copy sent back to the model. */
  const fullToolResults = new WeakMap<AgentMessage, AgentMessage>();
  let checkpoints = Promise.resolve();
  let importing = false;
  let stopping = false;
  /** Whether the profile is in one of `allowed` phases (src/profile-phase.ts): the one test every feature uses to ask if it may act on the open profile. */
  const inPhase = (...allowed: ProfilePhase[]) => allowed.includes(profilePhase({ active: active !== undefined, remote: remote !== undefined || joined !== undefined,
    stopping, importing, importPending: () => {

      try { return active !== undefined && pendingImport(active.dir) !== undefined; } catch { return true; }
    } }));
  let importController: AbortController | undefined;
  let importTask: Promise<void> | undefined;
  let unmountNavigation: (() => void) | undefined;
  let board: WaitingBoard | undefined;
  let unmountBoard: (() => void) | undefined;
  let unmountFooter: (() => void) | undefined;
  let inspectorController: AbortController | undefined;
  const shortcut = inspectorShortcut();
  const title = new TabTitle();
  let working = false;
  let untitle: (() => void) | undefined;
  /** Wakes the main agent after a long idle when a cheap check finds work (heartbeatMinutes); interactive owner only. */
  let heartbeat: Heartbeat | undefined;
  let retroTimer: ReturnType<typeof setInterval> | undefined;
  /** The nightly dream's active lessons, frozen for the local day so the system prompt stays cacheable. */
  const dreamLessons = new DayFrozenLessons();
  let settledAt = Date.now();
  /** The open wake was already sent back once for a memory-line reply; a second one settles as it is. */
  let wakeRetried: WakeRetried = {};
  /** The mission's result lines when the running wake began, or was resumed by a reload (the earlier ones are in its record); undefined in a wake without a mission. */
  let missionResults: string[] | undefined;
  /** Output of the mission's `Numbers:` command at the last heartbeat tick. */
  let missionNumbers: string | undefined;
  /** The run's reply already went back once to check its unbacked claims; the next settle sends it, marked. */
  let claimRetried = false;
  /** That reply, when he already got it before the check. */
  let toldReply = '';
  const CLAIM_HISTORY = 400;
  const wakeWorkers = new WakeWorkers();
  let wakeWorkerTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeWorkerContext: ExtensionContext | undefined;
  let heldWakeMessages: AgentMessage[] = [];
  /** The operator's message that opened the turn; a turn sent back to check its claims keeps it. */
  let operatorOrder: string | undefined;
  const clearWakeWorkers = () => {
    if (wakeWorkerTimer) clearTimeout(wakeWorkerTimer);
    wakeWorkerTimer = undefined; wakeWorkerContext = undefined; wakeWorkers.clear(); heldWakeMessages = [];
  };
  /** The messages of the current run, read when it settles to report what a heartbeat wake did. */
  let turn: AgentMessage[] = [];
  const idleMinutes = () => Math.round((Date.now() - settledAt) / 60_000);
  /** How the last assistant message ended when it was not a normal stop: its stop reason, then its error. */
  const lastStopOf = (ctx: ExtensionContext) => {
    const last = ctx.sessionManager.getBranch().findLast(e => e.type === 'message' && e.message.role === 'assistant');
    const message = last?.type === 'message' && last.message.role === 'assistant' ? last.message : undefined;
    return message && message.stopReason !== 'stop' ? `${message.stopReason}${message.errorMessage ? `: ${oneLine(message.errorMessage).slice(0, 300)}` : ''}` : undefined;
  };
  const obligationSource = (a: Active) => ({
    commitments: readCommitments(a.dir),
    messages: readUnansweredMessages(a.dir),
    unansweredMinutes: a.config.unansweredMinutes,
    commitmentProjects: a.config.commitmentProjects,
  });
  /** What the heartbeat's cheap model reads: why the chat stopped, what still runs, the state and the newest memory lines. */
  const beatState = (ctx: ExtensionContext, a: Active, radar?: string) => {
    const now = Date.now(), age = (since: number) => { const m = Math.round((now - since) / 60_000); return m < 120 ? `${m} min` : `${Math.round(m / 60)} h`; };
    const lastStop = lastStopOf(ctx);
    const agents = a.children.ids.flatMap(id => a.children.live(id)?.info ?? []).map(r => `${r.id} ${r.state} for ${age(r.started)}: ${oneLine(r.task).slice(0, 160)}`);
    const jobs = runningShells(shells).map(j => `${j.id} running for ${age(j.started)}: ${oneLine(j.command).slice(0, 160)}`);
    return beatSnapshot({ view: a.memory.render(), state: renderOperationalContext(readOperationalState(join(a.dir, 'operational-state.json'))),
      idleMinutes: idleMinutes(), lastStop, agents, shells: jobs, plan: heartbeatPlan(a.config), task: readMission(a.dir, now)?.open[0], radar,
      obligations: liveObligations({ ...obligationSource(a), now }), refusals: activeRefusals(a.dir, now).map(rule => rule.topic) });
  };
  const showTitle = (ctx: ExtensionContext) => {
    const a = active;
    if (a) title.show(text => ctx.ui.setTitle(text), mainTitle(a.name, working, a.children.ids.length));
  };
  /** Journals written before batches held plain strings. */
  const isPendingReport = (s: unknown): s is string | { text: string; count?: number; awaitingProcessing?: boolean; fromWake?: boolean } =>
    typeof s === 'string' || record(s) && typeof s.text === 'string' && (s.count === undefined || typeof s.count === 'number')
      && (s.awaitingProcessing === undefined || typeof s.awaitingProcessing === 'boolean');
  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
  pi.registerFlag('optchat-profile', { description: 'OptChat profile (required for noninteractive sessions without a saved binding)', type: 'string' });
  pi.registerFlag('optchat-connect', { description: 'pi -p on a profile open in another Pi: auto (join it if busy, default), join (only join), off (error if busy)', type: 'string', default: 'auto' });
  pi.registerFlag('optchat-agent', { description: 'Open an existing background agent by exact ID in this terminal (TUI only; requires a running profile owner)', type: 'string' });
  const connectMode = () => {
    const mode = pi.getFlag('optchat-connect') ?? 'auto';
    const known = CONNECT_MODES.find(m => m === mode);
    if (!known) { process.exitCode = 1; throw new Error(`--optchat-connect must be ${CONNECT_MODES.join(', ')}; got ${String(mode)}`); }
    return known;
  };
  /** Pi exits 0 after an extension error; a pipeline must see a failed join. */
  const joinProfile = async (name: string) => {
    try { return await joinHeadless(profilePath(name)); }
    catch (error) { process.exitCode = 1; throw error; }
  };
  const required = () => { if (!active) throw new Error('Choose an OptChat profile first: /optchat profile'); return active; };
  const status = (ctx: ExtensionContext) => {
    const a = active;
    if (!a) { ctx.ui.setStatus('optchat', 'OptChat: choose profile'); return; }

    let note = '';
    try { note = importing ? ' · importing' : pendingImport(a.dir) ? ' · import paused: /optchat import' : ''; }
    catch { note = ' · import journal invalid'; }
    ctx.ui.setStatus('optchat', `OptChat: ${a.name} · ${a.memory.root.length} messages · ${a.memory.pending} pending · ${a.children.ids.length} agents${note}`);
  };

  const saveReports = () => { if (active) atomicWrite(join(active.dir, 'pending-reports.json'), JSON.stringify(reports, (key, value: unknown) => ['steered', 'sentAt', 'observed', 'responded'].includes(key) ? undefined : value)); };
  /** A report already journaled when the model first saw it: its replay is processed, not logged twice. */
  const isReplayedReport = (message: AgentMessage, receipt: string | undefined) => !!receipt?.startsWith(REPORT_RECEIPT) && message.role === 'user'
    && reports.some(r => r.awaitingProcessing && r.text === textContent(message.content))
    && !!active?.memory.root.some(e => e.receipt === receipt);
  /** A bundled message is logged as the reports it carries, each with its own receipt, and each leaves the journal once logged. */
  const logBundle = (a: Active, message: AgentMessage, carried: Report[]) => {
    try {
      for (const report of carried) {
        if (!reports.includes(report)) continue;
        logMessage(a.memory, { ...message, content: report.text } as AgentMessage, reportReceipt(report.text));
        reports = reports.filter(r => r !== report);
      }
    } finally { saveReports(); }
  };
  const flush = () => {
    if (!active) return;
    while (logged < run.length) {
      const message = run[logged];
      noticeOutside(active.memory);
      const carried = bundled.get(message);
      if (carried) { logBundle(active, message, carried); noticed = active.memory.root.length; receipts.delete(message); logged++; continue; }
      const receipt = receipts.get(message);
      if (!isReplayedReport(message, receipt)) logMessage(active.memory, message, receipt, fullToolResults.get(message), slack.memoryKey(message));
      noticed = active.memory.root.length;
      logged++;
      if (receipt && !receipt.startsWith(REPORT_RECEIPT)) active.inbox.acknowledge(receipt);
      receipts.delete(message);
      if (message.role === 'user') {
        const text = textContent(message.content), index = reports.findIndex(r => !r.batch && r.text === text);
        if (index >= 0 && !reports[index].awaitingProcessing && !reports[index].workerRecovery) { reports.splice(index, 1); saveReports(); }
      }
    }
  };


  const sendReport = (report: Report) => sendReports([report]);
  /** Reports that wait together go out together: what the quota hold keeps comes back as one delivery, so does a startup replay. */
  const sendReports = (items: Report[]) => dispatchReports(items.filter(report => !outage?.offer(report)));
  const dispatchReports = (items: Report[]) => {
    for (const report of items) report.sentAt = Date.now();
    if (reportDispatch) reportDispatch.pushAll(items); else for (const report of items) sendToPi(report, idle());
  };
  /** A report that must not share its message: a wake waits on it by its text, its turn runs under a wake's fence, or it is an instruction rather than news. */
  const travelsAlone = (report: Report) => !!report.solo || !!report.fromWake || !!report.awaitingProcessing || !!report.workerRecovery || report.batch !== undefined
    || !!report.runIds && !!heartbeat?.waking || wakeWorkers.hasReport(report.text);
  const packWaiting = (waiting: Report[]) => packReports(waiting, travelsAlone, (members, text, count): Report => ({ text, count, members }));
  const sendToPi = (report: Report, fromIdle: boolean) => {
    const { text, count } = report;
    for (const carried of report.members ?? [report]) { carried.steered = !fromIdle; carried.sentAt = Date.now(); }
    if (report.members) {
      bundles.set(text, report.members);
      for (const key of [...bundles.keys()].slice(0, -BUNDLES_KEPT)) bundles.delete(key);
    }
    if (report.members || report.runIds) slack.reportedJobs(text, report.members ?? [report]);
    if (prompt) pi.sendMessage<ReportDetails>({ customType: REPORT_TYPE, content: text, display: true, details: { count } }, { triggerTurn: true, deliverAs: 'steer' });
    else pi.sendUserMessage(text, { deliverAs: 'steer', expandPromptTemplates: false });
  };
  const deliverReport = async (text: string, { once = false, count, runIds, workerRecovery, fromWake, quiet = false }: { once?: boolean; count?: number; runIds?: string[]; workerRecovery?: boolean; fromWake?: boolean; quiet?: boolean } = {}) => {
    const receipt = reportReceipt(text);
    if (once && (active?.memory.root.some(e => e.receipt === receipt) || reports.some(r => r.text === text))) return;



    if (quiet && !stopping && active && idle() && !(runIds && heartbeat?.waking)) {
      logMessage(active.memory, { role: 'user', content: text, timestamp: Date.now() }, receipt);
      pi.sendMessage<ReportDetails>({ customType: REPORT_TYPE, content: text, display: true }, { triggerTurn: false });
      return;
    }
    if (runIds && heartbeat?.waking) {
      wakeWorkers.queued(text, runIds);
      if (wakeWorkerContext) watchWakeWorkers(wakeWorkerContext);
    }
    const report = { text, count, ...runIds ? { runIds } : {}, ...workerRecovery ? { workerRecovery } : {}, ...fromWake ? { fromWake } : {},
      ...wakeWorkers.hasReport(text) ? { awaitingProcessing: true } : {} };
    reports.push(report); saveReports();
    if (!stopping) sendReport(report);
  };
  const holdReports = (batch: string, texts: string[]) => {
    reports = [...reports.filter(r => r.batch !== batch), ...texts.length ? [{ text: texts.join('\n\n'), count: texts.length, batch }] : []];
    saveReports();
  };
  /** Today's dream summary, once; a failure to read it is shown instead of breaking the turn. */
  const briefDream = (ctx: ExtensionContext) => {
    try { return morningSummary(); }
    catch (error) { ctx.ui.notify(`Could not read the nightly dream summary: ${errorText(error)}`, 'warning'); return undefined; }
  };
  /** A wake runs on the profile's wakeModel (a routine idle turn needs no main-model price); the main model comes back when it settles. */
  const wakeHost = (ctx: ExtensionContext, profile = active?.name): WakeHost<Model<Api>> => ({
    switching: (model, switching) => pi.events.emit('optchat:wake-model', { profile, provider: model.provider, model: model.id, active: switching }),
    current: () => ctx.model, find: (provider, model) => ctx.modelRegistry.find(provider, model), setModel: model => pi.setModel(model),
    thinking: () => pi.getThinkingLevel(), setThinking: level => pi.setThinkingLevel(level), notify: (text, level) => ctx.ui.notify(text, level) });
  /** `models.md` as the prompt carries it: read again only for another profile or once the cache is cold, so a rewrite never costs a warm one. */
  let table: { dir: string; text: string } | undefined;
  const realOn = (ctx: ExtensionContext) => (choice: ModelChoice) => realChoice(ctx.modelRegistry, choice);
  let wakeReloadTimer: ReturnType<typeof setTimeout> | undefined;
  const watchWakeReload = (ticket: string, ctx: ExtensionContext, profile: Active) => {
    if (wakeReloadTimer) clearTimeout(wakeReloadTimer);
    const deadline = heartbeat?.reloadDeadline(ticket) ?? Date.now();
    wakeReloadTimer = setTimeout(() => {
      wakeReloadTimer = undefined;
      if (active !== profile || stopping || !heartbeat?.releaseReload(ticket, 'not-verified')) return;
      selfReload.expire(ticket, ctx);
      const note = '[OptChat heartbeat] The self-reload continuation was not observed within its deadline. Inspect the persisted ticket and current state; do not repeat the reload or any other effect. Continue the same wake only after reconciling its outcome.';
      ctx.ui.notify('Wake continuation not verified; recovering the same wake without replaying reload.', 'warning');
      void deliverReport(note).catch(error => ctx.ui.notify(`Wake recovery could not be delivered: ${errorText(error)}`, 'error'));
    }, Math.max(0, deadline - Date.now()));
    wakeReloadTimer.unref?.();
  };
  let rotateTimer: ReturnType<typeof setTimeout> | undefined;
  const rotateSessionWhenIdle = (ctx: ExtensionContext) => {
    clearTimeout(rotateTimer);
    rotateTimer = setTimeout(() => {
      try {
        const busy = stopping || !active || !ctx.isIdle() || working || reports.length > 0 || !!importing || pendingImport(active.dir) !== undefined || active.children.active
          || workingShells(shells).some(job => !job.durable) || heartbeat?.awaitingReload === true || heldWakeMessages.length > 0 || !!approvals?.pendingFor(active.sessionId).length;
        const reason = rotationDue({ file: ctx.sessionManager.getSessionFile(), parentCommand: parentCommand(), limitMb: rotationLimitMb(), busy, merged: mergedCode() });
        if (reason) { ctx.ui.notify(reason, 'warning'); slack.stop(); ctx.shutdown(); return; }
        rotateSessionWhenIdle(ctx);
      } catch (error) { console.error(`OptChat session rotation skipped: ${error instanceof Error ? error.message : String(error)}`); }
    }, SESSION_ROTATE_DELAY_MS);
    rotateTimer.unref?.();
  };
  const startHeartbeat = (ctx: ExtensionContext, profile: Active) => {
    const own = () => active === profile ? profile : undefined;
    const reloadTicket = reloadLease(ctx, profile.name);
    heartbeat = new Heartbeat({ dir: profile.dir, now: Date.now,
      minutes: () => {
        const configured = own()?.config.heartbeatMinutes ?? 0;
        return configured > 0 && hasOpenTask(profile.dir, Date.now()) ? Math.min(configured, MISSION_MINUTES) : configured;
      },
      pace: base => {
        const config = own()?.config, current = main ?? (ctx.model && { provider: ctx.model.provider, model: ctx.model.id });
        const provider = config && (wakeModelFor(config, current) ?? current)?.provider;
        return config && paceWakeMinutes(base, config, provider, readQuotaState(), readQuotaHistory(profile.dir), Date.now());
      },
      maxWakes: () => own()?.config.heartbeatWakes ?? 0, always: () => own()?.config.heartbeatAlways ?? false,
      paused: () => own()?.config.heartbeatPaused ?? false,
      busy: () => stopping || !own() ? 'closed' : working || !idle() ? 'working' : reports.length ? 'reports queued' : importing || pendingImport(profile.dir) ? 'importing' : undefined,
      queued: () => hasOpenTask(profile.dir, Date.now()),

      radar: async () => {
        const argv = own()?.config.heartbeatRadar, command = own() && readMission(profile.dir, Date.now())?.numbers;
        const [text, numbers] = await Promise.all([argv && runRadarFresh(argv, () => loadConfig(profile.dir).heartbeatRadar), command ? readNumbers(command) : undefined]);
        missionNumbers = numbers;
        if (text === undefined) return undefined;
        try { atomicWrite(join(profile.dir, 'radar.md'), `${text}\n`); } catch (error) { ctx.ui.notify(`Heartbeat could not save radar.md: ${errorText(error)}`, 'warning'); }
        return text;
      },
      check: radar => own() ? checkBeat(ctx.modelRegistry, modelFor(profile.config, 'compactor', main), beatState(ctx, profile, radar),
        message => profile.usage.compression(message, 'heartbeat', profile.sessionId)) : Promise.reject(new Error('profile closed')),
      preTriage: (radar, previousRadarDigest, dueState) => {
        const current = own();
        if (!current) return { decision: 'react', reason: 'profile closed' };
        return preTriage({
          radar,
          previousRadarDigest,
          queued: hasOpenTask(current.dir, Date.now()),
          lastStop: lastStopOf(ctx),
          commitments: readCommitments(current.dir),
          dueState,
          runningAgents: current.children.ids.flatMap(id => current.children.live(id)?.info ?? []).length,
          runningShells: workingShells(shells).length,
          now: Date.now(),
        });
      },

      route: blocks => {
        const model = main ?? (ctx.model && { provider: ctx.model.provider, model: ctx.model.id });
        const config = own()?.config;
        if (!config) return undefined;
        const state = readQuotaState();
        return pickWakeRoute(wakeRoutes(config, model, knownProviders(state, blocks), pi.getThinkingLevel()).map(realOn(ctx)), state, blocks, Date.now(),
          choice => !!ctx.modelRegistry.find(choice.provider, choice.model));
      },

      triage: () => {
        const triage = own()?.config.wakeTriage;
        if (!triage) return undefined;
        return { buildMinutes: hasOpenTask(profile.dir, Date.now()) ? Math.min(triage.buildMinutes, MISSION_MINUTES) : triage.buildMinutes, areas: profile.crew.areas(), lastStop: lastStopOf(ctx), commitments: readCommitments(profile.dir), commitmentProjects: profile.config.commitmentProjects };
      },

      patrol: () => {
        const plan = own()?.config.specialistPatrol;
        if (!plan) return undefined;
        return createPatrol({ plan, dir: profile.dir, specialists: () => profile.crew.specialists(), runs: () => profile.children.runs(),
          spawn: (task, cwd) => profile.children.spawn([task], cwd), escalate: (project, line) => heartbeat?.escalate(project, line) });
      },
      obligations: () => { const a = own(); return a ? obligationSource(a) : {}; },
      wakeSweep: async signal => {
        if (own()?.config.heartbeatSweep === false) return [];
        const { lines, warnings } = await collectWakeSweep(readCommitments(profile.dir), Date.now(), undefined, signal);
        if (warnings.length && own() && !signal.aborted) ctx.ui.notify(`Wake sweep: ${warnings.join('; ')}`, 'warning');
        return [...lines, ...warnings.map(warning => `Wake sweep incomplete: ${warning}`)];
      },
      wake: (beat, radar, choice) => {
        wakeRetried = {}; clearWakeWorkers();
        const dream = briefDream(ctx);
        const runs = lastRunsOf(profile.children.runs(), Date.now()), areas = profile.crew.areas();
        const handed = (signal: Signal) => { const specialist = areaNamed(areas, signal.project)?.slug; return { ...signal, specialist, lastRun: specialist && runs[specialist]?.id }; };
        const note = beat.signals?.length ? crewWakeNote(beat.signals.map(handed))
          : profile.config.managerMode ? crewWakeNote() : '';
        const instructions = profile.config.heartbeatInstructions;
        const top = beat.obligations ?? liveObligations({ ...obligationSource(profile), now: Date.now() });
        const pace = paceWakeNote(paceForecasts(readQuotaHistory(profile.dir), Date.now()));
        const refused = activeRefusals(profile.dir, Date.now()).map(rule => rule.topic);
        const parked = parkedTakeoverNote(profile.children.runs(), Date.now());
        archiveDone(profile.dir);
        const mission = readMission(profile.dir, Date.now());
        missionResults = mission?.results;
        const body = mission && missionWakeText({ path: missionFile(profile.dir), mission, idleMinutes: idleMinutes(), plan: heartbeatPlan(profile.config), numbers: missionNumbers,
          grants: missionGrants(readOperationalState(join(profile.dir, 'operational-state.json')), mission.scope, Date.now()), obligations: top,
          signals: [...beat.signals?.length ? [note] : [], ...beat.sweep ?? []].join('\n'), ...beat.model ? { check: { model: beat.model, suggests: beat.text } } : {} });
        const text = wakeTurn(body !== undefined ? withWakeNotes(body, pace, parked) : composeWakeBody(beat.trigger, () => signalWakeText(idleMinutes(), heartbeatPlan(profile.config), note, instructions, top),
          () => wakeText(beat.text, beat.model ?? 'compactor', idleMinutes(), heartbeatPlan(profile.config), radar, instructions, top), note, pace, parked, beat.sweep), previousWake(profile.dir), body === undefined && beat.unchanged, instructions)
          + (refused.length ? `\nOperator refused these wake topics; do not propose them:\n${refused.map(topic => `- ${topic}`).join('\n')}` : '');
        const target = choice ? (choice.provider === main?.provider && choice.model === main.model ? undefined : choice) : wakeModelFor(profile.config, main, realOn(ctx));
        wakeOn(profile.dir, target, wakeHost(ctx)).catch(error => ctx.ui.notify(`Wake model switch failed: ${errorText(error)}`, 'warning'))
          .then(() => deliverReport(dream ? `${text}\nLast night's dream, to pass on in your report as these three lines:\n${dream}` : text))
          .catch(error => { void wakeOff(profile.dir, wakeHost(ctx)).catch(() => undefined); ctx.ui.notify(`Heartbeat could not wake the agent: ${errorText(error)}`, 'error'); }); },
      note: text => ctx.ui.notify(text, 'warning'),
      onSuppressed: reason => { if (own()) void slack.send(`Wake suprimido: ${reason}`, null, 'wakes').catch(error => ctx.ui.notify(`Wake suppression log failed: ${errorText(error)}`, 'warning')); },
      setTimer: (run, ms) => setTimeout(run, ms).unref(),
      clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) }, reloadTicket);
    if (reloadTicket && heartbeat.wokeAt !== undefined) { missionResults = readMission(profile.dir, heartbeat.wokeAt)?.results; watchWakeReload(reloadTicket, ctx, profile); }
    settledAt = Date.now(); heartbeat.arm();

    if (retroTimer) clearInterval(retroTimer);
    retroTimer = setInterval(() => {
      const at = own()?.config.dailyRetro;
      if (!at || at === 'off' || stopping || working || !idle() || reports.length) return;
      const now = Date.now();
      if (!retroDue(profile.dir, now, at)) return;
      try { markRetro(profile.dir, now); } catch (error) { ctx.ui.notify(`Daily retro could not be recorded: ${errorText(error)}`, 'warning'); return; }
      const tasks = Array.from(profile.children.history.records.values(), ({ id, task, state, ended, patrol }) => ({ id, title: goalOf(task), state, ended, patrol }));
      const forge = prepareRetroForge(profile.dir, { toolDir: own()?.config.forgeToolDir?.trim(), now, tasks },
        error => ctx.ui.notify(`Daily retro could not save skill proposals: ${errorText(error)}`, 'warning'));
      void deliverReport(retroPrompt(new Date(now).toLocaleDateString('sv-SE'), machineService()?.insights(24 * 3_600_000, now), forge, ladderProposalLines(profile.dir, now, profile.config.autonomyLadder),
        { friction: frictionOfDay(profile.memory.root, now, i => profile.memory.isHidden(i)), blocked: blockedOfDay(readExecLog(profile.dir), now), home: machineService()?.houseReport(), clarity: clarityLines(readDay(profile.dir, now - 86_400_000)) })).catch(error => ctx.ui.notify(`Daily retro could not start: ${errorText(error)}`, 'error'));
    }, 60_000);
    retroTimer.unref?.();
  };
  /** The machine sampler: one per main session, never in workers (they do not load this extension). Alerts reach the main agent like a shell's. */
  const startMachineSense = (ctx: ExtensionContext, memory: unknown) => {
    if (ctx.mode === 'print' || ctx.mode === 'json' || bot || !MACHINE_PLATFORMS.includes(process.platform) || process.env.OPTCHAT_HOST_PROBES === 'off') return;
    const service = MachineService.start({ agentDir: getAgentDir(), lowerOwn: () => process.platform === 'win32' && (active?.config.machineLower ?? true),
      notify: text => { if (!stopping && active?.memory === memory) void deliverReport(text).catch(error => ctx.ui.notify(`Machine alert could not be delivered: ${errorText(error)}`, 'error')); },
      surveyFailed: error => logBackgroundFailure(active?.dir ?? machineDir(), 'machine survey', error),
      runs: () => active?.children.runs().map(run => ({ id: run.id, started: run.started })) ?? [] });
    const handles = new Map<string, number>();
    shells.setLifecycleObserver({
      began: job => { handles.set(job.id, service.sense.began({ id: job.id, command: job.command, mode: job.mode, agent: job.owner?.startsWith('agent ') ? job.owner : undefined }, job.started)); },
      ended: job => { const handle = handles.get(job.id); if (handle !== undefined) service.sense.ended(handle); handles.delete(job.id); },
    });
  };
  /** What changed on the PC and in the harness, said at the start of a turn (the `situationDigest` setting); one per main session. */
  const startSituation = (ctx: ExtensionContext, dir: string) => {
    if (ctx.mode === 'print' || ctx.mode === 'json' || process.env.OPTCHAT_HOST_PROBES === 'off') return;
    if (situationWarmTimer) clearTimeout(situationWarmTimer);
    situation?.close();
    const current = situation = new Situation({ stateFile: join(dir, 'situation-state.json'), logFile: join(dir, 'situation-digest.jsonl'),
      collector: new Collector(realSources({ agentDir: getAgentDir(), machine: () => machineService()?.sense.now(),
        work: () => ({ agents: active?.children.working.length ?? 0, shells: runningShells(shells).length }) })) });
    situationWarmTimer = setTimeout(() => { situationWarmTimer = undefined; if (situation === current && !stopping) void current.warm(); }, 250);
    situationWarmTimer.unref?.();
  };
  const stop = async (reason?: string) => {
    if (situationWarmTimer) clearTimeout(situationWarmTimer); situationWarmTimer = undefined;
    situation?.close(); situation = undefined;
    machineService()?.stop(); shells.setLifecycleObserver(undefined);
    heartbeat?.disarm(); heartbeat = undefined; clearWakeWorkers();
    outage?.close(); outage = undefined;
    reportDispatch?.close(); reportDispatch = undefined;
    if (wakeReloadTimer) clearTimeout(wakeReloadTimer); wakeReloadTimer = undefined;
    if (retroTimer) clearInterval(retroTimer); retroTimer = undefined;
    for (const unwatch of unwatchWork.splice(0)) unwatch();
    remote?.close(); remote = undefined; joined?.close(); joined = undefined;
    inspectorController?.abort(); unmountNavigation?.(); unmountNavigation = undefined; unmountBoard?.(); unmountBoard = undefined; unmountFooter?.(); unmountFooter = undefined; board?.close(); board = undefined;
    stopping = true; importController?.abort(); await importTask?.catch(() => {});
    const handOff = reason === 'reload' && active !== undefined;
    if (handOff) handOffShells(shells, active!.name);
    else { await shells.close(); shells.setReporter(undefined); }
    if (!active) return;
    const old = active;
    try {
      await closeWindows?.(); closeWindows = undefined;
      await recovery;
      await old.children.close(); await old.crew.closeAll(); if (!handOff) shells.clear(); flush(); if (!pendingImport(old.dir)) old.inbox.recover(old.memory);
      await old.sync.close(); await old.memory.close(reason === 'reload' ? 'reload' : reason ? 'shutdown' : 'memory_close'); await checkpoints;
      await checkpoint(old.dir);
    } finally {
      await old.crew.closeAll(); await old.memory.close(); old.usage.close(); await old.unlock(); active = undefined;
      run = []; previous = []; sent = undefined; carried = undefined; outside = []; noticed = 0; logged = 0; keep = 0; view = undefined; focusView = undefined; lastRequestAt = undefined; runStarted = false; receipts.clear(); prompt = ''; idle = () => true;
      records = undefined;
      untitle?.(); untitle = undefined; title.clear(); working = false;
    }
  };
  const CONNECT = 'Start a connected subagent conversation here', BACK = 'Back';
  const chooseProfile = async (ctx: ExtensionContext): Promise<string | undefined> => {

    if (ctx.mode !== 'tui') return undefined;
    const names = listProfiles(), last = lastProfile();
    if (last) names.sort((a, b) => Number(b === last) - Number(a === last));
    const selected = await ctx.ui.select('OptChat profile', [...names, '+ Create profile']);
    if (selected !== '+ Create profile') return selected;
    const name = (await ctx.ui.input('New profile name', 'work or personal'))?.trim();
    if (!name) return undefined;
    createProfile(name); return name;
  };
  const openProfile = async (name: string, ctx: ExtensionContext) => {
    if (bot && name !== process.env.OPTCHAT_PROFILE) throw new Error('A Slack bot cannot switch profiles.');
    const dir = profilePath(name);
    if (!existsSync(dir)) throw new Error(`Profile ${name} does not exist. Use /optchat profile to create it.`);
    const unlock = await holdProfile(storeFor(dir), dir, name, `${name} · PID ${process.pid} · ${hostname()} · ${ctx.cwd}`, warning => ctx.ui.notify(warning, 'warning'));
    let openingMemory: Memory | undefined;
    try {
      const config = loadConfig(dir);
      main = ctx.model && { provider: ctx.model.provider, model: ctx.model.id };
      const sessionId = ctx.sessionManager.getSessionId();

      const usage = spanned('open:usage', () => new UsageLedger(dir, { warm: true }));
      const operations = new OperationJournal(dir);
      const metrics = new PerformanceMetrics();
      const outputs = new OutputContext(new OutputStore(dir, sessionId));
      spanned('open:backfill', () => usage.backfill(ctx.sessionManager.getEntries(), sessionId));
      const pending = join(dir, 'pending-reports.json');
      const saved: unknown = existsSync(pending) ? JSON.parse(readFileSync(pending, 'utf8')) : [];
      if (!Array.isArray(saved) || !saved.every(isPendingReport)) throw new Error('Invalid pending report journal.');
      let diagnosticsFailed = false;
      const listed = closedConflictsOf(dir, warning => ctx.ui.notify(warning, 'warning'));
      let opened: Memory | undefined;
      const credited = misattributed(i => opened?.root[i]?.kind);
      const closed = () => [...listed(), credited];
      const compress = createCompressor(ctx.modelRegistry, level => compactorFor(config, main, level), (message, attribution) => {
        usage.compression(message, 'compactor', sessionId, attribution);
        status(ctx);
      }, () => config.summaryAcceptBytes, shared, diagnostic => {
        try { writeCompactorDiagnostic(dir, diagnostic); }
        catch (error) { if (!diagnosticsFailed) { diagnosticsFailed = true; ctx.ui.notify(`Could not save compactor diagnostics: ${errorText(error)}`, 'warning'); } }
      }, undefined, () => ({ sessionId, recoveryIncidentId: recoveryIncidents.get(sessionId) }), closed);
      const memory = await spanned('open:memory', () => Memory.open(memoryDirectory(dir), Object.assign(async (input: Compression, signal: AbortSignal) => {
        const started = performance.now();
        try { return await compress(input, signal); }
        finally { metrics.record('compaction', performance.now() - started); }
      }, { route: compress.route }), warning => ctx.ui.notify(warning, 'error'), memoryViewBudget(config.contextBudgetK, config.memoryViewKB * 1000), undefined, undefined, DEFER));
      openingMemory = memory;
      opened = memory;
      void cleanClosedOnce(dir, memory, closed()).then(changed => { if (changed) ctx.ui.notify(`OptChat rewrote ${changed} memory lines that cited closed conflicts.`, 'info'); },
        error => ctx.ui.notify(`Could not clean closed conflicts from memory: ${errorText(error)}`, 'warning'));
      const inbox = new Inbox(dir);
      const recovered = pendingImport(dir) ? 0 : spanned('open:inbox', () => inbox.recover(memory));
      if (recovered) ctx.ui.notify(`Recovered ${recovered} unanswered inputs into ${name}'s memory. Ask to continue them when ready.`, 'info');

      const crewCompress = createCompressor(ctx.modelRegistry, () => modelFor(config, 'compactor', main), (message, attribution) => {
        usage.compression(message, 'crew', sessionId, attribution);
      }, () => config.summaryAcceptBytes, () => undefined);
      const crew = spanned('open:crew', () => new Crew(join(dir, 'crew'), {
        compress: Object.assign(pauseOnApiKey(crewCompress, () => resolveModel(ctx.modelRegistry, modelFor(config, 'compactor', main))?.provider, provider => quotaPlan(provider)), { route: crewCompress.route }),
        warn: text => ctx.ui.notify(text, 'warning'), note: text => ctx.ui.notify(text, 'info') }));
      const children = spanned('open:children', () => new Children(memory, ctx.modelRegistry, () => modelFor(config, 'subagent', main), () => `${instructions(dir)}\n\n${IMPORT_GUIDANCE}\n\n${renderOperationalContext(readOperationalState(join(dir, 'operational-state.json')))}`,
        deliverReport, text => ctx.ui.notify(text, 'error'), dir, { parentSession: sessionId, usage, operations, recoveryEvent, recoveryIncident: sessionId => recoveryIncidents.get(sessionId), shells, events: pi.events,
          unattendedWake: () => isUnattended(runContext, !!heartbeat?.waking), operatorTurn: () => operatorTurn, runContext: () => runContext, orderGrant: effect => grantFor(effect, true), productionHosts: () => config.productionHosts,
          onTiming: event => { if (event.durationMs !== undefined && (event.phase === 'open' || event.phase === 'settle')) metrics.record(event.phase === 'open' ? 'child_open' : 'settle', event.durationMs); }, builtins: () => loadedBuiltins(pi), settings: () => config, hold: holdReports, profileInstructions: () => instructions(dir),
          summarizeHandoff: createHandoffSummarizer(ctx.modelRegistry, () => modelFor(config, 'compactor', main), message => usage.compression(message, 'compactor', sessionId)),
          route: kind => routeFor(kind, main, workerRoutes(config)), kindRoutes: kind => choicesFor(kind, workerRoutes(config)), ceiling: () => config.workerCeiling, crew, onRunEnd: run => commitments.runEnded(run), said: (run, talk, text) => { if (existsSync(join(dir, 'assistant.json'))) slack.say(run, talk, text); }, ranShell: (id, output) => showReview(output, { agent: id }),
          escalated: (project, id) => { const item = readCommitments(dir).find(found => found.id === id); if (item) heartbeat?.escalate(project, escalationNote(item, project)); },
          quotaBlock: (provider, model) => routeBlock(readQuotaState(), provider, model, Date.now()),
          quotaState: readQuotaState,
          onPark: ids => wakeWorkers.release(ids) }));
      outage?.close();
      reportDispatch?.close();
      reportDispatch = new ReportDispatcher<Report>({ idle: () => ctx.isIdle(), send: sendToPi,
        // external: Pi does not expose refused sends to extensions.
        pack: packWaiting, gatherMs: REPORT_GATHER_MS,
        failed: (report, attempt, giveUp) => {
          for (const carried of report.members ?? [report]) carried.sentAt = undefined;
          ctx.ui.notify(giveUp ? `A report did not start a turn after ${attempt} tries; it stays journaled and is delivered at the next start.`
            : 'A report did not start a turn; sending it again.', 'warning');
        } });
      outage = new QuotaOutage<Report>({ now: () => Date.now(),


        until: learned => {
          const model = main ?? (ctx.model && { provider: ctx.model.provider, model: ctx.model.id }), own = active?.config;
          if (!model || !own) return undefined;
          const state = readQuotaState();
          const routes = wakeRoutes(own, model, knownProviders(state, learned), pi.getThinkingLevel()).map(realOn(ctx));
          const decision = pickWakeRoute(routes, state, learned, Date.now(), choice => !!ctx.modelRegistry.find(choice.provider, choice.model));
          return decision?.choice ? undefined : decision?.until;
        },
        answerFirst: () => slack.answerComing,
        notice: text => ctx.ui.notify(text, 'warning'),
        send: items => { if (active?.memory === memory && !stopping) dispatchReports(items.filter(item => reports.includes(item))); },
        setTimer: (run, ms) => setTimeout(run, Math.min(ms, 2 ** 31 - 1)).unref(),
        clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) });
      const mapped = saved.map(s => typeof s === 'string' ? { text: s } : { text: s.text, count: s.count, awaitingProcessing: s.awaitingProcessing, fromWake: s.fromWake });
      if (mapped.some(r => !r.awaitingProcessing)) {
        const loggedReports = new Set<string>();
        for (const e of memory.root) if (e.receipt) loggedReports.add(e.receipt);
        reports = mapped.filter(r => r.awaitingProcessing || !loggedReports.has(reportReceipt(r.text)));
      } else {
        reports = mapped;
      }
      atomicWrite(pending, JSON.stringify(reports));
      if (!bot) rememberProfile(name);
      const sync = new Sync({ profile: name, dir, memory, statusFile: join(bot ? dir : dataHome(), 'status.md'), model: () => main && `${main.provider}/${main.model}`,
        status: () => !!bot || config.syncStatus, optmem: () => !bot && config.syncOptMem, aimemory: () => !bot && config.syncAiMemory, warn: text => ctx.ui.notify(text, 'warning') });
      active = { name, dir, config, memory, focus: new Focus(), inbox, children, crew, usage, operations, sessionId, sync, outputs, metrics, unlock }; fault = undefined; idle = () => ctx.isIdle();
      for (const unwatch of unwatchWork.splice(0)) unwatch();
      const shellSource = { subscribe: (l: () => void) => shells.subscribe(l), snapshot: () => shells.list() };
      const agentSource = { subscribe: (l: () => void) => children.subscribe(l), snapshot: () => children.working };
      unwatchWork.push(work.watchShells(shellSource), work.watchAgents(agentSource));
      if (bot) syncTools(config);
      void sync.now();
      board?.close();
      board = new WaitingBoard({
        requiresExplicitRecovery: id => children.requiresExplicitRecovery(id), parkOpening: id => children.parkOpening(id),
        runs: () => children.runs(), live: id => { const run = children.live(id); return run && { updated: run.updated, toolAt: run.toolAt, busy: run.tools.size > 0, lastTool: run.lastTool }; }, shells: () => shells.list(),
        waiting: () => active ? [...approvals?.pendingFor(active.sessionId).map((p): WaitItem => ({ text: `aprovação: ${p.summary}`, id: p.token, choices: ['aprovar', 'negar'] })) ?? [], ...stillWaiting(boardWaiting(readCommitments(active.dir), Date.now()), readWatch(active.dir))] : [],
      }, pi.events);
      board.requestState();
      if (ctx.mode === 'tui' && config.panels) {
        const boardNav = new BoardNavigation(board), customEditor = Boolean(ctx.ui.getEditorComponent());

        unmountNavigation = mountNavigation(ctx, children, memory, shortcut, page => { void inspect(ctx, page); }, shells, boardNav, ctx.hasUI);
        unmountBoard = mountWaitingBoard(ctx, board, shortcut, boardNav);
        unmountFooter = mountFooter(ctx, { spend: () => active ? active.usage.summary('Today', active.sessionId).total.cost.total : undefined, quotaState: () => readQuotaState(), hint: `${customEditor ? '' : '↓ painéis · '}${shortcut}`, events: pi.events, thinking: () => pi.getThinkingLevel() });
      }
      // external: Pi print and JSON runs exit after their prompt.
      if (ctx.mode !== 'print' && ctx.mode !== 'json') closeWindows = await spanned('open:windows', () => serveWindows(dir, children, () => inPhase('open'), deliverReport));
      untitle = children.subscribe(() => showTitle(ctx)); showTitle(ctx);
      status(ctx);
      ctx.ui.notify(`${brand} · ${name} · ${memory.root.length} messages\nCompactor: ${roleModel(config, 'compactor', main)}`, 'info');

      if (adoptedProfile !== undefined && adoptedProfile !== name) {
        ctx.ui.notify(`Stopped ${runningShells(shells).length} background shells that ${adoptedProfile} left running across the reload.`, 'warning');
        await shells.close(); shells.clear();
      }
      adoptedProfile = undefined;
      shells.setReporter(shellReporter({
        live: () => !stopping && active?.memory === memory,
        main: (text, once, job) => deliverReport(text, { once, fromWake: job.wake, ...once && wakeWorkers.owns(job.id) ? { runIds: [job.id] } : {} }),
        agent: (id, text) => children.shellNotice(id, text),
        failed: (what, job, error) => ctx.ui.notify(`Could not ${what} ${job.id}: ${errorText(error)}`, 'error'),
        ended: job => showReview(job.output, job),
      }));
      try { spanned('open:shells', () => resumeDurableShells(shells, shellSettings)); } catch (error) { ctx.ui.notify(`Could not follow durable shells again: ${errorText(error)}`, 'error'); }
      startMachineSense(ctx, memory);
      startSituation(ctx, dir);
      const queuedReports = [...reports];
      if (!pendingImport(dir)) {
        const recover = (work: Promise<void>, what: string) => work.catch(error => ctx.ui.notify(`${what}: ${errorText(error)}`, 'error'));

        recovery = Promise.all([recover(children.recoverHandoffs(), 'Handoff recovery'), recover(children.reportExplicitRecovery(), 'Reporting workers requiring explicit recovery'), ...ctx.mode === 'tui' ? [recover(children.resumeCutOff(), 'Resuming subagents'), recover(Promise.resolve().then(() => children.resumeParked()), 'Re-arming workers parked for quota')] : []]).then(() => {});
      }
      setImmediate(() => { if (active?.memory === memory && !pendingImport(dir)) sendReports(queuedReports); });

      await wakeOff(active.dir, wakeHost(ctx)).catch(error => ctx.ui.notify(`Could not restore the main model after the wake: ${errorText(error)}`, 'error'));
      if (ctx.mode === 'tui') { startHeartbeat(ctx, active); rotateSessionWhenIdle(ctx); }
    } catch (error) {
      await closeWindows?.(); closeWindows = undefined;
      untitle?.(); untitle = undefined; title.clear();
      if (active && active.memory === openingMemory) {
        unmountNavigation?.(); unmountNavigation = undefined;
        await active.sync.close(); await active.children.close(); active = undefined;
      }
      await openingMemory?.close();
      await unlock(); throw error;
    }
  };

  pi.on('session_start', async (_event, ctx) => {
    stopping = false;
    const entries = ctx.sessionManager.getEntries();
    const saved = entries.findLast(e => e.type === 'custom' && e.customType === binding);
    const boundName = saved?.type === 'custom' && record(saved.data) && typeof saved.data.name === 'string' ? saved.data.name : undefined;

    const settled = boundName !== undefined && entries.some(e => e.type === 'message' || e.type === 'custom_message');
    const flag = pi.getFlag('optchat-profile');
    try {
      if (boundName && typeof flag === 'string' && flag !== boundName) throw new Error(`Session belongs to ${boundName}; cannot resume it as ${flag}.`);

      const preset = ctx.mode === 'tui' ? process.env.OPTCHAT_PROFILE?.trim() || undefined : undefined;
      const agentId = pi.getFlag('optchat-agent');
      if (agentId !== undefined) {
        if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('--optchat-agent requires an exact agent ID');
        if (ctx.mode !== 'tui') { process.exitCode = 1; throw new Error('--optchat-agent requires interactive Pi (not print, JSON or RPC mode)'); }
        if (settled) throw new Error('This session already contains a main conversation. Open the agent in a fresh Pi session.');
        const name = boundName ?? (typeof flag === 'string' ? flag : preset);
        if (!name) throw new Error('--optchat-agent needs a profile: pass --optchat-profile or set OPTCHAT_PROFILE');
        remote = await openConnectedWindow(pi, ctx, name, text => title.show(t => ctx.ui.setTitle(t), text), agentId);
        fault = undefined;
        for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
        return;
      }
      let name = boundName ?? (typeof flag === 'string' ? flag : preset ?? await chooseProfile(ctx));
      if (bot && name) ensureProfile(name);
      // external: Pi JSON and RPC modes stream their own events.
      const connect = ctx.mode === 'print' ? connectMode() : 'off';
      if (connect === 'join' && !name) { process.exitCode = 1; throw new Error('--optchat-connect join needs a profile: pass --optchat-profile'); }
      for (;;) {
        if (!name) { status(ctx); return; }
        try {
          if (connect === 'join') joined = await joinProfile(name);
          else await openProfile(name, ctx);
          break;
        } catch (error) {
          if (error instanceof ProfileBusyError && connect === 'auto') { joined = await joinProfile(name); break; }
          if (!(error instanceof ProfileBusyError) || ctx.mode !== 'tui') throw error;


          const listed = settled ? undefined : await listAttachableAgents(profilePath(name)).catch(() => undefined);
          const agents = listed ?? [];
          const hint = listed?.length === 0 ? '\nNo background agents are running. Ask the main agent to start one.' : '';
          const labels = new Map(agents.map(agent => [`Open subagent ${agent.id} · ${agent.state} · ${oneLine(agent.task).slice(0, 80)}`, agent.id]));
          const choice = await ctx.ui.select(`${name} is open in another window\n${error.owner}${hint}`,
            [CONNECT, ...labels.keys(), ...(settled ? [] : [BACK])]);
          const agentId = choice && labels.get(choice);
          if (agentId) {
            try {
              remote = await openConnectedWindow(pi, ctx, name, text => title.show(t => ctx.ui.setTitle(t), text), agentId, true);
              fault = undefined;

              for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
              return;
            } catch (error) {
              ctx.ui.notify(errorText(error), 'error');
              continue;
            }
          }
          if (choice === CONNECT) { remote = await openConnectedWindow(pi, ctx, name, text => title.show(t => ctx.ui.setTitle(t), text)); fault = undefined; break; }
          if (choice !== BACK) throw error;
          name = await chooseProfile(ctx);
        }
      }
      if (name !== boundName) pi.appendEntry(binding, { name });
      if (active) {

        const branch = ctx.sessionManager.getBranch();
        const entry = branch.findLast(e => e.type === 'custom' && e.customType === HEAD_ENTRY);
        stableHead.restore(readHeadFile(active.dir, active.sessionId) ?? (entry?.type === 'custom' ? entry.data : undefined));
        savedHead = stableHead.saved();


        const entriesFile = join(active.dir, VIEW_ENTRIES_FILE);
        if (existsSync(entriesFile)) {
          try { viewEntries.restore(JSON.parse(readFileSync(entriesFile, 'utf8'))); }
          catch { console.error(`OptChat could not read ${VIEW_ENTRIES_FILE}; the view is written to the cache again.`); }
        }
        const last = branch.findLast(e => e.type === 'message' && e.message.role === 'assistant');
        lastRequestAt = last?.type === 'message' && last.message.role === 'assistant' ? last.message.timestamp : undefined;
      }
    } catch (error) {
      if (active) await stop().catch(() => {});
      fault = errorText(error);
      // external: Pi reports handler exceptions on stderr in print mode and as extension_error in RPC.
      if (ctx.mode !== 'tui') throw error;
      ctx.ui.notify(fault, 'error');
    }
    // external: Pi sets its title after session_start handlers finish.
    for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
  });
  pi.on('model_select', event => { main = { provider: event.model.provider, model: event.model.id }; outage?.recheck(); active?.sync.schedule(); });
  pi.on('session_info_changed', () => title.reapply()); // external: Pi retitles the tab on session rename.
  pi.on('session_shutdown', async event => {
    clearTimeout(rotateTimer);
    if (event.reason === 'reload') noteReload();
    try { await stop(event.reason); }

    finally { unsubscribeRecovery(); unsubscribeCiBack(); recoveryIncidents.clear(); shells.setEndObserver(undefined); }
  });

  const blockSwitch = (command: string, ctx: ExtensionContext) => {
    const children = active?.children, runs = children?.active ? children.ids.flatMap(id => children.live(id)?.info ?? []) : [];
    const label = (run: RunInfo) => !isActiveRun(run) ? 'finishing' : run.connected ? 'connected window'
      : run.state === 'paused' ? 'interrupted, waiting for you' : run.state === 'stopping' ? 'stopping' : 'working';
    const own = runs.filter(run => !run.connected), it = own.length === 1 ? 'it' : 'them';
    const how = [
      ...own.length ? [own.some(run => run.state === 'paused') ? `Open ${it} in /optchat agents and message ${it} to resume, or press Ctrl+X twice to stop.`
        : `Wait for ${it} to finish, or open ${it} in /optchat agents and press Ctrl+X twice.`] : [],
      ...runs.length > own.length ? [own.length || runs.length > 1 ? 'A connected window\'s agent ends when its window runs /complete or closes.' : 'It ends when that window runs /complete or closes.'] : [],
    ];
    const why = remote && !remote.ended ? 'in a connected window. Run /complete to end this conversation, then open a new Pi window.'
      : importing ? 'while an import is open. Close the import dialog or pause the import (Escape), then try again.'
      : !children?.active ? undefined
      : !runs.length ? 'while agents are starting or finishing. Try again in a moment.'
      : `while ${runs.length === 1 ? '1 agent is' : `${runs.length} agents are`} active: ${runs.map(run => `${run.id} (${label(run)})`).join(', ')}. ${how.join(' ')}`;
    if (!why) return undefined;
    ctx.ui.notify(`${command} is blocked ${why}`, 'warning');
    return { cancel: true };
  };
  pi.on('session_before_switch', (event, ctx) => blockSwitch(event.reason === 'new' ? '/new' : '/resume', ctx));
  pi.on('session_before_fork', (event, ctx) => blockSwitch(event.position === 'at' ? '/clone' : '/fork', ctx));
  registerAssistant(pi, () => {
    const a = active;
    return a && inPhase('open') ? { identity: a, name: a.name, dir: a.dir, sessionId: a.sessionId, zoom: (id, offset, limit) => a.memory.zoom(id, 1, offset, limit), localInbox: cursor => projectLocalInbox({ profileId: a.name, sessionId: a.sessionId, approvals: approvals?.pendingFor(a.sessionId) ?? [], operations: a.operations.snapshot(), runs: a.children.runs() }, cursor), attention: () => ({ approvals: approvals?.pendingFor(a.sessionId).length ?? 0, uncertain: a.operations.pending().length, agents: a.children.ids.length }) } : undefined;
  });
  registerAssistantMemory(pi, () => {
    const a = active;
    return a && inPhase('open')
      ? { identity: a, profileId: a.name, sessionId: a.sessionId, memory: a.memory, databasePath: join(a.dir, 'assistant-memory', 'corrections.sqlite'), ...(process.env.OPTCHAT_ABOUT_ME ? { aboutMePath: process.env.OPTCHAT_ABOUT_ME } : {}) }
      : undefined;
  });
  const slackOwner = () => active && inPhase('open', 'import-paused') ? { dir: active.dir, name: active.name, ...(bot ? { bot: true } : {}) } : undefined;
  if (bot) registerBotHandoff(pi, slackOwner);


  const memoryUndo = registerMemoryUndo(pi, () => {
    if (!active || !inPhase('open') || working || !idle() || fault || pendingImport(active.dir)) return undefined;
    flush();
    return active.memory;
  }, () => {
    view = undefined; focusView = undefined; sent = undefined; viewEpoch++;
  });
  let loginAuthStorage: AuthStorageLike | undefined;
  let accountModels: ExtensionContext['modelRegistry'] | undefined;
  let whatsapp: WhatsAppBridge | undefined;
  const remoteLogin = new RemoteLoginManager({
    authStorage: () => loginAuthStorage,
    onUpdated: (provider, meta) => pi.events?.emit?.('pi:auth:updated:v1', { provider, activate: true, skipPendingResume: meta.skipPendingResume }),
    onBackgroundComplete: event => {
      if (event.channel === 'whatsapp' && whatsapp) void whatsapp.handleBackgroundLogin(event);
      else void slack.handleBackgroundLogin(event);
    },
  });
  pi.on('session_start', (_event, ctx) => {
    loginAuthStorage = (ctx.modelRegistry as { authStorage?: AuthStorageLike } | undefined)?.authStorage;
    accountModels = ctx.modelRegistry;
  });
  pi.on('session_shutdown', () => { remoteLogin.stop(); loginAuthStorage = undefined; });

  const supervision = createRemoteSupervision({ children: () => active?.children, shells: () => shells });
  const readHeartbeatStatus = () => {
    const a = active;
    if (!a || !inPhase('open', 'import-paused')) return undefined;
    const now = Date.now(), cap = a.config.heartbeatWakes, minutes = a.config.heartbeatMinutes;
    const { usedToday, used24h, remaining24h, report } = heartbeatBudget(a.dir, { now, cap, minutes });
    const paused = a.config.heartbeatPaused === true;
    const nextWakeAt = !paused ? heartbeat?.nextWakeAt : undefined;
    return { paused, minutes, cap, usedToday, used24h, remaining24h, ...(nextWakeAt !== undefined ? { nextWakeAt } : {}), report };
  };
  const setHeartbeatPaused = (paused: boolean) => {
    const a = active;
    if (!a || !inPhase('open', 'import-paused')) return undefined;
    const changed = (a.config.heartbeatPaused === true) !== paused;
    if (changed) {
      a.config = { ...a.config, heartbeatPaused: paused };
      saveConfig(a.dir, a.config);
    }
    if (paused) heartbeat?.pause();
    else if (idle() && heartbeat?.nextAt === undefined) heartbeat?.arm();
    slack.refreshHome();
    return readHeartbeatStatus();
  };
  const wakeHeartbeatNow = async () => {
    if (!active || !inPhase('open') || !heartbeat) {
      return { ok: false as const, reason: 'unavailable' as const, text: 'Heartbeat indisponível nesta sessão.' };
    }
    const res = await heartbeat.wakeNow();
    slack.refreshHome();
    return res;
  };

  const sideQuestionLimiter = new SideQuestionLimiter();
  const slack = registerSlackBridge(pi, slackOwner, (channel, text) => { try { if (active) logSent(active.dir, channel, text); } catch {   } },
    { accepting: () => inPhase('open'), memoryUndo, remoteLogin, supervision, onInbound: () => heartbeat?.notifyObligations(), onPassiveEvent: (text, at) => { if (active) logMessage(active.memory, { role: 'user', content: text, timestamp: at }, reportReceipt(text)); }, deferEnd: true, economy: cachedEconomy(() => slackOwner()?.dir),
      quickReply: async (registry, message, working, signal) => {
        const a = active;
        if (!a) return '';
        const timeout = AbortSignal.timeout(QUICK_REPLY_TIMEOUT_MS);
        const cancel = signal ? AbortSignal.any([signal, timeout]) : timeout;
        return quickReply(registry, modelFor(a.config, 'compactor', main), { instructions: `${instructions(a.dir)}\n\n${briefNote(a.dir)}`, view: viewUpTo(a.memory, a.memory.root.length), working, message }, reply => a.usage.compression(reply, 'heartbeat', a.sessionId), cancel);
      },
      sideQuestion: async (registry, question, working, selectedModel, cwd) => {
        const a = active;
        if (!a || !inPhase('open')) return 'Nenhum perfil aberto para responder ao /btw.';
        const model = selectedModel ?? (registry ? resolveModel(registry, modelFor(a.config, 'compactor', main))?.model : undefined);
        if (!model) return 'Nenhum modelo disponível para responder ao /btw.';
        const runId = `btw-${Date.now().toString(36)}`;
        return runSideQuestion({
          profileKey: a.dir,
          cwd,
          question,
          instructions: `${instructions(a.dir)}\n\n${briefNote(a.dir)}`,
          view: viewUpTo(a.memory, a.memory.root.length),
          working,
          model,
          registry,
          memory: () => a.memory,
          outputs: () => a.outputs,
          transcript: id => a.children.transcript(id),
          limiter: sideQuestionLimiter,
          onUsage: message => recordSideQuestionUsage(a.usage, a.sessionId, runId, message),
        });
      },
      everyAnswer: () => active?.config.slackEveryAnswer === true, quotaBack: () => outage?.blockedUntil(), toWorker: async (id, text) => await active?.children.fromOperator(id, text) ?? false, pending: () => reports, proactivityPaused: () => active?.config.heartbeatPaused === true, homeLinks: () => active?.config.homeLinks,
      heartbeatStatus: readHeartbeatStatus, setHeartbeatPaused, wakeNow: wakeHeartbeatNow,
      taskThreadAfterMs: () => active?.config.slack?.taskThreadAfterMs,
      actionsPolicy: () => active?.config.slack?.actions,
      eventsPolicy: () => active?.config.slack?.events,
      agents: () => active?.children.ids.flatMap(id => { const run = active?.children.live(id); return run?.info.state === 'running' ? [{ info: run.info, tool: run.lastTool }] : []; }) ?? [],

      items: () => {
        const a = active;
        if (!a || !inPhase('open', 'import-paused')) return NO_WORK;
        const runs = a.children.ids
          .flatMap(id => {
            const live = a.children.live(id);
            return live && live.info.state === 'running' ? [live] : [];
          })
          .map(live => ({
            id: live.info.id,
            started: live.info.started,
            repo: repoOf(live.info.cwd),
            label: clipWords(scrubSecrets(live.info.task).replace(/\s+/g, ' ').trim(), 120),
            ...(live.lastTool ? { step: plainStep(live.lastTool.name, live.lastTool.args) } : {}),
          }));
        const activeShells = runningShells(shells)
          .filter(job => job.state === 'running')
          .map(job => ({
            id: job.id,
            started: job.started,
            repo: repoOf(job.cwd),
            shell: true as const,
            label: clipWords(scrubSecrets(shellTitle(job)).replace(/\s+/g, ' ').trim(), 120),
          }));
        return readHomeWork(a.dir, [...runs, ...activeShells], Date.now());
      } });

  /** Shows on Slack what the Revisor said in a command's output: in the job of the worker that ran it (`agent`), else of the one whose worktree it ran in. */
  const showReview = (output: string, { agent, command = '', cwd = '', own = agent !== undefined, back }: { agent?: string; command?: string; cwd?: string; own?: boolean; back?: boolean }) => {
    const a = active;
    if (!a || !/^(?:review_round|url): /m.test(output) || !existsSync(join(a.dir, 'assistant.json'))) return;
    const ship = shipCalls(command).at(-1), at = ship ? command.lastIndexOf(ship.command) : -1, before = at < 0 ? command : command.slice(0, at);
    try { slack.reviewed(output, agent === undefined ? a.children.runAt(worktreeOf('bash', { command: before }, cwd)) : a.children.threaded(agent), { own, back }); }
    catch (error) { logBackgroundFailure(a.dir, 'Revisor on Slack', error); }
  };
  pi.on('tool_result', (event, ctx) => {
    if (event.toolName === 'bash' || event.toolName === 'powershell') showReview(textContent(event.content, false), { command: String(event.input.command ?? ''), cwd: ctx.cwd });
  });

  slack.setWaiting(() => active ? stillWaiting(waitingItems(readCommitments(active.dir), Date.now()), readWatch(active.dir)) : []);

  whatsapp = registerWhatsAppBridge(pi, () => active && inPhase('open') ? active.dir : undefined, () => slack.commandState('whatsapp'), () => inPhase('open'), remoteLogin, {
    quotaBack: () => outage?.blockedUntil(),
  });

  registerSlackReports(pi, slackOwner, (text, channel, topic, choices) => slack.post(text, channel, topic, choices ? { choices } : {}), () => active ? approvals?.pendingFor(active.sessionId).length ?? 0 : 0,
    registry => active && { chat: active.memory, ask: briefWriter(registry, modelFor(active.config, 'compactor', main), message => active?.usage.compression(message, 'heartbeat', active.sessionId)) }, prs => slack.merged(prs));

  registerQuotaCommand(pi, () => slackOwner()?.dir);
  registerProdHealth(pi, () => { const owner = slackOwner(); return owner ? { ...owner, prodHealth: active?.config.prodHealth } : undefined; }, (text, channel) => slack.post(text, channel), text => deliverReport(text, { once: true }), undefined, undefined, (dir, now) => {
    const notice = accountModels && newModelsNotice(dir, accountModels.getAvailable());
    if (notice) void deliverReport(notice, { once: true });
    return sampleQuotaRound(dir, now);
  });

  const work = registerWorkTracker(pi, () => active && inPhase('open', 'import-paused') ? { dir: active.dir, name: active.name, sessionId: active.sessionId } : undefined);
  const unwatchWork: (() => void)[] = [];
  const catchup = registerCatchup(pi, () => active && inPhase('open', 'closing')
    ? catchupSource(active, flush, approvals, shells) : undefined);

  const commitments = registerCommitments(pi, () => {
    const a = active;
    return a && inPhase('open', 'closing', 'import-paused') ? {
      dir: a.dir,
      issueAliases: a.config.issueAliases,
      sourceExists: (id: string) => { flush(); return /^(0|[1-9]\d*)$/.test(id) && a.memory.root[Number(id)] !== undefined && !a.memory.isHidden(Number(id)); },
      latestSource: () => { flush(); const latest = latestOperatorMessage(a.memory.root, i => a.memory.isHidden(i)); return latest ? String(latest.i) : undefined; },
      operatorSaid: (quote: string, since: string) => { flush(); return operatorSaid(a.memory.root, quote, since, i => a.memory.isHidden(i)); },
    } : undefined;
  }, Date.now, () => heartbeat?.notifyObligations(), item => {
    const text = `*Esperando você:* ${item.text}${item.next ? `\n*Próximo passo:* ${item.next}` : ''}`;
    slack.post(text, 'dm', undefined, item.choices?.length ? { choices: item.choices } : {}).catch(error => logBackgroundFailure(active?.dir, `commitment waiting ${item.id}`, error));
  });

  registerCorrections(pi, () => active && inPhase('open', 'closing', 'import-paused') ? { dir: active.dir } : undefined);
  pi.on('input', async (event, ctx) => {
    if (joined) {
      try {
        if (event.images?.length) throw new Error('Joining a running profile accepts text only; provide a file path for the agent to read.');
        await printReply(await joined.ask(event.text, ctx.cwd));
      } catch (error) { process.stderr.write(`OptChat: ${errorText(error)}\n`); process.exitCode = 1; }
      return { action: 'handled' };
    }
    if (remote) {
      try {
        if (event.images?.length) throw new Error('Connected windows currently accept text only; provide a file path for the agent to read.');
        await remote.submit(event.text);
      } catch (error) { ctx.ui.notify(errorText(error), 'error'); ctx.ui.setEditorText(event.text); }
      return { action: 'handled' };
    }
    if (!active) {

      if (ctx.mode !== 'tui' && !fault) return { action: 'continue' };
      ctx.ui.notify(fault ?? 'Select a profile with /optchat profile before chatting.', 'error'); return { action: 'handled' };
    }
    if (importing || pendingImport(active.dir)) { ctx.ui.notify('This profile has an import in progress. Use /optchat import to resume or discard it, or switch profiles.', 'info'); return { action: 'handled' }; }
    if (event.source !== 'extension') {
      heartbeat?.operatorSpoke();
      if (!wakeWorkers.holding) clearWakeWorkers();
      const journaled = performance.now();
      try { active.inbox.record(event.text, event.streamingBehavior !== undefined); operatorTurn = true; pendingOperatorInput = event.text; }
      catch (error) { ctx.ui.notify(`Could not save input: ${errorText(error)}`, 'error'); return { action: 'handled' }; }
      finally { active.metrics.record('input', performance.now() - journaled); }
    }
    if (event.source !== 'extension' || slack.provenance(event.text, 'user')?.source === 'slack') await leaveShells(ctx);
    return { action: 'continue' };
  });
  const lastTurns = () => {
    const from = active && view !== undefined && sent ? carriedTurns(sent.messages, run.slice(sent.told), active.config.carryTurnsK, sent.chars) : [];
    return from.length ? { turns: from, model: sent!.model, at: sent!.at, view: view!, focusView, viewed, brief, epoch: viewEpoch } : undefined;
  };
  const goOn = (last: NonNullable<ReturnType<typeof lastTurns>>, ctx: ExtensionContext) => {
    const cold = Date.now() - last.at >= COLD_MS, widens = last.brief !== undefined && brief === undefined;
    if (cold || widens || last.model !== `${ctx.model?.provider}/${ctx.model?.id}` || active!.config.previousExchange || stableHead.grown) return;
    const { memory } = active!;
    noticeOutside(memory);
    carried = { turns: last.turns, from: memory.root.length, outside: outside.length ? `Since the last turn, also in memory:\n${memory.render(outside.map(i => ({ l: 0, i })))}` : '' };
    outside = [];
    ({ view, focusView, viewed, brief, epoch: viewEpoch } = last);
  };
  const startRun = (ctx: ExtensionContext) => {
    flush(); sent = undefined; carried = undefined; run = []; logged = 0; keep = 0; statusLines.clear(); brief = undefined; view = undefined; focusView = undefined; runStarted = true; viewEpoch++; runSeq++;
    const config = active?.config;
    previous = config?.previousExchange && !active?.memory.hasHidden ? previousExchange(ctx.sessionManager.getBranch(), config.previousExchangeKB * 1000) : [];
    pi.appendEntry(RUN_BOUNDARY, { state: 'start' });
  };
  pi.on('agent_start', (_event, ctx) => {
    runAbortCause = undefined;
    reportDispatch?.started();
    working = true; turn = []; showTitle(ctx); heartbeat?.disarm();
    if (active && !runStarted) startRun(ctx);
  });
  pi.on('before_agent_start', async (event, ctx) => {
    operatorTurn = event.messageType === 'user' && pendingOperatorInput !== undefined && event.prompt === pendingOperatorInput;
    pendingOperatorInput = undefined;
    if (!active) return;
    const vouched = operatorTurn || !('prompt' in event) ? undefined : slack.provenance(event.prompt, event.messageType);
    const opening = event.messageType === 'user' ? event.prompt : textContent(event.message.content);
    const seen: Observed | undefined = operatorTurn ? { source: 'terminal' }
      : vouched?.source === 'slack' ? { source: 'slack', delivered: true, channel: vouched.channel, ref: vouched.ref, ...(bot ? { botChannels: bot.channels } : {}) }
      : vouched?.source === 'handoff' ? { source: 'handoff', delivered: true, ref: vouched.ref }
      : heartbeat?.waking || reports.some(r => r.fromWake && r.text === opening) ? { source: 'wake' } : { source: 'notice', previous: runContext ?? savedRunContext(ctx.sessionManager.getBranch()) ?? (bot ? undefined : deriveRunContext(identity(), { source: 'wake' })) };
    if (seen.source === 'terminal' || seen.source === 'slack') operatorOrder = opening;
    else if (!heldWakeMessages.length) operatorOrder = undefined;
    const next = deriveRunContext(identity(), seen);
    if (JSON.stringify(next) !== JSON.stringify(runContext)) pi.appendEntry(RUN_CONTEXT, next);
    runContext = next;
    syncPolicyTools();
    await machineWakeOn(active.dir, active.config, event, wakeHost(ctx), current => {
      const state = readQuotaState(), blocks = heartbeat?.blocks() ?? {};
      const picked = pickWakeRoute(
        wakeRoutes(active!.config, current && { provider: current.provider, model: current.id }, knownProviders(state, blocks), pi.getThinkingLevel()).map(realOn(ctx)),
        state, blocks, Date.now(), choice => !!ctx.modelRegistry.find(choice.provider, choice.model));
      if (picked?.choice) return picked.choice;
      return picked ? undefined : wakeModelFor(active!.config, current && { provider: current.provider, model: current.id }, realOn(ctx));
    }).catch(error => ctx.ui.notify(`Wake model switch failed: ${errorText(error)}`, 'warning'));
    if (event.messageType === 'custom' && event.message.customType === RELOAD_RESUME) {
      const id = (event.message.details as { id?: unknown } | undefined)?.id;
      if (typeof id === 'string') commitments.reloadResumed(id);
      if (typeof id === 'string' && heartbeat?.releaseReload(id) && wakeReloadTimer) {
        clearTimeout(wakeReloadTimer); wakeReloadTimer = undefined;
      }
    }
    const started = performance.now(), last = lastTurns();
    startRun(ctx);
    const a = required();
    if (!operatorTurn && !vouched && automaticTurn(opening, event.messageType === 'custom' ? event.message.customType : undefined)) brief = a.memory.root.length;
    if (last) goOn(last, ctx);
    a.focus.advance();

    syncSearch(a.config);
    syncTools(a.config);
    if (table?.dir !== a.dir || lastRequestAt === undefined || Date.now() - lastRequestAt >= coldAfter(ctx.model)) table = { dir: a.dir, text: modelTable(a.dir) };
    const router = `${a.config.routerMode ? `\n\n${ROUTER_DOC}` : ''}${a.config.managerMode ? `\n\n${MANAGER_DOC}${table.text ? `\n\n${table.text}` : ''}` : ''}`;
    event.systemPromptOptions.customPrompt = allowSearch(`${turnPrompt(a.config)}${a.config.previousExchange ? CONTINUITY : ''}${a.config.memorySearch ? SEARCH_DOC : ''}${NAVIGATION_DOC}${router}`, a.config.memorySearch);
    const lessons = dreamLessons.get();
    const self = renderSelf({ name: bot?.name ?? `the agent of the OptChat profile "${a.name}"`, dir: a.dir, model: main && { ...main, thinking: pi.getThinkingLevel() }, wake: wakeModelFor(a.config, main, realOn(ctx)), maxAgents: a.config.maxAgents, routes: workerRoutes(a.config), secrets: bot ? [] : vaultNames() });
    event.systemPromptOptions.sections.instructions = `${self}${bot ? '' : `\n\n${missionNote(a.dir, Date.now())}`}\n\n${instructions(a.dir)}\n\n${IMPORT_GUIDANCE}${lessons ? `\n\n${lessons}` : ''}`;
    if (!bot && briefNote(a.dir)) event.systemPromptOptions.sections.instructions += `\n\n${briefNote(a.dir)}`;
    const skills = event.systemPromptOptions.skills && skillsList(event.systemPromptOptions.skills);
    if (skills) event.systemPromptOptions.sections.skills = skills;
    prompt = event.systemPrompt;
    const summary = briefDream(ctx);
    if (summary) ctx.ui.notify(summary, 'info');
    const note = event.messageType === 'user' ? skillInvocationNote(event.prompt) : undefined;
    a.metrics.record('start', performance.now() - started);
    if (note) return { message: { customType: SKILL_INVOCATION_TYPE, content: note, display: false } };
  });
  const DUPLICATE_REPORT = '(duplicate report, already delivered)';
  pi.on('message_end', async (event, ctx) => {
    turn.push(event.message);
    if (event.message.role === 'assistant' && event.message.stopReason === 'error') outage?.note(event.message.errorMessage, event.message.provider);
    if (heartbeat?.waking) {
      const original = event.message;
      if (original.role === 'custom' && original.display && runContext?.kind === 'person' && !isUnattended(runContext, true) && original.customType !== SLACK_EVENT_TYPE) {
        runContext = deriveRunContext(identity(), { source: 'wake' });
        pi.appendEntry(RUN_CONTEXT, runContext);
      }
      if (original.role === 'assistant') {

        for (const block of original.content) if (block.type === 'toolCall' && STARTS_WORKERS.has(block.name)) wakeWorkers.called(block.id);
        if (original.stopReason === 'stop') wakeWorkers.replied();
      } else if (original.role === 'toolResult' && STARTS_WORKERS.has(original.toolName)) {
        wakeWorkers.result(original.toolCallId, (original.details as { runIds?: unknown } | undefined)?.runIds, original.isError);
        for (const report of reports) if (wakeWorkers.hasReport(report.text) && !report.awaitingProcessing) {
          report.awaitingProcessing = true; saveReports();
        }
      } else if (original.role === 'toolResult' && (original.toolName === 'shell_start' || original.toolName === 'bash')) {
        const id = (original.details as { id?: unknown } | undefined)?.id;
        const job = typeof id === 'string' ? runningShells(shells).find(job => job.id === id) : undefined;
        if (job?.notify === 'end' && job.agent === undefined && !runsForever(job.command)) wakeWorkers.shell(job.id);
      } else if (original.role === 'custom' && original.customType === REPORT_TYPE) {
        const text = textContent(original.content);
        if (reports.some(r => (r.runIds || r.workerRecovery) && r.text === text)) {
          wakeWorkers.observed(text);
          if (wakeWorkerContext) watchWakeWorkers(wakeWorkerContext);
        }
      }
    }
    if (event.message.role === 'assistant' && event.message.stopReason === 'stop')
      for (const report of reports) if (report.awaitingProcessing && report.observed) report.responded = true;
    if (!active || !runStarted) return;

    const shell = event.message.role === 'toolResult' && ['bash', 'powershell'].includes(event.message.toolName);
    const bounded = active.config.recoverableOutput && (shell || active.outputs.preserveOriginal(event.message)) ? stripTruncationContent(event.message) : boundedMessage(event.message);
    const message = asUser(bounded);
    if (event.message.role === 'toolResult') fullToolResults.set(message, event.message);

    if (message.role === 'user' || message.role === 'toolResult' && message.toolName !== 'zoom') {
      try { await saveImages(active.memory.store, message.content); }
      catch (error) { ctx.ui.notify(`OptChat could not keep an image: ${errorText(error)}`, 'warning'); }
    }
    if (!active) return;
    if (message.role === 'user') {
      try {
        const text = textContent(message.content);

        if (bounded.role === 'custom' && bounded.customType === SLACK_EVENT_TYPE) {
          receipts.set(message, reportReceipt(text));
        } else if (bounded.role === 'custom' && bounded.customType === REPORT_TYPE || bundles.has(text) || reports.some(r => !r.batch && r.text === text)) {
          // external: Pi may retain a steer after abort, allowing a report to arrive twice.

          const receipt = reportReceipt(text), copies = run.slice(logged).filter(m => receipts.get(m) === receipt).length;
          const carried = bundles.get(text), pending = reports.find(r => !r.batch && r.text === text);

          if (carried && (copies > 0 || !carried.some(r => reports.includes(r))))
            return { message: bounded.role === 'custom' ? { ...bounded, content: DUPLICATE_REPORT, display: false } : { ...message, content: DUPLICATE_REPORT } };
          if (carried) bundled.set(message, carried);
          else if (pending?.awaitingProcessing && pending.observed ||
            reports.filter(r => !r.batch && r.text === text).length <= copies && (copies > 0 || !pending?.awaitingProcessing && active.memory.root.some(e => e.receipt === receipt)))
            return { message: bounded.role === 'custom' ? { ...bounded, content: DUPLICATE_REPORT, display: false } : { ...message, content: DUPLICATE_REPORT } };
          if (!carried && pending?.awaitingProcessing) pending.observed = true;
          receipts.set(message, receipt);
        } else {
          const his = event.message.role === 'user' && !fromMachine(kindOf(text));
          if (his) widenView(active.memory);
          const typed = typedText(message.content), skill = parseSkillBlock(typed.bare);
          let receipt = active.inbox.claim(typed.text) ?? active.inbox.claim(typed.bare)
            ?? (skill ? active.inbox.claimSkill(skill.name, skill.userMessage) : undefined);
          if (!receipt) { active.inbox.record(text); receipt = active.inbox.claim(text); }
          if (receipt) receipts.set(message, receipt);
          if (his) await wakeOff(active.dir, wakeHost(ctx)).catch(error => ctx.ui.notify(`Could not restore the main model: ${errorText(error)}`, 'error'));
        }
      } catch (error) { ctx.abort(); fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    }
    if (message.role === 'assistant') stepAt = active.memory.root.length;
    run.push(message);
    if (view !== undefined) {
      try { flush(); } catch (error) { ctx.abort(); fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    }
    if (bounded !== event.message) return { message: bounded };
  });
  const memoryView = async (ctx: ExtensionContext, signal = ctx.signal, render = (memory: Memory) => memory.render()) => {
    const a = required();
    let shown: string | undefined;
    const show = () => {
      const error = a.memory.lastError;
      const text = `Waiting for OptChat summaries…${error ? ` failing: ${oneLine(error)}${error.includes('/optchat') ? '' : ' (see /optchat model)'}` : ''}`;
      if (text !== shown) ctx.ui.setWorkingMessage(shown = text);
    };
    show();
    const unsubscribe = a.memory.onChange(show);
    const started = performance.now();
    try { await a.memory.settle(signal, 'turn', 0); } finally { a.metrics.record('settle', performance.now() - started); unsubscribe(); ctx.ui.setWorkingMessage(); }
    return render(a.memory);
  };
  pi.on('context_with_system', async (event, ctx) => {
    const contextStarted = performance.now();
    try {
      if (!active) return;
      const a = required();
      if (importing || pendingImport(a.dir)) throw new Error('Profile is unavailable while importing.');
      if (fault) throw new Error(fault);
      if (view === undefined) {
        const memoryStarted = performance.now();
        if (lastRequestAt === undefined || Date.now() - lastRequestAt >= coldAfter(ctx.model)) a.memory.cool();
        view = await memoryView(ctx, ctx.signal, captureView);
        focusView = a.focus.render(a.memory);
        flush();
        a.metrics.record('memory', performance.now() - memoryStarted);
      }

      const current = ctx.getSystemPrompt();
      if (current.startsWith(PROMPT.slice(0, 40))) prompt = current;
      const system = stateless(promptFor(prompt, a.config));
      const place = system.state, stateNow = () => {
        const operations = a.operations.context();
        if (carried?.state?.operations === operations) return carried.state.text;
        if (records?.epoch !== viewEpoch || carried) {
          const operationalStarted = performance.now();
          const operational = readOperationalState(join(a.dir, 'operational-state.json'));
          const digest = a.config.situationDigest ? situation?.forRun(runSeq) : undefined;
          records = { epoch: viewEpoch, text: [digest ?? '', operational.entries.length ? renderOperationalContext(operational) : '', commitments.context(a.dir), catchup.context()].filter(Boolean).join('\n\n') };
          a.metrics.record('operational', performance.now() - operationalStarted);
        }
        const text = [place, operations, records.text].filter(Boolean).join('\n\n');
        if (!carried) return text;
        carried.state = { operations, text: [carried.outside, `Now, in place of the state above:\n\n${text}`].filter(Boolean).join('\n\n') };
        return carried.state.text;
      };
      system.state = stateNow();
      const window = ctx.model?.contextWindow, chars = charsPerToken(ctx.model?.id);
      const inputBudget = window ? inputTokenBudget(window, reservedOutput(ctx.model)) : undefined;
      const configuredBudget = a.config.contextBudgetK > 0 ? a.config.contextBudgetK * 1000 : undefined;
      const targetBudget = [inputBudget, priceTierBudget(ctx.model), configuredBudget]
        .filter((value): value is number => value !== undefined)
        .reduce((min, value) => Math.min(min, value), Infinity);
      const contextBudget = Number.isFinite(targetBudget) ? Math.floor(targetBudget * chars / PI_CHARS_PER_TOKEN) : undefined;
      const noteStatus = () => {
        const last = run.at(-1), line = last && last.role !== 'toolResult' && !statusLines.has(last) && atWork(board?.view(12, true), deploy.active());
        if (last && line) statusLines.set(last, line);
      };
      noteStatus();
      const projectionStarted = performance.now();
      const projectedRun = a.config.recoverableOutput ? a.outputs.project(run) : run;
      a.metrics.record('projection', performance.now() - projectionStarted);

      const refresh = refreshPoint(projectedRun, keep, coldBudget(refreshBudget(window, refreshFraction(a.config.refreshAt), refreshTokens(a.config.refreshTokensK), chars),
        lastRequestAt === undefined ? undefined : Date.now() - lastRequestAt), carried?.turns);
      const budgetStarted = performance.now();
      const withinBudget = () => contextBudget === undefined ? undefined
        : budgetContext(a.memory, event.messages, refreshedRun(projectedRun, keep, TURN_REFRESHED), view!, system.prompt, contextBudget, previous, system.state, statusLines, focusView, carried?.turns);
      let budgeted = withinBudget();
      a.metrics.record('budget', performance.now() - budgetStarted);
      if (carried && budgeted && !budgeted.fits && lastStep(run) <= keep) {
        const { from } = carried;
        carried = undefined; view = await memoryView(ctx, ctx.signal, memory => captureView(memory, from)); viewEpoch++; system.state = stateNow();
        budgeted = withinBudget();
      }
      if (refresh || budgeted && !budgeted.fits) {
        const cut = refresh?.cut ?? lastStep(run);
        if (cut > keep) {
          const size = refresh?.size ?? run.slice(keep, cut).reduce((sum, message) => sum + messageChars(message), 0), began = Date.now();
          ctx.ui.setWorkingMessage(`OptChat: moving this turn's ${Math.round(size / chars / 1000)}k tokens into memory…`);
          try { flush(); await a.memory.settle(ctx.signal, 'turn', undefined, stepAt); } finally { ctx.ui.setWorkingMessage(); }
          if (!a.memory.readyBefore(stepAt)) {
            if (!budgeted || budgeted.fits) ctx.ui.notify('OptChat skipped this refresh: some summaries are still missing. The run goes on with its originals.', 'warning');
            else {
              if (!ctx.signal?.aborted) runAbortCause = 'context-over-budget-missing-summaries';
              throw new Error('OptChat cannot refresh this run while summaries are missing. Originals are preserved; fix the compactor and continue in a new turn.');
            }
          } else {
            carried = undefined; view = captureView(a.memory, stepAt); focusView = a.focus.render(a.memory); keep = cut; viewEpoch++; system.state = stateNow();
            statusLines.clear(); noteStatus();
            ctx.ui.notify(`OptChat moved ${Math.round(size / chars / 1000)}k tokens of this turn into memory (${((Date.now() - began) / 1000).toFixed(1)}s).`, 'info');
            budgeted = withinBudget();
          }
        }
      }
      if (budgeted) {
        const nextView = viewFromContext(budgeted.messages);
        if (nextView && nextView !== view) { view = nextView; viewEpoch++; if (records) records.epoch = viewEpoch; }
      }
      const compat: Record<string, unknown> = record(ctx.model?.compat) ? ctx.model.compat : {};
      const assembleStarted = performance.now();
      const built = budgeted?.messages ?? buildContext(event.messages, refreshedRun(projectedRun, keep, TURN_REFRESHED), view, system.prompt, previous, system.state, statusLines, focusView, carried?.turns);
      sent = { messages: built.slice(1), told: run.length, model: `${ctx.model?.provider}/${ctx.model?.id}`, chars, at: Date.now() };
      const messages = stableHead.apply(built,
        { model: `${ctx.model?.provider}/${ctx.model?.id}`, native: nativeHead(compat),
          cold: lastRequestAt === undefined || Date.now() - lastRequestAt >= coldAfter(ctx.model), epoch: viewEpoch,
          sections: getCurrentSystemMessage(event.messages)?.sections ?? {} });
      const head = stableHead.saved();

      if (head && head !== savedHead) {
        if (!savedHead || JSON.stringify(head) !== JSON.stringify(savedHead)) writeHeadFile(a.dir, a.sessionId, head);
        savedHead = head;
      }
      a.metrics.record('assemble', performance.now() - assembleStarted);
      if (window) assertContextFits(messages, window, reservedOutput(ctx.model), chars);
      const telemetryStarted = performance.now();
      a.metrics.context(messages);
      a.metrics.record('telemetry', performance.now() - telemetryStarted);
      return { messages };
    } catch (error) {
      // external: Pi catches extension errors and can fall back to old context.
      ctx.abort();
      if (active) recordContextFault(active.dir, error, `${ctx.model?.provider}/${ctx.model?.id}`);
      try { flush(); } catch (persistenceError) { fault = errorText(persistenceError); }
      ctx.ui.notify(errorText(error), 'error');
      return { messages: [{ role: 'system', content: 'OptChat context unavailable. Stop.', timestamp: 0 }] };
    } finally { active?.metrics.record('context', performance.now() - contextStarted); }
  });
  pi.on('before_provider_request', (event, ctx) => {
    if (active) lastRequestAt = Date.now();
    const started = performance.now();
    const payload = ctx.model?.api === 'anthropic-messages' ? cachePayload(event.payload, { prefix: prefixRetention(ctx.model), entries: viewEntries }) : event.payload;
    active?.metrics.record('provider_hook', performance.now() - started);
    return payload;
  });
  pi.on('cache_warming_decision', () => ({ action: 'stop' }));
  pi.on('session_before_compact', async (event, ctx) => {
    if (!active) return;
    try {
      flush();
      const summary = await memoryView(ctx, event.signal);
      if (!active.memory.ready) throw new Error('OptChat summaries are missing; refusing to replace unsummarized history. See compactor-diagnostics.jsonl.');
      // external: Pi needs a real compaction boundary to clear stale usage and overflow recovery.
      return { compaction: { summary, firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore, details: { optchat: true } } };
    } catch (error) {
      ctx.ui.notify(errorText(error), 'error');
      return { cancel: true };
    }
  });
  const collectUsage = (ctx: ExtensionContext) => {
    const started = performance.now();
    try { active?.usage.backfill(ctx.sessionManager.getEntries(), ctx.sessionManager.getSessionId()); }
    catch (error) { ctx.ui.notify(`Could not save usage: ${errorText(error)}`, 'error'); }
    finally { active?.metrics.record('usage', performance.now() - started); }
  };
  pi.on('turn_end', (event, ctx) => {
    if (event.toolResults.length) reportDispatch?.toolsEnded();
    collectUsage(ctx);
  });

  pi.on('agent_before_settle', (event, ctx) => {
    if (!active || stopping) return;
    const boundary = housekeepingBoundary(event, ctx.sessionManager.buildContextEntries(), active.config.transcriptKeep);
    if (boundary) ctx.ui.notify('Limpeza de RAM do Pi (sem modelo): mensagens antigas saíram só da tela; a memória do OptChat não mudou.', 'info');
    return boundary;
  });
  /** What the running wake did so far, with the result lines it wrote, and its mission as of when it woke: the last day may end during it. */
  const wakeSoFar = (messages: AgentMessage[]) => {
    const mission = heartbeat?.wokeAt !== undefined && missionResults && active ? readMission(active.dir, heartbeat.wokeAt) : undefined;
    const summary = heartbeat?.waking ? heartbeat.combine(summarizeTurn(messages)) : undefined;
    return { mission, wake: summary && mission ? creditResults(summary, missionResults!, mission.results) : summary };
  };
  const claimEvidence = (ctx: ExtensionContext, messages: AgentMessage[]) =>
    evidenceText([...branchEvidenceMessages(ctx.sessionManager.getBranch().slice(-CLAIM_HISTORY) as Parameters<typeof branchEvidenceMessages>[0]), ...messages]);
  /** Ends a wake that is only waiting, between turns: `unverified` when what it waited for is lost. The main model is back when this resolves. */
  const closeHeldWake = async (ctx: ExtensionContext, unverified?: string) => {
    const messages = heldWakeMessages, { wake } = wakeSoFar(messages);
    if (!heartbeat || !active || !wake) return;
    heartbeat.turnSettled({ ...wake, ...unverified ? { reply: unverified, stopReason: 'error' } : {}, ...ctx.model && { model: `${ctx.model.provider}/${ctx.model.id}` } });
    working = false; showTitle(ctx);
    const quiet = !unverified && silentWake(wake), claims = unverified || quiet ? [] : unbackedClaims(finalText(messages), claimEvidence(ctx, messages));
    void slack.runEnded(messages, unverified ?? (claims.length ? unbackedNote(claims) : undefined), quiet, false, true);
    clearWakeWorkers();
    await wakeOff(active.dir, wakeHost(ctx)).catch(error => ctx.ui.notify(`Could not restore the main model: ${errorText(error)}`, 'error'));
  };
  /** The operator spoke: the wake no longer waits for its shells, and one that waited for nothing else ends before his turn, which is then his own and not the wake's. */
  const leaveShells = async (ctx: ExtensionContext) => {
    if (wakeWorkers.releaseShells() && !wakeWorkers.holding && idle() && !heartbeat?.awaitingReload) await closeHeldWake(ctx);
  };
  const watchWakeWorkers = (ctx: ExtensionContext, wait = Math.max(0, wakeWorkers.deadline - Date.now())) => {
    wakeWorkerContext = ctx;
    if (wakeWorkerTimer) clearTimeout(wakeWorkerTimer);
    if (!wakeWorkers.holding || !Number.isFinite(wakeWorkers.deadline)) return;
    wakeWorkerTimer = setTimeout(() => {
      wakeWorkerTimer = undefined;
      if (!active || stopping || !heartbeat?.waking) return;
      if (!idle()) { watchWakeWorkers(ctx, WORKER_DELIVERY_MS); return; }
      const expired = wakeWorkers.expire();
      if (!expired) { watchWakeWorkers(ctx); return; }
      if (expired === 'settle') { void settle({ aborted: false }, ctx).catch(error => ctx.ui.notify(`Could not end the wake: ${errorText(error)}`, 'error')); return; }
      ctx.ui.notify(WORKER_UNVERIFIED, 'warning');
      wakeRetried = { memory: true, empty: MAX_EMPTY_RETRIES, more: MAX_MORE_RETRIES };

      if (expired === 'recover') {
        void deliverReport(WORKER_RECOVERY, { workerRecovery: true }).catch(error => ctx.ui.notify(`Worker recovery dispatch failed: ${errorText(error)}`, 'error'));
        watchWakeWorkers(ctx);
      } else {
        reports = reports.filter(r => !r.workerRecovery); saveReports();
        void closeHeldWake(ctx, WORKER_UNVERIFIED); heartbeat.arm();
      }
    }, wait);
    wakeWorkerTimer.unref?.();
  };
  const settle = async (_event: { aborted: boolean }, ctx: ExtensionContext) => {
    const abortCause = runAbortCause;
    runAbortCause = undefined;
    operatorTurn = false; pendingOperatorInput = undefined;
    const settledStarted = performance.now();
    collectUsage(ctx);
    const persistenceStarted = performance.now();
    try { flush(); active?.inbox.dropReturned(); } catch (error) { fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    finally { active?.metrics.record('persistence', performance.now() - persistenceStarted); }
    const retryReports = reports.filter(r => !r.batch && !r.workerRecovery &&
      (r.steered && !wakeWorkers.hasReport(r.text) || _event.aborted && r.awaitingProcessing && (r.steered || r.observed)));
    if (runStarted) pi.appendEntry(RUN_BOUNDARY, { state: 'end' });
    runStarted = false; status(ctx);
    if (!_event.aborted) {
      const completed = new Set(wakeWorkers.completedReports());
      const remaining = reports.filter(r => !completed.has(r.text) && !(r.awaitingProcessing && r.responded));
      if (remaining.length !== reports.length) { reports = remaining; saveReports(); }
    }
    wakeWorkers.settled(_event.aborted);
    if (_event.aborted && !abortCause) wakeWorkers.releaseShells();
    if (_event.aborted) for (const r of reports) { r.observed = false; r.responded = false; }

    if (active && !fault && !stopping) sendReports(retryReports.filter(r => reports.includes(r)));
    if (wakeWorkers.notVerified && !wakeWorkers.holding) {
      reports = reports.filter(r => !r.workerRecovery); saveReports();
    }
    const waitingWorkers = heartbeat?.waking && wakeWorkers.holding && !fault && !stopping;
    working = !!waitingWorkers; showTitle(ctx);
    settledAt = Date.now();
    const messages = [...heldWakeMessages, ...turn];
    const { mission, wake } = wakeSoFar(messages);
    if (wake && wakeWorkers.notVerified) wake.reply = `${WORKER_UNVERIFIED} ${wake.reply}`;


    const reload = wake && active && !fault && !stopping ? selfReload.ready(ctx, _event.aborted) : undefined;
    if (reload && active) { heartbeat?.holdReload(reload, Date.now() + HOLD_MAX_MS, wake); watchWakeReload(reload, ctx, active); }
    const waitingReload = wake && !fault && !stopping && !_event.aborted && wake.stopReason !== 'error' && heartbeat?.awaitingReload;
    const settled = !waitingReload && !waitingWorkers && !fault && !stopping;
    const settledCleanly = settled && !_event.aborted;

    const read = settledCleanly && !!finalText(messages) && (!!wake || !slack.unread);
    const claims = read ? unbackedClaims(finalText(messages), claimEvidence(ctx, messages)) : [];
    const admissions = read ? uncheckedAdmissions(finalText(messages)) : [];
    const causes = read ? abandonedCauses(finalText(messages)) : [];
    const utc = read ? utcTimes(finalText(messages)) : [];
    const freeActions = read && !slack.whatsapp ? questions.fresh(finalText(messages)) : [];
    const promises = read ? unbackedPromises(finalText(messages), evidenceText(messages)) : [];
    const memoryShaped = settledCleanly && !slack.unread && !wake && memoryShapedFinal(messages);
    const checkText = (told = false) => claimRetryText(claims, admissions, causes, utc, freeActions, promises, memoryShaped, told);
    const retry = (wake && settled ? wakeRetry(wake, wakeRetried) : undefined) ??
      ((claims.length || admissions.length || causes.length || utc.length || freeActions.length || promises.length || memoryShaped) && !claimRetried && settledCleanly ? checkText() : undefined);
    if (waitingWorkers || waitingReload || retry) { heldWakeMessages = messages; turn = []; }
    if (abortCause && (waitingWorkers || waitingReload || retry)) await slack.answerDuringHold(abortCause);
    if (waitingWorkers) { watchWakeWorkers(ctx); if (!_event.aborted && !abortCause) await slack.answerDuringHold(); }
    else if (waitingReload) {   }
    else if (retry?.startsWith(CLAIM_CHECK_PREFIX)) {
      claimRetried = true; questions.held(freeActions);
      slack.dropQuestions(freeActions);
      const reply = finalText(messages), told = !memoryShaped && await slack.deliverReady('machine');
      if (told) toldReply = reply; else slack.holdReply();
      void deliverReport(told ? checkText(true) : reply ? `${retry}\n\nYour reply, which he has not seen:\n${reply}` : retry);
    }
    else if (retry) { if (wake) wakeRetried = afterRetry(wakeRetried, retry, wake);
      void deliverReport(mission && retry !== MEMORY_REPLY_RETRY ? missionRetry(mission, missionFile(active!.dir), retry === MORE_WAKE_RETRY) : retry); }
    else {
      heartbeat?.turnSettled({ ...wake ?? summarizeTurn(turn), ...ctx.model && { model: `${ctx.model.provider}/${ctx.model.id}` } });
      if (active) await wakeOff(active.dir, wakeHost(ctx)).catch(error => ctx.ui.notify(`Could not restore the main model after the wake: ${errorText(error)}`, 'error'));
      if (active && !fault && !stopping) heartbeat?.arm();
      const unverified = [wakeWorkers.notVerified ? WORKER_UNVERIFIED : '', claims.length ? unbackedNote(claims) : ''].filter(Boolean).join('\n');
      claimRetried = false; questions.runEnded();
      if (operatorOrder !== undefined && settledCleanly && !wake && active?.config.managerMode)
        try { active.crew.recordTurn(messages, classify(operatorOrder).title, [toldReply, finalText(messages)].filter(Boolean).join('\n')); } catch (error) { ctx.ui.notify(`Could not add this turn to its area's history: ${errorText(error)}`, 'warning'); }
      toldReply = '';
      await slack.runEnded(messages, unverified || undefined, !!wake && silentWake(wake), settledCleanly, !!wake, abortCause);
      clearWakeWorkers();
    }
    if (active) {
      const dir = active.dir;
      const metrics = active.metrics, statusStarted = performance.now();
      void active.sync.now();
      metrics.record('status', performance.now() - statusStarted);
      checkpoints = checkpoints.then(() => checkpoint(dir, { background: true })).catch(error => ctx.ui.notify(`Local checkpoint failed: ${errorText(error)}`, 'error'));
      const checkpointStarted = performance.now();
      await checkpoints;
      metrics.record('checkpoint', performance.now() - checkpointStarted);
    }
    active?.metrics.record('settled', performance.now() - settledStarted);
    rotateSessionWhenIdle(ctx);
  };
  pi.on('agent_settled', settle);
  const selfReload = registerSelfReload(pi, () => {
    if (!active) return undefined;
    const blockers = [
      (stopping || fault) && 'Profile is closing or has a persistence fault.',
      (remote || joined) && 'Reload belongs to the original local session, not a connected window.',
      (importing || pendingImport(active.dir)) && 'Finish or close the import first.',
      active.children.active && 'OptChat subagents are active; wait for their completion.',
      reportsBlockReload(reports, Date.now(), r => !!outage?.holds(r as Report)),
    ];
    return { profile: active.name, blocked: blockers.find((reason): reason is string => typeof reason === 'string') };
  }, async () => { flush(); await checkpoints; await checkpoint(required().dir); await pullPackages(); }, async () => {
    const probe = await loadedCodeProbe().check();
    return probe.ok ? 'Loaded-code check after the reload: OK, the Pi runs every local package HEAD.' : `Loaded-code check after the reload: ${probe.problem}`;
  });
  registerConnectedRenderer(pi);
  registerReportRenderer(pi);
  const [zoom, date] = memoryTools(() => required().memory, id => required().children.transcript(id), ref => required().focus.observe(ref), () => required().config.memorySearch);

  const lazy = () => lazySet(active?.config.lazyTools);
  pi.registerTool(zoom); pi.registerTool({ ...date, prepareLoadout: lazyLoadout(lazy) });
  pi.registerTool(outputReadTool(() => required().outputs));
  pi.registerTool(readManyTool(process.cwd()));
  registerInOrder(pi, process.cwd());
  pi.registerTool({ ...performanceTool(() => required().metrics, () => required().outputs.stats()), defaultActive: false });
  pi.registerTool({ ...machineTool(machineService, () => situation), defaultActive: false });
  pi.registerTool({ ...heapReportTool(() => active && { memory: active.memory.stats(), run: run.length, reloads: reloadCount(), collections: {
    ...active.children.sizes(), ...machineService()?.sense.sizes?.(),
    shellJobs: shells.list().length, shellOutputChars: shells.list().reduce((sum, job) => sum + job.output.length, 0),
    receipts: receipts.size, bundles: bundles.size, runMessages: run.length, previousMessages: previous.length, reports: reports.length,
    heldWakeMessages: heldWakeMessages.length } }), defaultActive: false });
  registerToolInventory(pi, lazy, { skillBudgetBytes: () => active?.config.skillBudgetBytes ?? DEFAULT_SETTINGS.skillBudgetBytes });
  if (bot?.mcp === undefined) registerLiveResources(pi);
  registerSkillStocktake(pi, { defaultDays: () => active?.config.skillStocktakeDays });
  pi.registerCommand('optchat-perf', { description: 'Show numeric diagnostics; payload on/off enables optional actual-payload byte measurements (no model call)',
    handler: async (args, ctx) => {
      const a = required(), option = args.trim();
      if (option === 'payload on' || option === 'payload off') a.metrics.measurePayload(option === 'payload on');
      else if (option) throw new Error('Usage: /optchat-perf [payload on|payload off]');
      ctx.ui.notify(JSON.stringify({ ...a.metrics.snapshot(), output: a.outputs.stats() }, null, 2), 'info');
    } });
  pi.registerTool({ ...operationalStateTool(required, flush), defaultActive: false });
  pi.registerTool({ ...searchTool(() => required().memory), defaultActive: false });


  const syncSearch = ({ memorySearch, managerMode }: ProfileConfig) => {
    let tools = pi.getActiveTools();
    const toggle = (name: string, on: boolean) => { if (tools.includes(name) !== on) tools = on ? [...tools, name] : tools.filter(t => t !== name); };
    const before = tools;
    toggle('search', memorySearch); toggle('crew', managerMode);
    if (tools !== before) pi.setActiveTools(tools);
  };
  /** Tells a worker something for a tool call of the main agent: `runIds` when that resumed it, and a wake then waits for its report. */
  const tellWorker = async (call: string, id: string, message: string): Promise<{ text: string; runIds?: string[] }> => {
    const { children } = required(), before = children.live(id) ? undefined : children.info(id)?.started;
    const text = await children.tell(id, message), after = children.info(id);
    if (before === undefined || after === undefined || !children.live(id) && after.started === before) return { text };
    if (heartbeat?.waking) wakeWorkers.launched(call, [id]);
    return { text, runIds: [id] };
  };
  pi.registerTool({ ...crewTool(() => required().crew, call => ({ commitmentsDir: required().dir,
    tell: (id, message) => tellWorker(call, id, message),
    shipped: (id, out, back) => showReview(out, { agent: id, own: false, back }) })), defaultActive: false });
  pi.registerTool({ name: 'spawn', label: 'Spawn background agents',
    description: 'Start background subagents, returning IDs immediately. Use only when the user asks, or in manager mode for a worker: a task with `kind` must be a contract (lines Goal:, Acceptance:, Evidence:, Authority:) and gets its project\'s charter and memory instead of the chat. The result names the model of each worker (`kind` picks the route, on the account whose quota should be spent first, `hard` on Claude; `model`, provider/model, overrides it with any account; `thinking` sets the effort). Give each task the cwd of the project it works on, so the subagent starts there with that project\'s AGENTS.md. Each receives the current memory view and read-only zoom/date. Whether children may delegate further, and how many agents may run at once, is set per profile. Completion reports arrive automatically; never poll or sleep waiting for them.',
    parameters: childToolSchemas.spawn,
    async execute(_id, args, signal, _update, ctx) {
      let runIds: string[] = [];
      const text = await required().children.start(args.tasks, ctx.cwd, signal, undefined, ids => {
        runIds = ids;
        if (heartbeat?.waking) wakeWorkers.launched(_id, ids);
      }); status(ctx);
      return { ...result(text), details: { runIds } };
    },
  });
  pi.registerTool({ name: 'tell', label: 'Tell background agent', description: 'Message a subagent: running gets it at its next tool boundary, finished resumes and reports.',
    parameters: childToolSchemas.tell,
    async execute(_id, args) {
      const { text, runIds } = await tellWorker(_id, args.id, args.message);
      required().children.said(args.id, 'tell', args.message);
      return { ...result(text), details: runIds ? { runIds } : {} };
    },
  });

  pi.registerTool({ ...selfModelTool((ctx: ExtensionContext) => ({
    models: () => ctx.modelRegistry.getAvailable().map(m => ({ provider: m.provider, id: m.id })),
    current: () => ctx.model && `${ctx.model.provider}/${ctx.model.id}`,
    select: async ({ provider, id }) => { const found = ctx.modelRegistry.find(provider, id); return found ? pi.setModel(found) : false; },
    thinkingLevels: ({ provider, id }) => { const found = ctx.modelRegistry.find(provider, id); return found ? getSupportedThinkingLevels(found) : []; },
    setThinking: level => { pi.setThinkingLevel(level as never); return pi.getThinkingLevel(); },
  })), defaultActive: false });
  pi.registerTool({ ...retargetTool(() => required().children, (id, worker) => { if (heartbeat?.waking) wakeWorkers.launched(id, [worker]); }), defaultActive: false });

  /** The settings page's options: every model Pi is logged in to, with the thinking levels it takes, sorted so each provider's models sit together. */
  const settingsOptions = (ctx: ExtensionContext, a: Active) => ({ profile: a.name, config: a.config, main,
    models: ctx.modelRegistry.getAvailable().map(m => ({ name: `${m.provider}/${m.id}`, thinking: getSupportedThinkingLevels(m) })).sort((x, y) => x.name.localeCompare(y.name)),
    save: (config: ProfileConfig) => { saveConfig(a.dir, config); syncSearch(config); syncTools(config); if (config.heartbeatPaused && !a.config.heartbeatPaused) heartbeat?.pause(); setImmediate(() => { if (!a.config.heartbeatPaused && idle() && heartbeat?.nextAt === undefined) heartbeat?.arm(); a.sync.schedule(); slack.refreshHome(); }); } });
  const pickModel = async (ctx: ExtensionContext, role: 'compactor' | 'subagent') => {
    const a = required();
    if (ctx.mode !== 'tui') throw new Error('Choosing a model requires interactive Pi. Edit config.json in the profile directory instead.');
    const choice = await showModelPicker(ctx, role, settingsOptions(ctx, a));
    if (choice) ctx.ui.notify(`${role}: ${choice.provider}/${choice.model} (${choice.thinking}); applies to new calls.`, 'info');
  };
  /** Per-provider fallbacks for a role: what it runs while the main model is on another provider. */
  const pickFallbacks = async (ctx: ExtensionContext, role: 'compactor' | 'subagent') => {
    const a = required();
    if (ctx.mode !== 'tui') throw new Error('Choosing a fallback requires interactive Pi. Edit "alternates" in the profile config.json instead.');
    await showFallbacks(ctx, role, settingsOptions(ctx, a));
  };
  const inspect = async (ctx: ExtensionContext, page: InspectorPage) => {
    if (inspectorController) return;
    const controller = new AbortController();
    try {
      const a = required();
      if (ctx.mode !== 'tui') throw new Error('The inspector requires interactive Pi.');
      if (importing) throw new Error('Close the import dialog before opening the inspector.');
      inspectorController = controller;
      const signal = inspectorController.signal;
      const action = await showInspector(ctx, { profile: a.name, session: ctx.sessionManager.getSessionId(), children: a.children, usage: a.usage, memory: a.memory, shells, page, signal,
        refreshUsage: () => { collectUsage(ctx); try { a.children.collectUsage(); } catch (error) { ctx.ui.notify(`Could not save child usage: ${errorText(error)}`, 'error'); } },
      });
      if (signal.aborted) return;
      if (action === 'model') await pickModel(ctx, 'subagent');
      else if (action) await showAgentView(ctx, { id: action.open, children: a.children, signal });
    } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
    finally { if (inspectorController === controller) inspectorController = undefined; }
  };
  pi.registerShortcut(shortcut, { description: 'Inspect OptChat agents, usage and background activity', handler: ctx => inspect(ctx, 'agents') });
  const command = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    if (remote && !remote.ended) { ctx.ui.notify('Manage this profile in its original window. Here use /tell-main or /complete.', 'info'); return; }
    if (importing) throw new Error('Close the import dialog before changing profile settings.');
    let action = args.trim();
    if (!action) {
      const a = active;
      action = await showMenu(ctx, brand, a && { profile: a.name, messages: a.memory.root.length, pending: a.memory.pending,
        compactor: a.config.compactor, agents: a.config.subagent, error: a.memory.lastError,
        compactorLabel: roleModel(a.config, 'compactor', main), agentsLabel: roleModel(a.config, 'subagent', main) }) ?? '';
    }
    if (action === 'catchup' || action.startsWith('catchup ')) return catchup.command(action.slice('catchup'.length).trim(), ctx);
    if (action === 'retry-summary' || action.startsWith('retry-summary ')) {
      await retrySummary(required().memory, action.slice('retry-summary'.length), ctx); return;
    }
    if (action === 'import') {
      const a = required();
      if (!ctx.hasUI) throw new Error('/optchat import requires interactive Pi.');
      if (!ctx.isIdle() || a.children.active || reports.length) throw new Error('Finish active work and pending reports before importing.');
      importing = true; importController = new AbortController(); let closed = false;
      status(ctx);
      const signal = importController.signal;
      importTask = (async () => {
        let job = pendingImport(a.dir);
        if (job) {
          const selected = await ctx.ui.select(`Paused ${job.mode} import · ${job.added} new messages`, ['Resume import', 'Discard staged import', 'Cancel'], { signal });
          if (selected === 'Discard staged import') {
            if (await ctx.ui.confirm('Discard import?', 'Original memory stays unchanged. Staged summaries will be removed.', { signal })) { signal.throwIfAborted(); discardImport(a.dir); }
            return;
          }
          if (selected !== 'Resume import') return;
        } else {
          const plan = await chooseImport(ctx, a.name, a.memory, `${a.config.compactor.provider}/${a.config.compactor.model} (${a.config.compactor.thinking})`, signal);
          if (!plan) return;
          signal.throwIfAborted();
          flush(); a.inbox.recover(a.memory); await checkpoints; await a.memory.close('import'); closed = true;
          signal.throwIfAborted();
          job = prepareImport(a.dir, a.memory, plan.entries, plan.mode);
          if (!job) return;
        }
        if (!closed) { await a.memory.close('import'); closed = true; }
        const compress = createCompressor(ctx.modelRegistry, level => compactorFor(a.config, main, level), message => {
          a.usage.compression(message, 'import', ctx.sessionManager.getSessionId());
        }, () => a.config.summaryAcceptBytes, shared);
        const completed = await showProgress(ctx, job, (signal, progress) => runImport(a.dir, compress, signal, a.config.importJobs, progress), signal);
        ctx.ui.notify(completed ? `Imported ${job.added} messages into ${a.name}. Previous memory retained at ${job.previous === '.' ? a.dir : join(a.dir, job.previous)}.`
          : 'Import paused. Use /optchat import to resume. Other profiles remain available.', 'info');
      })();
      let failure: unknown;
      try { await importTask; } catch (error) { failure = error; }
      finally { importing = false; importTask = undefined; importController = undefined; ctx.ui.setWidget('optchat-import', undefined); }
      if (closed && !stopping) await ctx.newSession({ setup: async manager => { manager.appendCustomEntry(binding, { name: a.name }); } });
      else status(ctx);
      if (failure) throw failure;
      return;
    }
    const named = /^profile\s+(\S+)$/.exec(action)?.[1];
    if (ctx.mode !== 'tui' && (named || action === 'profile')) {
      // external: Pi RPC and SDK hosts have no picker and may not support ctx.newSession().
      const first = `Run /optchat profile ${named ?? '<name>'} as the first message of a new session, or start Pi with --optchat-profile <name>.`;
      if (!named || active || remote || joined || ctx.sessionManager.getEntries().some(e => e.type === 'message' || e.type === 'custom_message')) throw new Error(first);

      try { await openProfile(named, ctx); } catch (error) { fault = errorText(error); throw error; }
      pi.appendEntry(binding, { name: named });
      return;
    }
    if (action === 'profile') {
      if (!ctx.isIdle() || active?.children.active) throw new Error('Finish or stop active work before switching profiles.');
      const selected = await chooseProfile(ctx);
      if (!selected || selected === active?.name) return;
      await ctx.newSession({ setup: async manager => { manager.appendCustomEntry(binding, { name: selected }); } });
      return;
    }
    if (action === 'settings') {
      const a = required();
      if (ctx.mode !== 'tui') throw new Error('/optchat settings requires interactive Pi. Edit config.json in the profile directory instead.');
      return showSettings(ctx, settingsOptions(ctx, a));
    }
    if (action === 'model') return pickModel(ctx, 'compactor');
    if (action === 'agents model') return pickModel(ctx, 'subagent');
    if (action === 'fallback') return pickFallbacks(ctx, 'compactor');
    if (action === 'agents fallback') return pickFallbacks(ctx, 'subagent');
    if (action === 'agents' || action === 'usage' || action === 'activity' || action === 'shells') return inspect(ctx, action);
    if (action === 'instructions') {
      const a = required();
      const edited = await ctx.ui.editor(`${a.name} · AGENTS.md`, instructions(a.dir));
      if (edited !== undefined) { atomicWrite(join(a.dir, 'AGENTS.md'), edited); ctx.ui.notify('Saved. Applies to the next turn and newly spawned agents.', 'info'); }
      return;
    }
    if (action === 'browse') {
      const a = required(), file = exportBrowser(a.memory, a.name, a.dir);
      // external: explorer.exe can exit 1 even after opening a file.
      if (ctx.hasUI) execFile(isWindows ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open', [file], error => { if (error && (!isWindows || error.code === 'ENOENT')) ctx.ui.notify(`Open ${file}`, 'info'); });
      ctx.ui.notify(file, 'info'); return;
    }
    if (action) throw new Error('Use /optchat [catchup|profile|settings|model|fallback|agents|agents model|agents fallback|usage|activity|shells|instructions|browse|import].');
  };
  pi.registerCommand('complete', { description: 'End this connected conversation and hand off to the main agent', handler: async (_args, ctx) => {
    if (!remote) { ctx.ui.notify('/complete is for connected subagent windows.', 'info'); return; }
    try { await remote.complete(); } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
  } });
  pi.registerCommand('tell-main', { description: 'Send a message to the main agent from this connected window', handler: async (args, ctx) => {
    if (!remote) { ctx.ui.notify('/tell-main is for connected subagent windows.', 'info'); return; }
    try { await remote.tell(args); } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
  } });
  pi.registerCommand('heartbeat', { description: 'Heartbeat: wakes today and the wake budget left',
    handler: async (args, ctx) => {
      try {
        const a = required();
        ctx.ui.notify(heartbeatCommand(args, { dir: a.dir, now: Date.now(), cap: a.config.heartbeatWakes, minutes: a.config.heartbeatMinutes }), 'info');
      } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
    } });
  pi.registerCommand('optchat', { description: 'OptChat profiles, settings, models, agents, instructions, memory browser, and imports',
    getArgumentCompletions: prefix => ['catchup', 'profile', 'settings', 'model', 'fallback', 'agents', 'agents model', 'agents fallback', 'usage', 'activity', 'shells', 'instructions', 'browse', 'import', 'retry-summary'].filter(s => s.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => { try { await command(args, ctx); } catch (error) { ctx.ui.notify(errorText(error), 'error'); } },
  });
}
