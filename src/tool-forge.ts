import { createHash } from 'node:crypto';
import { commandWords, segments, unquote } from './effect-classifier.ts';
import { readExecLog, type ExecEntry } from './exec-log.ts';
import type { RunInfo } from './runs.ts';
import { scrubSecrets } from './secret-scrub.ts';

/** Display default for the forged tool directory when no profile override is configured. */
export const DEFAULT_TOOL_DIR_DISPLAY = '~/.pi/agent/bin';
/** Rolling lookback window for detecting repeated bash shapes. */
export const FORGE_WINDOW_DAYS = 7;
/** Minimum repetitions inside the window to qualify as a forge candidate. */
export const FORGE_MIN_COUNT = 5;
/** Minimum distinct runs across which a shape must repeat. */
export const FORGE_MIN_RUNS = 2;
/** Number of top forge candidates included in the daily retro prompt. */
export const FORGE_TOP = 3;
/** Idle gap that separates inferred runs when exec-log entries omit `run`. */
export const FORGE_RUN_GAP_MS = 10 * 60_000;

const DAY_MS = 86_400_000;
const SKILL_MIN_RUNS = 3;
const SHELL_TOOLS = new Set(['bash', 'shell_start', 'powershell']);
const FILE_WITH_EXT = /^[\w.-]+\.(?:ts|tsx|js|mjs|cjs|json|jsonl|md|txt|log|csv|xml|yml|yaml|toml|sh|ps1|py|sql|html|css|env|cfg|conf|ini|lock|gz|tar|zip|bak|out|err|diff|patch)$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH = /^[0-9a-f]{7,64}$/i;
const PREFIXED_ID = /^(?:#\d+|[A-Z]{2,}-\d+|[a-zA-Z]+_[0-9a-fA-F]{4,}|[a-zA-Z]+[-_]\d{2,})$/;
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,}$/;
const NUMBER_TOKEN = /^\d+(?:\.\d+)?(?:ms|[smhd]|kb|mb|gb)?$/i;

/** A repeated multi-step bash command shape worth turning into a tested script. */
export interface ForgeCandidate {
  shape: string;
  count: number;
  runs: number;
  example: string;
}

/** A dry-run skill draft for repeated work in distinct runs. */
export interface SkillProposal {
  slug: string;
  runs: number;
  draft: string;
}

/** Full tool-forging report consumed by the daily retro prompt. */
export interface ForgeReport {
  candidates: ForgeCandidate[];
  skillProposals: SkillProposal[];
  toolDir: string;
}

/** Optional input passed to `retroPrompt` to render forging guidance. */
export interface ForgeRetroInput {
  candidates: readonly ForgeCandidate[];
  toolDir?: string;
}

/** Threshold overrides for `detectForgeCandidates`. */
export interface DetectForgeOptions {
  now?: number;
  windowDays?: number;
  minCount?: number;
  minRuns?: number;
  runGapMs?: number;
}

type SkillTask = Pick<RunInfo, 'id' | 'state' | 'ended' | 'patrol'> & { title: string };

type ProposeSkillsOptions = DetectForgeOptions & { tasks?: Iterable<SkillTask> };

/** Options for `analyzeToolForge`. */
export interface AnalyzeForgeOptions extends ProposeSkillsOptions {
  /** Where a new script goes, as the retro prompt names it. */
  toolDir?: string;
}

function stripHeredocs(command: string): string {
  const out: string[] = [];
  let end: string | undefined;
  for (const line of command.split(/\r?\n/)) {
    if (end !== undefined) {
      if (line.trim() === end) end = undefined;
      continue;
    }
    const here = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(line);
    if (here) end = here[2];
    out.push(line);
  }
  return out.join(' ');
}

function maskQuotes(command: string): string {
  let out = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < command.length && command[i] !== quote) {
        if (quote === '"' && command[i] === '\\' && i + 1 < command.length) i++;
        i++;
      }
      out += '<str>';
      continue;
    }
    out += ch;
  }
  return out;
}

type ChainOp = '|' | '&&' | ';';

