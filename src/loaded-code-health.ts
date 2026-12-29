import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { brasiliaDayTime } from './quota-hold.ts';
import type { LocalProbe, ProbeResult } from './prod-health.ts';

export const LOADED_CODE_HEALTH_FILE = 'loaded-code-health.json';
/** When this copy of the extension was evaluated: a Pi reload evaluates it again, a git pull does not. */
export const LOADED_AT = Date.now();
let merged: string | undefined;
/** The local packages whose default branch got a commit after LOADED_AT, as of the last check: Pi restarts for them when idle (session-rotation.ts).
 * A function, since Pi's loader (jiti) keeps the first value an importer reads of an exported variable. */
export const mergedCode = () => merged;

const git = promisify(execFile);
const gitOut = async (repo: string, args: string[], timeout = 5000) => (await git('git', ['-C', repo, ...args], { encoding: 'utf8', timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();

const agentDir = () => process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');

/** The local (path) packages of the Pi settings: the ones a git pull changes under a running session. */
export function localPackages(settingsFile = join(agentDir(), 'settings.json')): string[] {
  try {
    const packages = (JSON.parse(readFileSync(settingsFile, 'utf8')) as { packages?: unknown }).packages;
    return Array.isArray(packages) ? packages.filter((p): p is string => typeof p === 'string' && (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p))) : [];
  } catch { return []; }
}

/**
 * Time in seconds of the newest commit of main or master, here or on origin, that changes more than documentation (a
 * reload loads nothing from *.md or docs/); undefined when the folder has none. Whatever branch is checked out, only merged code counts.
 */
export async function mergedTime(repo: string): Promise<number | undefined> {
  try {
    const refs = ['--branches=mai[n]', '--branches=maste[r]', '--remotes=origin/mai[n]', '--remotes=origin/maste[r]'];
    const seconds = Number(await gitOut(repo, ['log', '-1', '--first-parent', '--format=%ct', ...refs, '--', '.', ':(exclude)*.md', ':(exclude)docs']));
    return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
  } catch { return undefined; }
}

const fetchOrigin = (repo: string): Promise<unknown> => gitOut(repo, ['fetch', '-q'], 30_000).catch(() => undefined);
/** Brings every local package up to date right before Pi loads them again; one that cannot fast-forward stays as it is. */
export const pullPackages = (packages = localPackages()): Promise<unknown> => Promise.all(packages.map(repo => gitOut(repo, ['pull', '-q', '--ff-only'], 30_000).catch(() => undefined)));

/** Flags a package with a merge newer than the moment this session loaded its code, also one that is still only on origin. */
export function loadedCodeProbe(packages: () => string[] = localPackages, loadedAt = LOADED_AT, time: (repo: string) => number | undefined | Promise<number | undefined> = mergedTime, fetch: (repo: string) => Promise<unknown> = fetchOrigin): LocalProbe {
  return {
    name: 'Código carregado no Pi',
    async check(): Promise<ProbeResult> {
      const found = await Promise.all(packages().map(async repo => { await fetch(repo); return { name: basename(repo), at: (await time(repo) ?? 0) * 1000 }; }));
      const stale = found.filter(({ at }) => at > loadedAt);
      merged = stale.map(s => s.name).join(', ') || undefined;
      if (!stale.length) return { ok: true, ms: 0, detail: `Pi carregou às ${brasiliaDayTime(loadedAt)}; o HEAD de todos os pacotes locais é anterior` };
      return { ok: false, ms: 0, problem: `código carregado desatualizado: ${stale.map(s => `${s.name} (commit ${brasiliaDayTime(s.at)})`).join(', ')}; o Pi carregou às ${brasiliaDayTime(loadedAt)} — entra no ar quando o Pi reabrir` };
    },
  };
}
