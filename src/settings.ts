import { NODE } from './memory.ts';
import { DEFAULT_SKILL_BUDGET_BYTES } from './skill-budget.ts';

/** Per-profile choices where OptChat departs from Victor's recipe. Each default is the recipe's behaviour unless noted. */
export const SETTINGS = {
  subagentLevels: { kind: 'number', label: 'Subagent levels', default: 1, min: 1, unit: '',
    description: 'How many levels of subagents. 1: only the main agent starts subagents. 2: those subagents may start their own, and so on.',
    applies: 'Applies to subagents started or resumed after this.' },
  maxAgents: { kind: 'number', label: 'Max active agents', default: 8, min: 1, unit: '',
    description: 'Subagents running at once in this profile, all levels together. It also caps how deep a chain can go.',
    applies: 'Applies to the next spawn.' },
  groupReports: { kind: 'toggle', label: 'Group subagent reports', default: false,
    description: 'Off: each subagent reports as soon as it finishes, as in Victor\'s recipe. On: the subagents started by one spawn report together, in one message once the last of them finishes.',
    applies: 'Applies to the next spawn.' },
  previousExchange: { kind: 'toggle', label: 'Previous exchange', default: false,
    description: 'Send your last request and its answer in full with the next turn, so a follow-up reads the exact wording. Off: memory view only, as in Victor\'s recipe, where nothing carries over between turns.',
    applies: 'Applies from the next turn.' },
  previousExchangeKB: { kind: 'number', label: 'Previous exchange limit', default: 16, min: 1, unit: 'KB',
    description: 'A larger last exchange, usually a big paste, is left out and the model zooms into memory instead.',
    applies: 'Applies from the next turn.' },
  memorySearch: { kind: 'toggle', label: 'Memory search', default: false,
    description: 'Give agents a search tool that finds original messages by plain text, newest first, for exact names, numbers, paths or errors the view doesn\'t show. Off: zoom and date only, as in Victor\'s recipe. Turning it on or off makes the next turn re-cache its prompt once.',
    applies: 'Applies from the next turn, and to subagents started or resumed after this.' },
  summaryAcceptBytes: { kind: 'number', label: 'Summary size tolerance', default: NODE, min: NODE, unit: 'bytes',
    description: `The compactor is always asked for ${NODE}-byte lines; a longer line up to this size is kept instead of retried. After five tries, the shortest complete line is kept if it is smaller than its source, even above this size; the view budgets its actual bytes. A higher value accepts longer lines immediately.`,
    applies: 'Applies to the next summary.' },
  compactorFullPrompt: { kind: 'toggle', label: 'Compactor full prompt', default: true,
    description: 'On: each compaction carries the turns\' whole system prompt (AGENTS.md files, skills, instructions), as in Victor\'s recipe, where it shares their cache. Off: each compaction gets only OptChat\'s recipe prompt and the messages it summarizes. For a compactor on another model than the turns, which shares no cache with them: about 4K tokens a call instead of 24K or more, and more faithful lines, since nearby messages do not leak in.',
    applies: 'Applies to the next summary.' },
  syncStatus: { kind: 'toggle', label: 'Sync: status file', default: false,
    description: 'Keep ~/.optchat/status.md current with this chat: its oldest and newest memory lines and its operational state, so agents outside OptChat (Codex, Claude Code) can read what is going on. Written by code from memory, without a model, as the chat changes.',
    applies: 'Applies at once.' },
  syncOptMem: { kind: 'toggle', label: 'Sync: OptMem notes', default: false,
    description: 'Send each finished block of 64 messages to OptMem as `memo note` lines of at most 280 bytes, from the summary OptChat already built, so `memo recall` finds this chat\'s history. Starts at the newest finished block; a failed note is retried.',
    applies: 'Applies at once.' },
  syncAiMemory: { kind: 'toggle', label: 'Sync: ai-memory', default: false,
    description: 'Write this chat to the local ai-memory server (project `optchat`) as one page per finished block of 64 messages, with its block summary and every message\'s summary line, plus a status page after each block, so every agent\'s ai-memory search finds it. Starts at block 0, so turning it on imports the whole history; a failed write is retried.',
    applies: 'Applies at once.' },
  importJobs: { kind: 'number', label: 'Import: summaries at once', default: 8, min: 1, max: 64, unit: '',
    description: 'Summaries an import builds at once. With N at once, a summary can see up to N−1 lines not summarized yet before it, so higher is faster but a little less accurate (at 8 that costs about 0.8 points per summary, #108). Higher also hits your provider\'s rate limits harder; the compactor retries what is refused. Chat itself always runs 8.',
    applies: 'Applies to the next import.' },
  refreshAt: { kind: 'percent', label: 'Turn refresh threshold', default: 0.3, min: 0, max: 0.9,
    description: 'Once the current turn\'s messages pass this share of the model\'s context window, they move into memory and the turn goes on with a fresh window: the rebuilt view, the task word for word, and its last tool call and result. 0%: off, as in Victor\'s recipe, and a long turn can run out of window. OPTCHAT_REFRESH_AT (a fraction, e.g. 0.3; 0 is off) overrides it. Subagents use Pi\'s own compaction at about the same point.',
    applies: 'Applies from the next call, and to subagents started or resumed after this.' },
  refreshTokensK: { kind: 'number', label: 'Turn refresh cap', default: 0, min: 0, unit: 'K tokens',
    description: 'The most tokens the current turn may hold before it refreshes, whatever the window: with a 1M-token window, 30% lets a turn grow to 300K tokens, each call re-reading all of it. A refresh rewrites the cache once, so a lower cap trades one cache write for cheaper calls after it. 0: no cap, the threshold above alone. OPTCHAT_REFRESH_TOKENS (in tokens; 0 is no cap) overrides it. Main agent only.',
    applies: 'Applies from the next call.' },
  workerCompactAtTokens: { kind: 'number', label: 'Worker compaction point', default: 200_000, min: 0, unit: 'tokens',
    description: 'The context size at which a contract worker (a subagent started with a kind) compacts with Pi\'s own compactor, whatever its window: with a 1M-token window a worker would otherwise grow to about 348K tokens, each call re-reading all of it. A model whose price tier or window ends before this point compacts there instead (Haiku 5.5 at 90,000). Subagents without a kind and the main agent are not affected. 0: workers compact like any subagent.',
    applies: 'Applies to workers started or resumed after this.' },
  recoverableOutput: { kind: 'toggle', label: 'Recoverable shell output', default: true,
    description: 'Project large text-only shell results into a bounded preview for the model, with session-scoped originals and literal search. Original transcripts and operation evidence stay unchanged. Storage failures pass through the full result.',
    applies: 'Applies to the next request.' },
  focusedSubagents: { kind: 'toggle', label: 'Focused child history', default: false,
    description: 'Opt-in: new task agents receive at most 16 KiB of whole history lines, with older history available through zoom. Task, installed instructions and operational state remain exact; pass task-specific constraints explicitly. Connected conversations retain the full view.',
    applies: 'Applies to the next spawn.' },
  shellNotify: { kind: 'choice', label: 'Shell notices', default: 'end', options: { end: 'every end', failure: 'failures only', none: 'never' },
    description: 'What the main agent hears when a managed background shell ends: every end, only a failure (exit code or error), or never. A shell_start call can set its own notify. Alerts on a pattern (shell_start alert) are separate.',
    applies: 'Applies to shells started after this.' },
  machineLower: { kind: 'toggle', label: 'Machine: yield to me', default: true,
    description: 'Windows. Shells OptChat starts run at below-normal priority, and while the PC is saturated and you are at the keyboard, the heavy trees OptChat itself started go to idle priority. Never raises a priority, never stops a process, never touches a program OptChat did not start. The machine sampler and its alerts run regardless.',
    applies: 'Applies to shells started after this.' },
  situationDigest: { kind: 'toggle', label: 'Situation digest', default: true,
    description: 'At the start of a turn (yours or a wake), one short block says what changed on this PC and in the harness since the last block: a reboot or crash, Docker stopped, an account out of quota or crossing 50/80/95/100% (with its reset time), GitHub unreachable, low disk or memory, and each of these ending. Nothing is added while the state is as it was. The machine tool shows the full picture. Windows and Linux, main session only.',
    applies: 'Applies from the next turn.' },
  heartbeatMinutes: { kind: 'number', label: 'Heartbeat', default: 0, min: 0, unit: 'min',
    description: 'Once the chat has sat idle this long, the compactor model (thinking off) reads the newest memory lines, the recorded state and how the last turn ended, and decides whether to wake the main agent for one more turn: a stalled task, unfinished work, or an open job from the `heartbeat` entry of config.json (jobs, allowed, never). The check only wakes; the main agent does the work. It repeats every interval while the chat stays idle. Interactive Pi only. 0: off.',
    applies: 'Applies when the chat next settles.' },
  heartbeatAlways: { kind: 'toggle', label: 'Heartbeat: fixed schedule', default: false,
    description: 'On: every heartbeat interval of idle wakes the main agent to take the first open job from the `heartbeat` entry of config.json, without the cheap check deciding first. A busy chat and the daily wake cap still apply. Off: the cheap check decides each time.',
    applies: 'Applies to the next check.' },
  heartbeatSweep: { kind: 'toggle', label: 'Heartbeat: wake sweep', default: true,
    description: 'On: each wake note lists overdue commitments and stuck pull requests, read from GitHub with `gh` (up to 20 s). Off: no GitHub call before a wake; the note carries no sweep.',
    applies: 'Applies to the next wake.' },
  dailyRetro: { kind: 'choice', label: 'Daily retro', default: 'off', options: { off: 'off', '21:00': '21:00', '22:00': '22:00', '23:00': '23:00' },
    description: 'Once a day after this local time, when the chat is idle, the main agent runs the retro skill over the day and applies the fixes it finds (harness, profile, skills, autonomy.json outside the protected rules). Interactive Pi only.',
    applies: 'Applies at the next minute check.' },
  slackEveryAnswer: { kind: 'toggle', label: 'Slack: every answer', default: false,
    description: 'For a Pi nobody reads at a terminal (a server): the final answer of every run goes to your Slack DM, not only of runs started from Slack, plus why a run stopped without one (quota, network). Wakes keep their #wakes log; a run started from WhatsApp answers there.',
    applies: 'Applies from the next run end.' },
  heartbeatPace: { kind: 'toggle', label: 'Heartbeat: quota pace', default: true,
    description: 'On: the heartbeat interval follows the weekly quota of the account the wake runs on. Projected to finish the week with quota to spare, it shortens (down to the floor) as the reset nears; projected to overshoot, it lengthens (up to the ceiling); on target it stays at the heartbeat setting, as it does with no forecast. The daily wake cap still applies. Off: always the heartbeat setting.',
    applies: 'Applies when the heartbeat is next armed.' },
  heartbeatPaceFloorMin: { kind: 'number', label: 'Heartbeat pace: shortest', default: 10, min: 1, unit: 'min',
    description: 'The shortest interval the quota pace may set (never above the heartbeat setting itself).',
    applies: 'Applies when the heartbeat is next armed.' },
  heartbeatPaceCeilMin: { kind: 'number', label: 'Heartbeat pace: longest', default: 120, min: 1, unit: 'min',
    description: 'The longest interval the quota pace may set (never below the heartbeat setting itself).',
    applies: 'Applies when the heartbeat is next armed.' },
  heartbeatWakes: { kind: 'number', label: 'Heartbeat wakes per day', default: 6, min: 1, unit: '',
    description: 'The most main-agent turns the heartbeat may start in 24 hours; each one costs a full main-model turn. Checks that find nothing do not count. A quarter of them is kept for urgent signals.',
    applies: 'Applies to the next check.' },
  managerMode: { kind: 'toggle', label: 'Manager mode', default: false,
    description: 'The main agent manages a crew: it decides, plans, writes contracts and reviews, and hands edits, builds and tests to workers started with spawn and a kind (Sonnet at medium effort for code, low for mechanical, high for hard and plan; workerModels in config.json overrides). A contract worker gets its project\'s charter and capped memory, not the chat. A reminder joins the result of every Nth execution call of a turn. Off: as before.',
    applies: 'Applies from the next turn.' },
  stallMinutes: { kind: 'number', label: 'Stalled worker notice', default: 15, min: 0, unit: 'min',
    description: 'A running subagent silent this long is reported to its parent once (no model call), until it shows activity again. 0: off.',
    applies: 'Applies to the next check, every minute.' },
  routerMode: { kind: 'toggle', label: 'Router mode', default: false,
    description: 'The main agent routes and reports and does not execute: its tools leave out the execution tools (bash, powershell, edit, write, shell_start, codemode, browser_harness, desktop, project_checks), and long work goes to workers started with spawn. A worker\'s report reaches the main agent bounded, with pointers to its run and transcript, not the whole chat. Tasks and guidance are capped at 8 KB. Off: the main agent executes, as before.',
    applies: 'Applies from the next turn; subagents started after this apply the caps and the bounded reports.' },
  transcriptKeep: { kind: 'number', label: 'Chat kept in Pi', default: 400, min: 0, unit: 'messages',
    description: 'Once Pi holds more than twice this many messages, everything before the last ones leaves Pi\'s memory and the chat on screen, so a long session stays fast: heap, each request\'s copy of the list and a reload all grow with it. Nothing is lost: the session file and OptChat memory keep every message, and the model reads OptChat\'s own view, which this does not change. No model call. 0: off, Pi keeps everything.',
    applies: 'Applies when the chat next settles.' },
  unansweredMinutes: { kind: 'number', label: 'Unanswered message wait', default: 15, min: 0, unit: 'min',
    description: 'An operator Slack message without an answer this long becomes an urgent live obligation and wakes the heartbeat. 0: off.',
    applies: 'Applies to the next heartbeat check or event.' },
  codexFastUntilYear: { kind: 'number', label: 'Codex workers: fast until', default: 0, min: 0, unit: '',
    description: 'Agents OptChat starts on an OpenAI Codex model ask for the fast (priority) tier through 31 December of this year, then stop asking by themselves. Use it while a plan includes fast at no extra cost; outside such an offer the fast tier spends quota faster. 0: off.',
    applies: 'Applies to the next model request of each agent.' },
  heartbeatPaused: { kind: 'toggle', label: 'Pause proactivity', default: false,
    description: 'Pause heartbeat wakes without changing their schedule.', applies: 'Applies immediately.' },
  skillBudgetBytes: { kind: 'number', label: 'Skill prompt budget', default: DEFAULT_SKILL_BUDGET_BYTES, min: 0, unit: 'bytes',
    description: 'Byte ceiling for the skills list and loaded SKILL.md files in the prompt; tool_inventory and /tools flag when exceeded. 0: off.',
    applies: 'Applies immediately to inventory reports.' },
  panels: { kind: 'toggle', label: 'Terminal panels', default: true,
    description: 'Show the agents list, the waiting board and the footer in the terminal. Off: none of them is mounted and nothing redraws on a timer, for a Pi that runs where nobody watches the screen (a server, a detached tmux). Slack, reports and tools work the same.',
    applies: 'Applies at the next start or reload.' },
  memoryViewKB: { kind: 'number', label: 'Memory view', default: 128, min: 32, unit: 'KB',
    description: 'The size the view of the memory grows to before it merges down to half. A larger view shows more of the past without a zoom and makes every call read more. A context budget cap can lower it. Subagents that start from the chat get the same view.',
    applies: 'Applies when the profile next opens.' },
  carryTurnsK: { kind: 'number', label: 'Turns kept word for word', default: 64, min: 0, unit: 'K tokens',
    description: 'A new turn goes on from the last request, with the earlier turns word for word, while the prompt cache is warm, the model is the same and they fit in this many tokens. Then they move into the view together. It shows more of the recent work and writes less to the cache than moving each turn at its end. 0: every turn starts from the view, as in Victor\'s recipe. Main agent only.',
    applies: 'Applies from the next turn.' },
  contextBudgetK: { kind: 'number', label: 'Context budget cap', default: 0, min: 0, unit: 'K tokens',
    description: 'Target total input context ceiling in thousands of tokens (for example 100 for ~100K total context with the zoomable view). When exceeded, OptChat coarsens the memory view and moves completed turn steps into memory. 0: model window only.',
    applies: 'Applies from the next request.' },
} as const;

