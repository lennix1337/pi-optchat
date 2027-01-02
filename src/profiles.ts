import type { HomeLink } from '../assistant/src/channels/home-view.ts';
import { validateBots, type BotsConfig } from './bot-config.ts';
import { dataHome, profilePath } from './profile-home.ts';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, type Stats } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { basename, join, resolve } from 'node:path';
import type { ModelChoice } from './compactor.ts';
import { record } from './cache.ts';
import { atomicWrite, type Store } from './store.ts';
import { DEFAULT_SETTINGS, readSettings, type Settings } from './settings.ts';
import { invalidPlan, invalidRadar, type HeartbeatPlan, type HeartbeatInstructions } from './heartbeat.ts';
import { invalidPatrol, type PatrolPlan } from './patrol-divert.ts';
import { invalidTriage } from './wake-signals.ts';
import { validRoutes, WORKER_KINDS, type WorkerRoutes } from './crew.ts';
import { accountGroup } from './account.ts';
import { isFamily } from './model-family.ts';
import type { WorkerCeiling } from './worker-ceiling.ts';
import type { ProjectPatterns } from './commitment-due.ts';
import { validProductionHealth, type ProductionHealthConfig } from './prod-health.ts';
import { invalidAutonomyLadder, type AutonomyLadderConfig } from './autonomy-ladder.ts';
import { invalidSlackActionsPolicy, invalidSlackEventsPolicy, type SlackActionsPolicy, type SlackEventsPolicy } from './slack-policy.ts';
import { invalidQueueConfig, type QueueConfig } from './queue-mode.ts';
import { THINKING } from './thinking-levels.ts';

export const isWindows = process.platform === 'win32';
const PIPE_PREFIX = '\\\\.\\pipe\\';

export { dataHome, profilePath };
export type Role = 'compactor' | 'subagent';



/** workerModels: manager mode's routes, one list per worker kind with one entry per provider family (see `routeFor`). */
export interface ProfileConfig extends Settings { compactor: ModelChoice; subagent: ModelChoice; alternates?: Partial<Record<Role, ModelChoice[]>>; heartbeat?: HeartbeatPlan; heartbeatRadar?: string[]; wakeModel?: ModelChoice | ModelChoice[]; workerModels?: WorkerRoutes;
  /** The one place that names the everyday model of each provider family: wakes and every worker kind use it unless `wakeModel` or `workerModels` names another for that family. */
  teamModel?: ModelChoice[];
  /** The highest effort a worker may run, per model family (see `underCeiling`). Absent: no limit. */
  workerCeiling?: WorkerCeiling;
  /** The compactor for lines of 16 messages or more (`compactorFor`); absent, `compactor` writes them all. */
  deepCompactor?: ModelChoice;
  /** Whether a wake whose main-model family is out of quota may run on another family's wakeModel (default true; see wakeRoutes). */
  wakeRouteAcrossFamilies?: boolean;
  /** Use the wake model for eligible machine-notice turns (default true). */
  machineTurnsOnWakeModel?: boolean;
  slack?: { taskThreadAfterMs?: number; actions?: SlackActionsPolicy; events?: SlackEventsPolicy };
  /** Per-surface default mid-run delivery modes (`steer` or `followup`) for Slack DM, Slack channels, and WhatsApp. */
  queue?: QueueConfig;
  bots?: BotsConfig;
  /** Event-driven wakes (see wake-signals.ts): a heartbeat tick wakes the agent only for a project with news, or once every `buildMinutes` to build something new. Absent: every tick wakes as before. */
  wakeTriage?: { buildMinutes: number };
  /** Case-insensitive regular expressions for inferring a commitment's specialist. Empty by default. */
  commitmentProjects?: ProjectPatterns;
  issueAliases?: Record<string, string>;
  heartbeatInstructions?: HeartbeatInstructions;
  prodHealth?: ProductionHealthConfig;
  productionHosts?: string[];
  /** Buttons at the top of the Slack Home, at most 10: the operator's own pages. Absent: none. */
  homeLinks?: HomeLink[];
  /** Product reported in the weekly scoreboard (see BusinessTrack); no line without it. */
  businessTrack?: { label: string; repo: string; npm: string };
  /** A specialist's deadline findings go to a read-only patrol worker of that specialist, at most once per `minHours`, instead of waking the manager (see patrol.ts). Absent: they wake the manager. */
  specialistPatrol?: PatrolPlan;
  /** Tools whose declarations the main agent's requests leave out while they stay callable from codemode (see lazy-tools.ts). Absent: LAZY_TOOLS; `[]`: none. */
  lazyTools?: string[];
  /** Extra deploy entry points beyond the built-in ones (script names with `*`, or a command prefix such as `fly deploy`): see src/deploy.ts. */
  deployCommands?: string[];
  /** Directory where on-demand forged scripts are written and tracked for reuse/pruning (default ~/.pi/agent/bin). */
  forgeToolDir?: string;
  /** Adaptive autonomy ladder thresholds (see src/autonomy-ladder.ts). */
  autonomyLadder?: AutonomyLadderConfig;
  /** Default lookback window in days for `/skill-stocktake` (default 30). */
  skillStocktakeDays?: number }
