import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { atomicWrite, readJsonOr } from '../store.ts';
import { commandHead } from './attribution.ts';
import { hasOwnMark, isDescendant } from './own-process.ts';
import type { ProcRow } from './sample.ts';

/** A folder of the machine: its size, when anything inside it last changed and whether it is a git checkout. */
export interface Room { path: string; kb: number; changed: number; git?: true }
export interface Leftover { pid: number; command: string; since: number }
/** What the machine holds, measured once a day; `before` is the size of each top folder a day earlier. */
export interface House {
  at: number; freeKb: number; totalKb: number; rooms: Room[]; before?: { at: number; rooms: Record<string, number> };
  worktrees: { repo: string; count: number }[]; leftovers: Leftover[]; docker: string[]; rebootSince?: number;
}

const HOUSE_FILE = 'house.json';
const DAY_MS = 86_400_000;
const SURVEY_EVERY_MS = 20 * 3_600_000;
const GB_KB = 1024 * 1024;
const ROOM_MIN_KB = 200 * 1024;
const GROWTH_MIN_KB = GB_KB;
const COLD_DAYS = 3;
const MANY_WORKTREES = 5;
const IDLE_PRIORITY_DU_LIMIT_MS = 2 * 3_600_000;

export interface HouseSources {
  home: string; temp: string; now: () => number;
  /** Runs a program and gives what it printed; `undefined` when it is missing or ran out of time. A non-zero exit still gives its output: `du` exits 1 over one unreadable folder. */
  run: (program: string, args: string[], limitMs: number) => Promise<string | undefined>;
  disk: (path: string) => { freeKb: number; totalKb: number };
  procs: () => readonly ProcRow[];
  leftBehind: (pid: number) => boolean;
  commandOf: (pid: number) => string;
  rebootSince: () => number | undefined;
}

const realRun: HouseSources['run'] = (program, args, timeout) => new Promise(done => {
  execFile(program, args, { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => done(error && (error.killed || !stdout) ? undefined : stdout));
});
const REBOOT_FLAG = '/var/run/reboot-required';
const realSources = (procs: HouseSources['procs']): HouseSources => ({
  home: homedir(), temp: tmpdir(), now: Date.now, run: realRun, procs,
  disk: path => { const s = statfsSync(path); return { freeKb: s.bavail * s.bsize / 1024, totalKb: s.blocks * s.bsize / 1024 }; },
  leftBehind: pid => hasOwnMark(pid) && !isDescendant(pid),
  commandOf: pid => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' '); } catch { return ''; } },
  rebootSince: () => existsSync(REBOOT_FLAG) ? statSync(REBOOT_FLAG).mtimeMs : undefined,
});

const parseDu = (text: string): Room[] => text.split('\n').flatMap(line => {
  const [kb, changed, path] = line.split('\t');
  return path === undefined ? [] : [{ path, kb: Number(kb), changed: Number(changed) * 1000 }];
});

function reposWithManyWorktrees(home: string): House['worktrees'] {
  const folders = (path: string) => { try { return readdirSync(path, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => join(path, e.name)); } catch { return []; } };
  return folders(home).flatMap(folder => [folder, ...folders(folder)]).flatMap(repo => {
    try { return [{ repo, count: readdirSync(join(repo, '.git', 'worktrees')).length }]; } catch { return []; }
  }).filter(({ count }) => count >= MANY_WORKTREES).sort((a, b) => b.count - a.count);
}

export async function surveyHouse(sources: HouseSources, last?: House): Promise<House> {
  const { home, temp, now, run } = sources, at = now(), tops = [home, temp];
  // external: ionice class 3 reads the disk only when nobody else wants it.
  const du = await run('ionice', ['-c3', 'nice', '-n19', 'du', '-xk', '--time', '--time-style=+%s', '--max-depth=2', ...tops], IDLE_PRIORITY_DU_LIMIT_MS);
  if (du === undefined) throw new Error('the folders were not measured in time');
  const docker = await run('docker', ['system', 'df', '--format', '{{.Type}}: {{.Reclaimable}}'], 60_000) ?? '';
  const isTop = (path: string) => dirname(path) === home || path === temp;
  return {
    at, ...sources.disk(home), rooms: parseDu(du).filter(room => room.kb >= ROOM_MIN_KB && !tops.includes(room.path) || room.path === temp)
      .map(room => existsSync(join(room.path, '.git')) ? { ...room, git: true as const } : room),
    ...last ? { before: { at: last.at, rooms: Object.fromEntries(last.rooms.filter(({ path }) => isTop(path)).map(({ path, kb }) => [path, kb])) } } : {},
    worktrees: reposWithManyWorktrees(home),
    leftovers: sources.procs().filter(p => at - p.start > DAY_MS && sources.leftBehind(p.pid)).map(p => ({ pid: p.pid, command: commandHead(sources.commandOf(p.pid), 90) || p.name, since: p.start })),
    docker: docker.split('\n').filter(line => /[1-9][\d.]*[MG]B/.test(line.split(': ')[1] ?? '')),
    ...sources.rebootSince() === undefined ? {} : { rebootSince: sources.rebootSince() },
  };
}

