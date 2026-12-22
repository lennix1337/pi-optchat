import type { AgentMessage } from '@earendil-works/pi-agent-core';

/**
 * The operator's projects as Slack channels: a repository folder under C:/projetos (or a GitHub repo name) -> channel.
 * `local-validation` is no project: it holds evidence and drafts for all of them.
 */
export const PROJECTS = ['dentai', 'genexus18mcp', 'harness'] as const;
export type Project = typeof PROJECTS[number];
const REPOS: [RegExp, Project][] = [[/^dentai/i, 'dentai'], [/^genexus18mcp/i, 'genexus18mcp'], [/^(?:pi-|dotfiles$|ripwire$)/i, 'harness']];

/** The project of one repository name, e.g. `dentai-mono`, `pi-optchat`, `GeneXus18MCP`. */
export const projectOfRepo = (repo: string): Project | undefined => REPOS.find(([pattern]) => pattern.test(repo))?.[1];

/**
 * The channel of the work most mentioned by `projetos/<repo>` paths in a text (a command, a cwd, tool arguments): `channels` names
 * the operator's own (repo -> channel), then his projects. Work on a repo with no channel wins too, and then there is none: a
 * passing mention of another project must not name it.
 */
export function channelOfWork(channels: Readonly<Record<string, string>>, ...texts: (string | undefined)[]): string | undefined {
  const hits = new Map<string, { count: number; channel?: string }>();
  for (const text of texts)
    for (const [, repo] of (text ?? '').matchAll(/projetos[\\/]+([\w.-]+)/gi)) {
      if (repo!.toLowerCase() === 'local-validation') continue;
      const channel = Object.hasOwn(channels, repo!) ? channels[repo!] : projectOfRepo(repo!), key = channel ?? `/${repo!.toLowerCase()}`;
      hits.set(key, { count: (hits.get(key)?.count ?? 0) + 1, channel });
    }
  return [...hits.values()].sort((a, b) => b.count - a.count)[0]?.channel;
}

/** The project most mentioned by `projetos/<repo>` paths in a text. */
export const projectOf = (...texts: (string | undefined)[]) => channelOfWork({}, ...texts) as Project | undefined;

export type ToolCall = { name: string; arguments: unknown };
export const toolCalls = (messages: readonly AgentMessage[]): ToolCall[] => messages.flatMap(m => m.role === 'assistant'
  ? m.content.flatMap(part => part.type === 'toolCall' ? [{ name: part.name, arguments: part.arguments }] : []) : []);
/** A call that changed something: a file edit, a commit, a push, a PR, or an issue/PR comment. Reads and checks deliver nothing. */
export const delivers = (call: ToolCall) => call.name === 'edit' || call.name === 'write'
  || (call.name === 'bash' && /\bgit\s+(?:commit|push)\b|\bgh\s+(?:pr\s+(?:create|merge|comment)|issue\s+(?:create|comment))\b/.test(JSON.stringify(call.arguments)));

/** The project a run worked on: where its delivering calls went, else where any of its calls went. */
export function projectOfRun(messages: readonly AgentMessage[]): Project | undefined {
  const calls = toolCalls(messages);
  const args = (list: ToolCall[]) => list.map(call => JSON.stringify(call.arguments));
  return projectOf(...args(calls.filter(delivers))) ?? projectOf(...args(calls));
}
