import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { arch, cpus, homedir, hostname, platform, release, totalmem, userInfo } from 'node:os';
import { join } from 'node:path';
import type { ModelChoice } from './compactor.ts';
import { routeFor, WORKER_KINDS, type WorkerRoutes } from './crew.ts';

/** What the agent keeps about itself, in the profile: its accounts, logins, places and duties. Facts, never rules or secret values. */
export const SELF_FILE = 'SELF.md';
export const SELF_BYTES = 6 * 1024;

export interface SelfFacts {
  name: string;
  dir: string;
  model?: { provider: string; model: string; thinking: string };
  wake?: ModelChoice;
  maxAgents: number;
  routes?: WorkerRoutes;
  /** Another agent's secrets are not its own: a bot gets no list. */
  secrets: readonly string[];
}

function system(): string {
  let name = `${platform()} ${release()}`;
  try { name = /^PRETTY_NAME="?([^"\n]+)/m.exec(readFileSync('/etc/os-release', 'utf8'))?.[1] ?? name; } catch {   }
  return `${name}, ${arch()}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB of memory`;
}

/** The secret names pi-vault can inject: its `vault.json` entries and the files of its `secrets` folder. Never a value. */
export function vaultNames(dir = process.env.PI_VAULT_DIR || join(homedir(), '.pi-vault')): string[] {
  const names = new Set<string>();
  try { for (const name of Object.keys((JSON.parse(readFileSync(join(dir, 'vault.json'), 'utf8')) as { secrets?: object }).secrets ?? {})) names.add(name); } catch {   }
  try { for (const name of readdirSync(join(dir, 'secrets'))) names.add(name); } catch {   }
  return [...names].filter(name => /^[A-Za-z_]\w{0,63}$/.test(name)).sort();
}

/** `CAKTO_USER, CAKTO_PASSWORD` as `CAKTO_{PASSWORD,USER}`: one account reads as one item. */
export function groupNames(names: readonly string[]): string {
  const groups = Map.groupBy(names, name => name.includes('_') ? name.slice(0, name.indexOf('_')) : name);
  return [...groups].map(([head, all]) => all.length === 1 ? all[0]! : `${head}_{${all.map(name => name.slice(head.length + 1)).join(',')}}`).join(', ');
}

function ownNotes(dir: string): string {
  const file = join(dir, SELF_FILE);
  if (!existsSync(file)) return '';
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  const kept: string[] = [];
  let size = 0;
  for (const line of lines) { size += Buffer.byteLength(line) + 1; if (size > SELF_BYTES) break; kept.push(line); }
  return kept.length < lines.length ? `${kept.join('\n')}\n(cut at ${SELF_BYTES / 1024} KB: shorten ${SELF_FILE})` : kept.join('\n');
}

const shown = (choice: ModelChoice) => `${choice.provider}/${choice.model} (${choice.thinking})`;

/** Who and where the agent is, read from the machine at the start of a turn. The same facts give the same text, so the prompt cache holds. */
export function renderSelf({ name, dir, model, wake, maxAgents, routes, secrets }: SelfFacts): string {
  const notes = ownNotes(dir);
  return [
    '# You, right now',
    '',
    'Read from this machine at the start of the turn. It is current: trust it over the chat memory, and never ask the user for something listed here.',
    '',
    `- You are ${name}, running in this process.`,
    `- You run on ${hostname()}: ${system()}. User ${userInfo().username}, home ${homedir()}, time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}. Shell commands run here.`,
    ...model ? [`- Your model is ${model.provider}/${model.model} (${model.thinking})${wake ? `; automatic turns run on ${shown(wake)}` : ''}.`] : [],
    `- Your workers: up to ${maxAgents} at once with \`spawn\`. Quota picks the account at spawn; on yours they would be ${WORKER_KINDS.map(kind => `${kind}: ${shown(routeFor(kind, model, routes))}`).join('; ')}.`,
    ...secrets.length ? [`- Secrets you hold, by name (use them with \`vault_run\`, never print a value): ${groupNames(secrets)}.`] : [],
    '',
    notes || `You have no ${SELF_FILE} yet.`,
    '',
    `Keep ${join(dir, SELF_FILE)} true: when you gain, lose or change an account, a login, a tool or a machine, update it in the same turn. Facts only, at most ${SELF_BYTES / 1024} KB, and the name of a secret, never its value.`,
  ].join('\n');
}