export type SettingKey = keyof typeof SETTINGS;
export type ShellNotify = keyof (typeof SETTINGS)['shellNotify']['options'];
export type Settings = { -readonly [K in SettingKey]: (typeof SETTINGS)[K] extends { kind: 'choice'; options: infer O } ? keyof O
  : (typeof SETTINGS)[K]['default'] extends boolean ? boolean : number };
export type NumberKey = { [K in SettingKey]: Settings[K] extends number ? K : never }[SettingKey];
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];
export const isNumberKey = (key: SettingKey): key is NumberKey => SETTINGS[key].kind === 'number' || SETTINGS[key].kind === 'percent';
/** A percent setting is saved as a fraction of 1 and shown as a percentage. */
export const percent = (fraction: number) => `${Math.round(fraction * 1000) / 10}%`;

type Spec = (typeof SETTINGS)[SettingKey];
const choiceProblem = (spec: Extract<Spec, { kind: 'choice' }>, value: unknown) => typeof value === 'string' && Object.hasOwn(spec.options, value) ? undefined
  : `${spec.label} must be ${Object.keys(spec.options).join(', ')}.`;
const toggleProblem = (spec: Extract<Spec, { kind: 'toggle' }>, value: unknown) => typeof value === 'boolean' ? undefined : `${spec.label} must be true or false.`;
const percentProblem = (spec: Extract<Spec, { kind: 'percent' }>, value: unknown) => typeof value === 'number' && value >= spec.min && value <= spec.max ? undefined
  : `${spec.label} must be from ${percent(spec.min)} to ${percent(spec.max)}.`;
const numberProblem = (spec: Extract<Spec, { kind: 'number' }>, value: unknown) => {
  const { label, min, max = Infinity }: { label: string; min: number; max?: number } = spec;
  return Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max ? undefined
    : `${label} must be a whole number ${max === Infinity ? `of ${min} or more` : `from ${min} to ${max}`}.`;
};
/** Why a value can't be used, or undefined if it can. Numbers are whole and within their range. */
export function invalid(key: SettingKey, value: unknown) {
  const spec = SETTINGS[key];
  switch (spec.kind) {
    case 'choice': return choiceProblem(spec, value);
    case 'toggle': return toggleProblem(spec, value);
    case 'percent': return percentProblem(spec, value);
    case 'number': return numberProblem(spec, value);
  }
}

/** Missing keys take their defaults, so config files written before a setting existed keep working. */
export function readSettings(value: Record<string, unknown>): Settings {
  return Object.fromEntries(SETTING_KEYS.map(key => {
    const raw = Object.hasOwn(value, key) ? value[key] : SETTINGS[key].default, problem = invalid(key, raw);
    if (problem) throw new Error(problem);
    return [key, raw];
  })) as Settings;
}
export const DEFAULT_SETTINGS = readSettings({});
