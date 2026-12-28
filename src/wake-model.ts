import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { ModelChoice } from './compactor.ts';
import { accountGroup as family, wakeModelFor, type ProfileConfig } from './profiles.ts';
import { isNotice, kindOf } from './message-kind.ts';
import { atomicWrite } from './store.ts';

/** The main model a wake switched away from, and the wake model it switched to. On disk, so a /reload or crash in the
 * middle of a wake still puts it back. */
export const WAKE_RESTORE_FILE = 'wake-restore.json';
interface Restore extends ModelChoice { wake?: { provider: string; model: string } }

export interface WakeHost<M> {
  current(): (M & { provider: string; id: string }) | undefined;
  find(provider: string, model: string): M | undefined;
  setModel(model: M): Promise<boolean>;
  switching?(model: M, active: boolean): void;
  thinking(): ThinkingLevel;
  setThinking(level: ThinkingLevel): void;
  notify(text: string, level: 'warning' | 'error'): void;
}

const saved = (dir: string): Restore | undefined => {
  const file = join(dir, WAKE_RESTORE_FILE);
  if (!existsSync(file)) return undefined;
  const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<Restore>;
  return typeof value.provider === 'string' && typeof value.model === 'string' && typeof value.thinking === 'string' ? value as Restore : undefined;
};

async function switchModel<M>(host: WakeHost<M>, model: M, thinking: ThinkingLevel) {
  host.switching?.(model, true);
  try {
    if (!await host.setModel(model)) return false;
    host.setThinking(thinking);
    return true;
  } finally {
    host.switching?.(model, false);
  }
}

/** Switches to `choice` for a wake, recording the main model first; a wake while already switched keeps the first record. */
export async function wakeOn<M>(dir: string, choice: ModelChoice | undefined, host: WakeHost<M>) {
  const current = host.current();
  if (!choice || !current) return;
  const model = host.find(choice.provider, choice.model);
  const first = !saved(dir);
  if (first) atomicWrite(join(dir, WAKE_RESTORE_FILE), JSON.stringify({ provider: current.provider, model: current.id, thinking: host.thinking(),
    wake: { provider: choice.provider, model: choice.model } } satisfies Restore));
  if (model && await switchModel(host, model, choice.thinking)) return;
  if (first) rmSync(join(dir, WAKE_RESTORE_FILE), { force: true });
  host.notify(`Wake model ${choice.provider}/${choice.model} is unavailable; this wake runs on ${current.provider}/${current.id}.`, 'warning');
}

/** What the session goes back to when the wake that holds it ends: the model that answers the operator. Undefined when the
 * session is on a model of its own. */
export function afterWake(dir: string, current: { provider: string; id: string } | undefined): ModelChoice | undefined {
  const back = saved(dir);
  if (!back || back.wake && current && (current.id !== back.wake.model || family(current.provider) !== family(back.wake.provider))) return undefined;
  return { ...back, provider: current && family(current.provider) === family(back.provider) ? current.provider : back.provider };
}

/** Puts back the model a wake switched away from, if any. The record stays when that fails, so the next settle tries again.
 * Only the wake's own model is switched back: when the session left it during the wake (a multi-account failover to another
 * provider, or /model), that choice stands and the record goes. A rotation to another account of the same family keeps that
 * account: the main model comes back on it, not on the account the wake started from (it may be the one out of quota). */
export async function wakeOff<M>(dir: string, host: WakeHost<M>) {
  const drop = () => rmSync(join(dir, WAKE_RESTORE_FILE), { force: true });
  const back = afterWake(dir, host.current());
  if (!back) return drop();
  const model = host.find(back.provider, back.model);
  if (!model || !await switchModel(host, model, back.thinking)) {
    host.notify(`Could not switch back to ${back.provider}/${back.model} after the wake; choose it with /model.`, 'error');
    return;
  }
  drop();
}

/** Only machine-originated custom messages are eligible, never user messages. */
export function machineTurn(customType: string, content: string | readonly { type: string; text?: string }[]): boolean {
  if (customType !== 'gitwatch' && customType !== 'optchat-reload-resume' && customType !== 'optchat-report') return false;
  return isNotice(kindOf(typeof content === 'string' ? content : content.map(part => part.type === 'text' ? part.text ?? '' : '').join(''), customType));
}

export async function machineWakeOn<M>(dir: string, config: ProfileConfig, event: { messageType: 'user' } | { messageType: 'custom'; message: { customType: string; content: string | readonly { type: string; text?: string }[]; details?: unknown } }, host: WakeHost<M>,
  resolveChoice?: (current: (M & { provider: string; id: string }) | undefined) => ModelChoice | undefined) {
  if (config.machineTurnsOnWakeModel === false || event.messageType !== 'custom' || !machineTurn(event.message.customType, event.message.content) || existsSync(join(dir, WAKE_RESTORE_FILE))) return;
  const details = event.message.details as { count?: unknown } | undefined;
  if (event.message.customType === 'optchat-report' && details?.count !== undefined && details.count !== 1) return;
  const current = host.current();
  const choice = resolveChoice ? resolveChoice(current) : wakeModelFor(config, current && { provider: current.provider, model: current.id });
  await wakeOn(dir, choice, host);
}
