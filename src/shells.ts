import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createBashTool, type BashOperations, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { reapingBashOperations, type BashMover, type BashResult } from './shell-reaper.ts';
import { LONG_COMMAND_GRACE_SECONDS, opensBrowser, runsForever } from './long-commands.ts';
import { operatorText } from './corrections.ts';
import { Type } from 'typebox';
import type { ShellNotify } from './settings.ts';
import { OutputAlerts, SHOWN_MATCHES, alertLabel, alertPattern, type ShellAlert } from './shell-alerts.ts';
import { stringEnum } from './string-enum.ts';
import { commandWords, segments } from './effect-classifier.ts';
import { textContent } from './transcript.ts';
import { followDurable, launchDurable, LEFT_RUNNING, pendingDurable, type DurableRecord } from './durable-shells.ts';

export interface ShellJob {
  id: string; command: string; cwd: string; mode: 'foreground' | 'background';
  /** What the shell is for, in a few words ("agy: #1040 memória do gateway"): the Home and shell lists show it instead of the command. */
  label?: string;
  state: 'running' | 'stopping' | 'completed' | 'failed' | 'stopped';
  started: number; ended?: number; output: string; owner?: string;
  /** The subagent that started it with its own shell_start: its end and alerts go into that agent's session, not the main agent's. */
  agent?: string;
  /** The command's exit code, when it exited on its own. */
  exitCode?: number;
  /** The bash tool's full-output file, when its output was truncated. */
  log?: string;
  /** Which ends the main agent hears about: every end, failures only, or none. */
  notify: ShellNotify;
  /** The regular expression whose matching output lines alert the main agent. */
  alert?: string;
  /** Matching lines counted so far, for a shell with an alert. */
  matches?: number;
  /** Started by an automatic turn (a wake): what its end or alert starts is still that turn's work, under its limits. */
  wake?: boolean;
  /** Runs detached: it goes on when Pi closes, and the next profile open follows it again. */
  durable?: true;
}
/** Where a shell's messages go: its end (when its notify setting wants it) and each alert. It must not throw. */
export interface ShellReporter {
  finished(job: ShellJob): void;
  alerted(job: ShellJob, text: string, alert: ShellAlert): void;
  /** Sends what is still waiting to go out together; pass `id` to flush one ended shell, or omit to flush all. */
  flush?(id?: string): void;
}
export interface ShellOptions { notify?: ShellNotify; alert?: string; agent?: string; label?: string; wake?: boolean; durable?: true; id?: string; started?: number }
const outputLimit = 32_000;

const TERMINAL_ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()*+][ -~]|\u001b[@-_]/g;
export const plainText = (text: string) => text.replace(TERMINAL_ESCAPES, '');
/** `build_exit=1`, `rc=2`, or `rc: 3` as `ship` prints it: the exit codes a command line echoes after a pipe or `;` hides them from the shell's own status. */
export function innerExitFailures(output: string): string[] {
  return [...output.matchAll(/^\s*([\w.-]*(?:exit|rc))(?:=|:[ \t]*)([1-9]\d*)\s*$/gim)].map(match => `${match[1]}=${match[2]}`);
}

const RC_APPENDED = />>?\s*(\S+)\s*$/;
/** `work > log 2>&1; echo rc=$? >> log` hides the work's exit behind echo's 0 and keeps the output out of the notice: the rc lines the work appended to its own log. */
export function loggedExitLines(command: string, read: (path: string) => string = path => readFileSync(path, 'utf8')): { path: string; lines: string[] } | undefined {
  const last = command.trim().split(/;|&&|\n/).at(-1)?.trim() ?? '';
  const path = /^(?:echo|printf)\s+["']?[\w.-]*(?:exit|rc)=\$\?/i.test(last) ? RC_APPENDED.exec(last)?.[1]?.replace(/^["']|["']$/g, '') : undefined;
  if (!path) return undefined;
  try {
    const lines = read(path).split(/\r?\n/).filter(line => /^\s*[\w.-]*(?:exit|rc)=\d+\s*$/i.test(line)).map(line => line.trim());
    return lines.length ? { path, lines } : undefined;
  } catch { return undefined; }
}

const READERS = /^(?:tail|head|cat|echo|printf|grep|egrep|type|findstr|more|less|sed|awk|get-content|gc|select-string|write-output|write-host|true|ls|dir|fi|done)$/i;
/**
 * A background shell's `exit 0` that belongs to a reader at the end of the line (`work > log; tail log`, `work | tail`),
 * when the output echoes no exit code of its own (`rc=0`, `build_exit=0`): the work's success is then unproven.
 */
