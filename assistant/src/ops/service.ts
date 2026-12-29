import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig, type Config } from '../main.ts';
import type { ExecutorStatus } from '../runtime/task-executor.ts';
import { AclInspectionTimeout, checkConfigPrivacy } from '../store/privacy.ts';
import { probeSlackAuth, type ChannelsHealthReport, type SlackChannelHealth } from '../channels/health.ts';
import { probeWhatsApp, type WhatsAppProbeReport } from '../channels/whatsapp-probe.ts';

/**
 * Local operation of the manual assistant server: start, stop and health for one config file. The scripts keep an
 * ownership record (pid plus the operating system's start time for that pid) beside the private config, and only ever
 * signal a process whose current start time still matches it, so a reused pid or a foreign listener is never touched.
 * Nothing here installs a service; health makes one authenticated loopback read and no model or paid calls.
 */
export type OwnershipRecord = { version: 1; pid: number; processStartTime: string; endpoint: string; configPath: string; startedAt: string };
export type ServicePaths = { config: string; record: string; lock: string; stopFile: string; log: string };
export type ApiProbe = 'ok' | 'unauthorized' | 'error' | 'unreachable';
export type StartResult = { result: 'started' | 'already_running'; pid: number; endpoint: string; staleRecordRemoved?: boolean };
export type StopResult = { result: 'stopped'; pid: number; mode: 'graceful' | 'forced' } | { result: 'not_running'; portInUse: boolean } | { result: 'stale_record_removed'; pid: number };
/** Channel probe section returned by `serviceHealth({ probe: true })`. */
export type HealthChannels = {
  slack?: SlackChannelHealth | 'unreadable';
  whatsapp?: WhatsAppProbeReport;
};
export type HealthReport = {
  state: 'healthy' | 'degraded' | 'unhealthy' | 'stopped' | 'stale_record' | 'foreign_listener'; endpoint: string; pid?: number; api?: ApiProbe;
  workingSetBytes?: number; dataBytes: number; logBytes: number; detail: string;
  /** Only when the config enables the draft executor. */
  executor?: ExecutorStatus | 'unreadable';
  /** Only when `--probe` is passed to `serviceHealth`. */
  channels?: HealthChannels;
};
/** One read-only diagnostic check produced by `serviceDoctor`. */
export type DoctorFinding = {
  id: string;
  status: 'pass' | 'warn' | 'fail';
  severity: 'info' | 'warning' | 'error';
  message: string;
  code?: string;
  fix?: string;
};
/** Complete strictly read-only diagnostic report returned by `serviceDoctor`. */
export type DoctorReport = {
  mode: 'doctor';
  readOnly: true;
  ok: boolean;
  state: 'healthy' | 'degraded' | 'unhealthy';
  configPath: string;
  findings: DoctorFinding[];
  channels?: HealthChannels;
};

const PWSH = 'C:/Program Files/PowerShell/7/pwsh.exe';
const LOG_ROTATE_BYTES = 1024 * 1024;
const main = fileURLToPath(new URL('../main.ts', import.meta.url));

export class OpsError extends Error {
  readonly detail: string;
  /** The port a `port_*` failure is about, so the operator and the logon launcher see it without reading the log. */
  readonly port?: number;
  constructor(code: string, detail = '', port?: number) { super(code); this.name = 'OpsError'; this.detail = detail; if (port !== undefined) this.port = port; }
}

export function servicePaths(configPath: string): ServicePaths {
  if (typeof configPath !== 'string' || !isAbsolute(configPath)) throw new OpsError('invalid_config_path');
  const dir = dirname(configPath);
  return { config: configPath, record: join(dir, 'assistant-service.json'), lock: join(dir, 'assistant-service.lock'),
    stopFile: join(dir, 'assistant-service.stop'), log: join(dir, 'assistant-service.log') };
}
/** Same privacy precheck and parser as the server itself; the token stays in memory and is never printed. */
export function loadConfig(configPath: string): Config {
  try { checkConfigPrivacy(configPath); } catch (error) {
    if (error instanceof AclInspectionTimeout) throw new OpsError('privacy_check_timed_out', 'the machine was too busy to inspect the ACL; retry');
    throw new OpsError('config_not_private', 'use a private directory and file; permissions are not repaired');
  }
  try { return readConfig(configPath); } catch { throw new OpsError('config_invalid', 'see node assistant/src/main.ts --help'); }
}
const portOf = (endpoint: string) => Number(endpoint.slice(endpoint.lastIndexOf(':') + 1));

