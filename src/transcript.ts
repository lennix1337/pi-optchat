import { createHash } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { estimateTokens, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { getCurrentSystemMessage, type SystemMessage, type UserMessage } from '@earendil-works/pi-ai';
import { CAP, PAGE, VIEW, cap, coarsenParts, digits, end, flat, isView, start, type Memory, type Part } from './memory.ts';
import { estimatedContextTokens, PI_CHARS_PER_TOKEN } from './run-context.ts';
import { STATUS_NOTE } from './prompts.ts';
import { boardNote, type BoardView } from './waiting-board.ts';
import { clock } from './deploy.ts';
import { record } from './cache.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { imageRef, isImage } from './images.ts';

export const RUN_BOUNDARY = 'optchat.run';
/** Subagent traffic to the main agent: a custom message on screen, a plain user message to the model, `work` in memory. */
export const REPORT_TYPE = 'optchat-report';
/** Passive Slack lifecycle notice recorded as non-triggering context, logged as `work` in memory. */
export const SLACK_EVENT_TYPE = 'optchat-slack-event';
export const REPORT_RECEIPT = 'report:';
/** A report's receipt in memory: it marks the entry as `work` and keeps a restart from delivering the report twice. */
export const reportReceipt = (text: string) => REPORT_RECEIPT + createHash('sha256').update(text).digest('hex');

export function textContent(content: unknown, images = true): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part: unknown) => {
    if (typeof part !== 'object' || part === null) return '';
    if ('type' in part && part.type === 'text' && 'text' in part && typeof part.text === 'string') return part.text;
    if (images && isImage(part)) return imageRef(part);
    return '';
  }).filter(Boolean).join('\n');
}
/** What the user typed, as Pi's input event (and so the inbox) saw it: no image references, and without the
 * `[Image …]` notes Pi appends after the text when it resizes, converts or omits an attached image. */
export function typedText(content: unknown) {
  const text = textContent(content, false);
  return { text, bare: text.replace(/\n\n\[Image[ :][^\n]*\](?:\n\[Image[ :][^\n]*\])*$/, '') };
}
/** Pi's convertToLlm sends every custom message to the model as a user message. A shown one is part of the chat, so it
 * becomes a user message here too; another extension's starts with "[customType] ", as the recipe marks background work, so
 * the compactor never takes it for the user's words. A hidden one (display false), such as context an extension injects
 * each turn, stays custom: the model still sees it, and memory and the replay leave it out. Reports reach the model and the
 * previous-exchange replay as user messages; memory logs them as `work`. */