export function readerExitNote(command: string, output: string, exitCode: number | undefined): string | undefined {
  if (exitCode !== 0 || /^\s*[\w.-]*(?:exit|rc)(?:=|:[ \t]*)\d+\s*$/im.test(output)) return undefined;
  const last = segments(command, '').at(-1);
  const head = last ? commandWords(last.command)[0]?.replace(/^['"]|['"]$/g, '').split(/[/\\]/).at(-1)?.replace(/\.exe$/i, '') : undefined;
  if (!head || !READERS.test(head)) return undefined;
  return `Exit 0 is \`${head}\`'s, the last command's: nothing in the output shows the work's own exit code, so its success is not proven. Read the log or echo \`rc=$?\` right after the work.`;
}
const field = (value: unknown, key: string): unknown => typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
/** Session-local execution inventory. Only explicitly managed jobs can be stopped individually. */
export class ShellJobs {
  private readonly jobs = new Map<string, ShellJob>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private reporter?: ShellReporter;
  /** Called once per background job that ends, whatever its notify mode; a journal observation must never fail the job. */
  private endObserver?: (job: ShellJob) => void;
  /** Told when any job, foreground or background, begins and ends: the machine sampler uses it to know whose processes are whose. */
  private lifecycle?: { began(job: ShellJob): void; ended(job: ShellJob): void };
  /** End notices that came while no profile listened (between a /reload's shutdown and the reloaded profile), delivered by the next setReporter. */
  private unreported: ShellJob[] = [];
  list() { return [...this.jobs.values()].reverse().sort((a, b) => Number(b.state === 'running' || b.state === 'stopping') - Number(a.state === 'running' || a.state === 'stopping') || b.started - a.started); }
  /** A job by its full id, or by the short prefix (6+ characters) that notices and summaries quote, when that prefix picks exactly one. */
  find(id: string) { const all = this.list(), exact = all.find(j => j.id === id); if (exact || id.length < 6) return exact; const hits = all.filter(j => j.id.startsWith(id)); return hits.length === 1 ? hits[0] : undefined; }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  /** The open profile's reporter for managed background shells: each one's end (when its notify mode wants it) and its alerts. Foreground bash
   * calls are not reported: Pi shows their results. It must not throw: it runs inside the job's own completion, as `subscribe` listeners do. */
  setReporter(reporter: ShellReporter | undefined) { this.reporter?.flush?.(); this.reporter = reporter; if (reporter) for (const job of this.unreported.splice(0)) reporter.finished(job); }
  /** Every ended background job reaches the observer, even when its notify mode hides the end from the model. */
  setEndObserver(observer: ((job: ShellJob) => void) | undefined) { this.endObserver = observer; }
  setLifecycleObserver(observer: { began(job: ShellJob): void; ended(job: ShellJob): void } | undefined) { this.lifecycle = observer; }
  private changed() { for (const listener of this.listeners) listener(); }
  begin(id: string, command: string, cwd: string, mode: ShellJob['mode'], owner = 'main', options: ShellOptions = {}) {
    this.jobs.set(id, { id, command, cwd, mode, owner, state: 'running', started: options.started ?? Date.now(), output: '', notify: options.notify ?? 'end', alert: options.alert, ...options.label ? { label: options.label } : {}, ...options.wake ? { wake: true } : {}, ...options.durable ? { durable: true } : {}, ...options.agent === undefined ? {} : { agent: options.agent } });
    this.changed();
    try { this.lifecycle?.began(this.jobs.get(id)!); } catch {   }
  }
  update(id: string, output: string, log?: string) {
    const job = this.jobs.get(id); if (!job) return;
    job.output = output.length > outputLimit ? `[Earlier output omitted]\n${output.slice(-outputLimit)}` : output;
    if (log) job.log = log;
    this.changed();
  }
  end(id: string, output: string, failed: boolean, outcome: { exitCode?: number; log?: string } = {}) {
    const job = this.jobs.get(id); if (!job || job.ended !== undefined) return;
    this.update(id, output, outcome.log);
    job.state = job.state === 'stopping' ? 'stopped' : failed || (job.mode === 'background' && innerExitFailures(output).length > 0) ? 'failed' : 'completed';
    job.ended = Date.now();
    if (outcome.exitCode !== undefined) job.exitCode = outcome.exitCode;

    for (const finished of this.list().filter(j => j.ended !== undefined).slice(50)) this.jobs.delete(finished.id);
    this.changed();
    try { this.lifecycle?.ended(job); } catch {   }
    if (job.mode === 'background') {
      try { this.endObserver?.(job); } catch {   }
      if (endNoticeWanted(job.notify, job.state)) void (this.reporter ? this.reporter.finished(job) : this.unreported.push(job));
      else this.reporter?.flush?.(job.id);
    }
  }
  stop(id: string) {
    const job = this.jobs.get(id), controller = this.controllers.get(id);
    if (!job || !controller || job.ended !== undefined || job.state === 'stopping') return false;
    job.state = 'stopping'; controller.abort(); this.changed(); return true;
  }
  start(command: string, cwd: string, execute: (signal: AbortSignal, update: (output: string, log?: string) => void) => Promise<{ output: string; failed: boolean; exitCode?: number; log?: string }>, options: ShellOptions = {}) {
    const id = options.id ?? randomUUID(), controller = new AbortController();
    this.controllers.set(id, controller); this.begin(id, command, cwd, 'background', options.agent === undefined ? 'main' : `agent ${options.agent.slice(0, 8)}`, options);
    const task = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return execute(controller.signal, (output, log) => this.update(id, output, log));
    })
      .then(result => this.end(id, result.output, result.failed, { exitCode: result.exitCode, log: result.log }), error => controller.signal.reason === LEFT_RUNNING ? undefined : this.end(id, `${this.jobs.get(id)?.output ?? ''}\n${error instanceof Error ? error.message : String(error)}`, true))
      .finally(() => { this.controllers.delete(id); this.tasks.delete(task); });
    this.tasks.add(task); return id;
  }
  /** A shell's alert: its matches so far go on the job, and the reporter gets the message. Alerts stop once the shell has ended. */
  alerted(id: string, alert: ShellAlert) {
    const job = this.jobs.get(id);
    if (!job?.alert || job.ended !== undefined) return;
    job.matches = alert.total;
    this.reporter?.alerted(job, alertReport(id, job.alert ?? '', alert), alert);
  }
  clear() { if (this.tasks.size) throw new Error('Stop managed shells before clearing their history'); this.jobs.clear(); this.unreported = []; this.changed(); }
  /** Stops every managed shell but the durable ones, which it leaves running. */
  async close() {
    for (const [id, controller] of this.controllers) if (this.jobs.get(id)?.durable) controller.abort(LEFT_RUNNING); else this.stop(id);
    await Promise.all(this.tasks);
  }
}


