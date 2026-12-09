import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { BOT_REFRESH_TOKENS, botAllowsTool, profileId, validateBots, type BotConfig, type BotsConfig } from '../../../src/bot-config.ts';
import { HANDOFF_MAX_BYTES, handoffEnvelope } from '../../../src/handoff-envelope.ts';
import { createProfile, profilePath } from '../../../src/profiles.ts';
import { readSlackCursor } from '../../../src/slack-cursor.ts';
import { HANDOFF_CHANNEL, SlackPoster, SlackRelay, type QueuedMessage, type RetireRequest } from './slack-relay.ts';

function botToken(token: string, id: string): string {
  return createHmac('sha256', token).update(`optchat/slack-bot/v1/${id}`).digest('hex');
}

type Service = { endpoint: string; token: string };
type PosterOptions = ConstructorParameters<typeof SlackPoster>[0];
export type BotRoute = { token: string; relay: SlackRelay; poster: SlackPoster };

export function createSlackBots(options: {
  bots: BotsConfig; databasePath: string; profileId: string; token: string; poster: PosterOptions;
  profileDirectory: (id: string) => string; launch: (id: string, bot: BotConfig) => void;
}) {
  const byId = new Map<string, BotRoute>();
  const owners = new Map<string, string>();
  try {
    for (const [id, bot] of Object.entries(options.bots)) {
      const channels = Object.fromEntries(bot.channels.map(channel => [channel, channel]));
      for (const channel of bot.channels) owners.set(channel, id);
      for (const [name, channel] of Object.entries(options.poster.channels ?? {})) {
        if (bot.channels.includes(channel)) { delete channels[channel]; channels[name] = channel; }
      }
      const poster = new SlackPoster({ ...options.poster, channels, persona: { name: bot.name, icon: bot.icon } });
      const relay = new SlackRelay({ databasePath: options.databasePath, profileId: id });
      byId.set(id, { token: botToken(options.token, id), relay, poster });
      relay.attach(poster);
    }
    for (const [id, { relay }] of byId) {
      if (relay.hasAfter(readSlackCursor(options.profileDirectory(id)))) options.launch(id, options.bots[id]!);
    }
  } catch (error) {
    for (const { relay } of byId.values()) relay.close();
    throw error;
  }
  const deliver = (id: string, message: QueuedMessage, retire?: RetireRequest) => {
    const result = byId.get(id)!.relay.enqueue(message, retire);
    if (result === 'relayed') options.launch(id, options.bots[id]!);
    return result;
  };
  return {
    byId, owners,
    enqueue(message: QueuedMessage, retire?: RetireRequest) {
      const id = owners.get(message.channel);
      return id === undefined ? undefined : deliver(id, message, retire);
    },
    handoff(sender: string | undefined, to: string, summary: string) {
      if (!byId.has(to) || sender === to) return false;
      const id = randomUUID();
      const envelope = handoffEnvelope({ id, from: sender ?? options.profileId, to, summary }, HANDOFF_MAX_BYTES);
      if (envelope.truncated) return false;
      deliver(to, { delivery: id, sender: sender ?? options.profileId, channel: HANDOFF_CHANNEL, ts: '', text: envelope.text });
      return true;
    },
    close() { for (const { relay } of byId.values()) relay.close(); },
  };
}

export type SlackBots = ReturnType<typeof createSlackBots>;

export function botLaunch(coordinator: string, id: string, bot: BotConfig, service: Service) {
  const dir = profilePath(id);
  if (dir === coordinator) throw new Error('Cannot launch the coordinator as a bot');
  if (!existsSync(dir)) createProfile(id);
  if (!lstatSync(dir).isDirectory()) throw new Error(`Bot profile must be a real directory: ${id}`);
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
    ...process.env, PI_CODING_AGENT_DIR: getAgentDir(), OPTCHAT_HOME: resolve(coordinator, '..', '..'), OPTCHAT_PROFILE: id,
    OPTCHAT_REFRESH_TOKENS: String(bot.refreshTokens ?? BOT_REFRESH_TOKENS), OPTCHAT_BOT_ENDPOINT: service.endpoint,
    OPTCHAT_BOT_TOKEN: botToken(service.token, id), OPTCHAT_BOT_CONFIG: JSON.stringify(bot),
  } };
}

export function startBotProcesses(coordinator: string, service: Service, warn: (message: string) => void) {
  const children = new Map<string, ChildProcess>();
  return {
    launch(id: string, bot: BotConfig) {
      if (children.has(id)) return;
      try {
        const { args, cwd, env } = botLaunch(coordinator, id, bot, service);
        const child = spawn(process.execPath, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
        children.set(id, child);
        child.once('error', () => warn(`Could not start Slack bot ${id}; its inbox is still queued.`));
        child.once('close', code => { children.delete(id); if (code) warn(`Slack bot ${id} exited with code ${code}; unread messages are still queued.`); });
      } catch (error) {
        warn(`Could not open Slack bot ${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    stop() { for (const child of children.values()) child.stdin?.end(); },
  };
}

export function startSlackFleet(options: {
  service: Service & { profileId: string }; databasePath: string; poster: PosterOptions; warn: (text: string) => void;
}) {
  const { profileId: main, token } = options.service;
  if (!profileId(main)) return undefined;
  const coordinator = profilePath(main);
  const path = join(coordinator, 'config.json');
  if (!existsSync(path)) return undefined;
  const value = (JSON.parse(readFileSync(path, 'utf8')) as { bots?: unknown } | null)?.bots;
  validateBots(value, main);
  const bots = value as BotsConfig | undefined;
  if (!bots || !Object.keys(bots).length) return undefined;
  const processes = startBotProcesses(coordinator, options.service, options.warn);
  return { bots: createSlackBots({ bots, databasePath: options.databasePath, profileId: main, token, poster: options.poster, profileDirectory: profilePath, launch: processes.launch }), stop: processes.stop };
}
