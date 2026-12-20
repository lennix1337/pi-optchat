import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { BOT_REFRESH_TOKENS, botAllowsTool, profileId, SERVICE_ENV, slackProjectChannel, validateBots, type BotConfig, type BotsConfig } from '../../../src/bot-config.ts';
import { HANDOFF_MAX_BYTES, handoffEnvelope } from '../../../src/handoff-envelope.ts';
import { profilePath } from '../../../src/profile-home.ts';
import { readSlackCursor } from '../../../src/slack-cursor.ts';
import { freeChannelKey, HANDOFF_CHANNEL, reconcileSlackInbox, SlackPoster, SlackRelay, type QueuedMessage, type RelayChannelScope, type RetireRequest } from './slack-relay.ts';

function botToken(token: string, id: string): string {
  return createHmac('sha256', token).update(`optchat/slack-bot/v1/${id}`).digest('hex');
}

type Service = { endpoint: string; token: string };
type PosterOptions = ConstructorParameters<typeof SlackPoster>[0];
export type BotRoute = { token: string; relay: SlackRelay; poster: SlackPoster };

export function createSlackBots(options: {
  bots: BotsConfig; databasePath: string; profileId: string; token: string; poster: PosterOptions;
  profileDirectory: (id: string) => string; launch: (id: string, bot: BotConfig, hasUnread: () => boolean) => void; warn?: (message: string) => void;
  running?: (id: string) => boolean;
}) {
  const byId = new Map<string, BotRoute>();
  const owners = new Map<string, string>();
  const checkpoint = (id: string) => readSlackCursor(options.profileDirectory(id));
  const inboxScope = (id?: string): RelayChannelScope => id === undefined
    ? { except: [...owners.keys()] }
    : { only: [HANDOFF_CHANNEL, ...[...owners].flatMap(([channel, owner]) => owner === id ? [channel] : [])] };
  const hasUnread = (id: string) => byId.get(id)!.relay.hasAfter(checkpoint(id), inboxScope(id));
  const unreadOrNull = (id: string) => { try { return hasUnread(id); } catch { return null; } };
  const launch = (id: string) => options.launch(id, options.bots[id]!, () => hasUnread(id));
  const busy = new Map<string, boolean>();
  let toLaunch: string[] = [];
  try {
    for (const [id, bot] of Object.entries(options.bots)) {
      const channels: Record<string, string> = {};
      for (const channel of bot.channels) owners.set(channel, id);
      for (const [name, channel] of Object.entries(options.poster.channels ?? {})) {
        if (bot.channels.includes(channel)) channels[name] = channel;
      }
      for (const channel of bot.channels) {
        if (!Object.values(channels).includes(channel)) channels[freeChannelKey(channels, channel)] = channel;
      }
      const poster = new SlackPoster({ ...options.poster, channels, persona: { name: bot.name, icon: bot.icon } });
      const relay = new SlackRelay({ databasePath: options.databasePath, profileId: id, receipts: false, ...options.warn ? { warn: options.warn } : {} });
      byId.set(id, { token: botToken(options.token, id), relay, poster });
    }
    const duplicates = reconcileSlackInbox(options.databasePath, options.profileId, owners, new Set(byId.keys()), checkpoint, options.warn);
    if (duplicates) options.warn?.(`Slack bots: ${duplicates} queued message(s) already had a copy with their new owner and were dropped as duplicates.`);
    for (const { relay, poster } of byId.values()) relay.attach(poster);
    toLaunch = [...byId.keys()].filter(hasUnread);
  } catch (error) {
    for (const { relay } of byId.values()) relay.close();
    throw error;
  }
  for (const id of toLaunch) launch(id);
  const deliver = (id: string, message: QueuedMessage, retire?: RetireRequest) => {
    const result = byId.get(id)!.relay.enqueue(message, retire);
    if (result === 'relayed') launch(id);
    return result;
  };
  return {
    byId, owners, inboxScope,
    enqueue(message: QueuedMessage, retire?: RetireRequest) {
      const id = owners.get(message.channel);
      return id === undefined ? undefined : deliver(id, message, retire);
    },
    declineSecondAnswer(...args: Parameters<SlackRelay['declineSecondAnswer']>) {
      const id = owners.get(args[0].channel);
      return id === undefined ? undefined : byId.get(id)!.relay.declineSecondAnswer(...args);
    },
    handoff(sender: string | undefined, to: string, summary: string, coordinator?: Pick<SlackRelay, 'enqueue'>) {
      const from = sender ?? options.profileId;
      const toCoordinator = to === options.profileId && sender !== undefined && coordinator !== undefined;
      if ((!byId.has(to) && !toCoordinator) || from === to) return false;
      const id = randomUUID();
      const envelope = handoffEnvelope({ id, from, to, summary }, HANDOFF_MAX_BYTES);
      if (envelope.truncated) return false;
      const message = { delivery: id, sender: from, channel: HANDOFF_CHANNEL, ts: '', text: envelope.text };
      return (toCoordinator ? coordinator.enqueue(message) : deliver(to, message)) === 'relayed';
    },
    seen(id: string, inTurn: boolean) { busy.set(id, inTurn); },
    status() {
      return Object.entries(options.bots).map(([id, bot]) => ({
        id, name: bot.name ?? id, icon: bot.icon ?? null, channels: [...bot.channels], running: options.running?.(id) ?? null, busy: busy.get(id) ?? null, unread: unreadOrNull(id),
      }));
    },
    close() { for (const { relay } of byId.values()) relay.close(); },
  };
}