const HANDOFF = Symbol.for('pi-optchat.shell-handoff');




const HANDOFF_VERSION = 2;

const drivable = (jobs: ShellJobs) => Object.getOwnPropertyNames(ShellJobs.prototype)
  .every(name => name === 'constructor' || typeof (jobs as unknown as Record<string, unknown>)[name] === 'function');
interface ShellHandoff { version: number; profile: string; jobs: ShellJobs }
const handoffStore = globalThis as Record<symbol, ShellHandoff | undefined>;
/** Leaves the profile's shells running for the reloaded OptChat. Their ends are held until it sets a reporter. */
export function handOffShells(jobs: ShellJobs, profile: string) {
  jobs.setReporter(undefined);
  handoffStore[HANDOFF] = { version: HANDOFF_VERSION, profile, jobs };
}
/** Takes the shells a /reload handed over, once. An inventory from an incompatible OptChat version is stopped instead, as before handoffs existed. */
export function adoptShells(): { jobs: ShellJobs; profile: string } | undefined {
  const handoff = handoffStore[HANDOFF];
  delete handoffStore[HANDOFF];
  if (!handoff) return undefined;
  if (handoff.version === HANDOFF_VERSION && drivable(handoff.jobs)) return { jobs: handoff.jobs, profile: handoff.profile };
  void handoff.jobs.close();
  return undefined;
}

const ALERT_INTERVAL_MS = 10_000;

function tapped(watch: OutputAlerts): BashOperations {
  const local = reapingBashOperations();
  return { exec: (command, cwd, options) => local.exec(command, cwd, { ...options, onData: data => { watch.feed(data); options.onData(data); } }) };
}
const REPORT_LINES = 30, REPORT_CHARS = 3_000, REPORT_COMMAND_CHARS = 300;
/** Whether a shell that ended in `state` is reported under its notify mode: every end, failures only (failed or timed out), or never. */
export const endNoticeWanted = (notify: ShellNotify, state: ShellJob['state']) => notify === 'end' || (notify === 'failure' && state === 'failed');

