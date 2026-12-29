import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getShellConfig } from '@earendil-works/pi-coding-agent';
import { runRadar, type HeartbeatPlan, type WakeSummary } from './heartbeat.ts';
import { formatObligations, type Obligation } from './obligations.ts';
import { activeGrants, grantCovers, scopeCovers, type OperationalState } from './operational-state.ts';
import { typedWords } from './operator-words.ts';
import { atomicWrite } from './store.ts';

/** What the automatic turns work on until it is reached: the goal, the operator's limits, the tasks in order and what each one changed. */
export const MISSION_FILE = 'mission.md';
export const missionFile = (dir: string) => join(dir, MISSION_FILE);

/** The longest the idle interval gets, in minutes, while the mission has a task to take; the quota pace can still stretch it. */
export const MISSION_MINUTES = 10;

export interface Mission {
  goal: string;
  /** Last day it counts, `YYYY-MM-DD`; after it the wakes are the ordinary ones again. */
  until?: string;
  /** Newest message of the operator already folded into this file. */
  ordersUpTo?: string;
  /** Folder whose grants the wake is told about. */
  scope?: string;
  /** Read-only command whose output opens every wake. */
  numbers?: string;
  /** Command that prints the same for the operator, short; the `vendas` command shows it. */
  brief?: string;
  /** Command that prints the App Home's card as JSON (HomeNumbers). */
  home?: string;
  orders: string[];
  open: string[];
  blocked: string[];
  results: string[];
}

