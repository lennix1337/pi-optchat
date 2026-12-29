import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SlackSocketStatus } from './slack-socket.ts';

/** Capability summary for the configured Slack channel. */
export type SlackCapability = 'read-only' | 'write-capable' | 'degraded';

/** Result of a live Slack `auth.test` and OAuth scope check. */
export type SlackAuthProbe = {
  ok: boolean;
  teamId?: string;
  botId?: string;
  userId?: string;
  error?: string;
  scopesChecked?: boolean;
  missingScopes?: string[];
  missingPinScopes?: string[];
  missingEmojiScopes?: string[];
  remediation?: string;
};

/** Live Slack channel health returned by `GET /v1/health/channels`. */
export type SlackChannelHealth =
  | {
    configured: false;
    state: 'unconfigured';
  }
  | {
    configured: true;
    state: 'healthy' | 'degraded' | 'unhealthy';
    capability: SlackCapability;
    socket: SlackSocketStatus;
    auth?: SlackAuthProbe;
    remediation?: string;
  };

/** Structured response payload for `GET /v1/health/channels`. */
export type ChannelsHealthReport = {
  ok: boolean;
  state: 'healthy' | 'degraded' | 'unhealthy';
  slack: SlackChannelHealth;
};

/** Options for probing Slack `auth.test` and manifest OAuth scopes. */
export type ProbeSlackAuthOptions = {
  botToken: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  manifestPath?: string;
};

const AUTH_TEST_URL = 'https://slack.com/api/auth.test';
const MAX_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_MANIFEST_PATH = fileURLToPath(new URL('../../slack-manifest.json', import.meta.url));
const FALLBACK_MANIFEST_SCOPES = [
  'im:history', 'im:read', 'im:write', 'chat:write', 'chat:write.customize',
  'channels:read', 'channels:history', 'channels:manage', 'channels:join',
  'groups:read', 'groups:history', 'groups:write', 'users:read', 'emoji:read',
  'reactions:write', 'reactions:read', 'pins:write', 'pins:read',
  'files:read', 'files:write', 'commands', 'app_mentions:read',
] as const;

const PIN_SCOPES = ['pins:read', 'pins:write'] as const;
const EMOJI_SCOPES = ['emoji:read'] as const;

const sanitizeCode = (value: unknown, fallback: string): string => {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[^\w.-]/g, '').slice(0, 60);
  return cleaned || fallback;
};

const safeId = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[A-Z0-9]{2,32}$/.test(value) ? value : undefined;

/** Reads required bot OAuth scopes from `assistant/slack-manifest.json` with a built-in fallback. */
export function requiredSlackBotScopes(manifestPath = DEFAULT_MANIFEST_PATH): string[] {
  try {
    if (!existsSync(manifestPath)) return [...FALLBACK_MANIFEST_SCOPES];
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { oauth_config?: { scopes?: { bot?: unknown } } };
    const scopes = parsed?.oauth_config?.scopes?.bot;
    if (Array.isArray(scopes) && scopes.length > 0 && scopes.every(s => typeof s === 'string' && s.trim().length > 0)) {
      return scopes.map(s => s.trim());
    }
  } catch {   }
  return [...FALLBACK_MANIFEST_SCOPES];
}

/** Returns an actionable remediation message for a Slack Socket Mode error or disconnect reason. */
export function slackSocketRemediation(reason?: string): string {
  if (reason === 'token_revoked' || reason === 'invalid_auth' || reason === 'not_allowed_token_type') {
    return 'Rotate the Slack app-level token (xapp-...) in server.json and restart the assistant service.';
  }
  if (reason === 'link_disabled') {
    return 'Re-enable Socket Mode in the Slack app settings (assistant/slack-manifest.json) and restart the assistant service.';
  }
  if (reason === 'network') {
    return 'Check outbound network connectivity to slack.com and inspect assistant-service.log.';
  }
  return 'Inspect assistant-service.log and restart the assistant service.';
}

function slackAuthRemediation(error: string): string {
  if (error === 'token_revoked' || error === 'invalid_auth' || error === 'not_authed' || error === 'account_inactive') {
    return 'Rotate the Slack bot token (xoxb-...) in server.json and restart the assistant service.';
  }
  if (error === 'timeout') {
    return 'Slack auth.test timed out; check outbound connectivity to slack.com and retry.';
  }
  return 'Check the Slack bot token and connectivity to slack.com, then retry health.mjs --probe.';
}