/** The main model the roles follow, as Pi's model_select reports it. */
export interface MainModel { provider: string; model: string }
export const defaults: ProfileConfig = {
  compactor: { provider: 'anthropic', model: 'haiku', thinking: 'xhigh' },
  subagent: { provider: 'anthropic', model: 'sonnet', thinking: 'medium' },
  ...DEFAULT_SETTINGS,
};
export { THINKING };
export function listProfiles() {
  const root = join(dataHome(), 'profiles');
  return existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter(f => f.isDirectory() && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(f.name)).map(f => f.name).sort() : [];
}
/** A bot's profile is made by its own Pi on first start, so the assistant service never loads this module. */
export function ensureProfile(name: string) {
  const dir = profilePath(name);
  if (existsSync(join(dir, 'config.json'))) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  saveConfig(dir, defaults);
  const agents = join(dir, 'AGENTS.md');
  if (!existsSync(agents)) atomicWrite(agents, `# ${name}\n\nThis is the ${name} profile.\nAdd your personal instructions here.\n`);
}
export function createProfile(name: string) {
  const dir = profilePath(name);
  if (existsSync(dir)) throw new Error(`Profile already exists: ${name}`);
  mkdirSync(resolve(dir, '..'), { recursive: true, mode: 0o700 });


  mkdirSync(dir, { mode: 0o700 });
  try {
    saveConfig(dir, defaults);
    atomicWrite(join(dir, 'AGENTS.md'), `# ${name}\n\nThis is the ${name} profile.\nAdd your personal instructions here.\n`);
  } catch (error) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
    catch { throw new Error(`Failed to create profile ${name}, and could not remove its incomplete directory: ${dir}`, { cause: error }); }
    throw error;
  }
}
export function saveConfig(dir: string, config: ProfileConfig) { atomicWrite(join(dir, 'config.json'), JSON.stringify(config, null, 2) + '\n'); }
function modelChoice(value: unknown): value is ModelChoice {
  return record(value) && typeof value.provider === 'string' && typeof value.model === 'string'
    && THINKING.some(level => level === value.thinking);
}
const alternates = (value: unknown): value is ProfileConfig['alternates'] => value === undefined
  || record(value) && Object.entries(value).every(([role, list]) => (role === 'compactor' || role === 'subagent') && Array.isArray(list) && list.every(modelChoice));
/** Multi-account rotates a provider by publishing numbered accounts as their own providers (`openai-codex-account-2`); the base id is their shared family. */
export { accountGroup };
/** The role's model for the account the main model is on: the matching alternate, the role's own choice when it is on that provider's family, all addressed at the live account — and, with neither, the main model itself at the lowest effort it takes. */
export function modelFor(config: ProfileConfig, role: Role, main: MainModel | undefined): ModelChoice {
  const own = config[role];
  if (main === undefined || own.provider === main.provider) return own;
  const group = accountGroup(main.provider);
  const alternates = config.alternates?.[role];
  const alternate = alternates?.find(choice => choice.provider === main.provider) ?? alternates?.find(choice => accountGroup(choice.provider) === group);
  const chosen = alternate ?? (accountGroup(own.provider) === group ? own : undefined);

  if (chosen) return accountGroup(chosen.provider) === group && main.provider !== group ? { ...chosen, provider: main.provider } : chosen;

  return { provider: main.provider, model: main.model, thinking: 'off' };
}
const DEEP_LEVEL = 4;
/** The compactor of a summary at `level` of the tree. A line of 16 messages or more is about one in sixteen, stands for its messages for
 * months and feeds every line above it, so a profile can give it a stronger choice. Off that choice's provider family it is not used. */
