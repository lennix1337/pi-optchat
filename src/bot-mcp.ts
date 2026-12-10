import type { ExtensionAPI, LoadedMcpConfig } from '@earendil-works/pi-coding-agent';
import { createMcpExtension, getAgentDir } from '@earendil-works/pi-coding-agent';
import { runtimeBot } from './bot-config.ts';

export type McpConfigLoader = (options: { agentDir: string; cwd: string; projectTrusted: boolean }) => LoadedMcpConfig;

/** Pi's MCP config loader. The package does not export it, so it is found beside its public entry and checked before use. */
export async function piMcpConfigLoader(): Promise<McpConfigLoader> {
  const entry = import.meta.resolve('@earendil-works/pi-coding-agent');
  const loaded = await import(new URL('./extensions/mcp/config.js', entry).href) as { loadMcpConfig?: unknown };
  if (typeof loaded.loadMcpConfig !== 'function') throw new Error('Pi no longer ships its MCP config loader where the bot MCP allowlist expects it; update src/bot-mcp.ts for this Pi version.');
  return loaded.loadMcpConfig as McpConfigLoader;
}

/** Loaded in place of Pi's default MCP extension for an explicit server allowlist. */
export default async function botMcp(pi: ExtensionAPI): Promise<void> {
  const list = runtimeBot()?.mcp;
  if (!Array.isArray(list) || !list.length) return;
  const names = new Set(list);
  const loadMcpConfig = await piMcpConfigLoader();
  const extension = createMcpExtension({ loadConfig: ctx => {
    const loaded = loadMcpConfig({ agentDir: getAgentDir(), cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
    return { ...loaded, servers: loaded.servers.filter(server => names.has(server.name)) };
  } });
  await extension({ ...pi, getMcpServers: () => pi.getMcpServers().filter(server => names.has(server.name)) });
}