const TASK_LINE = /^\s*[-*]\s+\[([ xX!])\]\s+(.*\S)\s*$/;
const SAYS_BLOCKED = /\bblocked\s*:|\(blocked\b|\[blocked\]/i;

/** The checklist under `## Tasks`: `- [ ]` open, `- [x]` done, `- [!]` blocked, or an open line that says it is blocked. */
export function parseTasks(markdown: string): { text: string; state: 'open' | 'done' | 'blocked' }[] {
  return markdown.split('\n').flatMap(line => {
    const [, mark, text] = TASK_LINE.exec(line) ?? [];
    if (!text) return [];
    return [{ text, state: mark === '!' || mark === ' ' && SAYS_BLOCKED.test(text) ? 'blocked' as const : mark === ' ' ? 'open' as const : 'done' as const }];
  });
}

const UTC_MINUS_3 = 3 * 60 * 60_000;
const day = (at: number) => new Date(at - UTC_MINUS_3).toISOString().slice(0, 10);

export function parseMission(markdown: string): Mission | undefined {
  const [head = '', ...parts] = markdown.replaceAll('\r', '').split(/^## +/m);
  const field = (name: string) => new RegExp(`^${name}:[ \\t]*(\\S.*?)[ \\t]*$`, 'mi').exec(head)?.[1];
  const section = (name: RegExp) => parts.find(part => name.test(part.split('\n', 1)[0]!))?.split('\n').slice(1).join('\n') ?? '';
  const bullets = (text: string) => text.split('\n').flatMap(line => /^[-*]\s+(\S.*?)\s*$/.exec(line)?.[1] ?? []);
  const goal = field('Goal'), tasks = parseTasks(section(/^tasks/i));
  if (!goal) return undefined;
  const until = field('Until'), ordersUpTo = /\d+/.exec(field('Orders up to') ?? '')?.[0], scope = field('Scope'), command = (name: string) => field(name)?.replace(/^`(.*)`$/, '$1'), numbers = command('Numbers'), brief = command('Brief'), home = command('Home');
  return { goal, ...until && { until }, ...ordersUpTo && { ordersUpTo }, ...scope && { scope }, ...numbers && { numbers }, ...brief && { brief }, ...home && { home },
    orders: bullets(section(/^standing orders/i)), results: bullets(section(/^results/i)),
    open: tasks.filter(task => task.state === 'open').map(task => task.text), blocked: tasks.filter(task => task.state === 'blocked').map(task => task.text) };
}

/** The profile's mission, or undefined when there is none, it has no goal, or its last day has passed. */
export function readMission(dir: string, now: number): Mission | undefined {
  if (!existsSync(missionFile(dir))) return undefined;
  const mission = parseMission(readFileSync(missionFile(dir), 'utf8'));
  return mission?.until && day(now) > mission.until ? undefined : mission;
}

/** Finished tasks and old results, moved out of the plan so that reading it stays cheap. */
export const MISSION_DONE_FILE = 'mission-done.md';
const RESULTS_KEPT = 30;

/** Splits a plan into what stays and the lines whose work is over: tasks marked done, and all but the newest results. An indented line goes with the bullet above it. */
export function splitDone(markdown: string): { plan: string; done: string[] } {
  const lines = markdown.replaceAll('\r', '').split('\n'), done: string[] = [], plan: string[] = [];
  const isResult = (line: string) => /^[-*]\s/.test(line);
  const resultsAt = lines.findIndex(line => /^## +results/i.test(line));
  let section = '', leaves = false, older = resultsAt < 0 ? 0 : lines.slice(resultsAt).filter(isResult).length - RESULTS_KEPT;
  for (const line of lines) {
    if (/^## /.test(line)) { section = line; leaves = false; }
    else if (/^## +tasks/i.test(section) && /^[-*]\s/.test(line)) leaves = parseTasks(line)[0]?.state === 'done';
    else if (/^## +results/i.test(section) && isResult(line)) leaves = older-- > 0;
    else if (!/^\s+\S/.test(line)) leaves = false;
    (leaves ? done : plan).push(line);
  }
  return { plan: plan.join('\n').replace(/\n{3,}/g, '\n\n'), done };
}

/** Moves the finished lines of the mission to its archive. The archive is written first: a stop in between repeats a line and loses none. */
export function archiveDone(dir: string): void {
  if (!existsSync(missionFile(dir))) return;
  const { plan, done } = splitDone(readFileSync(missionFile(dir), 'utf8'));
  if (!done.length) return;
  appendFileSync(join(dir, MISSION_DONE_FILE), `${done.join('\n')}\n`);
  atomicWrite(missionFile(dir), plan);
}

/** Whether the mission has a task a wake can take now. */
export const hasOpenTask = (dir: string, now: number) => !!readMission(dir, now)?.open.length;

const quote = (text: string) => (typedWords(text) ?? text).replace(/\s+/g, ' ').trim().slice(0, 200);

/** The operator's live grants and prohibitions for the mission's folder, one line per action, each with his words. */
export function missionGrants(state: OperationalState, scope: string | undefined, now: number): string[] {
  if (!scope) return [];
  return activeGrants(state, now).filter(({ grant }) => grantCovers(grant.scope, scope) || scopeCovers(scope, grant.scope))
    .map(({ entry, grant }) => `${grant.allow ? 'allowed' : 'forbidden'}: ${grant.action} in ${grant.scope}${grant.until === 'done' ? '' : ` until ${grant.until}`} ("${quote(entry.text)}", message ${entry.sourceMessageId})`);
}

export interface MissionWake {
  path: string; mission: Mission; idleMinutes: number; plan: HeartbeatPlan;
  numbers?: string; grants?: readonly string[]; obligations?: readonly Obligation[];
  /** What moved in the projects; it interrupts the mission only when something is broken. */
  signals?: string;
  /** The cheap check that woke it, when one did, and the step it named. */
  check?: { model: string; suggests: string };
}

const list = (items: readonly string[]) => items.map(item => `- ${item}`).join('\n');
const block = (title: string, items: readonly string[]) => items.length ? `\n${title}\n${list(items)}\n` : '';

/** The whole prompt of a wake while a mission is on: it replaces the job list, the candidate scoring and the project-signal prompt. */
export function missionWakeText({ path, mission, idleMinutes, plan, numbers, grants = [], obligations = [], signals, check }: MissionWake): string {
  const { goal, until, ordersUpTo, orders, open, blocked, results } = mission;
  const shown = open.slice(0, 5);
  return `[OptChat heartbeat] You have been idle for ${idleMinutes} min and the operator is away. This wake works on his mission. ${path} is its plan and its log.${check?.suggests ? `\nA cheap check (${check.model}) woke you and suggests: ${check.suggests}\nDo that first only when he asked for it or something in production is broken; otherwise the tasks below come first.` : ''}

Goal: ${goal}${until ? ` (until ${until})` : ''}
${numbers ? `\nNumbers, read just now:\n${numbers}\n` : ''}${block(`His standing orders for it. This list is complete${ordersUpTo ? ` up to message ${ordersUpTo}: an earlier order about this mission that is not here was for one occasion or was replaced, so it does not hold you back, whatever the memory says. A newer order of his wins over the list` : '; a newer order of his wins over it'}.`, orders)}${block('What he has granted for it:', grants)}${block('Last results:', results.slice(-6))}${block(`Open tasks, in order${open.length > shown.length ? ` (first ${shown.length} of ${open.length})` : ''}:`, shown)}${block('Blocked (take one back when its reason is gone):', blocked.slice(0, 5))}
How this wake works:
1. Take the first open task you can do now. No candidate list, no scoring. A choice he left open that spends money or goes public (campaign objective, audience, price, creative, launch page) goes to the council first; never one of his orders. Skip one only when it is truly blocked: mark it \`- [!]\` with the reason; when it waits for a date or for him, the commitment keeps the date and the question, and this line only names its id. If only he can solve it, ask him once with a commitment of status waiting_operator, which reaches his Slack and stays on his Home until he answers: \`text\` is the question in plain Portuguese, 60 characters at most; \`next\` is the one sentence he needs to answer it, with the link; \`choices\` are the answers he can tap.
2. Carry it to where the goal feels it (a live page, a running ad, a published post, a customer who received it) and check it there. A commit or a PR is a step on the way, not the result.
3. In ${path}, delete its line and add one line at the end of \`## Results\`: date and time, then what changed for him in one plain Portuguese sentence of 70 characters at most (his Home shows only that), then \` — \`, the link, the number before and when to read it again. A check or a reading that changed nothing is not a result: write no line for it.
4. Take the next task. Go on while there is one you can do; give independent ones to workers at the same time and finish them in this wake.
5. Fewer than 3 open tasks left: find in the numbers the step that loses the most, and add up to 5 tasks that attack it, most effect first, each with "done when"; what was already done or refused is in ${MISSION_DONE_FILE}, beside the plan. An experiment changes one thing and names the number that decides it.
Do not re-measure what the numbers above already say, and do not repeat what the results say was done.
${obligations.length ? `\n${formatObligations(obligations)}\n` : ''}${signals ? `\nMoved in his projects since the last wake: act on it only if something in production is broken or it stops the mission; the rest waits for him.\n${signals}\n` : ''}
Allowed, unattended:
${list(plan.allowed)}
Never, except where a grant or a standing order above allows it:
${list(plan.never)}
End with a short report: what changed for the goal, with links. When nothing changed, end with no text.`;
}

/** Counts each result line written since the wake began as something it delivered, next to its commits. A line that takes the place of an old one with the same date and time is that one edited. */
export function creditResults(summary: WakeSummary, before: readonly string[], after: readonly string[]): WakeSummary {
  const stamp = (line: string) => line.split(/\s+/, 2).join(' '), old = new Set(before), kept = new Set(after);
  const edited = new Set(before.filter(line => !kept.has(line)).map(stamp)), fresh = after.filter(line => !old.has(line) && !edited.has(stamp(line)));
  return fresh.length ? { ...summary, commits: [...summary.commits, ...fresh.map(line => `result ${line.slice(0, 160)}`)], deliveries: (summary.deliveries ?? summary.commits.length) + fresh.length } : summary;
}

/** The nudge of a mission wake that settles with a task still open: the task itself, not a call for new ideas. */
export function missionRetry(mission: Mission, path: string, delivered: boolean): string {
  const next = mission.open[0];
  return `[OptChat heartbeat] ${delivered ? 'That one is done and the mission goes on in this same wake.' : 'Nothing has changed for him in this wake yet. Do not write a line to say so.'} ${next
    ? `Next open task: ${next}\nDo it now, to the live result, and write its line at the end of \`## Results\` in ${path}. If it is truly blocked, mark it \`- [!]\` with the reason and take the one after it.`
    : `${path} has no open task: read the numbers, find the step that loses the most, add up to 5 tasks that attack it, and do the first one now.`} If this wake can do nothing more, end with no text.`;
}

/** What the agent must know about the mission in every turn, so an objective he states in chat reaches the wakes. */
export function missionNote(dir: string, now: number): string {
  const mission = readMission(dir, now), path = missionFile(dir);
  return `${mission ? `Your mission, which every automatic turn works on: ${mission.goal} Plan, his standing orders and results: ${path}.` : 'You have no mission: automatic turns look for work on their own.'} When the user states an objective, a priority or a limit for your automatic turns, or changes one, write it to ${path} in the same turn: it is what those turns read. Its form: lines \`Goal:\`, \`Until: YYYY-MM-DD\`, \`Orders up to: <message id>\`, \`Scope: <folder>\`, \`Numbers: <read-only command>\`, then \`## Standing orders\` (his limits still in force, each with its message id; remove one he lifts), \`## Tasks\` (\`- [ ] task; done when …\`, first is next; a date or a question for him goes to a commitment, and the task only names its id) and \`## Results\`.`;
}

/** The output of the mission's `Numbers:` command, or one line that says why there is none. */
export async function readNumbers(command: string): Promise<string> {
  // external: On Windows the first bash of PATH can be the WSL launcher, which does not know C:/ paths.
  try { return await runRadar([getShellConfig().shell, '-c', command], { what: 'Numbers' }); }
  catch (error) { return `Numbers unavailable: ${error instanceof Error ? error.message.split('\n', 1)[0] : String(error)}`; }
}