/** The operating system's start time for `pid` (and its working set), or null when no such process exists. */
export function processInfo(pid: number): { startTime: string; workingSetBytes: number } | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') {
    const script = "$p=Get-Process -Id ([int]$env:OPS_PID) -ErrorAction SilentlyContinue; if($p){[Console]::Out.Write(\"$($p.StartTime.ToUniversalTime().Ticks) $($p.WorkingSet64)\")}; exit 0";
    // external: pwsh exits 1 after a silenced Get-Process error unless explicitly reset.
    const r = spawnSync(PWSH, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, OPS_PID: String(pid) }, encoding: 'utf8', timeout: 30_000, windowsHide: true });
    if (r.error || r.status !== 0) throw new OpsError('process_inspection_failed');
    const match = /^(\d+) (\d+)$/.exec(r.stdout.trim());
    return match ? { startTime: match[1], workingSetBytes: Number(match[2]) } : null;
  }
  const r = spawnSync('ps', ['-o', 'lstart=,rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 10_000 });
  if (r.error) throw new OpsError('process_inspection_failed');
  const line = r.stdout.trim();
  if (r.status !== 0 || !line) return null;
  const parts = line.split(/\s+/);
  return { startTime: parts.slice(0, -1).join(' '), workingSetBytes: Number(parts.at(-1)) * 1024 };
}
/** True only while the recorded pid still belongs to the process the start script launched. */
export function owns(record: { pid: number; processStartTime: string }): boolean {
  return processInfo(record.pid)?.startTime === record.processStartTime;
}
function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function portInUse(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection(port, '127.0.0.1');
    socket.setTimeout(1000, () => { socket.destroy(); resolve(true); });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}
/** One authenticated metadata read; any HTTP answer other than 200 is a definite verdict, not "starting". */
export async function probeApi(endpoint: string, token: string): Promise<ApiProbe> {
  try {
    const response = await authenticatedGet(endpoint, '/v1/tasks?limit=1', token);
    await response.body?.cancel();
    return response.status === 200 ? 'ok' : response.status === 401 ? 'unauthorized' : 'error';
  } catch { return 'unreachable'; }
}

async function probeExecutor(endpoint: string, token: string): Promise<ExecutorStatus | 'unreadable'> {
  try {
    const response = await authenticatedGet(endpoint, '/v1/executor', token);
    if (response.status !== 200) { await response.body?.cancel(); return 'unreadable'; }
    const status = await response.json() as ExecutorStatus;
    return status && typeof status.state === 'string' && typeof status.failing === 'boolean' ? status : 'unreadable';
  } catch { return 'unreadable'; }
}

function authenticatedGet(endpoint: string, path: string, token: string, timeoutMs = 3000): Promise<Response> {
  return fetch(`${endpoint}${path}`, { headers: { authorization: `Bearer ${token}` }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
}

async function probeChannelsEndpoint(endpoint: string, token: string, live: boolean): Promise<ChannelsHealthReport | 'unreadable'> {
  try {
    const response = await authenticatedGet(endpoint, `/v1/health/channels${live ? '?probe=1' : ''}`, token, 5000);
    if (response.status !== 200) { await response.body?.cancel(); return 'unreadable'; }
    const report = await response.json() as ChannelsHealthReport;
    return report && typeof report.ok === 'boolean' && report.slack && typeof report.slack.configured === 'boolean' ? report : 'unreadable';
  } catch { return 'unreadable'; }
}

function scrubTokens(text: string, tokens: readonly string[]): string {
  let out = text;
  for (const token of tokens) if (token) out = out.replaceAll(token, '[redacted]');
  return out.replace(/\b(?:xox[bpars]-[0-9A-Za-z-]{10,}|xapp-\d-[A-Za-z0-9-]{10,}|Bearer[ \t]+[A-Za-z0-9._~+/=-]{16,})\b/gi, '[redacted]');
}

function configTokens(config?: Config): string[] {
  if (!config) return [];
  return [config.token, config.slack?.appToken ?? '', config.slack?.botToken ?? ''].filter(Boolean);
}

function readRecord(path: string): OwnershipRecord | null {
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as OwnershipRecord;
    if (Number.isSafeInteger(value.pid) && typeof value.processStartTime === 'string') return value;
  } catch {   }
  return { version: 1, pid: 0, processStartTime: '', endpoint: '', configPath: '', startedAt: '' };
}


async function withLock<T>(paths: ServicePaths, fn: () => Promise<T>): Promise<T> {
  const self = processInfo(process.pid);
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(paths.lock, 'wx', 0o600);
      try { writeSync(fd, JSON.stringify({ pid: process.pid, processStartTime: self?.startTime ?? '' })); } finally { closeSync(fd); }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw new OpsError('service_busy', 'another start or stop for this config is in progress');
      let holder: { pid: number; processStartTime: string };

      try { holder = JSON.parse(readFileSync(paths.lock, 'utf8')); }
      catch { throw new OpsError('service_busy', `another start or stop is writing ${paths.lock}; if none is running, remove that file`); }
      if (alive(holder.pid) && owns(holder)) throw new OpsError('service_busy', 'another start or stop for this config is in progress');
      rmSync(paths.lock, { force: true });
    }
  }
  try { return await fn(); } finally { rmSync(paths.lock, { force: true }); }
}