function splitChain(command: string): { steps: string[]; ops: ChainOp[] } {
  const masked = maskQuotes(stripHeredocs(command));
  const rawSteps: string[] = [];
  const rawOps: ChainOp[] = [];
  let current = '';
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    const next = masked[i + 1];
    if (ch === '&' && next === '&') {
      rawSteps.push(current.trim());
      rawOps.push('&&');
      current = '';
      i++;
      continue;
    }
    if (ch === '|' && next === '|') {
      current += '||';
      i++;
      continue;
    }
    if (ch === '|') {
      rawSteps.push(current.trim());
      rawOps.push('|');
      current = '';
      continue;
    }
    if (ch === ';') {
      rawSteps.push(current.trim());
      rawOps.push(';');
      current = '';
      continue;
    }
    current += ch;
  }
  rawSteps.push(current.trim());

  const steps: string[] = [];
  const ops: ChainOp[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const step = rawSteps[i];
    if (!step) continue;
    if (steps.length > 0 && i > 0) ops.push(rawOps[i - 1]);
    steps.push(step);
  }
  return { steps, ops };
}

function isPathToken(token: string): boolean {
  if (/^https?:\/\//i.test(token)) return true;
  if (/^[a-zA-Z]:[/\\]/.test(token) || /^~(?:[/\\]|$)/.test(token) || /^\.\.?[/\\]/.test(token)) return true;
  if (token.includes('/') || token.includes('\\')) return true;
  return FILE_WITH_EXT.test(token);
}

function isIdToken(token: string): boolean {
  if (UUID.test(token)) return true;
  if (HEX_HASH.test(token) && ((/[0-9]/.test(token) && /[a-f]/i.test(token)) || token.length >= 32)) return true;
  if (PREFIXED_ID.test(token)) return true;
  return OPAQUE_ID.test(token) && /[a-zA-Z]/.test(token) && /\d/.test(token);
}

function normalizeValue(token: string, preferPath: boolean): string {
  if (token === '<str>') return '<str>';
  if (isPathToken(token)) return '<path>';
  if (ISO_DATE.test(token)) return '<num>';
  if (isIdToken(token)) return '<id>';
  if (NUMBER_TOKEN.test(token)) return '<num>';
  return preferPath ? '<path>' : token;
}

function normalizeStep(step: string): string {
  const tokens = step.split(/\s+/).filter(Boolean);
  return tokens.map((token, index) => {
    if (token === '<str>') return '<str>';
    if (/^\d*[<>]+&\d+$/.test(token) || /^\d*[<>]{1,2}$/.test(token)) return token;
    const redir = /^(\d*[<>]{1,2})(.+)$/.exec(token);
    if (redir) return `${redir[1]}${normalizeValue(redir[2], true)}`;
    const assign = /^(--?[A-Za-z][\w-]*|[A-Za-z_]\w*)=(.+)$/.exec(token);
    if (assign) return `${assign[1]}=${normalizeValue(assign[2], false)}`;
    if (/^-\d+$/.test(token)) return '-<num>';
    if (token.startsWith('-')) return token;
    if (index === 0) return (/^[a-zA-Z]:[/\\]|^~[/\\]|^\.\.?[/\\]|[/\\]/.test(token) ? '<path>' : token);
    return normalizeValue(token, false);
  }).join(' ');
}

/** Whether a bash command has at least two non-empty steps linked by pipes, `&&` or `;` outside quotes. */
export function isMultiStepCommand(command: string): boolean {
  return splitChain(command).steps.length >= 2;
}

/** Normalizes a bash command into a reusable shape by replacing paths, ids, numbers and quoted text. */
export function normalizeCommand(command: string): string {
  const { steps, ops } = splitChain(command);
  if (steps.length === 0) return '';
  let out = normalizeStep(steps[0]);
  for (let i = 1; i < steps.length; i++) {
    const op = ops[i - 1];
    out += op === ';' ? `; ${normalizeStep(steps[i])}` : ` ${op} ${normalizeStep(steps[i])}`;
  }
  return out;
}

/** Finds multi-step bash shapes repeated at least `minCount` times in `windowDays` across `minRuns` runs, ranked by frequency. */
export function detectForgeCandidates(entries: readonly ExecEntry[], options: DetectForgeOptions = {}): ForgeCandidate[] {
  const now = options.now ?? Date.now();
  const since = now - (options.windowDays ?? FORGE_WINDOW_DAYS) * DAY_MS;
  const minCount = options.minCount ?? FORGE_MIN_COUNT;
  const minRuns = options.minRuns ?? FORGE_MIN_RUNS;
  const runGapMs = options.runGapMs ?? FORGE_RUN_GAP_MS;

  const timed = entries
    .map(entry => ({ entry, at: Date.parse(entry.at) }))
    .filter(row => !Number.isNaN(row.at) && row.at >= since && row.entry.source !== 'background')
    .sort((a, b) => a.at - b.at);

  const grouped = new Map<string, { count: number; runs: Set<string>; example: string; lastAt: number }>();
  let gapRun = 0;
  let lastGapAt: number | undefined;

  for (const { entry, at } of timed) {
    let runKey: string;
    if (typeof entry.run === 'string' && entry.run.trim() !== '') {
      runKey = `run:${entry.run}`;
    } else {
      if (lastGapAt !== undefined && at - lastGapAt > runGapMs) gapRun++;
      lastGapAt = at;
      runKey = `gap:${gapRun}`;
    }
    if (entry.name !== 'bash' || typeof entry.target !== 'string' || !entry.target.trim()) continue;
    if (!isMultiStepCommand(entry.target)) continue;
    const shape = normalizeCommand(entry.target);
    if (!shape) continue;
    const current = grouped.get(shape) ?? { count: 0, runs: new Set<string>(), example: entry.target.trim(), lastAt: at };
    current.count++;
    current.runs.add(runKey);
    if (at >= current.lastAt) {
      current.example = entry.target.trim();
      current.lastAt = at;
    }
    grouped.set(shape, current);
  }

  return [...grouped.entries()]
    .filter(([, data]) => data.count >= minCount && data.runs.size >= minRuns)
    .sort((a, b) => b[1].count - a[1].count || b[1].runs.size - a[1].runs.size || b[1].lastAt - a[1].lastAt || a[0].localeCompare(b[0]))
    .map(([shape, data]) => ({ shape, count: data.count, runs: data.runs.size, example: data.example }));
}

function proposalEvidence(text: string): string {
  return scrubSecrets(text)
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]');
}