/** A shell's title for people: its label when it has one, else its command. */
export const shellTitle = (job: Pick<ShellJob, 'command' | 'label'>) => job.label ?? job.command;
export const runningShells = (jobs: ShellJobs) => jobs.list().filter(job => job.mode === 'background' && (job.state === 'running' || job.state === 'stopping'));
/** The background shells whose end is worth waiting for: a server or a browser left open has none. */
export const workingShells = (jobs: ShellJobs) => runningShells(jobs).filter(job => !runsForever(job.command));
/** The message the main agent receives when a managed background shell ends: its outcome, command and the end of its output, never all of it. */
export function shellReport(job: ShellJob): string {
  const seconds = Math.max(0, ((job.ended ?? Date.now()) - job.started) / 1000);
  const ran = seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  const outcome = [job.state, job.exitCode === undefined ? undefined : `exit ${job.exitCode}`, `ran ${ran}`].filter(Boolean).join(' · ');
  const command = job.command.replace(/\s+/g, ' ').trim(), shortCommand = [...command].slice(0, REPORT_COMMAND_CHARS).join('') + ([...command].length > REPORT_COMMAND_CHARS ? '…' : '');
  const lines = plainText(job.output).replace(/\r\n?/g, '\n').trimEnd().split('\n'), kept = lines.slice(-REPORT_LINES);
  let tail = kept.join('\n');
  if ([...tail].length > REPORT_CHARS) tail = `…${[...tail].slice(-REPORT_CHARS).join('')}`;
  const omitted = lines.length - kept.length;
  const output = tail.trim() ? `Last output${omitted > 0 ? ` (${omitted} earlier lines not shown)` : ''}:\n${tail}` : 'Output: (no output)';
  const closing = job.state === 'stopped' ? 'It was stopped and will not run again.' : 'It has finished.';
  const inner = innerExitFailures(job.output);
  const logged = inner.length ? undefined : loggedExitLines(job.command);
  const loggedFailures = logged?.lines.filter(line => !/=0$/.test(line)) ?? [];
  const reader = inner.length || logged ? undefined : readerExitNote(job.command, job.output, job.exitCode);
  const innerLine = inner.length ? [`Inner exit codes: ${inner.join(', ')} (the shell itself exited ${job.exitCode ?? 'normally'})`]
    : logged ? [loggedFailures.length ? `Inner exit codes: ${loggedFailures.join(', ')} (read from ${logged.path}; the shell itself exited ${job.exitCode ?? 'normally'})` : `Work's own exit: ${logged.lines.at(-1)} (read from ${logged.path})`]
    : reader ? [reader] : [];
  const alertLine = job.alert === undefined ? [] : [`Alert ${alertLabel(job.alert)}: ${job.matches ?? 0} ${job.matches === 1 ? 'match' : 'matches'} in total.`];
  return [`[shell ${job.id}] ${outcome}`, ...job.label ? [`For: ${job.label.replace(/\s+/g, ' ').trim()}`] : [], `Command: ${shortCommand}`, ...innerLine, ...alertLine, output,
    `Full output: ${job.log ?? `not kept; shell_status shows the last ${outputLimit / 1000} KB`}`,
    `${closing} Do not poll it; use shell_status only to read more of its output.`].join('\n');
}

/** One alert: the pattern as typed (named by alertLabel), how many new matches and where they are, then the latest ones with the two lines before each. */
export function alertReport(id: string, pattern: string, alert: ShellAlert): string {
  const span = alert.firstLine === alert.lastLine ? `on line ${alert.firstLine}` : `on lines ${alert.firstLine}–${alert.lastLine}`;
  const hidden = alert.hidden > 0 ? ` (${alert.hidden} not shown)` : '';
  const clean = (text: string) => plainText(text).replace(/\r/g, '');
  const head = `[shell ${id}] alert: ${alertLabel(pattern)} · ${alert.matches} new ${alert.matches === 1 ? 'match' : 'matches'} ${span}${hidden} · ${alert.total} so far`;
  const blocks = alert.shown.map(match => [...match.before.map(line => `  ${line.line} | ${clean(line.text)}`), `> ${match.line} | ${clean(match.text)}`].join('\n'));
  return [head, ...blocks].join('\n');
}