/**
 * The server's own verdict on a failed listen, read from what it appended to the log after `fromByte` (`Listen failed:
 * <code>` in main.ts). The process outlives that failure, so waiting for it to exit reported a generic unhealthy start.
 */
export function listenFailure(log: string, fromByte: number): 'port_reserved' | 'port_in_use' | undefined {
  if (!existsSync(log)) return undefined;
  const code = /^Listen failed: (EACCES|EADDRINUSE)\b/m.exec(readFileSync(log).subarray(fromByte).toString('utf8'))?.[1];
  return code === 'EACCES' ? 'port_reserved' : code === 'EADDRINUSE' ? 'port_in_use' : undefined;
}

function rotateLog(log: string): void {
  if (existsSync(log) && statSync(log).size > LOG_ROTATE_BYTES) renameSync(log, `${log}.1`);
}
export function logTail(log: string, token: string, lines = 20): string {
  if (!existsSync(log)) return '';
  return readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean).slice(-lines).join('\n').replaceAll(token, '[redacted]');
}

export async function startService(options: { configPath: string; readyTimeoutMs?: number }): Promise<StartResult> {
  const paths = servicePaths(options.configPath);
  const config = loadConfig(paths.config);
  return withLock(paths, async () => {
    const record = readRecord(paths.record);
    let staleRecordRemoved = false;
    if (record) {
      if (owns(record)) return { result: 'already_running', pid: record.pid, endpoint: record.endpoint };
      rmSync(paths.record, { force: true });
      staleRecordRemoved = true;
    }
    if (await portInUse(portOf(config.endpoint))) throw new OpsError('port_in_use', 'a process this tool did not start listens on the configured port; it was not touched');
    rotateLog(paths.log);
    rmSync(paths.stopFile, { force: true });
    const logFrom = existsSync(paths.log) ? statSync(paths.log).size : 0;
    const log = openSync(paths.log, 'a', 0o600);
    let child;
    try {
      child = spawn(process.execPath, [main, '--config', paths.config], {
        detached: true, stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, OPTCHAT_ASSISTANT_STOP_FILE: paths.stopFile },
      });
    } finally { closeSync(log); }
    let exited = false;
    child.once('exit', () => { exited = true; });
    child.once('error', () => { exited = true; });
    const pid = child.pid ?? 0;
    const info = processInfo(pid);
    if (!info) throw new OpsError('start_failed', logTail(paths.log, config.token));
    const owned: OwnershipRecord = { version: 1, pid, processStartTime: info.startTime, endpoint: config.endpoint, configPath: paths.config, startedAt: new Date().toISOString() };
    writeFileSync(paths.record, JSON.stringify(owned), { mode: 0o600 });
    const deadline = Date.now() + (options.readyTimeoutMs ?? 15_000);
    let probe: ApiProbe = 'unreachable';
    let listenFailed: ReturnType<typeof listenFailure>;
    while (!exited && Date.now() < deadline) {
      probe = await probeApi(config.endpoint, config.token);
      if (probe !== 'unreachable') break;
      if ((listenFailed = listenFailure(paths.log, logFrom))) break;
      await sleep(150);
    }
    if (probe === 'ok') { child.unref(); return { result: 'started', pid, endpoint: config.endpoint, ...(staleRecordRemoved ? { staleRecordRemoved } : {}) }; }
    if (!exited && owns(owned)) { process.kill(pid); await waitForExit(pid, 5000); }
    rmSync(paths.record, { force: true });
    child.unref();
    listenFailed ??= listenFailure(paths.log, logFrom);
    if (listenFailed) throw new OpsError(listenFailed, logTail(paths.log, config.token), portOf(config.endpoint));
    throw new OpsError(exited ? 'start_failed' : 'start_unhealthy', logTail(paths.log, config.token));
  });
}