export function asUser(message: AgentMessage): AgentMessage {
  if (message.role !== 'custom' || !message.display) return message;
  const { content, customType, timestamp } = message;
  if (customType === REPORT_TYPE || customType === SLACK_EVENT_TYPE) return { role: 'user', content, timestamp };
  const tag = `[${customType}] `;

  const tagged = (text: string) => text.startsWith(tag) ? text : tag + text;
  if (typeof content === 'string') return { role: 'user', content: tagged(content), timestamp };
  const [first, ...rest] = content;
  if (first?.type === 'text') return { role: 'user', content: [{ ...first, text: tagged(first.text) }, ...rest], timestamp };
  return { role: 'user', content: [{ type: 'text', text: tag.trimEnd() }, ...content], timestamp };
}
/** A long text is never cut: it is logged as several messages in a row (recipe §1), each as long as one zoom page. */
export function pieces(text: string) {
  const parts: string[] = [];
  for (let at = 0; at < text.length;) {
    let to = Math.min(text.length, at + PAGE);
    if (to < text.length && /[\ud800-\udbff]/.test(text[to - 1])) to--;
    parts.push(text.slice(at, to)); at = to;
  }
  return parts.length ? parts : [text];
}
/** Per-turn state goes after the view, never in the system prompt, so the prompt is cached regardless of working directory. */
export function stateless(prompt: string) {
  const section = /\n*<cwd>\n([^\n]*)\n<\/cwd>/.exec(prompt);
  return section ? { prompt: prompt.replace(section[0], ''), state: `Working directory: ${section[1]}` } : { prompt, state: undefined };
}
export function logMessage(memory: Memory, message: AgentMessage, receipt?: string, original?: AgentMessage, slack?: string) {
  const date = new Date(message.timestamp).toISOString();
  if (message.role === 'user') for (const text of pieces(textContent(message.content))) memory.append(receipt?.startsWith(REPORT_RECEIPT) ? 'work' : 'user', text, date, receipt, undefined, slack);
  else if (message.role === 'assistant') {
    for (const block of message.content) {
      if (block.type === 'text' && block.text.trim()) for (const text of pieces(block.text)) memory.append('talk', text, date);
      if (block.type === 'toolCall') memory.append('tool', `${block.name} ${JSON.stringify(block.arguments)}`, date, block.id);
    }
    if (message.stopReason === 'error' || message.stopReason === 'aborted')
      memory.append('echo', `Agent ${message.stopReason}: ${message.errorMessage ?? 'No further details'}`, date);
  } else if (message.role === 'toolResult') {

    const result = original?.role === 'toolResult' ? original : message;
    memory.append('echo', `${result.toolName}: ${textContent(result.content, result.toolName !== 'zoom')}`, date, result.toolCallId);
  }
}
/** Pi's built-in tools attach the full TruncationResult (including a duplicate up-to-50 KB `content` string) to
 * `details.truncation`, though renderers read only its metadata. Dropping `content` preserves all metadata while
 * avoiding a second retained copy in SessionManager and on disk. */
export function stripTruncationContent<T extends AgentMessage>(message: T): T {
  if (message.role !== 'toolResult' || !record(message.details) || !record(message.details.truncation)) return message;
  const truncation = message.details.truncation;
  if (typeof truncation.content !== 'string' || !truncation.content.length) return message;
  const { content: _content, ...rest } = truncation;
  return { ...message, details: { ...message.details, truncation: rest } };
}
export function boundedMessage(message: AgentMessage): AgentMessage {
  if (message.role !== 'toolResult') return message;
  const cleaned = stripTruncationContent(message);
  const text = cleaned.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  if (text.length <= CAP) return cleaned;
  return { ...cleaned, content: [{ type: 'text', text: cap(text) }, ...cleaned.content.filter(c => c.type === 'image')] };
}

function completedExchange(history: readonly AgentMessage[]) {
  const last = history.findLastIndex(m => m.role === 'user' || m.role === 'assistant');
  const answer = history[last];
  if (answer?.role !== 'assistant' || answer.stopReason !== 'stop'
    || answer.content.some(block => block.type === 'toolCall')) return [];
  const content = answer.content.flatMap(block => block.type === 'text' ? [{ type: 'text' as const, text: block.text }] : []);
  if (!content.some(block => block.text.trim())) return [];
  const requests: UserMessage[] = [];
  for (const message of history.slice(0, last)) {
    if (message.role === 'user') requests.push({ ...message, content: textContent(message.content) });
  }
  if (!requests.length) return [];
  return [...requests, { ...answer, content }];
}

/** Default limit in bytes of text (16 KB, ~4,000 tokens). Most exchanges are 1-7 KB; a larger one, usually a big paste, is
 * left out entirely and the model falls back to its summaries in the memory view, zooming for the full text if it needs it. */
export const PREVIOUS_EXCHANGE = DEFAULT_SETTINGS.previousExchangeKB * 1000;

/** The latest successful run on this branch, skipping failed and unfinished runs; none if it is over `limit` bytes. */
export function previousExchange(branch: readonly SessionEntry[], limit = PREVIOUS_EXCHANGE) {
  const exchange = latestExchange(branch);
  const bytes = exchange.reduce((sum, message) => sum + Buffer.byteLength(textContent(message.content)), 0);
  return bytes <= limit ? exchange : [];
}

