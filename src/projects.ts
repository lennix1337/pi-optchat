import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { SLUG } from './slug.ts';

/**
 * One area of the operator's work and the specialist who keeps it: the folder `crew/<slug>`, defined only by the header of its
 * charter.md. `repos` are repository names (a `*` at the end takes any ending), `channel` its Slack channel (`prs: off`: without the PR notices), `tools` the extra ones it needs.
 */
export interface Area { slug: string; name: string; repos: string[]; channel?: string; prs?: 'off'; icon?: string; tools?: string[] }
export const HEADER_FORM = '---\nname: Shown name\nrepos: repo-a, prefix-*\nchannel: slack-channel (optional)\n---';
const HEADER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
export const withoutHeader = (charter: string) => charter.replace(HEADER, '');

/** The area a charter defines; undefined unless its header has a name and repos. */
export function areaFrom(slug: string, charter: string): Area | undefined {
  const { name, repos, channel, prs, icon, tools } = Object.fromEntries([...(HEADER.exec(charter)?.[1] ?? '').matchAll(/^(\w+):[ \t]*(\S.*?)[ \t]*$/gm)].map(([, key, value]) => [key, value]));
  const list = (text: string) => text.split(',').map(item => item.trim()).filter(Boolean);
  return name && repos ? { slug, name, repos: list(repos), ...channel ? { channel } : {}, ...prs === 'off' ? { prs } : {}, ...icon ? { icon } : {}, ...tools ? { tools: list(tools) } : {} } : undefined;
}

/** The areas of a crew folder, read each time: a new charter counts at once. None without the folder. */
export function readAreas(crewDir: string): Area[] {
  const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
  try { return readdirSync(crewDir).filter(name => SLUG.test(name)).sort().flatMap(slug => areaFrom(slug, read(join(crewDir, slug, 'charter.md'))) ?? []); } catch { return []; }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const areaOfRepo = (areas: readonly Area[], repo: string) => areas.find(area => area.repos.some(name => name.endsWith('*') ? same(name.slice(0, -1), repo.slice(0, name.length - 1)) : same(name, repo)));
/** The repository folder of a path under `projetos`, worktrees inside it included. */
export const repoOf = (path: string) => { const found = /^(.*?projetos[\\/]+([\w.-]+))/i.exec(path); return found ? { path: found[1]!, repo: found[2]! } : undefined; };
export const areaOfPath = (areas: readonly Area[], path: string) => { const repo = repoOf(path)?.repo; return repo === undefined ? undefined : areaOfRepo(areas, repo); };
/** The area a project name means: its folder, its shown name, its channel or one of its repositories. */
export const areaNamed = (areas: readonly Area[], name: string) => areas.find(area => [area.slug, area.name, area.channel ?? ''].some(own => same(own, name))) ?? areaOfRepo(areas, name);

/**
 * The area most mentioned by `projetos/<repo>` paths in a text (a command, a cwd, tool arguments). Work on a repo of no area wins too, and
 * then there is none: a passing mention of another area must not name it. `local-validation` holds evidence and drafts for all of them.
 */
export function areaOfWork(areas: readonly Area[], ...texts: (string | undefined)[]): Area | undefined {
  const hits = new Map<string, { count: number; area?: Area }>();
  for (const text of texts)
    for (const [, repo] of (text ?? '').matchAll(/projetos[\\/]+([\w.-]+)/gi)) {
      if (repo!.toLowerCase() === 'local-validation') continue;
      const area = areaOfRepo(areas, repo!), key = area?.slug ?? `/${repo!.toLowerCase()}`;
      hits.set(key, { count: (hits.get(key)?.count ?? 0) + 1, area });
    }
  return [...hits.values()].sort((a, b) => b.count - a.count)[0]?.area;
}

export type ToolCall = { name: string; arguments: unknown };
export const toolCalls = (messages: readonly AgentMessage[]): ToolCall[] => messages.flatMap(m => m.role === 'assistant'
  ? m.content.flatMap(part => part.type === 'toolCall' ? [{ name: part.name, arguments: part.arguments }] : []) : []);
/** A call that changed something: a file edit, a commit, a push, a PR, or an issue/PR comment. Reads and checks deliver nothing. */
export const delivers = (call: ToolCall) => call.name === 'edit' || call.name === 'write'
  || (call.name === 'bash' && /\bgit\s+(?:commit|push)\b|\bgh\s+(?:pr\s+(?:create|merge|comment)|issue\s+(?:create|comment))\b/.test(JSON.stringify(call.arguments)));

/** The area a run worked on: where its delivering calls went, else where any of its calls went. */
export function areaOfRun(areas: readonly Area[], messages: readonly AgentMessage[]): Area | undefined {
  const calls = toolCalls(messages);
  const args = (list: ToolCall[]) => list.map(call => JSON.stringify(call.arguments));
  return areaOfWork(areas, ...args(calls.filter(delivers))) ?? areaOfWork(areas, ...args(calls));
}
