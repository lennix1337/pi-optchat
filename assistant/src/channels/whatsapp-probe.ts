import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Minimal validated WhatsApp bridge config from `~/.pi/agent/optchat-whatsapp.json`. */
export type WhatsAppProbeConfig = { wacli: string; chat: string; operator: string; account?: string };

/** Structured result of a read-only WhatsApp `wacli` readiness probe. */
export type WhatsAppProbeReport = {
  configured: boolean;
  ok: boolean;
  state: 'healthy' | 'degraded' | 'unhealthy' | 'unconfigured';
  authenticated?: boolean;
  lastSyncAt?: string;
  syncStale?: boolean;
  error?: string;
  detail: string;
  remediation?: string;
};

/** Runner abstraction for invoking `wacli` in tests and production. */
export type WhatsAppProbeRunner = (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;

/** Options for `probeWhatsApp`. */
export type ProbeWhatsAppOptions = {
  configPath?: string;
  timeoutMs?: number;
  maxSyncAgeMs?: number;
  now?: () => number;
  run?: WhatsAppProbeRunner;
};

const MAX_TIMEOUT_MS = 5000;
const DEFAULT_MAX_SYNC_AGE_MS = 30 * 60_000;
const JID_RE = /^[\w.:-]+@[\w.]+$/;
const SECRET_RE = /\b(?:xox[bpars]-[0-9A-Za-z-]{10,}|xapp-\d-[A-Za-z0-9-]{10,}|Bearer[ \t]+[A-Za-z0-9._~+/=-]{16,})\b/gi;

/** Default path to the operator's `optchat-whatsapp.json` config file. */
export function defaultWhatsAppConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'optchat-whatsapp.json');
}

function scrubDetail(value: string): string {
  return value.replace(SECRET_RE, '[redacted]').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, 180);
}

function parseConfig(configPath: string): { present: false } | { present: true; config?: WhatsAppProbeConfig } {
  if (!existsSync(configPath)) return { present: false };
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<WhatsAppProbeConfig>;
    if (typeof raw?.wacli !== 'string' || !raw.wacli.trim() || !JID_RE.test(String(raw.chat ?? '')) || !(raw.operator === 'self' || JID_RE.test(String(raw.operator ?? '')))) {
      return { present: true };
    }
    return {
      present: true,
      config: {
        wacli: raw.wacli.trim(),
        chat: raw.chat!,
        operator: raw.operator!,
        ...(typeof raw.account === 'string' && raw.account.trim() ? { account: raw.account.trim() } : {}),
      },
    };
  } catch {
    return { present: true };
  }
}

const defaultRunner: WhatsAppProbeRunner = (file, args, timeoutMs) => new Promise((resolve, reject) =>
  execFile(file, args as string[], { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 }, (error, stdout) => {
    if (error) reject(error);
    else resolve(stdout);
  }));

function accountFlag(account?: string): string {
  return account ? `--account ${account} ` : '';
}

function classifyWacliError(message: string, config: WhatsAppProbeConfig): { error: string; remediation: string } {
  const lower = message.toLowerCase();
  if (lower.includes('lock') || lower.includes('busy')) {
    return {
      error: 'wacli_store_locked',
      remediation: 'Check running wacli sync processes or wait for the wacli store lock to clear.',
    };
  }
  if (lower.includes('auth') || lower.includes('pair') || lower.includes('login') || lower.includes('logged out') || lower.includes('session')) {
    return {
      error: 'wacli_unauthenticated',
      remediation: `Re-authenticate wacli: ${config.wacli} ${accountFlag(config.account)}auth`,
    };
  }
  if (lower.includes('sync')) {
    return {
      error: 'wacli_sync_error',
      remediation: `Restart wacli sync: ${config.wacli} ${accountFlag(config.account)}sync --follow`,
    };
  }
  return {
    error: 'wacli_error',
    remediation: `Inspect wacli status manually: ${config.wacli} ${accountFlag(config.account)}--json --read-only auth status`,
  };
}

function extractSyncTimestamp(data: Record<string, unknown>): string | undefined {
  for (const key of ['last_sync_at', 'lastSyncAt', 'last_sync', 'lastSync', 'synced_at', 'syncedAt']) {
    const value = data[key];
    if (typeof value === 'string' && value.trim() && Number.isFinite(Date.parse(value))) return value.trim();
  }
  return undefined;
}