function latestExchange(branch: readonly SessionEntry[]) {
  let end = -1;
  let legacyEnd = branch.length;
  const messages = (entries: readonly SessionEntry[]) => entries.flatMap(entry => entry.type === 'message' ? [asUser(entry.message)] : entry.type === 'custom_message' ? [asUser({ role: 'custom', customType: entry.customType, content: entry.content, display: entry.display, timestamp: Date.parse(entry.timestamp) })] : []);
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== 'custom' || entry.customType !== RUN_BOUNDARY || !record(entry.data)) continue;
    legacyEnd = i;
    if (entry.data.state === 'end') end = i;
    else if (entry.data.state === 'start') {
      if (end >= 0) {
        const exchange = completedExchange(messages(branch.slice(i + 1, end)));
        if (exchange.length) return exchange;
      }
      end = -1;
    }
  }


  const legacy = messages(branch.slice(0, legacyEnd));
  let boundary = 0;
  let latest: ReturnType<typeof completedExchange> = [];
  for (let i = 0; i < legacy.length; i++) {
    const message = legacy[i];
    if (message.role !== 'assistant' || message.stopReason === 'toolUse') continue;
    const exchange = completedExchange(legacy.slice(boundary, i + 1));
    if (exchange.length) latest = exchange;
    boundary = i + 1;
  }
  return latest;
}

/** Ends every subagent report, so the parent knows it can check the report against what the child did. */
export const fullChat = (id: string) => `Full chat: zoom("${id}")`;
export const withoutFullChat = (text: string) => text.replace(/\n\nFull chat: zoom\("[\w-]+"\)$/gm, '');
const TASK = '\n</chat>\n\nYour task:\n';

const STEP = 1_000;
/** A text-only subagent transcript for zoom(agent): tool-result text is complete, but image blocks are omitted. */
export function runTranscript(messages: readonly AgentMessage[]) {
  const task = messages.find(message => message.role === 'user');
  return messages.flatMap(message => {
    if (message.role === 'user') {

      const text = textContent(message.content, false), at = text.indexOf(TASK);
      return [`user|${message === task && isView(text) && at >= 0 ? text.slice(at + '\n</chat>\n\n'.length) : text}`];
    }
    if (message.role === 'toolResult') return [`echo|${message.toolName}: ${textContent(message.content, false)}`];
    if (message.role !== 'assistant') return [];
    return [...message.content.flatMap(block => block.type === 'text' && block.text.trim() ? [`talk|${block.text}`]
      : block.type === 'toolCall' ? [`tool|${cap(`${block.name} ${JSON.stringify(block.arguments)}`, STEP)}`] : []),
    ...message.stopReason === 'error' || message.stopReason === 'aborted' ? [`echo|Agent ${message.stopReason}: ${message.errorMessage ?? 'No further details'}`] : []];
  }).join('\n');
}

/** The status line: the waiting board (src/waiting-board.ts) as the model reads it, and a production deploy in flight; none while nothing is pending. */
export function atWork(board: BoardView | undefined, deploy?: { since: number; command: string }) {
  const note = board && boardNote(board);
  if (!note && !deploy) return undefined;
  const brief = (text: string) => {
    const words = flat(text).replaceAll('"', "'").split(/\s+/).filter(Boolean), start = words.slice(0, 6).join(' ');

    const preview = [...start].slice(0, 60).join('');
    return `"${preview}${words.length > 6 || preview.length < start.length ? '…' : ''}"`;
  };
  return STATUS_NOTE + [
    ...note ? [note] : [],
    ...deploy ? [`Production deploy in flight since ${clock(deploy.since)}: ${brief(deploy.command)}. It runs in this session, never through a worker: start no agents and no heavy local work until the swap is verified.`] : [],
  ].join('\n');
}


function labelWakeEvents(run: AgentMessage[]): AgentMessage[] {
  if (currentTask(run)?.role !== 'custom') return run;
  return run.map(message => {
    if (message.role !== 'custom') return message;
    const content = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content;
    return { ...message, content: [{ type: 'text' as const,
      text: `Extension event (${message.customType}), not a new user instruction or authorization:\n\n` }, ...content] };
  });
}