export type SlackBots = ReturnType<typeof createSlackBots>;

export const BOT_ENV_NAMES = new Set(['PATH', 'PATHEXT', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TZ', 'TERM', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CI', 'NODE_ENV', 'NODE_EXTRA_CA_CERTS', 'NODE_NO_WARNINGS',
  'LANGUAGE', 'LC_ALL', 'LC_COLLATE', 'LC_CTYPE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME', 'PI_OFFLINE', 'PI_SKIP_VERSION_CHECK', 'PI_TELEMETRY']);

const URL_LOGIN = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#,;]*@/i;
const USERINFO_AT_HOST = /^[^\s/\\?#:@]+(?::[^\s/\\?#]*)?@(?:\[[0-9a-f:.]+\]|[^\s/\\?#:@]+)(?::\d+)?$/i;
const proxyLogin = (value: string) => value.split(/[\s,;]+/).some(item => USERINFO_AT_HOST.test(item));
const PATH_NAMES = /^(?:PATH|PATHEXT|HOME|USER|LOGNAME|SHELL|TMPDIR|TEMP|TMP|SYSTEMROOT|WINDIR|USERPROFILE|APPDATA|LOCALAPPDATA|COMSPEC)$/i;
const PASSWORD_AT_HOST = /^[^\s/\\?#:@]+:[^\s/\\?#]+@(?:\[[0-9a-f:.]+\]|[^\s/\\?#:@]+)(?::\d+)?$/i;
const withPassword = (value: string) => value.split(/[\s,;]+/).some(item => item.split(':').some((_, from, parts) => PASSWORD_AT_HOST.test(parts.slice(from).join(':'))));
const loginIn = (name: string, value: string) => URL_LOGIN.test(value) || (PATH_NAMES.test(name) ? withPassword(value) : proxyLogin(value));
const embedsLogin = (name: string, value = '') => loginIn(name, value) || loginIn(name, value.normalize('NFKC'));

/**
 * The variables a bot inherits: the listed names only, never a prefix (`PI_PACKAGE_DIR` and `PI_*` debug switches stay out). A default name whose value carries a login (`https://user:pass@host`, or a bare `user:pass@host` item in any variable of the list ; in a path or account variable only an item with a password counts, since `foo@bar` is an ordinary value there) passes only through `envAllow`. The list is the only name rule and holds no secret-looking name (a test fails when one is added); a secret (`*_API_KEY`, `*_TOKEN`, `SSH_AUTH_SOCK`, `DATABASE_URL`, ...) and any `NODE_*` name beyond
 * `NODE_ENV`, `NODE_EXTRA_CA_CERTS` and `NODE_NO_WARNINGS` (`NODE_OPTIONS` and `NODE_PATH` load code) pass only when the bot's own
 * `envAllow` names them, so a provider key reaches the bots that need it and no other. On Windows names are case-insensitive
 * (`Path`, `SystemRoot`), so they match by upper case and keep their own spelling.
 */
export function botInheritedEnv(env: NodeJS.ProcessEnv, envAllow: readonly string[] = [], platform: NodeJS.Platform = process.platform, onWithheld?: (name: string) => void): NodeJS.ProcessEnv {
  const fold = (name: string) => platform === 'win32' ? name.toUpperCase() : name;
  const matcher = (exact: Iterable<string>, prefixes: string[] = []) => {
    const names = new Set([...exact].map(fold)), starts = prefixes.map(fold);
    return (name: string) => names.has(fold(name)) || starts.some(prefix => fold(name).startsWith(prefix));
  };
  const standard = matcher(BOT_ENV_NAMES);
  const granted = matcher(envAllow.filter(entry => !entry.endsWith('*')), envAllow.filter(entry => entry.endsWith('*')).map(entry => entry.slice(0, -1)));
  return Object.fromEntries(Object.entries(env).filter(([name]) => {
    if (SERVICE_ENV.test(name)) return false;
    if (granted(name)) return true;
    if (!standard(name)) return false;
    if (!embedsLogin(name, env[name])) return true;
    onWithheld?.(name);
    return false;
  }));
}

export function botLaunch(coordinator: string, id: string, bot: BotConfig, service: Service, warn?: (message: string) => void) {
  const dir = profilePath(id);
  if (dir === coordinator) throw new Error('Cannot launch the coordinator as a bot');
  if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw new Error(`Bot profile must be a real directory: ${id}`);
  const sessions = join(dir, 'sessions');
  mkdirSync(sessions, { recursive: true, mode: 0o700 });
  const piCli = fileURLToPath(new URL('./cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')));
  const extension = fileURLToPath(new URL('../../../src/index.ts', import.meta.url));
  const args = [piCli, '--mode', 'rpc', '--optchat-profile', id, '--session-dir', sessions, '-e', extension];
  if (bot.tools?.allow) {
    const tools = bot.tools.allow.filter(name => botAllowsTool(bot.tools!, name));
    args.push(...(tools.length ? ['--tools', tools.join(',')] : ['--no-tools']));
  }
  if (bot.tools?.deny?.length) args.push('--exclude-tools', bot.tools.deny.join(','));
  if (bot.mcp !== undefined) args.push('--no-mcp');
  if (Array.isArray(bot.mcp) && bot.mcp.length) args.push('-e', fileURLToPath(new URL('../../../src/bot-mcp.ts', import.meta.url)));
  return { args, cwd: dir, env: {
    ...botInheritedEnv(process.env, bot.envAllow, process.platform, name => warn?.(`Slack bot ${id}: ${name} was not passed because its value carries a login. Name it in the bot's envAllow to pass it.`)), PI_CODING_AGENT_DIR: getAgentDir(), OPTCHAT_HOME: resolve(coordinator, '..', '..'), OPTCHAT_PROFILE: id,
    OPTCHAT_REFRESH_TOKENS: String(bot.refreshTokens ?? BOT_REFRESH_TOKENS), OPTCHAT_BOT_ENDPOINT: service.endpoint,
    OPTCHAT_BOT_TOKEN: botToken(service.token, id), OPTCHAT_BOT_CONFIG: JSON.stringify(bot),
  } };
}

function spawnBot(coordinator: string, id: string, bot: BotConfig, service: Service, warn?: (message: string) => void) {
  const { args, cwd, env } = botLaunch(coordinator, id, bot, service, warn);
  return spawn(process.execPath, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'ignore', 'ignore'] });
}

