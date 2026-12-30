import { execFile } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { prLine } from './accepted-pr.ts';
import { closed, readCommitments, updateCommitment } from './commitments.ts';
import { repoRoot } from './crew.ts';
import { parseShip, revisorText, revisorWords, type RevisorWords } from './revisor-notice.ts';
import type { RunInfo } from './runs.ts';

/** What a worker's report carries after its own text, and what the manager's one-call acceptance does (see `acceptRun`). */

export interface Outcome { code: number; out: string }
/** Runs git in a directory; resolves with its exit code, rejects only when git could not run at all. */
export type GitRunner = (cwd: string, args: string[]) => Promise<Outcome>;
/** Runs `ship` in a directory with these arguments: stdout, and the exit code (null: killed). Rejects when it did not start, so nothing ran. */
export type ShipRunner = (cwd: string, args: string[]) => Promise<{ code: number | null; out: string; err: string }>;

const GIT_TIMEOUT_MS = 15_000;
const SHIP_TIMEOUT_MS = 5 * 60_000;

export const runGit: GitRunner = (cwd, args) => new Promise((resolve, reject) => {
  execFile('git', args, { cwd, windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
    if (!error) return resolve({ code: 0, out: String(stdout) });
    if (typeof error.code === 'number') return resolve({ code: error.code, out: String(stdout) });
    reject(new Error(error.killed ? `git ${args[0]} timed out` : error.message));
  });
});
const SHIP = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'ship.exe' : 'ship');
export const runShip: ShipRunner = (cwd, args) => new Promise((resolve, reject) => {
  execFile(SHIP, args, { cwd, windowsHide: true, timeout: SHIP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error && 'syscall' in error && String(error.syscall).startsWith('spawn')) return reject(new Error(`ship did not start (${error.message}). Install it with \`bash ship/install.sh\` in pi-optchat. Nothing was shipped.`));
    resolve({ code: error ? (typeof error.code === 'number' ? error.code : null) : 0, out: String(stdout), err: String(stderr || error?.message || '') });
  });
});

const oneLine = (text: string, max = 160) => { const line = (text.trim().split(/\r?\n/)[0] ?? '').trim(); return line.length > max ? `${line.slice(0, max - 1)}…` : line; };
const lines = (text: string) => text.split(/\r?\n/).filter(line => line.trim());

export const APPENDIX_COMMITS = 10;
export const APPENDIX_FILES = 15;


