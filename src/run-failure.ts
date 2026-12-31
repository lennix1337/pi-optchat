import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { quotaStopText } from './quota-hold.ts';
import {
  accountLabel,
  authFailureFromMessages,
  type LoginChannel,
  type RemoteLoginManager,
  type ResumePrompt,
} from './remote-login.ts';
import { scrubSecrets } from './secret-scrub.ts';

/** external: the dotfiles command `pi-restart` touches `<agentDir>/self-restart/<pid>` right before it stops that Pi. */
export const SELF_RESTART_DIR = 'self-restart';
const SELF_RESTART_FRESH_MS = 2 * 60_000;
export const RESTARTING = '🔄 Reiniciando o Pi, como pedido; a sessão nova continua daqui.';
export const EMPTY_RUN = 'Recebi, mas a execução terminou sem resposta em texto (erro ou interrupção). Manda de novo se precisar.';

/** Whether a recent self-restart marker exists for `pid` under `agentDir`. */
export function selfRestartPending(agentDir: string, pid: number, now: number): boolean {
  try {
    const age = now - Math.floor(statSync(join(agentDir, SELF_RESTART_DIR, String(pid))).mtimeMs);
    return age >= 0 && age < SELF_RESTART_FRESH_MS;
  } catch {
    return false;
  }
}

/** Formats a failed or aborted run's stop reason and scrubbed error message (or restart notice). */
export function formatRunFailure(messages: readonly AgentMessage[], restarting = false, held = ''): string {
  const last = [...messages].reverse().find(m => m.role === 'assistant') as { stopReason?: string; errorMessage?: string } | undefined;
  if (last?.stopReason === 'aborted' && restarting) return RESTARTING;
  const detail = last?.errorMessage ? scrubSecrets(last.errorMessage) : 'sem detalhes';
  const why = last?.stopReason === 'aborted' ? ': foi interrompida no meio.' : last?.stopReason === 'error' ? ` (error): ${detail}` : '';
  return held ? `⚠️ Parei no meio, sem terminar de conferir esta resposta${why || '.'}` : why && `⚠️ A execução parou sem resposta${why}`;
}

export interface FailureTextOptions {
  failover?: () => unknown;
  quotaBack?: () => number | undefined;
  now?: () => number;
  restarting?: () => boolean;
  held?: string;
  pid?: number;
}

/** Classifies non-auth run failures: restart notice, quota cooldown notice, or formatted stopReason/errorMessage. */
export function classifyFailureText(messages: readonly AgentMessage[], options: FailureTextOptions = {}): string {
  const held = options.held ?? '';
  const text = formatRunFailure(messages, options.restarting?.(), held);
  if (!text || held || text === RESTARTING) return text;
  const now = (options.now ?? Date.now)();
  return quotaStopText(options.failover?.(), options.pid ?? process.pid, options.quotaBack?.(), now) ?? text;
}

export interface AuthFailureOptions {
  channel: LoginChannel;
  model?: () => string | undefined;
  remoteLogin?: RemoteLoginManager;
  resumePrompt?: ResumePrompt;
}

/** Detects auth-expiry failures and starts channel-accurate OAuth recovery or returns a reconnect notice. */
export async function classifyAuthFailure(
  messages: readonly AgentMessage[],
  options: AuthFailureOptions,
): Promise<string> {
  const authFail = authFailureFromMessages(messages, options.model?.()?.split('/')[0]);
  if (!authFail) return '';
  if (options.remoteLogin) {
    const step = await options.remoteLogin.handleAuthFailure(
      authFail.provider,
      authFail.errorMessage,
      options.resumePrompt,
      options.channel,
    );
    return step.text;
  }
  const label = authFail.provider ? `*${accountLabel(authFail.provider)}* (\`${authFail.provider}\`)` : 'a conta atual';
  const where = options.channel === 'whatsapp' ? 'aqui neste chat' : 'aqui na DM';
  return `🔐 *Sessão expirada em ${label}.* Mande *login* ${where} ou rode \`/login\` no terminal para reconectar.`;
}

export interface RunFailureOptions extends FailureTextOptions, AuthFailureOptions {
  fallback?: string;
}

/** Classifies an empty-output agent run across auth expiry, self-restart, quota cooldown, and API/abort errors. */
export async function classifyRunFailure(
  messages: readonly AgentMessage[],
  options: RunFailureOptions,
): Promise<string> {
  const authNotice = await classifyAuthFailure(messages, options);
  if (authNotice) return authNotice;
  const failureNotice = classifyFailureText(messages, options);
  if (failureNotice) return failureNotice;
  return options.fallback ?? EMPTY_RUN;
}