/** What routes a shell's notices: the main agent's inbox, and each subagent's own session (false: it cannot take the message). */
export interface ShellRoutes {
  /** Whether the profile is still the one that owns the shells. */
  live(): boolean;
  main(text: string, once: boolean, job: ShellJob): Promise<void>;
  agent(id: string, text: string): Promise<boolean>;
  failed(what: string, job: ShellJob, error: unknown): void;
  /** A shell ended, before its notice goes out: the notice keeps only the last part of the output. */
  ended?(job: ShellJob): void;
}
/** How long a shell's alerts wait for another before they go out as one (a quiet window: each alert restarts it). A little over the 10 s between two alerts of a shell, so a steady stream folds. */
export const ALERT_FOLD_MS = 12_000;
/** The longest a folded alert waits, however steadily the shell keeps alerting. */
export const ALERT_FOLD_MAX_MS = 60_000;
export interface ShellReporterOptions {
  foldMs?: number; maxHoldMs?: number;
  now?: () => number;
  /** Runs `run` after `ms`; returns a function that cancels it. */
  setTimer?: (run: () => void, ms: number) => () => void;
}
/** Alerts of one shell, merged: the matches add up, the lines span all of them and the latest few stay shown. */
export function foldAlerts(alerts: readonly ShellAlert[]): ShellAlert {
  const matches = alerts.reduce((sum, a) => sum + a.matches, 0), shown = alerts.flatMap(a => a.shown).slice(-SHOWN_MATCHES);
  return { matches, firstLine: Math.min(...alerts.map(a => a.firstLine)), lastLine: Math.max(...alerts.map(a => a.lastLine)),
    total: alerts[alerts.length - 1].total, hidden: matches - shown.length, shown };
}
/**
 * The reporter of a profile's shells: a subagent's go into its own session, so it can run a long gate and be woken with the outcome. The main agent hears them only when the subagent could not take it.
 * A shell's alerts that come close together leave as one message (the count, the latest lines); its end, arriving before that message is sent, joins it.
 */
export function shellReporter(routes: ShellRoutes, options: ShellReporterOptions = {}): ShellReporter {
  const send = (job: ShellJob, text: string, once: boolean) => job.agent === undefined ? routes.main(text, once, job)
    : routes.agent(job.agent, text).then(taken => taken ? undefined : routes.main(`${text}
Started by subagent ${job.agent}, which could not take it.`, once, job));
  const now = options.now ?? Date.now, foldMs = options.foldMs ?? ALERT_FOLD_MS, maxHoldMs = options.maxHoldMs ?? ALERT_FOLD_MAX_MS;
  const setTimer = options.setTimer ?? ((run, ms) => { const timer = setTimeout(run, ms); timer.unref?.(); return () => clearTimeout(timer); });
  const folding = new Map<string, { job: ShellJob; alerts: ShellAlert[]; since: number; cancel: () => void }>();
  const alertText = (fold: { job: ShellJob; alerts: ShellAlert[] }) => alertReport(fold.job.id, fold.job.alert ?? '', foldAlerts(fold.alerts));

  const take = (id: string) => { const fold = folding.get(id); fold?.cancel(); folding.delete(id); return fold; };
  const report = (job: ShellJob, text: string, once: boolean, what: string) => send(job, text, once).catch(error => routes.failed(what, job, error));
  const release = (id: string) => { const fold = take(id); if (fold && routes.live()) void report(fold.job, alertText(fold), false, 'report an alert from shell'); };
  return {
    finished: job => {
      if (!routes.live()) return;
      routes.ended?.(job);
      const fold = take(job.id), text = shellReport(job);
      void report(job, fold ? [alertText(fold), text].join('\n\n') : text, true, 'report shell');
    },
    alerted: (job, _text, alert) => {
      if (!routes.live()) return;
      const fold = folding.get(job.id) ?? { job, alerts: [], since: now(), cancel: () => {} };
      fold.alerts.push(alert); fold.cancel();
      fold.cancel = setTimer(() => release(job.id), Math.max(0, Math.min(foldMs, fold.since + maxHoldMs - now())));
      folding.set(job.id, fold);
    },
    flush: (id?: string) => {
      if (id !== undefined) { release(id); return; }
      for (const key of [...folding.keys()]) release(key);
    },
  };
}

/** The profile's defaults for shell_start: the notify mode a call without one gets, and the alert interval. */
export interface ShellSettings {
  notifyDefault?: () => ShellNotify;
  /** The least time between two alerts of one shell. Defaults to 10 seconds. */
  alertIntervalMs?: number;
  /** Where the open profile keeps durable shells; undefined while no profile is open (and for subagents). */
  durableDir?: () => string | undefined;
  /** Whether the turn that starts a shell now is an automatic one (a wake). */
  wake?: () => boolean;
}