function assembleContext(canonical: AgentMessage[], run: AgentMessage[], view: string, prompt: string,
  previous: readonly AgentMessage[] = [], state?: string, status?: ReadonlyMap<AgentMessage, string>, focus?: string, carried: readonly AgentMessage[] = []) {

  const system = getCurrentSystemMessage(canonical);
  const head: SystemMessage = { role: 'system', content: prompt, toolsAdded: system?.toolsAdded, timestamp: 0 };


  if (!run.some(m => m.role === 'user' || m.role === 'custom'))
    throw new Error('OptChat has no current input message; refusing to send historical context.');
  const inputs = labelWakeEvents(run), notes = new Map(run.map((message, i) => [inputs[i], status?.get(message)]));
  const history = [...previous, ...inputs].filter(m => m.role !== 'system');
  const anchor = history.find(m => m.role === 'user' && previous.includes(m)) ?? currentTask(inputs), held = carried.length > 0;
  const withView = (message: AgentMessage): AgentMessage => {
    if (message !== anchor || message.role !== 'user' && message.role !== 'custom') return message;
    // external: OpenAI joins text blocks without a separator.
    const content = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content;
    const paragraph = <T extends (typeof content)[number]>(block: T): T => block.type === 'text' ? { ...block, text: `\n\n${block.text}` } : block;
    const [first, ...rest] = content;
    if (held) return state ? { ...message, content: [{ type: 'text' as const, text: state }, ...(first ? [paragraph(first)] : []), ...rest] } : message;
    return { ...message, content: [{ type: 'text' as const, text: view }, ...(focus ? [{ type: 'text' as const, text: `\n\n${focus}` }] : []),
      ...(state ? [{ type: 'text' as const, text: `\n\n${state}` }] : []),
      ...(first ? [paragraph(first)] : []), ...rest] };
  };
  let anchorIndex = -1;
  let anchorCount = 0;
  const messages: AgentMessage[] = [head, ...carried];
  for (const message of history) {
    if (!held && message === anchor && (message.role === 'user' || message.role === 'custom')) {
      anchorIndex = messages.length;
      anchorCount++;
    }
    messages.push(withView(message));
    const note = notes.get(message);
    if (note) messages.push({ role: 'user' as const, content: [{ type: 'text' as const, text: note }], timestamp: message.timestamp });
  }
  return { messages, anchorIndex: anchorCount === 1 ? anchorIndex : -1 };
}

/** Keep one completed exchange plus the current run; all other history comes from the view.
 * `state` follows the view; `status` holds the status line that goes after each input it was sent with.
 * `carried`: the last request as it was sent, which holds the view; `state` then goes before the new task. */
export function buildContext(canonical: AgentMessage[], run: AgentMessage[], view: string, prompt: string,
  previous: readonly AgentMessage[] = [], state?: string, status?: ReadonlyMap<AgentMessage, string>, focus?: string, carried: readonly AgentMessage[] = []): AgentMessage[] {
  return assembleContext(canonical, run, view, prompt, previous, state, status, focus, carried).messages;
}

const VIEW_OPEN = '<chat>\n';
const VIEW_CLOSE = '\n</chat>';

function viewParts(view: string) {
  if (!isView(view) || !view.endsWith(VIEW_CLOSE)) return;
  const body = view.slice(VIEW_OPEN.length, -VIEW_CLOSE.length), lines = body ? body.split('\n') : [];
  const parts: { part: Part; text: string; length: number }[] = [];
  let covered = 0;
  for (const line of lines) {
    const match = /^(\d+)\+(\d+)\|(.*)$/.exec(line);
    if (!match) return;
    const at = Number(match[1]), size = Number(match[2]), level = Math.log2(size);
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(size) || size < 1 || !Number.isInteger(level) || at % size) return;
    const part = { l: level, i: at / size };
    if (start(part) !== covered) return;
    covered = end(part);
    parts.push({ part, text: match[3], length: line.length });
  }
  return parts;
}

