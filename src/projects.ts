import { readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { SLUG } from './slug.ts';

/**
 * One area of the operator's work and the specialist who keeps it: the folder `crew/<slug>`, defined only by the header of its
 * charter.md. `repos` are repository names (a `*` at the end takes any ending), `channel` its Slack channel (`prs: off`: without the PR notices).
 */
export interface Area extends Face { slug: string; repos: string[]; channel?: string; prs?: 'off' }
/** Who a post on Slack is from. A charter without `repos` is a person with no area: the reviewer, a counsellor, the helper. */
export interface Face { name: string; icon?: string }
export const HEADER_FORM = '---\nname: Shown name\nicon: https://... or :emoji: (optional)\nrepos: repo-a, prefix-*\nchannel: slack-channel (optional)\n---';
const HEADER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
export const withoutHeader = (charter: string) => charter.replace(HEADER, '');
const headerOf = (charter: string): Record<string, string | undefined> =>
  Object.fromEntries([...(HEADER.exec(charter)?.[1] ?? '').matchAll(/^(\w+):[ \t]*(\S.*?)[ \t]*$/gm)].map(([, key, value]) => [key, value]));

/** The name and icon of a charter's header; undefined without a name. */
export function faceFrom(charter: string): Face | undefined {
  const { name, icon } = headerOf(charter);
  return name ? { name, ...icon ? { icon } : {} } : undefined;
}
/** The face of a folder of the crew, with an area or without one. */
export const faceOf = (crewDir: string, slug: string): Face | undefined => faceFrom(charterText(crewDir, slug));

/** The area a charter defines; undefined unless its header has a name and repos. */
export function areaFrom(slug: string, charter: string): Area | undefined {
  const face = faceFrom(charter), { repos, channel, prs } = headerOf(charter);
  return face && repos ? { slug, ...face, repos: repos.split(',').map(repo => repo.trim()).filter(Boolean), ...channel ? { channel } : {}, ...prs === 'off' ? { prs } : {} } : undefined;
}

const charterText = (crewDir: string, slug: string) => { try { return readFileSync(join(crewDir, slug, 'charter.md'), 'utf8'); } catch { return ''; } };
/** The areas of a crew folder, read each time: a new charter counts at once. None without the folder. */
export function readAreas(crewDir: string): Area[] {
  try { return readdirSync(crewDir).filter(name => SLUG.test(name)).sort().flatMap(slug => areaFrom(slug, charterText(crewDir, slug)) ?? []); } catch { return []; }
}

/** The areas of a profile. */
export const areasOf = (profile: { dir: string } | undefined) => profile ? readAreas(join(profile.dir, 'crew')) : [];

const DEFAULT_FACE_CACHE_TTL_MS = 15_000;

/** Async-refreshed crew face lookup for timer hot paths: never performs synchronous disk I/O. */
export class CrewFaceCache {
  private dir = '';
  private generation = 0;
  private loadedAt = -Infinity;
  private faces = new Map<string, Face>();
  private inflight: Promise<void> | undefined;

  constructor(private readonly ttlMs = DEFAULT_FACE_CACHE_TTL_MS, private readonly now: () => number = Date.now) {}

  face(crewDir: string, slug: string): Face | undefined {
    if (crewDir !== this.dir) {
      this.resetDir(crewDir);
      void this.refresh(crewDir);
      return undefined;
    }
    if (!this.inflight && this.now() - this.loadedAt >= this.ttlMs) void this.refresh(crewDir);
    return this.faces.get(slug);
  }

  refresh(crewDir: string): Promise<void> {
    if (crewDir !== this.dir) this.resetDir(crewDir);
    if (this.inflight) return this.inflight;
    const gen = this.generation;
    const task = (async () => {
      const next = new Map<string, Face>();
      try {
        const names = (await readdir(crewDir)).filter(name => SLUG.test(name)).sort();
        const charters = await Promise.all(names.map(slug =>
          readFile(join(crewDir, slug, 'charter.md'), 'utf8').then(text => [slug, text] as const, () => [slug, ''] as const),
        ));
        for (const [slug, charter] of charters) {
          const face = faceFrom(charter);
          if (face) next.set(slug, face);
        }
      } catch {
        next.clear();
      }
      if (gen === this.generation && crewDir === this.dir) {
        this.faces = next;
        this.loadedAt = this.now();
      }
    })().finally(() => {
      if (this.inflight === task) this.inflight = undefined;
    });
    this.inflight = task;
    return task;
  }

  clear(): void {
    this.generation++;
    this.dir = '';
    this.loadedAt = -Infinity;
    this.faces = new Map();
    this.inflight = undefined;
  }

  private resetDir(crewDir: string): void {
    this.generation++;
    this.dir = crewDir;
    this.loadedAt = -Infinity;
    this.faces = new Map();
    this.inflight = undefined;
  }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** The area of a repository: the one that names it whole, else the first with a `*` that takes it. */
export const areaOfRepo = (areas: readonly Area[], repo: string) => areas.find(area => area.repos.some(name => same(name, repo)))
  ?? areas.find(area => area.repos.some(name => name.endsWith('*') && same(name.slice(0, -1), repo.slice(0, name.length - 1))));
/** The repository folder of a path under `projetos`, worktrees inside it included. */
export const repoOf = (path: string) => { const found = /^(.*?projetos[\\/]+([\w.-]+))/i.exec(path); return found ? { path: found[1]!, repo: found[2]! } : undefined; };
export const areaOfPath = (areas: readonly Area[], path: string) => { const repo = repoOf(path)?.repo; return repo === undefined ? undefined : areaOfRepo(areas, repo); };
/** The area a project name means: its folder, its shown name, its channel or one of its repositories. */
export const areaNamed = (areas: readonly Area[], name: string) => areas.find(area => [area.slug, area.name, area.channel ?? ''].some(own => same(own, name))) ?? areaOfRepo(areas, name);

/**
 * The area most mentioned by `projetos/<repo>` paths in a text (a command, a cwd, tool arguments). Work on a repo of no area wins too, and
 * then there is none: a passing mention of another area must not name it. `local-validation` holds evidence and drafts for all of them.
 */
export const areaOfWork = (areas: readonly Area[], ...texts: (string | undefined)[]): Area | undefined => areasIn(areas, texts)[0]?.area;

function areasIn(areas: readonly Area[], texts: readonly (string | undefined)[]) {
  const hits = new Map<string, { count: number; area?: Area }>();
  for (const text of texts)
    for (const [, repo] of (text ?? '').matchAll(/projetos[\\/]+([\w.-]+)/gi)) {
      if (repo!.toLowerCase() === 'local-validation') continue;
      const area = areaOfRepo(areas, repo!), key = area?.slug ?? `/${repo!.toLowerCase()}`;
      hits.set(key, { count: (hits.get(key)?.count ?? 0) + 1, area });
    }
  return [...hits.values()].sort((a, b) => b.count - a.count);
}

export type ToolCall = { id: string; name: string; arguments: unknown };
export const toolCalls = (messages: readonly AgentMessage[]): ToolCall[] => messages.flatMap(m => m.role === 'assistant'
  ? m.content.flatMap(part => part.type === 'toolCall' ? [{ id: part.id, name: part.name, arguments: part.arguments }] : []) : []);
/** A call that changed something: a file edit, a commit, a push, a PR, or an issue/PR comment. Reads and checks deliver nothing. */
export const delivers = (call: ToolCall) => call.name === 'edit' || call.name === 'write'
  || (call.name === 'bash' && /\bgit\s+(?:commit|push)\b|\bgh\s+(?:pr\s+(?:create|merge|comment)|issue\s+(?:create|comment))\b/.test(JSON.stringify(call.arguments)));

/** The area a run worked on: where its delivering calls went, else where any of its calls went. */
export function areaOfRun(areas: readonly Area[], messages: readonly AgentMessage[]): Area | undefined {
  const calls = toolCalls(messages);
  const args = (list: ToolCall[]) => list.map(call => JSON.stringify(call.arguments));
  return areaOfWork(areas, ...args(calls.filter(delivers))) ?? areaOfWork(areas, ...args(calls));
}

/** The one area a run changed: undefined when the delivering calls that worked name no repository, a repository of no area, or two areas. */
export function areaChanged(areas: readonly Area[], messages: readonly AgentMessage[]): Area | undefined {
  const failed = new Set(messages.flatMap(m => m.role === 'toolResult' && m.isError ? [m.toolCallId] : []));
  const named = areasIn(areas, toolCalls(messages).filter(call => delivers(call) && !failed.has(call.id)).map(call => JSON.stringify(call.arguments)));
  return named.length === 1 ? named[0]!.area : undefined;
}