export function compactorFor(config: ProfileConfig, main: MainModel | undefined, level = 0): ModelChoice {
  const usual = modelFor(config, 'compactor', main), deep = config.deepCompactor;
  return deep && level >= DEEP_LEVEL && accountGroup(deep.provider) === accountGroup(usual.provider) ? { ...deep, provider: usual.provider } : usual;
}
function withTeam(own: ModelChoice[], team: ModelChoice[] = []): ModelChoice[] {
  return [...own, ...team.filter(choice => !own.some(entry => accountGroup(entry.provider) === accountGroup(choice.provider)))];
}
const wakeChoices = (config: ProfileConfig) => withTeam([config.wakeModel ?? []].flat(), config.teamModel);
/** The routes `routeFor` reads: each kind's own entries first, then `teamModel` for the families the kind leaves out. */
export function workerRoutes(config: ProfileConfig): WorkerRoutes | undefined {
  const { teamModel, workerModels } = config;
  if (!teamModel) return workerModels;
  return Object.fromEntries(WORKER_KINDS.map(kind => [kind, withTeam(workerModels?.[kind] ?? [], teamModel)]));
}
/** The model a heartbeat wake switches to: the profile's wakeModel for the main model's provider family, on the account the
 * main model is serving; none (the wake stays on the main model) for a family without one, or when it is the main model already. */
export function wakeModelFor(config: ProfileConfig, main: MainModel | undefined, real: (choice: ModelChoice) => ModelChoice = choice => choice): ModelChoice | undefined {
  if (!main) return undefined;
  const choices = wakeChoices(config);
  const wake = choices.find(choice => choice.provider === main.provider) ?? choices.find(choice => accountGroup(choice.provider) === accountGroup(main.provider));
  if (!wake) return undefined;
  const chosen = real({ ...wake, provider: main.provider });
  return chosen.model === main.model ? undefined : chosen;
}

const familyAccounts = (group: string, providers: string[]) => [...new Set(providers.filter(provider => accountGroup(provider) === group))]
  .sort((a, b) => (a === group ? -1 : b === group ? 1 : a.localeCompare(b, undefined, { numeric: true })));
/**
 * Every route a heartbeat wake may run on, best first: the account the main model is serving (its wake model, else the main
 * model itself), the other accounts of its family, then the other families' `wakeModel` entries and their accounts (not
 * when `wakeRouteAcrossFamilies` is false). `accounts` are the provider ids known to be published; `thinking` is the main
 * model's, kept on a family without a wake model. wakeModelFor stays the answer for the main account alone.
 */
