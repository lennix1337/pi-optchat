import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { LocalProbe } from '../prod-health.ts';

export const SERVICE_HEALTH_FILE = 'service-health.json';

const showUnits = async (units: string[]) => (await promisify(execFile)('systemctl', ['--user', 'show', '--property=Id,ActiveState,Result', '--', ...units], { encoding: 'utf8', timeout: 10_000 })).stdout;

const SETTLED = new Set(['active', 'inactive', 'failed']);

/**
 * One probe per systemd user service written in `unitDir`: a scheduled job that dies leaves only a journal line, and nobody reads it.
 * A service that is starting or waiting to restart gives no reading, so a job that fails on every run is one outage, not one per run.
 */
export async function serviceProbes(unitDir = join(homedir(), '.config', 'systemd', 'user')): Promise<LocalProbe[]> {
  const units = existsSync(unitDir) ? readdirSync(unitDir).filter(name => name.endsWith('.service') && !name.endsWith('@.service')) : [];
  if (!units.length) return [];
  const probe = (name: string, problem?: string): LocalProbe => ({ name, check: () => ({ ok: !problem, ms: 0, ...problem ? { problem } : {} }) });
  let text: string;
  try { text = await showUnits(units); } catch (error) { return [probe('Serviços do systemd', `sem leitura: ${error instanceof Error ? error.message : String(error)}`)]; }
  return [probe('Serviços do systemd'), ...text.trim().split(/\n{2,}/).flatMap(block => {
    const field = (key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(block)?.[1] ?? '';
    const state = field('ActiveState');
    return SETTLED.has(state) ? [probe(`Serviço ${field('Id')}`, state === 'failed' ? `parou com falha (${field('Result')})` : undefined)] : [];
  })];
}