function replaceAnchorView(anchor: AgentMessage, view: string): AgentMessage {
  if ((anchor.role !== 'user' && anchor.role !== 'custom') || !Array.isArray(anchor.content)) return anchor;
  return { ...anchor, content: [{ type: 'text' as const, text: view }, ...anchor.content.slice(1)] };
}

/** Estimates the complete assembled request and coarsens only through already-built summary nodes. */
export function budgetContext(memory: Memory, canonical: AgentMessage[], run: AgentMessage[], view: string, prompt: string, inputBudget: number,
  previous: readonly AgentMessage[] = [], state?: string, status?: ReadonlyMap<AgentMessage, string>, focus?: string, carried: readonly AgentMessage[] = []): { messages: AgentMessage[]; tokens: number; fits: boolean } {

  if (focus) {
    const messages = buildContext(canonical, run, view, prompt, previous, state, status, focus, carried);
    const tokens = estimatedContextTokens(messages);
    if (tokens <= inputBudget) return { messages, tokens, fits: true };
  }
  const { messages, anchorIndex } = assembleContext(canonical, run, view, prompt, previous, state, status, undefined, carried);
  let otherTokens = 0;
  let anchorTokens = 0;
  for (let i = 0; i < messages.length; i++) {
    const estimated = estimateTokens(messages[i]);
    if (i === anchorIndex) anchorTokens = estimated;
    else otherTokens += estimated;
  }
  const initialTokens = otherTokens + anchorTokens;
  const best = { messages, tokens: initialTokens, fits: initialTokens <= inputBudget };
  if (best.fits || carried.length) return best;
  const lines = viewParts(view);
  if (!lines || lines.length < 2 || anchorIndex < 0) return best;

  const initialAnchor = messages[anchorIndex];
  const anchorTailChars = (initialAnchor.role === 'user' || initialAnchor.role === 'custom') && Array.isArray(initialAnchor.content)
    ? initialAnchor.content.slice(1).reduce((sum, block) => sum + (block.type === 'text' ? block.text.length : block.type === 'image' ? IMAGE_CHARS : 0), 0)
    : 0;
  const fastTokens = anchorTokens === Math.ceil((view.length + anchorTailChars) / PI_CHARS_PER_TOKEN);

  const initialCount = lines.length;
  const parts = lines.map(line => line.part);
  const total = end(parts[initialCount - 1]);
  const lineLen = new Int32Array(initialCount * 2 - 1);
  for (let k = 0; k < initialCount; k++) lineLen[k] = lines[k].length;

  const parentTexts = new Map<number, string | undefined>();
  const partKey = (l: number, i: number) => l * 2 ** 40 + i;
  const hasParent = (l: number, i: number) => {
    const k = partKey(l, i);
    if (parentTexts.has(k)) return parentTexts.get(k) !== undefined;
    const summary = memory.node({ l, i });
    const text = summary ? flat(summary.text) : undefined;
    parentTexts.set(k, text);
    return text !== undefined;
  };
  const renderView = (forEach: (visit: (id: number, l: number, i: number) => void) => void) => {
    const rendered: string[] = [];
    forEach((id, l, i) => {
      const span = 2 ** l;
      const text = id < initialCount ? lines[id].text : parentTexts.get(partKey(l, i))!;
      rendered.push(`${i * span}+${span}|${text}`);
    });
    return `${VIEW_OPEN}${rendered.join('\n')}${VIEW_CLOSE}`;
  };

  let viewChars = view.length;
  let bestTokens = initialTokens;
  let bestStep = 0;
  let fits = false;

  const result = coarsenParts(parts, total, {
    hasParent,
    shouldContinue: () => !fits,
    onMerge(step, left, right, parent, _aL, _aI, _bI, pL, pI, forEach) {
      const span = 2 ** pL;
      const parentText = parentTexts.get(partKey(pL, pI))!;
      const parentLineLen = digits(pI * span) + digits(span) + 2 + parentText.length;
      lineLen[parent] = parentLineLen;
      viewChars += parentLineLen - lineLen[left] - lineLen[right] - 1;

      const candidateTokens = fastTokens
        ? otherTokens + Math.ceil((viewChars + anchorTailChars) / PI_CHARS_PER_TOKEN)
        : otherTokens + estimateTokens(replaceAnchorView(initialAnchor, renderView(forEach)));

      if (candidateTokens <= inputBudget) {
        fits = true;
        bestTokens = candidateTokens;
        bestStep = step;
      } else if (candidateTokens < bestTokens) {
        bestTokens = candidateTokens;
        bestStep = step;
      }
    },
    rollbackTo: () => bestStep,
  });

  if (!fits && bestStep === 0) return best;

  const finalView = renderView(result.forEach);
  const finalAnchor = replaceAnchorView(initialAnchor, finalView);
  const finalMessages = messages.slice();
  finalMessages[anchorIndex] = finalAnchor;
  const finalTokens = otherTokens + estimateTokens(finalAnchor);
  return { messages: finalMessages, tokens: finalTokens, fits: finalTokens <= inputBudget };
}