const gb = (kb: number) => `${(kb / GB_KB).toFixed(1)} GB`;
const days = (ms: number) => `${Math.floor(ms / DAY_MS)} d`;

/** The survey as lines: the disk, what grew, what is large and untouched, and what was left running or registered. Paths under home are shown with `~`. */
export function houseLines(house: House, home = homedir()): string[] {
  const show = (path: string) => path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  const top = house.rooms.filter(({ path }) => dirname(path) === home || dirname(path) === '/').sort((a, b) => b.kb - a.kb);
  const cold = house.rooms.filter(({ path, changed }) => !top.some(room => room.path === path && house.rooms.some(inner => dirname(inner.path) === path))
    && (!path.startsWith(`${home}/.`) || path.startsWith(`${home}/.cache/`)) && house.at - changed > COLD_DAYS * DAY_MS).sort((a, b) => b.kb - a.kb);
  const grown = house.before ? top.map(({ path, kb }) => ({ path, more: kb - (house.before!.rooms[path] ?? 0) })).filter(({ more }) => more >= GROWTH_MIN_KB).sort((a, b) => b.more - a.more) : [];
  return [
    `disk: ${gb(house.freeKb)} free of ${gb(house.totalKb)}; largest: ${top.slice(0, 6).map(room => `${show(room.path)} ${gb(room.kb)}`).join(', ')}`,
    ...grown.length ? [`grew in ${days(house.at - house.before!.at + DAY_MS / 2)}: ${grown.slice(0, 5).map(({ path, more }) => `${show(path)} +${gb(more)}`).join(', ')}`] : [],
    ...cold.length ? [`untouched for over ${COLD_DAYS} d, ${gb(cold.reduce((sum, room) => sum + room.kb, 0))} in all: ${cold.slice(0, 12).map(room => `${show(room.path)} ${gb(room.kb)} (${days(house.at - room.changed)}${room.git ? ', git checkout' : ''})`).join(', ')}`] : [],
    ...house.worktrees.length ? [`git worktrees: ${house.worktrees.map(({ repo, count }) => `${basename(repo)} ${count}`).join(', ')}`] : [],
    ...house.docker.length ? [`docker can free: ${house.docker.join('; ')}`] : [],
    ...house.leftovers.map(({ pid, command, since }) => `left running for ${days(house.at - since)}: pid ${pid} ${command}`),
    ...house.rebootSince === undefined ? [] : [`system updates wait for a restart since ${new Date(house.rebootSince).toISOString().slice(0, 10)}`],
  ];
}

/** Keeps the last survey on disk and takes a new one when it is a day old. */
export class HouseKeeper {
  private running?: Promise<void>;
  constructor(private readonly dir: string, private readonly sources: HouseSources) {}
  static of(dir: string, procs: HouseSources['procs']) { return new HouseKeeper(dir, realSources(procs)); }
  last(): House | undefined { return readJsonOr<House | undefined>(join(this.dir, HOUSE_FILE), undefined); }
  /** Starts a survey unless one runs or the last is recent; resolves when none is running. */
  refresh(maxAgeMs = SURVEY_EVERY_MS): Promise<void> {
    const last = this.last();
    if (!this.running && (!last || this.sources.now() - last.at > maxAgeMs))
      this.running = surveyHouse(this.sources, last).then(house => atomicWrite(join(this.dir, HOUSE_FILE), JSON.stringify(house))).finally(() => { this.running = undefined; });
    return this.running ?? Promise.resolve();
  }
}
