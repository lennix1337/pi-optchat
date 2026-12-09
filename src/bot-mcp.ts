import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { runtimeBot } from './bot-config.ts';

/** Loaded in place of Pi's default MCP extension for an explicit server allowlist. */
export default async function botMcp(pi: ExtensionAPI): Promise<void> {
  const list = runtimeBot()?.mcp;
  if (!Array.isArray(list) || !list.length) return;
  const names = new Set(list);
  const base = import.meta.resolve('@earendil-works/pi-coding-agent');
  // external: use Pi's loader for config precedence, trust, OAuth and transports, filtering before any connection.
  const { createMcpExtension } = await import(new URL('./extensions/mcp/index.js', base).href) as {
    createMcpExtension(options: { loadConfig(ctx: ExtensionContext): unknown }): ExtensionFactory;
  };
  const { loadMcpConfig } = await import(new URL('./extensions/mcp/config.js', base).href) as {
    loadMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }): { servers: { name: string }[] };
  };
  const extension = createMcpExtension({ loadConfig: ctx => {
    const loaded = loadMcpConfig({ agentDir: getAgentDir(), cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
    return { ...loaded, servers: loaded.servers.filter(server => names.has(server.name)) };
  } });
  await extension({ ...pi, getMcpServers: () => pi.getMcpServers().filter(server => names.has(server.name)) });
}