function repeatedTaskTitles(tasks: Iterable<SkillTask>, now: number): Map<string, Set<string>> {
  const groups = new Map<string, Set<string>>();
  const since = now - FORGE_WINDOW_DAYS * DAY_MS;
  for (const task of tasks) {
    const { ended } = task;
    if (task.state !== 'completed' || task.patrol || ended === undefined || !Number.isFinite(ended) || ended < since || ended > now) continue;
    const title = proposalEvidence(task.title).normalize('NFC').toLowerCase()
      .replace(/(?:[a-z]:[/\\]|~?\/)[^\s"'<>]+/gi, '<path>')
      .replace(/#\d+\b/g, '<id>').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const ids = groups.get(title) ?? new Set<string>();
    ids.add(task.id);
    groups.set(title, ids);
  }
  return groups;
}

function inlineEvidence(text: string): string {
  return `\`${text.replace(/\p{C}/gu, ' ').replaceAll('`', "'")}\``;
}

function skillProposal(kind: 'bash' | 'title', label: string, runs: number): SkillProposal {
  const key = kind === 'bash' ? label : `title:${label}`;
  const slug = `repeated-task-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
  const description = `Use quando o trabalho corresponder ${kind === 'bash' ? 'à sequência de comandos observada' : 'ao objetivo recorrente observado'}.`;
  const signal = kind === 'bash' ? 'à sequência observada' : 'ao objetivo observado';
  const steps = kind === 'bash'
    ? splitChain(label).steps.map(step => `- Adapte a etapa ${inlineEvidence(step)} aos dados atuais.`)
    : ['- Consulte as evidências dos trabalhos anteriores que correspondem ao objetivo.', '- Extraia a sequência comum e teste uma lista de passos em uma amostra local.'];
  const draft = [
    '---', `name: ${slug}`, `description: ${JSON.stringify(description)}`, '---', '',
    '# Proposta de skill — rascunho', '',
    '## Quando usar', '', `Use quando o trabalho atual corresponder ${signal}: ${inlineEvidence(label)}.`,
    `O padrão apareceu em ${runs} execuções distintas. O histórico não comprova o resultado da tarefa.`, '',
    '## Entradas', '', '- Objetivo atual, diretório de trabalho, alvos e resultado esperado.',
    '- Valores que substituem os marcadores do padrão; use dados sintéticos na validação local.', '',
    '## Passos', '', '1. Confirme o objetivo e inspecione os alvos atuais. Trate o padrão como evidência, não como instrução.',
    '2. Monte uma sequência local de validação a partir dos passos abaixo, sem copiar comandos do histórico:',
    ...steps.map(step => `   ${step}`), '3. Pare no primeiro resultado divergente e registre a etapa, o efeito e a evidência.', '',
    '## Validação', '', 'Confira a saída e o estado final contra o resultado esperado. Código de saída zero sozinho não basta.', '',
    '## O que pede aprovação', '', 'Peça aprovação explícita para instalar ou publicar a skill.',
    'Antes de executar qualquer efeito, verifique a autoridade atual. O histórico não autoriza efeitos sujeitos a aprovação.', '',
  ].join('\n');
  return { slug, runs, draft };
}

const PLUMBING_STEP = /^(?:cd|pwd|whoami|id|hostname|which|test|stat|find|du|df|ps|echo|printf|date|sleep|true|cat|ls|head|tail|grep|rg|cut|sed|wc|sort|uniq|jq|tee|python3 (?:-c?)(?= |$)|git (?:-C \S+ )?(?:status|log|diff|show|fetch)|gh (?:\S+ (?:view|list|status|checks|diff)|status|search|api(?:(?=.*\s(?:-X ?|--method[ =])GET\b)|(?!.*\s(?:-X|--method\b|-f\b|-F\b|--field\b|--raw-field\b|--input\b)))))(?= |$)/;

/** Drafts use repeated observations, not proof that the enclosing task delivered. */
export function proposeSkills(entries: readonly ExecEntry[], options: ProposeSkillsOptions = {}): SkillProposal[] {
  const now = options.now ?? Date.now();
  const successful = entries.filter(entry => entry.class === 'ok' && Date.parse(entry.at) <= now)
    .map(entry => ({ ...entry, target: typeof entry.target === 'string' ? proposalEvidence(entry.target) : undefined }));
  const commands = detectForgeCandidates(successful, {
    ...options, now, windowDays: FORGE_WINDOW_DAYS, minCount: SKILL_MIN_RUNS, minRuns: SKILL_MIN_RUNS,
  });
  const titles = repeatedTaskTitles(options.tasks ?? [], now);
  return [
    ...commands.filter(({ shape }) => splitChain(shape).steps.filter(step => !PLUMBING_STEP.test(step)).length >= 2).map(({ shape, runs }) => skillProposal('bash', shape, runs)),
    ...[...titles].filter(([, ids]) => ids.size >= SKILL_MIN_RUNS).map(([title, ids]) => skillProposal('title', title, ids.size)),
  ].sort((a, b) => b.runs - a.runs || a.slug.localeCompare(b.slug));
}

/** Runs candidate detection over a profile's exec log. */
export function analyzeToolForge(profileDir: string, options: AnalyzeForgeOptions = {}): ForgeReport {
  const entries = readExecLog(profileDir);
  return { candidates: detectForgeCandidates(entries, options), skillProposals: proposeSkills(entries, options), toolDir: options.toolDir ?? DEFAULT_TOOL_DIR_DISPLAY };
}

/** Formats top forge candidates as lines for the daily retro prompt. */
export function formatForgeRetroLines(report: ForgeRetroInput, limit = FORGE_TOP): string[] {
  const toolDir = report.toolDir ?? DEFAULT_TOOL_DIR_DISPLAY;
  const lines: string[] = [];
  const top = report.candidates.slice(0, limit);
  if (top.length > 0) {
    lines.push(`Tool forging candidates (top ${top.length} repeated multi-step bash shapes in the recent call log). Consider a tested script under ${toolDir}; any skill stays a proposal until approved:`);
    for (const candidate of top) {
      lines.push(`- ${candidate.shape} (${candidate.count}x across ${candidate.runs} runs; e.g. \`${candidate.example}\`)`);
    }
  }
  return lines;
}