/** Runs a bounded, strictly read-only WhatsApp `wacli` readiness probe. */
export async function probeWhatsApp(options: ProbeWhatsAppOptions = {}): Promise<WhatsAppProbeReport> {
  const configPath = options.configPath ?? defaultWhatsAppConfigPath();
  const parsed = parseConfig(configPath);
  if (!parsed.present) {
    return { configured: false, ok: true, state: 'unconfigured', detail: 'WhatsApp config not found' };
  }
  if (!parsed.config) {
    return {
      configured: true,
      ok: false,
      state: 'unhealthy',
      error: 'config_invalid',
      detail: 'optchat-whatsapp.json is unreadable or invalid',
      remediation: `Fix ${configPath} (required fields: wacli, chat, operator).`,
    };
  }

  const config = parsed.config;
  const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? MAX_TIMEOUT_MS, MAX_TIMEOUT_MS));
  const maxSyncAgeMs = options.maxSyncAgeMs ?? DEFAULT_MAX_SYNC_AGE_MS;
  const now = options.now ?? Date.now;
  const run = options.run ?? defaultRunner;
  const args = [...(config.account ? ['--account', config.account] : []), '--json', '--read-only', 'auth', 'status'];

  let stdout: string;
  try {
    stdout = await run(config.wacli, args, timeoutMs);
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    if (err?.code === 'ENOENT') {
      return {
        configured: true,
        ok: false,
        state: 'unhealthy',
        error: 'wacli_not_found',
        detail: 'wacli binary not found',
        remediation: `Install wacli or update the "wacli" path in ${configPath}.`,
      };
    }
    if (err?.code === 'ETIMEDOUT' || err?.killed === true || err?.name === 'TimeoutError') {
      return {
        configured: true,
        ok: false,
        state: 'unhealthy',
        error: 'wacli_timeout',
        detail: `wacli did not answer within ${timeoutMs}ms`,
        remediation: `Check whether wacli is hung or locked, then run: ${config.wacli} ${accountFlag(config.account)}--json --read-only auth status`,
      };
    }
    const detail = scrubDetail(error instanceof Error ? error.message : String(error)) || 'wacli invocation failed';
    const classified = classifyWacliError(detail, config);
    return {
      configured: true,
      ok: false,
      state: 'unhealthy',
      error: classified.error,
      detail,
      remediation: classified.remediation,
    };
  }

  let body: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(stdout.trim());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_json');
    body = value as Record<string, unknown>;
  } catch {
    return {
      configured: true,
      ok: false,
      state: 'unhealthy',
      error: 'wacli_invalid_output',
      detail: 'wacli returned non-JSON status output',
      remediation: `Verify the wacli binary supports --json --read-only auth status (${config.wacli}).`,
    };
  }

  if (body.success === false) {
    const detail = scrubDetail(typeof body.error === 'string' ? body.error : 'wacli reported failure') || 'wacli reported failure';
    const classified = classifyWacliError(detail, config);
    return {
      configured: true,
      ok: false,
      state: 'unhealthy',
      error: classified.error,
      detail,
      remediation: classified.remediation,
    };
  }

  const data = (body.data && typeof body.data === 'object' && !Array.isArray(body.data)
    ? body.data
    : body) as Record<string, unknown>;
  const authenticated = data.authenticated === false || data.paired === false || data.logged_in === false || data.loggedIn === false
    ? false
    : true;
  if (!authenticated) {
    return {
      configured: true,
      ok: false,
      state: 'unhealthy',
      authenticated: false,
      error: 'wacli_unauthenticated',
      detail: 'wacli device session is not authenticated',
      remediation: `Re-authenticate wacli: ${config.wacli} ${accountFlag(config.account)}auth`,
    };
  }

  if (typeof data.sync_error === 'string' && data.sync_error.trim()) {
    const detail = scrubDetail(data.sync_error);
    return {
      configured: true,
      ok: false,
      state: 'degraded',
      authenticated: true,
      error: 'wacli_sync_error',
      detail: `wacli sync error: ${detail}`,
      remediation: `Restart wacli sync: ${config.wacli} ${accountFlag(config.account)}sync --follow`,
    };
  }

  const lastSyncAt = extractSyncTimestamp(data);
  if (lastSyncAt) {
    const ageMs = now() - Date.parse(lastSyncAt);
    if (ageMs > maxSyncAgeMs) {
      const minutes = Math.round(ageMs / 60_000);
      return {
        configured: true,
        ok: false,
        state: 'degraded',
        authenticated: true,
        lastSyncAt,
        syncStale: true,
        error: 'wacli_sync_stale',
        detail: `wacli sync is stale (${minutes}m since last sync)`,
        remediation: `Restart wacli sync: ${config.wacli} ${accountFlag(config.account)}sync --follow`,
      };
    }
  }

  return {
    configured: true,
    ok: true,
    state: 'healthy',
    authenticated: true,
    ...(lastSyncAt ? { lastSyncAt, syncStale: false } : {}),
    detail: 'wacli authenticated and readable',
  };
}