export function wakeRoutes(config: ProfileConfig, main: MainModel | undefined, accounts: string[], thinking: ModelChoice['thinking'] = 'off'): ModelChoice[] {
  const choices = wakeChoices(config);
  const group = main && accountGroup(main.provider);
  const home = (provider: string, wake: ModelChoice | undefined): ModelChoice =>
    wake ? { ...wake, provider } : { provider, model: main!.model, thinking };
  const sameFamily = main ? [main.provider, ...familyAccounts(group!, [group!, ...accounts]).filter(provider => provider !== main.provider)] : [];
  const mainWake = choices.find(choice => accountGroup(choice.provider) === group);
  const own = sameFamily.map(provider => home(provider, mainWake));
  const others = config.wakeRouteAcrossFamilies === false ? [] : choices.filter(choice => accountGroup(choice.provider) !== group)
    .flatMap(choice => familyAccounts(accountGroup(choice.provider), [choice.provider, ...accounts]).map(provider => ({ ...choice, provider })));
  return [...own, ...others].filter((choice, index, all) => all.findIndex(other => other.provider === choice.provider && other.model === choice.model) === index);
}
/** What a role will use right now: its configured model, and the effective one when the main model changes it. */
export function roleModel(config: ProfileConfig, role: Role, main: MainModel | undefined) {
  const show = (choice: ModelChoice) => `${choice.provider}/${choice.model} (${choice.thinking})`;
  const own = config[role], effective = modelFor(config, role, main);
  const same = (a: ModelChoice, b: ModelChoice) => a.provider === b.provider && a.model === b.model && a.thinking === b.thinking;
  return same(own, effective) ? show(own) : `${show(effective)} (effective; configured ${show(own)})`;
}
/** Adds or replaces a role's alternate for a provider family, so the role keeps one entry per family. */
export function setAlternate(list: ModelChoice[] | undefined, choice: ModelChoice): ModelChoice[] {
  const group = accountGroup(choice.provider);
  return [...(list ?? []).filter(entry => accountGroup(entry.provider) !== group), choice];
}
/** Removes a role's alternate for the same family. */
export function removeAlternate(list: ModelChoice[] | undefined, choice: ModelChoice): ModelChoice[] {
  const group = accountGroup(choice.provider);
  return (list ?? []).filter(entry => accountGroup(entry.provider) !== group);
}
const OPTIONAL = ['slack', 'queue', 'bots', 'alternates', 'deepCompactor', 'heartbeat', 'heartbeatRadar', 'teamModel', 'wakeModel', 'workerModels', 'workerCeiling', 'deployCommands', 'forgeToolDir', 'autonomyLadder', 'skillStocktakeDays', 'wakeTriage', 'specialistPatrol', 'lazyTools', 'commitmentProjects', 'issueAliases', 'heartbeatInstructions', 'prodHealth', 'productionHosts', 'businessTrack', 'homeLinks'] as const;
function validRegex(pattern: unknown): boolean {
  if (typeof pattern !== 'string' || !pattern.trim()) return false;
  try { new RegExp(pattern, 'i'); return true; } catch { return false; }
}
function validProjectPatterns(value: unknown): boolean {
  return value === undefined || record(value) && Object.entries(value).every(([name, pattern]) => !!name.trim() && validRegex(pattern));
}
function validIssueAliases(value: unknown): boolean {
  if (value === undefined) return true;
  if (!record(value)) return false;
  return Object.entries(value).every(([pattern, repo]) => {
    return validRegex(pattern) && typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.split('/').some(part => part === '.' || part === '..');
  });
}
function validHomeLinks(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 10 && value.every(link => record(link) && Object.keys(link).length === 2
    && typeof link.label === 'string' && !!link.label.trim() && link.label.length <= 40 && typeof link.url === 'string' && link.url.length <= 2000 && /^https?:\/\/[^\s<>/?#]+([/?#][^\s<>]*)?$/.test(link.url) && URL.canParse(link.url));
}
function validPersonalSettings(value: Record<string, unknown>): boolean {
  return validProjectPatterns(value.commitmentProjects) && validIssueAliases(value.issueAliases)
    && (value.businessTrack === undefined || record(value.businessTrack) && typeof value.businessTrack.label === 'string' && /^[\w.-]+\/[\w.-]+$/.test(String(value.businessTrack.repo)) && /^(@[\w.-]+\/)?[\w.-]+$/.test(String(value.businessTrack.npm)))
    && (value.homeLinks === undefined || validHomeLinks(value.homeLinks))
    && (value.heartbeatInstructions === undefined || record(value.heartbeatInstructions) && Object.values(value.heartbeatInstructions).every(text => typeof text === 'string'))
    && (value.prodHealth === undefined || validProductionHealth(value.prodHealth))
    && (value.productionHosts === undefined || Array.isArray(value.productionHosts) && value.productionHosts.every(host => typeof host === 'string' && /^(?=.{1,253}$)[a-z0-9]+(?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9]+(?:[a-z0-9-]*[a-z0-9])?)*$/.test(host)));
}
export function loadConfig(dir: string): ProfileConfig {
  const value: unknown = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  if (!record(value) || !modelChoice(value.compactor) || !modelChoice(value.subagent) || value.deepCompactor !== undefined && !modelChoice(value.deepCompactor) || !alternates(value.alternates)
    || value.wakeModel !== undefined && !(Array.isArray(value.wakeModel) ? value.wakeModel.length > 0 && value.wakeModel.every(modelChoice) : modelChoice(value.wakeModel))
    || value.teamModel !== undefined && !(Array.isArray(value.teamModel) && value.teamModel.length > 0 && value.teamModel.every(modelChoice))
    || value.wakeRouteAcrossFamilies !== undefined && typeof value.wakeRouteAcrossFamilies !== 'boolean'
    || value.machineTurnsOnWakeModel !== undefined && typeof value.machineTurnsOnWakeModel !== 'boolean'
    || !validPersonalSettings(value)
    || value.workerModels !== undefined && !validRoutes(value.workerModels, modelChoice)
    || value.workerCeiling !== undefined && !(record(value.workerCeiling) && Object.entries(value.workerCeiling).every(([family, limit]) => (isFamily(family) || /^[a-z][a-z0-9-]*$/.test(family)) && THINKING.some(level => level === limit)))
    || value.lazyTools !== undefined && !(Array.isArray(value.lazyTools) && value.lazyTools.every(entry => typeof entry === 'string' && entry.trim() !== ''))
    || value.deployCommands !== undefined && !(Array.isArray(value.deployCommands) && value.deployCommands.every(entry => typeof entry === 'string' && entry.trim() !== ''))
    || value.forgeToolDir !== undefined && !(typeof value.forgeToolDir === 'string' && value.forgeToolDir.trim() !== '')
    || value.skillStocktakeDays !== undefined && !(Number.isSafeInteger(value.skillStocktakeDays) && Number(value.skillStocktakeDays) >= 1)) throw new Error(`Invalid profile config: ${dir}/config.json`);
  try {
    const problem = invalidPlan(value.heartbeat) ?? invalidRadar(value.heartbeatRadar) ?? invalidTriage(value.wakeTriage) ?? invalidPatrol(value.specialistPatrol) ?? invalidAutonomyLadder(value.autonomyLadder) ?? invalidQueueConfig(value.queue);
    if (problem) throw new Error(problem);
    if (value.slack !== undefined) {
      if (!record(value.slack) || (value.slack.taskThreadAfterMs !== undefined
        && (typeof value.slack.taskThreadAfterMs !== 'number' || !Number.isInteger(value.slack.taskThreadAfterMs)
          || value.slack.taskThreadAfterMs < 0 || value.slack.taskThreadAfterMs > 2_147_483_647))) {
        throw new Error('slack.taskThreadAfterMs must be a whole number between 0 and 2147483647 milliseconds');
      }
      const actionsProblem = invalidSlackActionsPolicy(value.slack.actions);
      if (actionsProblem) throw new Error(actionsProblem);
      const eventsProblem = invalidSlackEventsPolicy(value.slack.events);
      if (eventsProblem) throw new Error(eventsProblem);
    }
    validateBots(value.bots, basename(resolve(dir)));
    const present = Object.fromEntries(OPTIONAL.filter(key => value[key]).map(key => [key, value[key]])) as Pick<ProfileConfig, typeof OPTIONAL[number]>;
    return { compactor: value.compactor, subagent: value.subagent, ...present, ...value.wakeRouteAcrossFamilies === false ? { wakeRouteAcrossFamilies: false } : {}, ...value.machineTurnsOnWakeModel === false ? { machineTurnsOnWakeModel: false } : {}, ...readSettings(value) };
  }
  catch (error) { throw new Error(`Invalid profile config: ${dir}/config.json: ${error instanceof Error ? error.message : String(error)}`); }
}
export function instructions(dir: string) { return readFileSync(join(dir, 'AGENTS.md'), 'utf8'); }
export function lastProfile() {
  try { const name = readFileSync(join(dataHome(), 'last-profile'), 'utf8').trim(); return listProfiles().includes(name) ? name : undefined; }
  catch { return undefined; }
}
export function rememberProfile(name: string) { atomicWrite(join(dataHome(), 'last-profile'), name); }

export class ProfileBusyError extends Error {
  constructor(readonly owner: string) { super(`Profile already running: ${owner}`); }
}
/** POSIX keeps a socket file in the profile itself, so every Pi on the profile finds the same one whatever its TMPDIR, and Git skips it. Windows has no Unix sockets, so the profile path is hashed into a named pipe in the machine-wide pipe namespace. */
export function profileSocket(dir: string, purpose: 'lock' | 'windows' = 'lock') {
  if (!isWindows) return join(dir, `${purpose}.sock`);

  let identity = resolve(dir); try { identity = realpathSync.native(identity); } catch {}
  return `${PIPE_PREFIX}optchat-${createHash('sha256').update(identity.toLowerCase()).digest('hex').slice(0, 16)}-${purpose}`;
}

// external: POSIX socket paths and Windows named pipes have bounded lengths; Node 22 can bind a truncated POSIX path.
export const SOCKET_PATH_LIMIT = process.platform === 'darwin' ? 103 : isWindows ? 259 : 107;
export function checkSocketPath(path: string) {
  const length = isWindows ? path.length : Buffer.byteLength(path);
  if (length > SOCKET_PATH_LIMIT) {
    const unit = isWindows ? 'characters' : 'bytes';
    throw new Error(`Cannot listen on the profile socket: its path is ${length} ${unit}, over this system's limit of ${SOCKET_PATH_LIMIT}. Set OPTCHAT_HOME to a shorter directory: ${path}`);
  }
}

// external: Windows named pipes have no filesystem entry.
function existingSocket(path: string): { stat: Stats; removable: true } | { removable: false } | undefined {
  if (isWindows) return { removable: false };
  let stat; try { stat = lstatSync(path); } catch { return undefined; }
  if (!stat.isSocket()) throw new Error(`${path} is not an OptChat socket. Move it out of the profile and try again.`);
  return { stat, removable: true };
}
/** Removes a dead socket left by a previous owner. */
export function removeStaleSocket(path: string) { if (existingSocket(path)?.removable) unlinkSync(path); }

// external: Windows pipes report ENOENT after their owner disappears, unlike a stale POSIX socket.
function readOwner(path: string) {
  return new Promise<string | undefined>((resolve, reject) => {
    const socket = createConnection(path); let message = '';
    socket.setTimeout(1500, () => { socket.destroy(); reject(new Error('Profile lock did not respond; refusing to steal it.')); });
    socket.on('data', data => { message += data.toString(); });
    socket.on('end', () => resolve(message || 'another Pi instance'));
    socket.on('error', e => { if ('code' in e && (e.code === 'ECONNREFUSED' || isWindows && e.code === 'ENOENT')) resolve(undefined); else reject(e); });
  });
}

/** OS-owned socket lifetime, no timeout-based stealing of a busy profile. */
export async function lockProfile(dir: string, description: string) {
  const socketPath = profileSocket(dir); checkSocketPath(socketPath);
  const server = createServer(socket => { socket.on('error', () => socket.destroy()); socket.end(description); });
  const listen = () => new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => { server.off('listening', ready); reject(error); };
    const ready = () => { server.off('error', failed); resolve(); };
    server.once('error', failed); server.once('listening', ready); server.listen(socketPath);
  });
  try { await listen(); }
  catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EADDRINUSE') throw error;
    const before = existingSocket(socketPath);
    if (!before) throw new Error('Profile lock changed; try again.');
    const owner = await readOwner(socketPath);
    if (owner !== undefined) throw new ProfileBusyError(owner);
    // external: POSIX sockets leave a filesystem entry; Windows pipes disappear with their owner.
    if (before.removable) {
      if (statSync(socketPath).ino !== before.stat.ino) throw new Error('Profile lock changed; try again.');
      unlinkSync(socketPath);
    }
    await listen();
  }
  const unlock = () => new Promise<void>(resolve => server.close(() => resolve()));
  if (!isWindows) { try { chmodSync(socketPath, 0o600); } catch (error) { await unlock(); throw error; } }
  return unlock;
}

/** How often a held lease is renewed; a store lets one lapse after about 30 seconds without renewal. */
export const HEARTBEAT_MS = 10_000;
/** Holds the profile until the returned function is called: through the store's lease if it has one, else the machine-local lock. */
export async function holdProfile(store: Pick<Store, 'lock'>, dir: string, profile: string, description: string, warn: (text: string) => void) {
  const { lock } = store;
  if (!lock) return lockProfile(dir, description);
  const owner = await lock.lease(profile, description);
  if (owner !== undefined) throw new ProfileBusyError(owner);
  const beat = setInterval(() => {
    lock.heartbeat().catch((error: unknown) => { warn(`Could not renew the profile lease: ${error instanceof Error ? error.message : String(error)}`); });
  }, HEARTBEAT_MS);
  beat.unref();
  return async () => { clearInterval(beat); await lock.release(); };
}