const TRANSIENT_START_CODES = new Set(['privacy_check_timed_out', 'process_inspection_failed', 'service_busy', 'start_unhealthy']);

/**
 * Retries `start` on transient failures until `waitMs` has passed; any other failure, or the last transient one, is
 * rethrown. Used at logon, where the first attempt often times out and nobody is watching the console.
 */
export async function startWithRetry<T>(start: () => Promise<T>, options: { waitMs: number; delayMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<T> {
  const now = options.now ?? Date.now, pause = options.sleep ?? sleep, delayMs = options.delayMs ?? 10_000;
  const deadline = now() + options.waitMs;
  for (;;) {
    try { return await start(); } catch (error) {
      if (!(error instanceof OpsError) || !TRANSIENT_START_CODES.has(error.message) || now() + delayMs > deadline) throw error;
      console.error(`${new Date().toISOString()} start attempt failed (${error.message}); retrying in ${Math.round(delayMs / 1000)} s`);
      await pause(delayMs);
    }
  }
}

async function waitForExit(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (!alive(pid)) return true; await sleep(100); }
  return !alive(pid);
}

export async function stopService(options: { configPath: string; graceMs?: number }): Promise<StopResult> {
  const paths = servicePaths(options.configPath);
  const config = loadConfig(paths.config);
  return withLock(paths, async () => {
    const record = readRecord(paths.record);
    if (!record) return { result: 'not_running', portInUse: await portInUse(portOf(config.endpoint)) };
    if (!owns(record)) { rmSync(paths.record, { force: true }); return { result: 'stale_record_removed', pid: record.pid }; }
    writeFileSync(paths.stopFile, '', { mode: 0o600 });
    try {
      let mode: 'graceful' | 'forced' = 'graceful';
      if (!await waitForExit(record.pid, options.graceMs ?? 10_000)) {

        if (owns(record)) process.kill(record.pid);
        mode = 'forced';
        if (!await waitForExit(record.pid, 5000)) throw new OpsError('stop_failed', 'the service did not exit');
      }
      rmSync(paths.record, { force: true });
      return { result: 'stopped', pid: record.pid, mode };
    } finally { rmSync(paths.stopFile, { force: true }); }
  });
}

function bytesOf(paths: string[]): number {
  return paths.reduce((sum, path) => sum + (existsSync(path) ? statSync(path).size : 0), 0);
}

function summarizeSlackFailure(slack: SlackChannelHealth | 'unreadable'): string {
  if (slack === 'unreadable') return 'the Slack channel health endpoint could not be read';
  if (!slack.configured) return 'Slack is not configured';
  if (slack.socket.state === 'stopped') {
    return `Slack Socket Mode is stopped (${slack.socket.reason ?? 'stopped'})`;
  }
  if (slack.auth && !slack.auth.ok) {
    return `Slack auth.test failed (${slack.auth.error ?? 'error'})`;
  }
  if (slack.auth?.missingScopes?.length) {
    return `Slack app is missing manifest scopes: ${slack.auth.missingScopes.join(', ')}`;
  }
  if (slack.socket.state === 'reconnecting') {
    return `Slack Socket Mode is reconnecting (${slack.socket.reason ?? 'reconnecting'})`;
  }
  return `Slack channel is ${slack.state}`;
}

export async function serviceHealth(options: {
  configPath: string;
  probe?: boolean;
  whatsappConfigPath?: string;
  probeWhatsApp?: typeof probeWhatsApp;
}): Promise<HealthReport> {
  const paths = servicePaths(options.configPath);
  const config = loadConfig(paths.config);
  const tokens = configTokens(config);
  const dataDir = dirname(config.databasePath);
  const base = { endpoint: config.endpoint, dataBytes: bytesOf(readdirSync(dataDir).filter(n => /\.(sqlite|db)(-wal|-shm|-journal)?$/.test(n)).map(n => join(dataDir, n))), logBytes: bytesOf([paths.log, `${paths.log}.1`]) };
  const record = readRecord(paths.record);
  const runWhatsApp = options.probeWhatsApp ?? probeWhatsApp;
  const attachWhatsAppOnly = async (report: HealthReport): Promise<HealthReport> => {
    if (!options.probe) return report;
    const whatsapp = await runWhatsApp({ ...(options.whatsappConfigPath ? { configPath: options.whatsappConfigPath } : {}), timeoutMs: 5000 });
    return {
      ...report,
      channels: {
        ...(!config.slack ? { slack: { configured: false, state: 'unconfigured' as const } } : {}),
        whatsapp,
      },
    };
  };
  if (!record) {
    return attachWhatsAppOnly(await portInUse(portOf(config.endpoint))
      ? { ...base, state: 'foreign_listener', detail: 'no ownership record, but another process listens on the configured port' }
      : { ...base, state: 'stopped', detail: 'no ownership record and the port is free' });
  }
  const info = processInfo(record.pid);
  if (info?.startTime !== record.processStartTime) {
    return attachWhatsAppOnly({ ...base, state: 'stale_record', pid: record.pid, detail: 'the recorded process is gone or its pid was reused; stop removes the record without signalling' });
  }
  const api = await probeApi(config.endpoint, config.token);
  let report: HealthReport = { ...base, state: api === 'ok' ? 'healthy' : 'unhealthy', pid: record.pid, api, workingSetBytes: info.workingSetBytes,
    detail: api === 'ok' ? 'authenticated loopback read succeeded' : `owned process is running but the API answered ${api}` };
  if (api === 'ok' && config.executor) {
    const executor = await probeExecutor(config.endpoint, config.token);
    if (executor !== 'unreadable' && executor.state === 'running' && !executor.failing) {
      report = { ...report, executor };
    } else {
      report = { ...report, executor, state: 'unhealthy', detail: executor === 'unreadable' ? 'the draft executor status could not be read'
        : executor.failing ? `the draft executor keeps failing: ${scrubTokens(executor.lastError ?? 'unknown error', tokens)}` : `the draft executor is ${executor.state}` };
    }
  }
  if (!options.probe) return report;
  const whatsapp = await runWhatsApp({ ...(options.whatsappConfigPath ? { configPath: options.whatsappConfigPath } : {}), timeoutMs: 5000 });
  let slack: SlackChannelHealth | 'unreadable' = { configured: false, state: 'unconfigured' };
  if (config.slack && api === 'ok') {
    const channelResp = await probeChannelsEndpoint(config.endpoint, config.token, true);
    slack = channelResp === 'unreadable' ? 'unreadable' : channelResp.slack;
  }
  const channels: HealthChannels = { ...(config.slack || api === 'ok' ? { slack } : {}), whatsapp };
  report = { ...report, channels };
  if (report.state === 'unhealthy') return report;
  if (config.slack && (slack === 'unreadable' || (slack.configured && slack.state === 'unhealthy'))) {
    return { ...report, state: 'unhealthy', detail: scrubTokens(summarizeSlackFailure(slack), tokens) };
  }
  if (!whatsapp.ok) {
    return { ...report, state: 'unhealthy', detail: scrubTokens(`WhatsApp wacli: ${whatsapp.detail}`, tokens) };
  }
  if (slack !== 'unreadable' && slack.configured && slack.state === 'degraded') {
    return { ...report, state: 'degraded', detail: scrubTokens(summarizeSlackFailure(slack), tokens) };
  }
  return report;
}

/** Runs strictly read-only diagnostics across config privacy, schema, ownership record, lock file, port, and channels. */
export async function serviceDoctor(options: {
  configPath: string;
  whatsappConfigPath?: string;
  probeWhatsApp?: typeof probeWhatsApp;
  probeSlackAuth?: typeof probeSlackAuth;
  platform?: NodeJS.Platform;
}): Promise<DoctorReport> {
  const paths = servicePaths(options.configPath);
  const platform = options.platform ?? process.platform;
  const findings: DoctorFinding[] = [];
  let config: Config | undefined;

  try {
    checkConfigPrivacy(paths.config);
    findings.push({ id: 'config_privacy', status: 'pass', severity: 'info', message: 'Config directory and file permissions are owner-only private.' });
  } catch (error) {
    if (error instanceof AclInspectionTimeout) {
      findings.push({
        id: 'config_privacy',
        status: 'fail',
        severity: 'error',
        code: 'privacy_check_timed_out',
        message: 'ACL inspection timed out before permissions could be verified.',
        fix: `node assistant/scripts/health.mjs --doctor --config "${paths.config}"`,
      });
    } else {
      const dir = dirname(paths.config);
      const fix = platform === 'win32'
        ? `icacls "${dir}" /inheritance:r /grant:r "$env:USERNAME:(OI)(CI)F" && icacls "${paths.config}" /inheritance:r /grant:r "$env:USERNAME:F"`
        : `chmod 700 "${dir}" && chmod 600 "${paths.config}"`;
      findings.push({
        id: 'config_privacy',
        status: 'fail',
        severity: 'error',
        code: 'config_not_private',
        message: 'Config directory or file is not owner-only private (permissions were not modified).',
        fix,
      });
    }
  }

  try {
    config = readConfig(paths.config);
    findings.push({ id: 'config_schema', status: 'pass', severity: 'info', message: 'Configuration schema is valid.' });
  } catch {
    findings.push({
      id: 'config_schema',
      status: 'fail',
      severity: 'error',
      code: 'config_invalid',
      message: 'Configuration file is missing, unreadable, or failed schema validation.',
      fix: 'node assistant/src/main.ts --help',
    });
  }

  const tokens = configTokens(config);
  const record = readRecord(paths.record);
  let ownedRunning = false;
  if (!record) {
    findings.push({ id: 'service_record', status: 'pass', severity: 'info', message: 'No assistant-service.json ownership record present.' });
  } else if (owns(record)) {
    ownedRunning = true;
    findings.push({ id: 'service_record', status: 'pass', severity: 'info', message: `Ownership record matches running process pid ${record.pid}.` });
  } else {
    findings.push({
      id: 'service_record',
      status: 'fail',
      severity: 'error',
      code: 'stale_record',
      message: `Stale assistant-service.json record for pid ${record.pid} (not removed by --doctor).`,
      fix: `node assistant/scripts/stop.mjs --config "${paths.config}"`,
    });
  }

  if (!existsSync(paths.lock)) {
    findings.push({ id: 'service_lock', status: 'pass', severity: 'info', message: 'No assistant-service.lock file present.' });
  } else {
    let lockStale = true;
    let holderPid = 0;
    try {
      const holder = JSON.parse(readFileSync(paths.lock, 'utf8')) as { pid?: unknown; processStartTime?: unknown };
      if (Number.isSafeInteger(holder?.pid) && typeof holder?.processStartTime === 'string') {
        holderPid = holder.pid as number;
        lockStale = !(alive(holderPid) && owns({ pid: holderPid, processStartTime: holder.processStartTime }));
      }
    } catch { lockStale = true; }
    if (lockStale) {
      findings.push({
        id: 'service_lock',
        status: 'fail',
        severity: 'error',
        code: 'stale_lock',
        message: 'Stale assistant-service.lock file detected (not removed by --doctor).',
        fix: platform === 'win32' ? `Remove-Item -LiteralPath "${paths.lock}"` : `rm "${paths.lock}"`,
      });
    } else {
      findings.push({
        id: 'service_lock',
        status: 'warn',
        severity: 'warning',
        code: 'service_busy',
        message: `Active assistant-service.lock held by pid ${holderPid}.`,
      });
    }
  }

  let apiOk = false;
  if (config) {
    const port = portOf(config.endpoint);
    const inUse = await portInUse(port);
    if (ownedRunning) {
      const api = await probeApi(config.endpoint, config.token);
      apiOk = api === 'ok';
      if (apiOk) {
        findings.push({ id: 'port_availability', status: 'pass', severity: 'info', message: `Assistant API answered on ${config.endpoint}.` });
      } else {
        findings.push({
          id: 'port_availability',
          status: 'fail',
          severity: 'error',
          code: `api_${api}`,
          message: `Owned process is running but ${config.endpoint} answered ${api}.`,
          fix: `node assistant/scripts/stop.mjs --config "${paths.config}" && node assistant/scripts/start.mjs --config "${paths.config}"`,
        });
      }
    } else if (inUse) {
      findings.push({
        id: 'port_availability',
        status: 'fail',
        severity: 'error',
        code: 'foreign_listener',
        message: `Port ${port} on 127.0.0.1 is already in use by another process.`,
        fix: platform === 'win32'
          ? `netstat -ano | findstr :${port}  # or choose a free port below 49152 in "${paths.config}"`
          : `ss -ltnp "sport = :${port}"  # or choose a free port in "${paths.config}"`,
      });
    } else {
      findings.push({
        id: 'port_availability',
        status: 'warn',
        severity: 'warning',
        code: 'service_stopped',
        message: `Port ${port} is free and the assistant service is not running.`,
        fix: `node assistant/scripts/start.mjs --config "${paths.config}"`,
      });
    }
  }

  const channels: HealthChannels = {};
  if (config) {
    if (!config.slack) {
      channels.slack = { configured: false, state: 'unconfigured' };
      findings.push({ id: 'slack_channel', status: 'pass', severity: 'info', code: 'unconfigured', message: 'Slack channel is not configured.' });
    } else if (apiOk) {
      const channelResp = await probeChannelsEndpoint(config.endpoint, config.token, true);
      channels.slack = channelResp === 'unreadable' ? 'unreadable' : channelResp.slack;
      if (channelResp === 'unreadable') {
        findings.push({
          id: 'slack_channel',
          status: 'fail',
          severity: 'error',
          code: 'channels_endpoint_unreadable',
          message: 'Could not read GET /v1/health/channels?probe=1 from the running assistant service.',
          fix: `node assistant/scripts/health.mjs --probe --config "${paths.config}"`,
        });
      } else if (channelResp.slack.configured && channelResp.slack.state === 'healthy') {
        findings.push({ id: 'slack_channel', status: 'pass', severity: 'info', message: `Slack channel is healthy (${channelResp.slack.capability}).` });
      } else if (channelResp.slack.configured) {
        const isError = channelResp.slack.state === 'unhealthy';
        findings.push({
          id: 'slack_channel',
          status: isError ? 'fail' : 'warn',
          severity: isError ? 'error' : 'warning',
          code: channelResp.slack.socket.state === 'stopped' ? (channelResp.slack.socket.reason ?? 'socket_stopped')
            : channelResp.slack.auth && !channelResp.slack.auth.ok ? (channelResp.slack.auth.error ?? 'auth_failed')
              : channelResp.slack.auth?.missingScopes?.length ? 'missing_scopes' : 'slack_degraded',
          message: scrubTokens(summarizeSlackFailure(channelResp.slack), tokens),
          ...(channelResp.slack.remediation ? { fix: scrubTokens(channelResp.slack.remediation, tokens) } : {}),
        });
      }
    } else if (config.slack.botToken) {
      const runSlackAuth = options.probeSlackAuth ?? probeSlackAuth;
      const auth = await runSlackAuth({ botToken: config.slack.botToken, timeoutMs: 5000 });
      const slackState = !auth.ok ? 'unhealthy' : (auth.missingScopes?.length ?? 0) > 0 ? 'degraded' : 'healthy';
      channels.slack = {
        configured: true,
        state: slackState,
        capability: slackState === 'healthy' ? 'write-capable' : 'degraded',
        socket: { state: 'stopped', reason: 'service_not_running', reconnectAttempts: 0 },
        auth,
        ...(auth.remediation ? { remediation: auth.remediation } : {}),
      };
      if (!auth.ok) {
        findings.push({
          id: 'slack_channel',
          status: 'fail',
          severity: 'error',
          code: auth.error ?? 'auth_failed',
          message: scrubTokens(`Slack auth.test failed (${auth.error ?? 'error'}).`, tokens),
          ...(auth.remediation ? { fix: scrubTokens(auth.remediation, tokens) } : {}),
        });
      } else if (auth.missingScopes?.length) {
        findings.push({
          id: 'slack_channel',
          status: 'warn',
          severity: 'warning',
          code: 'missing_scopes',
          message: `Slack app is missing manifest scopes: ${auth.missingScopes.join(', ')}.`,
          ...(auth.remediation ? { fix: auth.remediation } : {}),
        });
      } else {
        findings.push({ id: 'slack_channel', status: 'pass', severity: 'info', message: 'Slack bot token and manifest scopes are valid (service currently stopped).' });
      }
    } else {
      findings.push({ id: 'slack_channel', status: 'warn', severity: 'warning', code: 'socket_unverified', message: 'Slack Socket Mode is configured without botToken and the service is not running.' });
    }
  }

  const runWhatsApp = options.probeWhatsApp ?? probeWhatsApp;
  const whatsapp = await runWhatsApp({ ...(options.whatsappConfigPath ? { configPath: options.whatsappConfigPath } : {}), timeoutMs: 5000 });
  channels.whatsapp = whatsapp;
  if (whatsapp.state === 'unconfigured') {
    findings.push({ id: 'whatsapp_channel', status: 'pass', severity: 'info', code: 'unconfigured', message: 'WhatsApp (wacli) is not configured.' });
  } else if (whatsapp.ok) {
    findings.push({ id: 'whatsapp_channel', status: 'pass', severity: 'info', message: 'WhatsApp (wacli) is authenticated and readable.' });
  } else {
    const isError = whatsapp.state === 'unhealthy';
    findings.push({
      id: 'whatsapp_channel',
      status: isError ? 'fail' : 'warn',
      severity: isError ? 'error' : 'warning',
      ...(whatsapp.error ? { code: whatsapp.error } : {}),
      message: scrubTokens(`WhatsApp wacli: ${whatsapp.detail}`, tokens),
      ...(whatsapp.remediation ? { fix: scrubTokens(whatsapp.remediation, tokens) } : {}),
    });
  }

  const hasFail = findings.some(f => f.status === 'fail');
  const hasWarn = findings.some(f => f.status === 'warn');
  const state = hasFail ? 'unhealthy' : hasWarn ? 'degraded' : 'healthy';
  return {
    mode: 'doctor',
    readOnly: true,
    ok: !hasFail,
    state,
    configPath: paths.config,
    findings,
    channels,
  };
}
