import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecEntry } from './exec-log.ts';
import { atomicWrite } from './store.ts';
import { clipLine } from './text-clip.ts';
import { saveSkillProposals } from './skill-stocktake.ts';
import { analyzeToolForge, formatForgeRetroLines, type AnalyzeForgeOptions, type ForgeRetroInput, type SkillProposal } from './tool-forge.ts';

type RetroForgeInput = ForgeRetroInput & { savedSkillProposals?: readonly SkillProposal[] };

/** Collects the retro's forge signals and saves new skill proposals without installing them. */
export function prepareRetroForge(dir: string, options: AnalyzeForgeOptions, onSaveError: (error: unknown) => void): RetroForgeInput {
  const forge = analyzeToolForge(dir, options);
  try { return { ...forge, savedSkillProposals: saveSkillProposals(dir, forge.skillProposals) }; }
  catch (error) { onSaveError(error); return forge; }
}

function skillProposalLines(proposals: readonly SkillProposal[]): string[] {
  if (!proposals.length) return [];
  return [
    'Repeated-task drafts (operator 08/12: "só cria la... n é pra revisar nada", no review by him). Read each draft; merge the useful ones into a real skill (clear name, trigger in the description, exact commands) under ~/.agents/skills, which this session and every worker loads, and mirror it in dotfiles; delete drafts a skill or script already covers. Never list drafts in the DM; name only the skills created.',
    ...proposals.map(({ slug, runs }) => `- \`proposals/${slug}.md\` — ${runs} distinct runs.`),
  ];
}

/** Operator 03/11: at the end of every day a retro runs over the day's work and applies what improves speed and quality. */
export const RETRO_FILE = 'retro-daily.json';
export const DEFAULT_RETRO_AT = '22:00';

const localDate = (at: number) => new Date(at).toLocaleDateString('sv-SE');

/** Whether today's retro is due at `now`: after `at` local time and not yet started today. */
export function retroDue(dir: string, now: number, at = DEFAULT_RETRO_AT): boolean {
  const [hh, mm] = at.split(':').map(Number);
  const local = new Date(now);
  if (local.getHours() * 60 + local.getMinutes() < hh! * 60 + (mm ?? 0)) return false;
  try { return (JSON.parse(readFileSync(join(dir, RETRO_FILE), 'utf8')) as { date?: string }).date !== localDate(now); }
  catch { return true; }
}

/** Records that today's retro started, before the turn is sent: a crash mid-turn must not start it twice. */
export function markRetro(dir: string, now: number) {
  atomicWrite(join(dir, RETRO_FILE), JSON.stringify({ date: localDate(now), startedAt: now }));
}

const BLOCKED_LINES = 5;
const BLOCKED = /^(?:Unattended wake:|Run policy \(|Blocked )/;
/** Calls a guard refused two or more times in the 24 h before `now`, most frequent first: a guard that stops ordered work is a harness defect he never sees. */
export function blockedOfDay(entries: readonly ExecEntry[], now: number): string[] {
  const groups = new Map<string, { count: number; tools: Set<string>; last: ExecEntry }>();
  for (const entry of entries) {
    if (!entry.detail || !(Date.parse(entry.at) >= now - 86_400_000) || entry.class !== 'refused' && !BLOCKED.test(entry.detail)) continue;
    const reason = clipLine(entry.detail, 170), group = groups.get(reason) ?? { count: 0, tools: new Set(), last: entry };
    group.count++; group.tools.add(entry.name); group.last = entry;
    groups.set(reason, group);
  }
  return [...groups].filter(([, { count }]) => count > 1).sort((a, b) => b[1].count - a[1].count).slice(0, BLOCKED_LINES)
    .map(([reason, { count, tools, last }]) => `${count}x ${[...tools].join(', ')}: ${reason} (last ${new Date(last.at).toTimeString().slice(0, 5)}${last.target ? `, ${clipLine(last.target, 90)}` : ''})`);
}

export function retroPrompt(date: string, machine: string[] = [], forge?: RetroForgeInput, proposals: string[] = [], day: { friction?: readonly string[]; blocked?: readonly string[]; home?: readonly string[]; clarity?: readonly string[] } = {}) {
  return [
    `Daily retro (operator 03/11, standing order), ${date}. Light upkeep (operator 22/12: "uma manutencao diaria leve ao inves de algo gigante"): one problem, one small change.`,
    'Take the one order of today in this chat that went worst: he chased, corrected or repeated it, or waited too long for it (the list below has the messages; `npm run -s corrections -- --since 1d` counts the known rules broken today).',
    'Find the one line that caused it (the active profile AGENTS.md, a skill, an area memory, harness code) and change that line now, without asking. Deleting or shortening comes first; no new guard, detector or gate.',
    'Check it once, the cheapest direct way; a change to an existing guard or claim check also runs `npm run replay`. A change to what he reads on Slack also runs `npm run -s replay:chat -- --session FILE` before and after it, on the same file, and compares. Mirror profile changes in dotfiles payload/pi. In autonomy.json, the rules for deploy, production writes, paid runs, messages, consent, publish, force-push, installs, `*` and the default stay his and need his tap.',
    'No such order today, or no line to blame: change nothing and send nothing.',
    ...day.friction?.length ? ['His messages today that chase, correct or repeat, by word match, so some are not friction (zoom an id to read around it):', ...day.friction.map(line => `- ${line}`)] : [],
    ...day.blocked?.length ? ['Calls the guards refused more than once today. If one stopped work he had ordered, that guard may be the problem of the day; a real protection stays:', ...day.blocked.map(line => `- ${line}`)] : [],
    ...day.clarity?.length ? [`Messages he got today that were clear: ${day.clarity[0]}. The unclear ones may be the problem of the day; fix what wrote them, never the rule that caught them:`, ...day.clarity.slice(1).map(line => `- ${line}`)] : [],
    `Every day, even with no problem above, keep \`docs/Lições.md\` in the profile true (his screen shows it, in Portuguese): under the subject's heading, one line for what today proved right (✅) or wrong (❌), with date and number, replacing a line it corrects; at most 8 per subject. ${day.clarity?.length ? 'Update its "Clareza" line with the number above. ' : ''}Nothing learned: leave it.`,
    ...day.home?.length ? [`Then your home, every day, even with no problem above (operator 29/12: "a VM é a casa dela": keep it organized and running at its best). Survey of this machine, ${day.home[0]}:`, ...day.home.slice(1).map(line => `- ${line}`),
      'Put in order what is yours and finished: delete work folders nobody needs, remove merged worktrees with the worktree-cleanup skill, end processes left running with no use. Look inside before you delete; uncommitted or unpushed work, his files, credentials, profiles and backups stay. When a folder fills up again day after day, fix what fills it. A pending restart is his call: propose an hour. In the DM, add how much you freed.'] : [],
    ...machine.length ? ['Measured cost centres of the last 24 h on this machine (machine ledger; the `machine` tool has the detail). One of them may be the problem of the day:', ...machine.map(line => `- ${line}`)] : [],
    ...(forge ? formatForgeRetroLines(forge) : []),
    ...skillProposalLines(forge?.savedSkillProposals ?? []),
    ...proposals.length ? ['Autonomy ladder promotion proposals (earned by clean operator approvals with zero overrides; NEVER apply without explicit operator approval — include them in the DM for his decision):', ...proposals.map(line => `- ${line}`)] : [],
    'Finish with one short Slack DM, one line: problem -> change (with its PR or commit), plus anything that needs his decision. Never recap the day\'s work: he lived it.',
  ].join('\n');
}