/** Scales the Sawtooth memory view budget proportionally below VIEW so tight `contextBudgetK` caps avoid mid-turn coarsening. */
export function memoryViewBudget(contextBudgetK: number, viewBytes = VIEW) {
  return contextBudgetK > 0 ? Math.min(viewBytes, Math.max(32_000, Math.floor(contextBudgetK * 1000 * 0.96))) : viewBytes;
}

/** Extracts the `<chat>` view text from an assembled context so the turn latches coarsening monotonically. */
export function viewFromContext(messages: readonly AgentMessage[]) {
  for (const message of messages) {
    if ((message.role !== 'user' && message.role !== 'custom') || !Array.isArray(message.content)) continue;
    const block = message.content.find(part => part.type === 'text' && isView(part.text));
    if (block?.type === 'text') return block.text;
  }
}

// external: Pi estimates image compaction cost at 4,800 characters.
const IMAGE_CHARS = 4_800;
/** Characters a message adds to a request: its text, thinking, tool-call arguments and images, as Pi estimates them. Framing is left out. */
export function messageChars(message: AgentMessage) {
  if (!('content' in message)) return 0;
  const { content } = message;
  if (typeof content === 'string') return content.length;
  return content.reduce((sum, block) => sum + (block.type === 'text' ? block.text.length : block.type === 'thinking' ? block.thinking.length
    : block.type === 'toolCall' ? JSON.stringify(block.arguments).length : block.type === 'image' ? IMAGE_CHARS : 0), 0);
}
/** The share of the model's window the current turn's verbatim messages may fill before they move into memory (#146): the
 * profile's Turn refresh threshold, unless `OPTCHAT_REFRESH_AT` gives one (0 turns it off). */
export function refreshFraction(setting: number, env = process.env.OPTCHAT_REFRESH_AT) {
  return envNumber(env) ?? setting;
}
const envNumber = (env: string | undefined) => {
  const value = env?.trim() ? Number(env) : NaN;
  return Number.isFinite(value) ? value : undefined;
};
/** The most tokens the current turn may hold before it refreshes, whatever the window: the profile's Turn refresh cap in
 * thousands, unless `OPTCHAT_REFRESH_TOKENS` gives one in tokens. 0 leaves only the window share. */
export function refreshTokens(settingK: number, env = process.env.OPTCHAT_REFRESH_TOKENS) {
  return envNumber(env) ?? settingK * 1000;
}
/** That share in characters, at the model's `chars` a token (`charsPerToken`), lowered to the token cap when one is set; none when off or the window is unknown. */
export function refreshBudget(contextWindow: number | undefined, fraction: number, capTokens = 0, chars = PI_CHARS_PER_TOKEN) {
  if (!contextWindow || !(fraction > 0)) return undefined;
  const tokens = contextWindow * fraction;
  return Math.floor((capTokens > 0 ? Math.min(tokens, capTokens) : tokens) * chars);
}
/** The end-of-request entry holding this turn's messages lives 5 minutes (cachePayload); a call after a longer pause
 * writes them all again whatever it does. */
