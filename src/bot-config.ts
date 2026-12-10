const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export type BotTools = { allow?: string[]; deny?: string[] };
export type BotConfig = { channels: string[]; name?: string; icon?: string; tools?: BotTools; mcp?: string[] | false; refreshTokens?: number; envAllow?: string[] };
export type BotsConfig = Record<string, BotConfig>;
export const BOT_REFRESH_TOKENS = 100_000;
export const profileId = (value: string) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
export const slackProjectChannel = (value: unknown): value is string => typeof value === 'string' && /^[CG][A-Z0-9]{2,63}$/.test(value);
const keys = (value: Record<string, unknown>, permitted: readonly string[]) => Object.keys(value).every(key => permitted.includes(key));
const bounded = (value: unknown, limit: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value);
const list = (value: unknown, valid: (item: unknown) => boolean) => Array.isArray(value) && value.every(valid) && new Set(value).size === value.length;
const tool = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(value);
const server = (value: unknown) => bounded(value, 128);
export const SERVICE_ENV = /^(SLACK_|OPTCHAT_ASSISTANT_)/i;
const envName = (value: unknown) => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}\*?$/.test(value) && !SERVICE_ENV.test(value);
const icon = (value: unknown) => bounded(value, 2048) && (/^:[a-z0-9_+-]+:$/.test(value) || URL.canParse(value) && new URL(value).protocol === 'https:');

export function validateBots(value: unknown, coordinator: string): void {
  if (value === undefined) return;
  if (!record(value)) throw new Error('bots must be an object keyed by profile id');
  const channels = new Set<string>();
  for (const [id, bot] of Object.entries(value)) {
    if (!profileId(id) || id === coordinator || !record(bot) || !keys(bot, ['channels', 'name', 'icon', 'tools', 'mcp', 'refreshTokens', 'envAllow'])
      || !list(bot.channels, slackProjectChannel)
      || bot.name !== undefined && !bounded(bot.name, 80)
      || bot.icon !== undefined && !icon(bot.icon)
      || bot.tools !== undefined && (!record(bot.tools) || !keys(bot.tools, ['allow', 'deny'])
        || bot.tools.allow !== undefined && !list(bot.tools.allow, tool) || bot.tools.deny !== undefined && !list(bot.tools.deny, tool))
      || bot.envAllow !== undefined && !list(bot.envAllow, envName)
      || bot.mcp !== undefined && bot.mcp !== false && !list(bot.mcp, server)
      || bot.refreshTokens !== undefined && (!Number.isSafeInteger(bot.refreshTokens) || Number(bot.refreshTokens) <= 0)) {
      throw new Error('Invalid bots entry: expected a distinct profile id, Slack channel IDs and valid bot settings');
    }
    const tools = bot.tools as BotTools | undefined;
    if (tools?.allow === undefined && tools?.deny?.length) throw new Error(`Bot ${id} has tools.deny without a tools.allow list; name the tools it may use, since a deny list misses tools Pi or an extension adds`);
    for (const channel of bot.channels as string[]) {
      if (channels.has(channel)) throw new Error(`bots cannot share Slack channel ${channel}`);
      channels.add(channel);
    }
  }
}

/** Reused for the session active set and the tool execution guard; deny always wins. */
export function botAllowsTool(policy: BotTools, name: string): boolean {
  return (policy.allow === undefined || policy.allow.includes(name)) && !policy.deny?.includes(name);
}

export function runtimeBot(): BotConfig | undefined {
  const raw = process.env.OPTCHAT_BOT_CONFIG;
  const id = process.env.OPTCHAT_PROFILE;
  if (raw === undefined) return undefined;
  if (!id || !profileId(id)) throw new Error('Slack bot needs a valid OPTCHAT_PROFILE');
  const value: unknown = JSON.parse(raw);
  validateBots({ [id]: value }, '');
  return value as BotConfig;
}