const BOT_STOP_GRACE_MS = 5_000;

function signalBotGroup(child: ChildProcess, name: NodeJS.Signals) {
  if (process.platform !== 'win32' && child.pid) {
    try { process.kill(-child.pid, name); return; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  child.kill(name);
}

export function startBotProcesses(coordinator: string, service: Service, warn: (message: string) => void, spawnPi = spawnBot) {
  const children = new Map<string, ChildProcess>();
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  const backoff = new Map<string, number>();
  let stopping = false;

  function launch(id: string, bot: BotConfig, hasUnread: () => boolean) {
    if (stopping || children.has(id) || retries.has(id)) return;
    const retry = () => {
      if (stopping || !hasUnread()) { backoff.delete(id); return; }
      const delay = backoff.get(id) ?? 1_000;
      backoff.set(id, Math.min(delay * 2, 30_000));
      const timer = setTimeout(() => {
        retries.delete(id);
        if (!stopping && hasUnread()) launch(id, bot, hasUnread);
      }, delay);
      retries.set(id, timer);
    };
    try {
      const child = spawnPi(coordinator, id, bot, service, warn);
      children.set(id, child);
      child.once('error', () => warn(`Could not start Slack bot ${id}; its inbox is still queued.`));
      child.once('close', code => {
        children.delete(id);
        if (code) warn(`Slack bot ${id} exited with code ${code}; unread messages are still queued.`);
        retry();
      });
    } catch (error) {
      warn(`Could not open Slack bot ${id}: ${error instanceof Error ? error.message : String(error)}`);
      retry();
    }
  }

  return {
    launch,
    running: (id: string) => children.has(id),
    stop() {
      stopping = true;
      for (const timer of retries.values()) clearTimeout(timer);
      retries.clear();
      const running = [...children];
      children.clear();
      for (const [id, child] of running) {
        const signal = (name: NodeJS.Signals) => {
          try { signalBotGroup(child, name); } catch (error) { warn(`Could not send ${name} to Slack bot ${id} (${error instanceof Error ? error.message : String(error)}).`); }
        };
        const killer = setTimeout(() => {
          const last = setTimeout(() => signal('SIGKILL'), BOT_STOP_GRACE_MS);
          last.unref();
          child.once('close', () => clearTimeout(last));
          signal('SIGTERM');
        }, BOT_STOP_GRACE_MS);
        killer.unref();
        child.once('close', () => clearTimeout(killer));
        try { child.stdin?.end(); } catch (error) { warn(`Could not close the input of Slack bot ${id} (${error instanceof Error ? error.message : String(error)}); it stops on SIGTERM in ${BOT_STOP_GRACE_MS / 1000} s.`); }
      }
    },
  };
}

/** Channels kept out of task intake: those a bot lost, plus every assigned channel when the bots config is invalid. */
export function heldByFleet(
  relay: { heldChannels(owned?: ReadonlySet<string>, withAssigned?: boolean): string[] },
  fleet: { invalid?: boolean; held?: readonly string[]; bots?: SlackBots } | undefined,
  warn: (text: string) => void,
): string[] {
  const bots = fleet?.bots;
  const held = bots ? relay.heldChannels(new Set(bots.owners.keys())) : [...new Set([...relay.heldChannels(undefined, fleet?.invalid === true), ...fleet?.held ?? []])].filter(slackProjectChannel).sort();
  if (fleet?.invalid && held.length) warn(`Slack bots config invalid: channels held out of task intake until it is fixed: ${held.join(', ')}.`);
  return held;
}

export function startSlackFleet(options: {
  service: Service & { profileId: string }; databasePath: string; poster: PosterOptions; warn: (text: string) => void;
}): { invalid: true; held?: readonly string[]; bots: undefined; stop(): void } | { invalid?: undefined; bots: SlackBots; stop(): void } | undefined {
  const { profileId: main, token } = options.service;
  if (!profileId(main)) return undefined;
  const coordinator = profilePath(main);
  const path = join(coordinator, 'config.json');
  let value: unknown;
  try {
    value = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { bots?: unknown } | null)?.bots : undefined;
    validateBots(value, main);
  } catch (error) {
    options.warn(`Slack bots disabled: ${path} has an invalid bots config (${error instanceof Error ? error.message : String(error)}). Until it is fixed the bots stay off and messages already queued for bots wait.`);
    return { invalid: true as const, bots: undefined, stop() {} };
  }
  const bots = value as BotsConfig | undefined;
  if (!bots || !Object.keys(bots).length) {
    try {
      reconcileSlackInbox(options.databasePath, main, new Map(), new Set(), id => readSlackCursor(profilePath(id)), options.warn);
    } catch (error) {
      options.warn(`Slack bots: messages left by removed bots could not move back to the coordinator (${error instanceof Error ? error.message : String(error)}). They stay queued and the next start tries again. Until then every assigned channel is held out of task intake.`);
      return { invalid: true as const, bots: undefined, stop() {} };
    }
    return undefined;
  }
  const processes = startBotProcesses(coordinator, options.service, options.warn);
  try {
    return { bots: createSlackBots({ bots, databasePath: options.databasePath, profileId: main, token, poster: options.poster, profileDirectory: profilePath, launch: processes.launch, running: processes.running, warn: options.warn }), stop: processes.stop };
  } catch (error) {
    processes.stop();
    const held = Object.values(bots).flatMap(bot => bot.channels);
    options.warn(`Slack bots disabled: the bots could not start (${error instanceof Error ? error.message : String(error)}). Until the next start succeeds the bots stay off${held.length ? ' and their channels are held out of task intake' : '; no channel is configured for them, so only channels already assigned in the database are held (listed in the next warning, if any)'}.`);
    return { invalid: true as const, held, bots: undefined, stop() {} };
  }
}