interface ShellArgs { command: string; timeout?: number; notify?: ShellNotify; alert?: string; durable?: boolean; label?: string }

function shellOutcome(result: BashResult) {
  const exitCode = field(result.structuredContent, 'exit_code');
  return { output: textContent(result.content, false), failed: result.isError === true,
    exitCode: typeof exitCode === 'number' ? exitCode : undefined, log: result.details?.fullOutputPath };
}

async function runShell(id: string, cwd: string, args: ShellArgs, abort: AbortSignal, update: (output: string, log?: string) => void, watch: OutputAlerts | undefined) {
  try {
    return shellOutcome(await createBashTool(cwd, { operations: watch ? tapped(watch) : reapingBashOperations() })
      .execute(id, { command: args.command, timeout: args.timeout }, abort, partial => update(textContent(partial.content, false), partial.details?.fullOutputPath)));
  } finally { watch?.end(); }
}

function startShell(jobs: ShellJobs, settings: ShellSettings, args: ShellArgs, cwd: string, agent?: string): string {
  const pattern = args.alert === undefined ? undefined : alertPattern(args.alert);
  const notify = args.notify ?? settings.notifyDefault?.() ?? 'end';
  const root = agent === undefined && (args.durable || opensBrowser(args.command)) ? settings.durableDir?.() : undefined, wake = settings.wake?.();
  if (args.durable && !root) throw new Error('durable needs the main agent with an open profile');
  if (root) {
    const started = Date.now();
    const record = launchDurable(root, { id: randomUUID(), command: args.command, cwd, started, notify, alert: args.alert, ...args.label ? { label: args.label } : {}, ...wake ? { wake } : {},
      ...args.timeout === undefined ? {} : { deadline: started + args.timeout * 1000 } });
    return followShell(jobs, settings, root, record);
  }
  const id: string = jobs.start(args.command, cwd, (abort, update) => {
    const watch = pattern && new OutputAlerts({ pattern, intervalMs: settings.alertIntervalMs ?? ALERT_INTERVAL_MS, onAlert: alert => jobs.alerted(id, alert) });
    return runShell(id, cwd, args, abort, update, watch);
  }, { notify, alert: args.alert, agent, label: args.label, wake });
  labelled(jobs, id, args.label);
  return id;
}






function labelled(jobs: ShellJobs, id: string, label: string | undefined): void {
  const job = label ? jobs.find(id) : undefined;
  if (job && !job.label) job.label = label;
}


function followShell(jobs: ShellJobs, settings: ShellSettings, root: string, record: DurableRecord): string {
  const pattern = record.alert === undefined ? undefined : alertPattern(record.alert);
  const id: string = jobs.start(record.command, record.cwd, (abort, update) => {
    const watch = pattern && new OutputAlerts({ pattern, intervalMs: settings.alertIntervalMs ?? ALERT_INTERVAL_MS, onAlert: alert => jobs.alerted(record.id, alert) });
    return followDurable(root, record, abort, update, { feed: watch ? chunk => watch.feed(chunk) : undefined }).finally(() => watch?.end());
  }, { notify: record.notify, alert: record.alert, id: record.id, started: record.started, label: record.label, wake: record.wake, durable: true });
  labelled(jobs, id, record.label);
  return id;
}
/** On profile open: follows again the durable shells a crash, restart or quit left without a reported end. A /reload's are already followed. */
export function resumeDurableShells(jobs: ShellJobs, settings: ShellSettings): string[] {
  const root = settings.durableDir?.();
  if (!root) return [];
  return pendingDurable(root).filter(record => !jobs.find(record.id)).map(record => followShell(jobs, settings, root, record));
}

const OPERATOR_WAIT_MS = 2_000;

/**
 * The bash mover: a call still running after `graceMs`, or `operatorMs` after the operator writes, leaves the turn, so that
 * he is answered. The command goes on as a managed background shell, the call returns the shell's ID, and the end arrives
 * as the same "[shell ID]" message shell_start gives. A call inside a codemode script (`<call>/<n>`) does not leave when he
 * writes: the script needs its output. While `canMove` is false, with no profile to own a shell (a subagent's plain Pi run)
 * or one that is closing, every call runs in place. A timeout no longer than `graceMs` would kill, before the move, work the
 * move keeps (its later steps too), so it is dropped; a command that never ends still needs it and, once its timeout has
 * elapsed, finishes reaping its process tree in place instead of moving.
 */
