import { record } from './record.ts';
import type { LocalProbe } from './prod-health.ts';

export const PROMETHEUS_HEALTH_FILE = 'prometheus-health.json';
export const PROMETHEUS_WAKE_NOTE = 'This is a Prometheus check on a machine you run. If it reports a problem, find the cause and fix it now within your authority, then confirm that it cleared. A recovery needs no action.';

type Read = (url: string) => Promise<unknown>;
const readRules: Read = async url => {
  const rules = new URL(url);
  rules.pathname = `${rules.pathname.replace(/\/+$/, '')}/api/v1/rules`;
  rules.search = '?type=alert';
  rules.hash = '';
  const response = await fetch(rules, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};

const list = (value: unknown) => Array.isArray(value) ? value.filter(record) : [];
const labelsOf = (alert: Record<string, unknown>) => record(alert.labels)
  ? Object.entries(alert.labels).filter(([key]) => key !== 'alertname').map(([key, value]) => `${key}=${String(value)}`).join(', ') : '';

/** One probe per alerting rule (rules with one name in one group count together), so a second alert still wakes the agent while the first one is firing. */
export async function prometheusProbes(url: string, read: Read = readRules): Promise<LocalProbe[]> {
  const server = (problem?: string): LocalProbe => ({ name: 'Prometheus', check: () => ({ ok: !problem, ms: 0, ...(problem ? { problem } : {}) }) });
  let body: unknown;
  try { body = await read(url); } catch (error) { return [server(`sem leitura dos alertas: ${error instanceof Error ? error.message : String(error)}`)]; }
  if (!record(body) || !record(body.data) || !Array.isArray(body.data.groups)) return [server('resposta de alertas inesperada')];
  const firing = new Map<string, string[]>();
  for (const group of list(body.data.groups)) for (const rule of list(group.rules)) {
    const name = `Alerta ${String(rule.name)} (${String(group.file)}, ${String(group.name)})`;
    const active = list(rule.alerts).filter(alert => alert.state === 'firing').map(labelsOf);
    firing.set(name, [...firing.get(name) ?? [], ...active]);
  }
  return [server(), ...[...firing].map(([name, active]): LocalProbe => ({
    name,
    check: () => active.length ? { ok: false, ms: 0, problem: active.join('; ') || 'ativo' } : { ok: true, ms: 0 },
  }))];
}