export const TURN_ENTRY_MS = 300_000;
/** After such a pause the turn moves into memory from this size on (32K tokens of a Claude model): its summaries go after the view's cached
 * blocks, so the call writes them and the last step instead of the whole turn, and every later call of the run reads less. */
export const COLD_REFRESH_CHARS = 64_000;
/** The refresh budget for a call `idleMs` after the run's previous one: lowered to COLD_REFRESH_CHARS once the turn's entry
 * has expired. Off stays off. */
export function coldBudget(budget: number | undefined, idleMs: number | undefined) {
  return budget !== undefined && idleMs !== undefined && idleMs >= TURN_ENTRY_MS ? Math.min(budget, COLD_REFRESH_CHARS) : budget;
}
const chars = (messages: readonly AgentMessage[]) => messages.reduce((sum, m) => sum + messageChars(m), 0);



const charsAfterView = (turns: readonly AgentMessage[]) => chars(turns.slice(1));
/** The turns so far as the last request sent them, with what followed it, when the next turn can go on from there: the last reply ended the
 * turn normally and all of it fits in `limitK` thousand tokens. */
export function carriedTurns(sent: readonly AgentMessage[], after: readonly AgentMessage[], limitK: number, chars = PI_CHARS_PER_TOKEN): AgentMessage[] {
  const turns = [...sent, ...after], last = turns.at(-1);
  return sent.length && last?.role === 'assistant' && last.stopReason === 'stop' && charsAfterView(turns) <= limitK * 1000 * chars ? turns : [];
}
const currentTask = (run: readonly AgentMessage[]) => {
  const replied = run.findIndex(m => m.role === 'assistant');
  return run.slice(0, replied < 0 ? run.length : replied).find(m => m.role === 'user') ?? run.find(m => m.role === 'custom')
    ?? run.find(m => m.role === 'user');
};
/** Where a refresh would cut the run: the last model reply, so its tool calls and their results stay whole. 0 when there is none after the task. */
export function lastStep(run: readonly AgentMessage[]) {
  const current = currentTask(run), task = current ? run.indexOf(current) : -1, step = run.findLastIndex(m => m.role === 'assistant');
  return step > task && task >= 0 ? step : 0;
}
/** The run's new `keep` and the size it moves into the view, when what is sent since the last refresh passes the budget.
 * What stays verbatim (the task and the last step) must fit in half the budget: a bigger last step, such as many parallel
 * reads, would otherwise pass the budget again on the next call and refresh every call. It waits for a smaller step instead.
 * The turns `carried` before the run count too, and move with it. */
export function refreshPoint(run: readonly AgentMessage[], keep: number, budget: number | undefined, carried: readonly AgentMessage[] = []) {
  const cut = lastStep(run), task = currentTask(run);
  if (!budget || cut <= keep) return undefined;
  const size = charsAfterView(carried) + chars(run.slice(keep));
  if (size <= budget || (task ? messageChars(task) : 0) + chars(run.slice(cut)) > budget / 2) return undefined;
  return { cut, size };
}
/** The task, all live user/custom instructions, and the newest whole exchange stay exact across refresh. */
export function refreshedRun(run: readonly AgentMessage[], keep: number, note: string): AgentMessage[] {
  const task = currentTask(run);
  if (!keep || !task) return [...run];
  const retained = [...run.slice(0, keep).filter(message => message === task || message.role === 'user' || message.role === 'custom'),
    ...run.slice(keep).filter(message => message !== task)];
  const content = typeof task.content === 'string' ? [{ type: 'text' as const, text: task.content }] : task.content;
  const refreshedTask = { ...task, content: [...content, { type: 'text' as const, text: `\n\n${note}` }] };
  const taskAt = retained.indexOf(task);
  if (taskAt < 0) retained.unshift(refreshedTask);
  else retained[taskAt] = refreshedTask;
  return retained;
}