/** Runs a bounded live Slack `auth.test` check and compares `x-oauth-scopes` against `assistant/slack-manifest.json`. */
export async function probeSlackAuth(options: ProbeSlackAuthOptions): Promise<SlackAuthProbe> {
  const fetcher = options.fetch ?? globalThis.fetch;
  const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? MAX_PROBE_TIMEOUT_MS, MAX_PROBE_TIMEOUT_MS));
  try {
    const response = await fetcher(AUTH_TEST_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.botToken}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json().catch(() => null) as { ok?: unknown; error?: unknown; team_id?: unknown; bot_id?: unknown; user_id?: unknown } | null;
    if (!response.ok || !body || body.ok !== true) {
      const error = sanitizeCode(body?.error, `http_${response.status}`);
      return { ok: false, error, remediation: slackAuthRemediation(error) };
    }
    const scopesHeader = response.headers.get('x-oauth-scopes');
    const scopesChecked = scopesHeader !== null;
    const required = requiredSlackBotScopes(options.manifestPath);
    const granted = scopesChecked
      ? new Set(scopesHeader.split(',').map(s => s.trim()).filter(Boolean))
      : new Set<string>();
    const missingScopes = scopesChecked ? required.filter(scope => !granted.has(scope)) : [];
    const missingPinScopes = PIN_SCOPES.filter(scope => missingScopes.includes(scope));
    const missingEmojiScopes = EMOJI_SCOPES.filter(scope => missingScopes.includes(scope));
    const remediation = missingScopes.length > 0
      ? `Reinstall the updated Slack app manifest (assistant/slack-manifest.json) to grant missing scopes: ${missingScopes.join(', ')}.`
      : undefined;
    const teamId = safeId(body.team_id);
    const botId = safeId(body.bot_id);
    const userId = safeId(body.user_id);
    return {
      ok: true,
      ...(teamId ? { teamId } : {}),
      ...(botId ? { botId } : {}),
      ...(userId ? { userId } : {}),
      scopesChecked,
      ...(scopesChecked ? { missingScopes } : {}),
      ...(missingPinScopes.length ? { missingPinScopes } : {}),
      ...(missingEmojiScopes.length ? { missingEmojiScopes } : {}),
      ...(remediation ? { remediation } : {}),
    };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const code = timedOut ? 'timeout' : 'network_error';
    return { ok: false, error: code, remediation: slackAuthRemediation(code) };
  }
}

/** Creates the channel health reader wired into `createAssistantServer` for `GET /v1/health/channels`. */
export function createSlackChannelHealth(options: {
  socketStatus: () => SlackSocketStatus;
  botToken?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  manifestPath?: string;
}): (probeOptions?: { probe?: boolean }) => Promise<ChannelsHealthReport> {
  return async (probeOptions?: { probe?: boolean }): Promise<ChannelsHealthReport> => {
    const socket = options.socketStatus();
    const auth = probeOptions?.probe && options.botToken
      ? await probeSlackAuth({
        botToken: options.botToken,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.manifestPath ? { manifestPath: options.manifestPath } : {}),
      })
      : undefined;

    let capability: SlackCapability = options.botToken ? 'write-capable' : 'read-only';
    let state: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';
    let remediation: string | undefined;

    if (socket.state === 'stopped') {
      state = 'unhealthy';
      capability = 'degraded';
      remediation = slackSocketRemediation(socket.reason);
    } else if (socket.state === 'reconnecting') {
      state = 'degraded';
      capability = 'degraded';
      remediation = slackSocketRemediation(socket.reason);
    }

    if (auth) {
      if (!auth.ok) {
        state = 'unhealthy';
        capability = 'degraded';
        remediation ??= auth.remediation;
      } else if ((auth.missingScopes?.length ?? 0) > 0) {
        if (state === 'healthy') state = 'degraded';
        capability = 'degraded';
        remediation ??= auth.remediation;
      }
    }

    return {
      ok: state !== 'unhealthy',
      state,
      slack: {
        configured: true,
        state,
        capability,
        socket,
        ...(auth ? { auth } : {}),
        ...(remediation ? { remediation } : {}),
      },
    };
  };
}