export function longCommandMover(pi: Pick<ExtensionAPI, 'on'>, jobs: ShellJobs, settings: ShellSettings, canMove: () => boolean = () => true,
  graceMs = LONG_COMMAND_GRACE_SECONDS * 1000, operatorMs = OPERATOR_WAIT_MS): BashMover {
  const waiting = new Set<(ms: number) => void>();
  pi.on('input', event => { if (operatorText(event.text, event.source)) for (const leaveIn of waiting) leaveIn(operatorMs); });
  return async (run, call, signal, onUpdate) => {
    if (!canMove()) return run(signal, onUpdate);
    const started = Date.now(), abort = new AbortController(), stop = () => abort.abort(), timers: ReturnType<typeof setTimeout>[] = [];
    let last: BashResult | undefined, report = onUpdate, leaveIn: (ms: number) => void = () => {};
    const left = new Promise<undefined>(resolve => { leaveIn = ms => { timers.push(setTimeout(() => resolve(undefined), ms)); }; });
    leaveIn(graceMs);
    if (!call.id.includes('/')) waiting.add(leaveIn);
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
    const timeout = (call.timeout ?? 0) * 1000;
    const beforeMove = timeout > 0 && timeout <= graceMs;
    const untimed = beforeMove && !runsForever(call.command);
    const running = run(abort.signal, partial => { last = partial; report?.(partial); }, untimed);
    try {
      const ended = await Promise.race([running, left]);
      if (ended) return ended;
      const reapingTimedOut = beforeMove && !untimed && Date.now() - started >= timeout;
      if (!canMove() || reapingTimedOut) return await running;
    } finally { for (const timer of timers) clearTimeout(timer); waiting.delete(leaveIn); signal?.removeEventListener('abort', stop); }
    const id = jobs.start(jobs.find(call.id)?.command ?? call.command, call.cwd, (stopped, update) => {
      stopped.addEventListener('abort', stop, { once: true });
      report = partial => update(textContent(partial.content, false), partial.details?.fullOutputPath);
      if (last) report(last);
      return running.then(shellOutcome);
    }, { notify: settings.notifyDefault?.() ?? 'end', started, wake: settings.wake?.() });
    const text = `Command still running after ${Math.round((Date.now() - started) / 100) / 10} s: moved to background shell ${id}. Its outcome arrives as a "[shell ${id}]" message with exit code and the end of its output. Do not poll or sleep; go on with other work or end the turn. shell_status reads more output while it runs.`;
    return { content: [{ type: 'text', text }], details: { id } } as BashResult;
  };
}

/**
 * One shell_status read of a job: its whole output the first time, then only what is new since the previous read, and a
 * one-line answer when nothing is. Over 14 days, 278 reads of running shells returned output already read (1.2 MB).
 */
export function readShell(job: ShellJob, reads: Map<string, { output: string; at: number }>, now = Date.now()): string {
  const head = `${job.state} · ${job.mode}\n${job.command}`, output = plainText(job.output), last = reads.get(job.id);
  reads.set(job.id, { output, at: now });
  if (!last) return `${head}\n${output || '(No output yet)'}`;
  const since = `${Math.round((now - last.at) / 1000)} s`;
  const ending = job.state === 'running' ? ' Its end arrives as a "[shell ID]" message: go on with other work or end the turn instead of reading again.' : '';
  if (output === last.output) return `${head}\nNo new output since the last read ${since} ago.${ending}`;

  if (output.startsWith(last.output)) return `${head}\nNew output since the last read ${since} ago:\n${output.slice(last.output.length).replace(/^\n/, '')}`;

  const seen = last.output.slice(-500), at = seen ? output.lastIndexOf(seen) : -1;
  if (at >= 0) return `${head}\nNew output since the last read ${since} ago:\n${output.slice(at + seen.length).replace(/^\n/, '')}`;
  return `${head}\n${output || '(No output yet)'}`;
}

function unknownShell(id: string, known: ShellJob[]): Error {
  const ids = known.map(j => j.id);
  return new Error(`Unknown shell ID "${id}". ${ids.length ? `Known shells: ${ids.join(', ')}.` : 'No shells this session; start one with shell_start.'} Only shell_start IDs work here; a subagent run ID does not.`);
}

