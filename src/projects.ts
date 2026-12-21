import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { dataHome } from './profile-home.ts';

/** One project channel rule mapping repository name patterns (regex strings, case-insensitive) to a project name. */
export type ProjectRule = { project: string; repos: string[] };

/** User-owned project registry stored outside Git (default: `<OPTCHAT_HOME>/projects.json`). */
export type ProjectRegistryConfig = {
  version: 1;
  workspaceRoots: string[];
  projects: ProjectRule[];
};

export type Project = string;

type CompiledRegistry = {
  projects: readonly string[];
  workspaceRoots: readonly RegExp[];
  repos: readonly [RegExp, Project][];
};

const EMPTY_CONFIG: ProjectRegistryConfig = { version: 1, workspaceRoots: [], projects: [] };
const EMPTY_COMPILED: CompiledRegistry = { projects: [], workspaceRoots: [], repos: [] };

const VALID_PROJECT = /^[a-z0-9][a-z0-9_-]{0,79}$/;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileRoot(root: string): RegExp | null {
  const cleaned = root.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return null;
  const pattern = cleaned.split(/[\\/]+/).filter(Boolean).map(escapeRegex).join('[\\\\/]+');
  if (!pattern) return null;
  return new RegExp(`${pattern}[\\\\/]+([\\w.-]+)`, 'gi');
}

function parseRegistryConfig(value: unknown): ProjectRegistryConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || !Array.isArray(v.workspaceRoots) || !Array.isArray(v.projects)) return null;
  const workspaceRoots: string[] = [];
  for (const root of v.workspaceRoots) {
    if (typeof root !== 'string' || !root.trim() || root.length > 512) return null;
    workspaceRoots.push(root.trim());
  }
  const projects: ProjectRule[] = [];
  for (const item of v.projects) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rule = item as Record<string, unknown>;
    if (typeof rule.project !== 'string' || !VALID_PROJECT.test(rule.project)) return null;
    if (!Array.isArray(rule.repos) || !rule.repos.every(r => typeof r === 'string' && r.trim().length > 0 && r.length <= 200)) return null;
    projects.push({ project: rule.project, repos: rule.repos.map(r => r.trim()) });
  }
  return { version: 1, workspaceRoots, projects };
}

function compileRegistry(config: ProjectRegistryConfig): CompiledRegistry {
  const projects: string[] = [];
  const seen = new Set<string>();
  const repos: [RegExp, Project][] = [];
  for (const rule of config.projects) {
    if (!seen.has(rule.project)) {
      seen.add(rule.project);
      projects.push(rule.project);
    }
    for (const rawPattern of rule.repos) {
      try { repos.push([new RegExp(rawPattern, 'i'), rule.project]); }
      catch { continue; }
    }
  }
  const workspaceRoots = config.workspaceRoots.map(compileRoot).filter((r): r is RegExp => r !== null);
  return { projects, workspaceRoots, repos };
}

let overrideRegistry: CompiledRegistry | null = null;
let diskCache: { path: string; mtimeMs: number; registry: CompiledRegistry } | null = null;

/** Path to the user-configured project registry file (`OPTCHAT_PROJECTS_CONFIG` or `<OPTCHAT_HOME>/projects.json`). */
export function projectsConfigPath(): string {
  return process.env.OPTCHAT_PROJECTS_CONFIG ? resolve(process.env.OPTCHAT_PROJECTS_CONFIG) : join(dataHome(), 'projects.json');
}

/** Reads and validates a project registry file; returns an empty generic registry when absent or invalid. */
export function loadProjectRegistry(filePath: string = projectsConfigPath()): ProjectRegistryConfig {
  if (!existsSync(filePath)) return EMPTY_CONFIG;
  try {
    const parsed = parseRegistryConfig(JSON.parse(readFileSync(filePath, 'utf8')));
    return parsed ?? EMPTY_CONFIG;
  } catch { return EMPTY_CONFIG; }
}

/** Writes a validated project registry JSON file to disk and clears the in-memory disk cache. */
export function saveProjectRegistry(config: ProjectRegistryConfig, filePath: string = projectsConfigPath()): void {
  const valid = parseRegistryConfig(config);
  if (!valid) throw new Error('Invalid project registry configuration');
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${JSON.stringify(valid, null, 2)}\n`, { mode: 0o600 });
  diskCache = null;
}

/** Overrides the active project registry in memory (pass `null` to restore lazy loading from disk). */
export function setProjectRegistry(config: ProjectRegistryConfig | null): void {
  overrideRegistry = config ? compileRegistry(parseRegistryConfig(config) ?? EMPTY_CONFIG) : null;
  if (!config) diskCache = null;
}

function activeRegistry(): CompiledRegistry {
  if (overrideRegistry) return overrideRegistry;
  const filePath = projectsConfigPath();
  if (!existsSync(filePath)) {
    diskCache = null;
    return EMPTY_COMPILED;
  }
  try {
    const mtimeMs = statSync(filePath).mtimeMs;
    if (diskCache && diskCache.path === filePath && diskCache.mtimeMs === mtimeMs) return diskCache.registry;
    const compiled = compileRegistry(loadProjectRegistry(filePath));
    diskCache = { path: filePath, mtimeMs, registry: compiled };
    return compiled;
  } catch { return EMPTY_COMPILED; }
}

/** Configured project channel names from the active user registry (empty by default). */
export const knownProjects = (): readonly Project[] => activeRegistry().projects;

/** Generic empty default exported for backwards compatibility; use `knownProjects()` for the active registry. */
export const PROJECTS: readonly Project[] = [];

/** The project of one repository name according to the active user project registry. */
export const projectOfRepo = (repo: string): Project | undefined => activeRegistry().repos.find(([pattern]) => pattern.test(repo))?.[1];

/** The project most mentioned by configured workspace root paths in a text (a command, a cwd, tool arguments). */
export function projectOf(...texts: (string | undefined)[]): Project | undefined {
  const registry = activeRegistry();
  if (!registry.workspaceRoots.length || !registry.repos.length) return undefined;
  const hits = new Map<Project, number>();
  for (const text of texts) {
    if (!text) continue;
    for (const rootPattern of registry.workspaceRoots) {
      rootPattern.lastIndex = 0;
      for (const [, repo] of text.matchAll(rootPattern)) {
        const project = registry.repos.find(([pattern]) => pattern.test(repo!))?.[1];
        if (project) hits.set(project, (hits.get(project) ?? 0) + 1);
      }
    }
  }
  return [...hits].sort((a, b) => b[1] - a[1])[0]?.[0];
}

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
