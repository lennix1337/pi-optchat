import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ChannelsHealthReport } from '../assistant/src/channels/health.ts';
import { assistantConfig, assistantRequest, HttpError } from './assistant-client.ts';
import type { LocalProbe, ProbeResult } from './prod-health.ts';

/**
 * The local assistant service as a sense: one authenticated loopback read of the endpoint in the profile's
 * assistant.json, followed by a local-only read of `GET /v1/health/channels` (no external Slack calls on the
 * five-minute tick). Slack, the inbox and the task queue all go through that service, so when it or its Slack
 * Socket Mode link is down the usual alert channel is down with it; this monitor tells the operator in the
 * terminal instead (see `defaultMonitors`).
 * On 11/11 a reboot made Windows reserve the configured port, the service never came back and nothing noticed for five hours.
 */
export const ASSISTANT_HEALTH_FILE = 'assistant-health.json';
export const ASSISTANT_PROBE = 'Assistente local';
const READ_TIMEOUT_MS = 5000;

type Read = (dir: string) => Promise<unknown>;
type ReadChannels = (dir: string) => Promise<unknown>;
const readTasks: Read = dir => assistantRequest(assistantConfig({ dir }), '/v1/tasks?limit=1', undefined, READ_TIMEOUT_MS);
const readChannelsHealth: ReadChannels = dir => assistantRequest(assistantConfig({ dir }), '/v1/health/channels', undefined, READ_TIMEOUT_MS);

const why = (error: unknown): string => {
  if (error instanceof HttpError) return `HTTP ${error.status}`;
  if (error instanceof Error && error.name === 'TimeoutError') return `sem resposta em ${READ_TIMEOUT_MS / 1000}s`;
  const code = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === 'string' ? `sem conexão (${code})` : 'falha ao ler o serviço';
};

function isChannelsHealthReport(value: unknown): value is ChannelsHealthReport {
  return Boolean(value && typeof value === 'object' && typeof (value as ChannelsHealthReport).ok === 'boolean' && (value as ChannelsHealthReport).slack && typeof (value as ChannelsHealthReport).slack.configured === 'boolean');
}

function judgeChannels(endpoint: string, ms: number, report: ChannelsHealthReport): ProbeResult {
  const { slack } = report;
  if (!slack.configured) return { ok: true, ms };
  if (slack.socket.state === 'stopped') {
    const code = slack.socket.reason ?? slack.socket.lastError ?? 'stopped';
    return { ok: false, ms, problem: `${endpoint}: Slack Socket Mode parado (${code})` };
  }
  if (slack.auth && !slack.auth.ok) {
    return { ok: false, ms, problem: `${endpoint}: Slack auth falhou (${slack.auth.error ?? 'error'})` };
  }
  if (!report.ok || slack.state === 'unhealthy') {
    return { ok: false, ms, problem: `${endpoint}: canal Slack indisponível (${slack.socket.reason ?? slack.state})` };
  }
  if (slack.state === 'degraded') {
    const reason = slack.auth?.missingScopes?.length
      ? `escopos ausentes: ${slack.auth.missingScopes.join(', ')}`
      : slack.socket.state === 'reconnecting'
        ? `reconectando (${slack.socket.reason ?? 'reconnecting'})`
        : 'degradado';
    return { ok: true, ms, detail: `Slack degradado (${reason})` };
  }
  return { ok: true, ms };
}

export function assistantProbe(
  read: Read = readTasks,
  now: () => number = Date.now,
  readChannels: ReadChannels | undefined = read === readTasks ? readChannelsHealth : undefined,
): LocalProbe {
  return {
    name: ASSISTANT_PROBE,
    async check({ dir } = { dir: '' }): Promise<ProbeResult> {

      if (!existsSync(join(dir, 'assistant.json'))) return { ok: true, ms: 0, detail: 'serviço não configurado neste perfil' };
      let endpoint: string;
      try { endpoint = assistantConfig({ dir }).endpoint; } catch { return { ok: false, ms: 0, problem: 'assistant.json ilegível ou inválido' }; }
      const started = now();
      try { await read(dir); }
      catch (error) { return { ok: false, ms: now() - started, problem: `${endpoint}: ${why(error)}` }; }
      if (!readChannels) return { ok: true, ms: now() - started };
      try {
        const channels = await readChannels(dir);
        const ms = now() - started;
        return isChannelsHealthReport(channels) ? judgeChannels(endpoint, ms, channels) : { ok: true, ms };
      } catch (error) {
        if (error instanceof HttpError && (error.status === 404 || error.status === 401)) {
          return { ok: true, ms: now() - started };
        }
        return { ok: false, ms: now() - started, problem: `${endpoint}: ${why(error)}` };
      }
    },
  };
}

/** What the woken agent is told: where to look, and that Slack cannot carry the answer. */
export const ASSISTANT_WAKE_NOTE = "The local assistant service or its Slack Socket Mode channel (the one in this profile's assistant.json, which Slack and the inbox go through) has failed two health reads in a row, so Slack delivery is down with it. Tell the operator here, in the terminal. Run `node assistant/scripts/health.mjs --probe` or `--doctor` and look at the service log beside its config: a `Listen failed: EACCES` means Windows reserved the port (netsh interface ipv4 show excludedportrange protocol=tcp), so move the endpoint to a port below 49152 in both configs; a stopped Slack socket (`token_revoked`, `link_disabled`) requires rotating the app token or re-enabling Socket Mode.";