async function baseOf(cwd: string, git: GitRunner) {
  const head = await git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const name = head.code === 0 ? head.out.trim() : 'origin/main';
  return (await git(cwd, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`])).code === 0 ? name : undefined;
}
const need = (step: string, got: Outcome) => { if (got.code !== 0) throw new Error(`git ${step} failed (exit ${got.code})`); return got.out; };

/** The branch, its commits ahead of the base, the diff stat and whether the tree is dirty: the facts a review starts from. */
export interface BranchState { branch: string; base: string | undefined; commits: string[]; ahead: number; stat: string[]; summary: string; dirty: string[] }
/** The state of the checkout at `cwd`; undefined when it is not a git checkout. Throws when git fails or cannot run. */
export async function branchState(cwd: string, git: GitRunner = runGit): Promise<BranchState | undefined> {
  if (!existsSync(cwd)) return undefined;
  if ((await git(cwd, ['rev-parse', '--is-inside-work-tree'])).code !== 0) return undefined;
  const [named, base, status] = await Promise.all([git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']), baseOf(cwd, git), git(cwd, ['status', '--porcelain'])]);
  const branch = named.code === 0 ? named.out.trim() : '(detached HEAD)';
  const dirty = lines(need('status', status));
  if (!base) return { branch, base, commits: [], ahead: 0, stat: [], summary: '', dirty };
  const [log, count, diff] = await Promise.all([git(cwd, ['log', '--oneline', `-${APPENDIX_COMMITS}`, `${base}..HEAD`]), git(cwd, ['rev-list', '--count', `${base}..HEAD`]), git(cwd, ['diff', '--stat=100', `${base}...HEAD`])]);
  const stat = lines(need('diff --stat', diff));
  return { branch, base, commits: lines(need('log', log)), ahead: Number(need('rev-list', count).trim()) || 0, stat: stat.slice(0, -1), summary: stat.at(-1)?.trim() ?? '', dirty };
}

export const sameRoot = (a: string, b: string) => { try { return realpathSync.native(a).toLowerCase() === realpathSync.native(b).toLowerCase(); } catch { return a.toLowerCase() === b.toLowerCase(); } };

/** Whether a checkout is a linked worktree, made for one task. The main checkout is everybody's: what is on it says nothing about whose work it is. */
export const linkedWorktree = (dir: string) => { try { return statSync(join(dir, '.git')).isFile(); } catch { return false; } };

const CD_TARGET = /(?:\b(?:cd(?:\s+\/d)?|pushd|Set-Location(?:\s+-(?:Literal)?Path)?)|\bgit\s+-C)\s+("[^"]+"|'[^']+'|[^\s;&|]+)/g;
const SHELLS = new Set(['bash', 'powershell']);

/** The git checkout a tool call works in when it is not the one the run started in, e.g. the worktree the worker made for its change: where an
 * edit or write puts its file, or where a shell command `cd`s (or runs `git -C`). Reading elsewhere does not count. Undefined when the call stays in
 * the run's own checkout or outside any. Workers start in the project's directory and branch off into a worktree by themselves, so this is where
 * the run's real checkout is learned. */
export function worktreeOf(tool: string, args: unknown, cwd: string): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const given = args as Record<string, unknown>;
  const targets: string[] = [];
  if (tool === 'edit' || tool === 'write') for (const key of ['path', 'file_path']) if (typeof given[key] === 'string') targets.push(given[key] as string);
  if (SHELLS.has(tool) && typeof given.command === 'string') for (const found of given.command.matchAll(CD_TARGET)) targets.push(found[1]!.replace(/^(["'])(.*)\1$/, '$2'));
  const own = repoRoot(cwd);
  let landed: string | undefined;
  for (let target of targets) {
    if (/^~(?=[\\/]|$)/.test(target)) target = homedir() + target.slice(1);
    const posix = process.platform === 'win32' ? target.replace(/^\/([a-zA-Z])\//, '$1:/') : target;
    const root = repoRoot(isAbsolute(posix) ? posix : resolve(cwd, posix));
    if (root && !(own && sameRoot(root, own))) landed = root;
  }
  return landed;
}

/** The directory a run's work lives in: the most recent worktree it worked in (see `worktreeOf`) that belongs to its repository and holds commits
 * ahead of the base or uncommitted changes, else the run's own directory. A recorded checkout that is gone, unreadable, empty, of another
 * repository or the main one is skipped. */
export async function workCheckout(run: Pick<RunInfo, 'cwd' | 'worktrees'>, git: GitRunner = runGit): Promise<string> {
  const common = async (dir: string) => { const got = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']); return got.code === 0 ? got.out.trim() : undefined; };
  for (const dir of run.worktrees ?? []) {
    try {
      if (!linkedWorktree(dir)) continue;
      const [theirs, ours] = await Promise.all([common(dir), common(run.cwd)]);
      if (!theirs || !ours || !sameRoot(theirs, ours)) continue;
      const state = await branchState(dir, git);
      if (state && (state.ahead > 0 || state.dirty.length > 0)) return dir;
    } catch {   }
  }
  return run.cwd;
}

/** The compact appendix a worker's report carries: branch, commits ahead of origin/main, the diff stat, a dirty-tree warning.
 * Empty when `cwd` is not a git checkout; on any failure one line saying why. It never throws: the report is delivered either way. */
export async function reportAppendix(cwd: string, git: GitRunner = runGit): Promise<string> {
  try {
    const state = await branchState(cwd, git);
    if (!state) return '';
    const out = [`[git] branch ${state.branch}: ${state.base ? `${state.ahead} commit${state.ahead === 1 ? '' : 's'} ahead of ${state.base}` : 'no origin/main to compare with'}`];
    out.push(...state.commits.map(commit => `  ${oneLine(commit)}`));
    if (state.ahead > state.commits.length) out.push(`  … ${state.ahead - state.commits.length} more`);
    if (state.summary) {
      out.push(state.summary, ...state.stat.slice(0, APPENDIX_FILES).map(file => ` ${file.trim()}`));
      if (state.stat.length > APPENDIX_FILES) out.push(` … ${state.stat.length - APPENDIX_FILES} more files`);
    }
    if (state.dirty.length) out.push(`⚠ dirty tree: ${state.dirty.length} uncommitted file${state.dirty.length === 1 ? '' : 's'} (${state.dirty.slice(0, 3).map(line => line.trim()).join(', ')}${state.dirty.length > 3 ? ', …' : ''})`);
    return out.join('\n');
  } catch (error) { return `[git] appendix unavailable: ${oneLine(error instanceof Error ? error.message : String(error), 120)}`; }
}

export interface AcceptCrew { run(id: string): RunInfo | undefined }
export interface AcceptDeps { crew: AcceptCrew; commitmentsDir: string; git?: GitRunner; ship?: ShipRunner;
  /** Sends the Revisor's points to the worker, as the tell tool does; it throws when the worker cannot take them. */
  tell?: (runId: string, message: string) => Promise<unknown>;
  /** Told of every ship that ran, with its output; `back`: the points went to the worker. */
  shipped?: (runId: string, out: string, back: boolean) => void }
const FINISHED = new Set(['completed', 'failed', 'stopped']);
const PR_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;


const progressOf = (number: string, status: string, reason: string | undefined) =>
  status === 'merged' ? `PR #${number} mesclado` : status === 'queued' ? `PR #${number} aberto, auto-merge` : `PR #${number} aberto, sem auto-merge${reason ? ` (${reason})` : ''}`;


function linkCommitments(dir: string, runId: string, ref: string | undefined, progress: string) {
  const touched: string[] = [], failed: string[] = [];
  for (const item of readCommitments(dir)) {
    if (closed(item.status) || !item.links?.runs?.includes(runId)) continue;
    try {
      updateCommitment(dir, { id: item.id, progress, ...ref ? { links: { prs: [...item.links.prs ?? [], ref] } } : {} });
      touched.push(item.id);
    } catch (error) { failed.push(`${item.id} (${oneLine(error instanceof Error ? error.message : String(error), 80)})`); }
  }
  return { touched, failed };
}

async function sendBack({ tell }: AcceptDeps, runId: string, words: RevisorWords): Promise<{ back: boolean; text: string }> {
  const said = revisorText(words);
  try {
    if (!tell) throw new Error('it cannot be told from here');
    await tell(runId, `Revisor: ${said}\n\nCorrija no mesmo worktree, teste, faça o commit e termine com o relatório; quem publica é a Rika. Se um ponto estiver errado, não mude o código por ele: diga a ele por quê, em 2 a 4 frases, com o motivo e o teste, no --answer da revisão local (ship --dry-run --review-model). O que você corrigiu, ele vê no diff.`);
    return { back: true, text: `voltou para ${runId} com os pontos do Revisor; nada a fazer até o relatório dele.` };
  } catch (error) { return { back: false, text: `Could not send it back to ${runId} (${oneLine(error instanceof Error ? error.message : String(error))}). The points are yours:\n${said}` }; }
}

/** Accepts a finished worker's committed branch in one call: refuses a dirty tree or no commits ahead, ships it (push, PR, auto-merge queue)
 * through `ship`, links the PR to the commitments tied to the run and returns the PR and the auto-merge state. What the Revisor
 * objects to before the last round goes back to the worker by itself; from the last round on, or when it cannot take it, to the caller.
 * What ship's local checks block (a secret, a rule file) goes to the caller with each point: it may need an authorization.
 * ship's exit 4 (uncertain effect) is returned as it is and never retried. */
export async function acceptRun(deps: AcceptDeps, input: { runId: string; title: string; body: string }) {
  const { runId, title, body } = input, git = deps.git ?? runGit, ship = deps.ship ?? runShip;
  if (!title.trim() || !body.trim()) throw new Error('accept needs title (the PR title) and text (the PR description: problem, change, pending, evidence). Nothing was shipped.');
  const run = deps.crew.run(runId);
  if (!run) throw new Error(`No worker run ${runId}. Nothing was shipped.`);
  if (!run.kind || run.kind === 'plan') throw new Error(`Run ${runId} is not a code worker (a plan scout changes nothing). Nothing was shipped.`);
  if (!FINISHED.has(run.state)) throw new Error(`Run ${runId} is ${run.state}: accept it once it has reported. Nothing was shipped.`);
  const cwd = await workCheckout(run, git);
  const state = await branchState(cwd, git);
  if (!state) throw new Error(`Run ${runId}: ${cwd} is not a git checkout (gone?). Nothing was shipped.`);
  if (state.dirty.length) throw new Error(`Run ${runId}: dirty tree in ${cwd} (${state.dirty.length} uncommitted: ${state.dirty.slice(0, 5).map(line => line.trim()).join(', ')}). Have the worker commit or discard them. Nothing was shipped.`);
  if (state.branch.startsWith('(')) throw new Error(`Run ${runId}: ${cwd} is on a detached HEAD. Nothing was shipped.`);
  if (!state.base) throw new Error(`Run ${runId}: no origin/main to compare ${state.branch} with. Nothing was shipped.`);
  if (state.ahead === 0) throw new Error(`Run ${runId}: ${state.branch} has no commits ahead of ${state.base}. Nothing was shipped.`);

  const shipped = await ship(cwd, ['--title', title, '--subscriber', runId, '-b', body]);
  const fields = parseShip(shipped.out), status = fields.status ?? (shipped.code === null ? 'uncertain' : 'failed');
  const unknown = shipped.code === null || shipped.code === 4 || status === 'uncertain', words = revisorWords(shipped.out);
  const objection = words && words.verdict !== 'approve' && !unknown ? await sendBack(deps, runId, words) : undefined;
  deps.shipped?.(runId, shipped.out, objection?.back === true);
  const head = `Run ${runId}, ${state.branch}, ${state.ahead} commit${state.ahead === 1 ? '' : 's'} ahead of ${state.base}`;
  if (unknown) {
    return `${head}: ship is UNCERTAIN (${fields.stage ?? 'killed or unreadable'}). Do not repeat accept. ${fields.next ?? 'Reconcile with gh pr view for the branch.'} Commitments were not touched.`;
  }
  if (objection && shipped.code === 2) {
    const text = `${head}: blocked by the Revisor, nothing was pushed. ${objection.text}`;
    if (objection.back) return text;
    throw new Error(text);
  }
  if (shipped.code !== 0 && shipped.code !== 3) {
    const why = fields.error ?? fields.detail, advice = fields.hint ?? fields.next;
    const points = why === 'review_blocked' && fields.review_findings ? `\n${fields.review_findings}\nNothing was pushed, and the points did not go back to ${runId}: fix them here, or send them with tell.` : '';
    throw new Error(`${head}: ship ${status} (exit ${shipped.code})${why ? `: ${why}` : ''}${advice ? `. ${advice}` : ''}${points}`);
  }
  const url = fields.url, found = url ? PR_URL.exec(url) : null, number = fields.pr ?? found?.[2];
  const ref = found && number ? `${found[1]}#${number}` : undefined;
  const progress = progressOf(number ?? '?', status, fields.reason);
  let linked = 'no open commitment is linked to this run';
  try {
    const { touched, failed } = linkCommitments(deps.commitmentsDir, runId, ref, progress);
    if (touched.length || failed.length) linked = `${touched.length ? `${touched.join(', ')} got ${ref ?? 'the progress line'} and "${progress}"` : ''}${failed.length ? `${touched.length ? '; ' : ''}not updated: ${failed.join(', ')}` : ''}`;
  } catch (error) { linked = `commitments unreadable: ${oneLine(error instanceof Error ? error.message : String(error), 120)}`; }
  return [
    `${head}: ${status}`,
    prLine(url ?? `#${number ?? '?'} (url not reported)`),
    `auto-merge: ${fields.auto_merge ?? status}${fields.reason ? ` (${fields.reason})` : ''}${fields.checks ? `; checks ${fields.checks}` : ''}`,
    ...objection ? [objection.text] : status === 'not_queued' && fields.next ? [`next: ${fields.next}`] : [],
    `commitments: ${linked}`,
  ].join('\n');
}