export function registerShells(pi: ExtensionAPI, jobs: ShellJobs, canStart: () => void = () => {}, settings: ShellSettings = {}) {
  const shell = (name: string) => name === 'bash' || name === 'powershell';
  pi.on('tool_execution_start', (event, ctx) => {
    if (shell(event.toolName) && typeof event.args?.command === 'string') jobs.begin(event.toolCallId, event.args.command, ctx.cwd, 'foreground');
  });
  pi.on('tool_execution_update', event => { if (shell(event.toolName)) jobs.update(event.toolCallId, textContent(event.partialResult?.content, false)); });
  pi.on('tool_execution_end', event => { if (shell(event.toolName)) jobs.end(event.toolCallId, textContent(event.result?.content, false), event.isError); });
  registerShellTools(pi, jobs, canStart, settings);
}

/**
 * shell_start, shell_status and shell_stop. The main agent's see every shell of the session. A subagent's (`agent` set) start shells
 * whose end and alerts go into its own session, and see only those: they are not the main agent's to read or stop.
 */
export function registerShellTools(pi: ExtensionAPI, jobs: ShellJobs, canStart: () => void = () => {}, settings: ShellSettings = {}, agent?: string) {
  const reads = new Map<string, { output: string; at: number }>();
  const mine = (job: ShellJob) => agent === undefined || job.agent === agent;
  const findMine = (id: string) => { const job = jobs.find(id); return job && mine(job) ? job : undefined; };
  const listMine = () => jobs.list().filter(mine);
  pi.registerTool({ name: 'shell_start', label: 'Start background shell',
    description: 'Start an explicitly requested background shell (e.g. a local server or long build); returns its ID immediately. Use only when background execution serves the user request. When it ends or is stopped, OptChat sends you a "[shell ID]" message with outcome, exit code and the end of its output, between tool calls or as a new turn. Do not poll or sleep: go on with other work, or end your turn saying what runs. shell_status only reads more output while it runs. Jobs keep running across /reload and are stopped when the profile closes or Pi quits; durable: true runs one detached that also survives a Pi crash, restart or quit (its end is reported when OptChat reopens; for long workers such as agy, not servers); detached children are not managed. No secrets in commands. notify picks which ends reach you: "end" (default), "failure" (failed or timed-out only) or "none". alert is a JavaScript regular expression (plain text matches case-sensitively; /pattern/flags takes i, m, s or u, e.g. /merged|fail/i); a new output line matching it reaches you with the two before it, at most once per 10 seconds (further matches are counted).',
    parameters: Type.Object({ command: Type.String({ minLength: 1 }), timeout: Type.Optional(Type.Number({ minimum: 1 })),
      notify: Type.Optional(stringEnum(['end', 'failure', 'none'])), alert: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), durable: Type.Optional(Type.Boolean()),
      label: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: 'What it is for, in a few words of the operator\'s language (e.g. "agy: #1040 memória do gateway"); the Slack Home lists it under Rodando agora instead of the command.' })) }, { additionalProperties: false }),
    async execute(_id, args, signal, _update, ctx) {
      canStart();
      if (signal?.aborted) throw new Error('Shell start cancelled');
      const id = startShell(jobs, settings, args, ctx.cwd, agent);
      return { content: [{ type: 'text', text: `Background shell ${id} started. Inspect with shell_status or /optchat shells.` }], details: { id } };
    },
  });
  pi.registerTool({ name: 'shell_status', label: 'Inspect background shell', description: 'Read managed shell state and bounded output, or list session shells. Reading never waits; shell completion is reported automatically. Read only when you need more output.',
    parameters: Type.Object({ id: Type.Optional(Type.String()) }, { additionalProperties: false }),
    async execute(_id, args) {
      const list = listMine(), job = args.id ? findMine(args.id) : undefined;
      if (args.id && !job) throw unknownShell(args.id, list);
      return { content: [{ type: 'text', text: job ? readShell(job, reads) : list.map(j => `${j.id} · ${j.state} · ${j.mode} · ${shellTitle(j)}`).join('\n') || 'No shells this session.' }], details: {} };
    },
  });
  pi.registerTool({ name: 'shell_stop', label: 'Stop background shell', description: 'Stop a managed background shell by ID. Does not stop ordinary foreground tools or detached processes.',
    parameters: Type.Object({ id: Type.String() }, { additionalProperties: false }),
    async execute(_id, args) {
      const job = findMine(args.id);
      if (!job) throw unknownShell(args.id, listMine());
      if (job.state !== 'running') return { content: [{ type: 'text', text: `Shell ${job.id} is already ${job.state}; nothing to stop.` }], details: {} };
      if (!jobs.stop(job.id)) throw new Error('Shell is not a running managed background job');
      return { content: [{ type: 'text', text: 'Stop requested; check shell_status for completion.' }], details: {} };
    },
  });
}
