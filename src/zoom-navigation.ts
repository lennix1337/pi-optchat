import { performance } from 'node:perf_hooks';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { alignedBlocks, flat, noLine, type Memory } from './memory.ts';

/** One successful read of memory, as the arguments that reopen what the caller saw. */
export interface MemoryRead { id: number; n: number; offset?: number; limit?: number }

/** The bounds of one zoom `findText` call, so its work and its output stay small whatever the range. */
export const FIND = {
  maxText: 200,
  scanChars: 1_000_000,
  scanMessages: 4_096,
  excerpts: 8,
  context: 120,
  nextLimit: 2_000,
} as const;

const HIGH = /[\ud800-\udbff]/, LOW = /[\udc00-\udfff]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const quote = (text: string) => JSON.stringify(text);

interface Folded { text: string; start(index: number): number; end(index: number): number }



function fold(text: string): Folded {
  const lower = (text.includes('\u03a3') ? text.replaceAll('\u03a3', '\u03c3') : text).toLowerCase();
  if (lower.length === text.length) return { text: lower, start: index => index, end: index => index };
  let folded = '';
  const origin: number[] = [];
  for (let at = 0; at < text.length;) {
    const point = String.fromCodePoint(text.codePointAt(at)!), low = point.toLowerCase();
    for (let unit = 0; unit < low.length; unit++) origin.push(at);
    folded += low; at += point.length;
  }
  return {
    text: folded,
    start: index => origin[index] ?? text.length,

    end: index => { while (index < origin.length && origin[index] === origin[index - 1]) index++; return origin[index] ?? text.length; },
  };
}


const blocks = (from: number, to: number) => alignedBlocks(from, to).reverse();


const COPY_KINDS = new Set<string>(['tool', 'echo']);
const isCopyText = (kind: string, text: string) => COPY_KINDS.has(kind) && /^(zoom|search)[ :]/.test(text);
const SCAN_WINDOW_MESSAGES = 512;
const SCAN_WINDOW_BYTES = 1_500_000;

/** The arguments of one findText lookup, as zoom received them. */
export interface FindArgs { id: number; n: number; findText: string; offset?: number; limit?: number }
interface Hit { id: number; start: number; from: number; to: number; textLength: number; excerpt: string }
interface Scan { hits: Hit[]; searched: number; examined: number; skipped: number; more: boolean; resume?: { id: number; offset: number }; older: number }


function checkRange(memory: Memory, id: number, n: number) {
  if (!Number.isSafeInteger(id) || id < 0 || !Number.isSafeInteger(n) || n < 1 || !Number.isInteger(Math.log2(n)) || id % n || id + n > memory.root.length)
    throw noLine(id, n, memory.root.length);
}

function checkFindArgs(memory: Memory, { id, n, findText, offset }: FindArgs) {
  if (typeof findText !== 'string' || !findText.length || findText.length > FIND.maxText || LONE_SURROGATE.test(findText))
    throw new Error(`findText must be 1 to ${FIND.maxText} characters of well-formed text.`);
  checkRange(memory, id, n);
  if (n === 1 && memory.isHidden(id)) throw new Error('This message is hidden.');
  if (offset !== undefined && n !== 1) throw new Error('With findText, offset (where the search starts) needs n = 1.');
}

function checkOffset(id: number, offset: number, text: string) {
  const { length } = text;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= Math.max(1, length))
    throw new Error(`Message ${id} has ${length} characters; offset must be 0 to ${Math.max(0, length - 1)}.`);
}


function spans(text: string, begin: number, end: number, needle: string, max: number) {
  const folded = fold(text.slice(begin, end)), found: [number, number][] = [];
  for (let at = folded.text.indexOf(needle); at >= 0 && found.length < max; at = folded.text.indexOf(needle, at + needle.length))
    found.push([begin + folded.start(at), begin + folded.end(at + needle.length)]);
  return found;
}


function hitAt(text: string, id: number, start: number, stop: number): Hit {
  const rawFrom = Math.max(0, start - FIND.context), rawTo = Math.min(text.length, stop + FIND.context);
  const from = rawFrom > 0 && LOW.test(text[rawFrom]) ? rawFrom - 1 : rawFrom;
  const to = rawTo < text.length && HIGH.test(text[rawTo - 1]) ? rawTo + 1 : rawTo;
  return { id, start, from, to, textLength: text.length, excerpt: flat(text.slice(from, to)) };
}


function resumeAfterCut(text: string, begin: number, end: number, shownEnd: number, needleLength: number) {
  const resume = Math.max(shownEnd, end - needleLength + 1);
  return Math.max(begin, resume > begin && LOW.test(text[resume]) ? resume - 1 : resume);
}


function scanMessage(scan: Scan, text: string, i: number, needle: string, begin: number) {
  const room = FIND.scanChars - scan.searched;

  if (scan.examined === FIND.scanMessages || text.length - begin > room && scan.searched > 0) { scan.older = i + 1; return false; }
  const end = Math.min(text.length, begin + room), found = spans(text, begin, end, needle, FIND.excerpts - scan.hits.length + 1);
  scan.searched += end - begin; scan.examined++;
  for (const [start, stop] of found) {
    if (scan.hits.length === FIND.excerpts) { scan.more = true; scan.resume = { id: i, offset: start }; scan.older = i; return false; }
    scan.hits.push(hitAt(text, i, start, stop));
  }
  if (end === text.length) return true;
  scan.resume = { id: i, offset: resumeAfterCut(text, begin, end, found.at(-1)?.[1] ?? begin, needle.length) }; scan.older = i;
  return false;
}

function nextWindow(memory: Memory, hi: number, lo: number) {
  const cold: number[] = [];
  let bytes = 0, count = 0, i = hi;
  for (; i >= lo && count < SCAN_WINDOW_MESSAGES; i--) {
    count++;
    if (memory.isHidden(i)) continue;
    if (memory.isCold(i)) {
      const size = memory.root[i].size;
      if (cold.length > 0 && bytes + size > SCAN_WINDOW_BYTES) break;
      cold.push(i);
      bytes += size;
    }
  }
  return { winLo: i + 1, cold };
}

function scanRange(memory: Memory, { id, n, findText, offset }: FindArgs, initialText?: string): Scan {
  const scan: Scan = { hits: [], searched: 0, examined: 0, skipped: 0, more: false, older: id }, needle = fold(findText).text;
  if (n === 1) {
    const text = initialText ?? memory.root[id].text;
    scanMessage(scan, text, id, needle, offset ?? 0);
    return scan;
  }
  const stopAt = Math.max(id, id + n - FIND.scanMessages);
  if (!memory.store.scanTexts) {
    for (let i = id + n - 1; i >= id; i--) {
      if (scan.examined + scan.skipped === FIND.scanMessages) { scan.older = i + 1; break; }
      if (memory.isHidden(i)) { scan.skipped++; continue; }
      const entry = memory.root[i], text = entry.text;
      if (isCopyText(entry.kind, text)) scan.skipped++;
      else if (!scanMessage(scan, text, i, needle, 0)) break;
    }
    return scan;
  }
  for (let hi = id + n - 1; hi >= stopAt;) {
    const { winLo, cold } = nextWindow(memory, hi, stopAt);
    const texts = new Map<number, string>();
    if (cold.length) memory.store.scanTexts(cold, (index, text) => { texts.set(index, text); });
    for (let i = hi; i >= winLo; i--) {
      if (scan.examined + scan.skipped === FIND.scanMessages) { scan.older = i + 1; return scan; }
      if (memory.isHidden(i)) { scan.skipped++; continue; }
      const entry = memory.root[i], text = texts.get(i) ?? entry.text;
      if (isCopyText(entry.kind, text)) scan.skipped++;
      else if (!scanMessage(scan, text, i, needle, 0)) return scan;
    }
    hi = winLo - 1;
  }
  if (stopAt > id && scan.examined + scan.skipped === FIND.scanMessages) scan.older = stopAt;
  return scan;
}

async function scanRangeAsync(memory: Memory, { id, n, findText, offset }: FindArgs, initialText?: string): Promise<Scan> {
  const scan: Scan = { hits: [], searched: 0, examined: 0, skipped: 0, more: false, older: id }, needle = fold(findText).text;
  if (n === 1) {
    let text = initialText;
    if (text === undefined) {
      if (memory.isCold(id) && memory.store.scanTextsAsync) {
        await memory.store.scanTextsAsync([id], (_index, value) => { text = value; });
        if (memory.closed) throw new Error('Memory is closed.');
      }
      text ??= memory.root[id].text;
    }
    scanMessage(scan, text, id, needle, offset ?? 0);
    return scan;
  }
  const stopAt = Math.max(id, id + n - FIND.scanMessages);
  let started = performance.now(), steps = 0;
  if (!memory.store.scanTextsAsync) {
    for (let i = id + n - 1; i >= id; i--) {
      if (memory.closed) throw new Error('Memory is closed.');
      if (scan.examined + scan.skipped === FIND.scanMessages) { scan.older = i + 1; break; }
      if (memory.isHidden(i)) { scan.skipped++; continue; }
      const entry = memory.root[i], text = entry.text;
      if (isCopyText(entry.kind, text)) scan.skipped++;
      else if (!scanMessage(scan, text, i, needle, 0)) break;
      if ((++steps & 63) === 0 && performance.now() - started >= 12) {
        await yieldLoop();
        if (memory.closed) throw new Error('Memory is closed.');
        started = performance.now();
      }
    }
    return scan;
  }
  for (let hi = id + n - 1; hi >= stopAt;) {
    if (memory.closed) throw new Error('Memory is closed.');
    const { winLo, cold } = nextWindow(memory, hi, stopAt);
    const texts = new Map<number, string>();
    if (cold.length) {
      await memory.store.scanTextsAsync(cold, (index, text) => {
        if (memory.closed) return false;
        texts.set(index, text);
      });
      if (memory.closed) throw new Error('Memory is closed.');
    }
    for (let i = hi; i >= winLo; i--) {
      if (scan.examined + scan.skipped === FIND.scanMessages) { scan.older = i + 1; return scan; }
      if (memory.isHidden(i)) { scan.skipped++; continue; }
      const entry = memory.root[i], text = texts.get(i) ?? entry.text;
      if (isCopyText(entry.kind, text)) scan.skipped++;
      else if (!scanMessage(scan, text, i, needle, 0)) return scan;
      if ((++steps & 63) === 0 && performance.now() - started >= 12) {
        await yieldLoop();
        if (memory.closed) throw new Error('Memory is closed.');
        started = performance.now();
      }
    }
    hi = winLo - 1;
  }
  if (stopAt > id && scan.examined + scan.skipped === FIND.scanMessages) scan.older = stopAt;
  return scan;
}

function renderHit(memory: Memory, hit: Hit) {
  const { kind, date } = memory.root[hit.id];
  const next = hit.textLength <= FIND.nextLimit ? `zoom(id: ${hit.id}, n: 1)` : `zoom(id: ${hit.id}, n: 1, offset: ${hit.from}, limit: ${FIND.nextLimit})`;
  return `${hit.id} · ${date} · ${kind} · character ${hit.start} of ${hit.textLength} · ${next}\n  ${hit.from ? '…' : ''}${hit.excerpt}${hit.to < hit.textLength ? '…' : ''}`;
}


function renderNotSearched({ resume, older, more }: Scan, { id, findText }: FindArgs) {
  const calls = [...resume ? [`zoom(id: ${resume.id}, n: 1, findText: ${quote(findText)}, offset: ${resume.offset})`] : [],
    ...blocks(id, older).map(block => `zoom(id: ${block.id}, n: ${block.n}, findText: ${quote(findText)})`)];
  return calls.length ? `\nNot searched${more ? ' yet' : ''}; narrow with:\n${calls.join('\n')}` : '';
}

function render(memory: Memory, scan: Scan, args: FindArgs) {
  const { id, n, findText, offset } = args, { hits, more } = scan, count = (value: number) => value.toLocaleString('en-US');
  const coverage = `${count(scan.searched)} characters of ${count(scan.examined)} messages searched${scan.skipped ? `, ${scan.skipped} logged zoom/search copies skipped` : ''}`;
  const where = n === 1 ? `message ${id}${offset ? ` from character ${offset}` : ''}` : `${id}+${n} (messages ${id}-${id + n - 1})`;
  const head = hits.length
    ? `${hits.length}${more ? '+' : ''} ${hits.length === 1 && !more ? 'match' : 'matches'} of "${findText}" in ${where}, newest message first (${coverage}).${more ? ` Only the first ${FIND.excerpts} are shown.` : ''}`
    : `No match of "${findText}" (any case, literal) in the part of ${where} that was searched (${coverage}).`;

  const ignored = args.limit === undefined ? '' : '\n[limit was ignored: findText already returns bounded excerpts.]';
  return [head, ...hits.map(hit => renderHit(memory, hit))].join('\n') + renderNotSearched(scan, args) + ignored;
}

/**
 * Literal, case-insensitive lookup of `findText` in the original messages id..id+n-1 only, newest first, with at most
 * FIND.excerpts source-located excerpts, each with the exact zoom that reads around it. Work is bounded by FIND.scanChars
 * and FIND.scanMessages; whatever was not searched is named with the exact calls that search it, never counted as no match.
 * With n = 1, `offset` starts the search inside that message. `reads` are the excerpts, for callers that track what was read.
 */
export function findInRange(memory: Memory, args: FindArgs): { text: string; reads: MemoryRead[] } {
  checkFindArgs(memory, args);
  let initialText: string | undefined;
  if (args.offset !== undefined) {
    initialText = memory.root[args.id].text;
    checkOffset(args.id, args.offset, initialText);
  }
  const scan = scanRange(memory, args, initialText);
  return { text: render(memory, scan, args), reads: scan.hits.map(hit => ({ id: hit.id, n: 1, offset: hit.from, limit: hit.to - hit.from })) };
}

/** Asynchronous chunked variant of `findInRange` that yields between slices while scanning cold history. */
export async function findInRangeAsync(memory: Memory, args: FindArgs): Promise<{ text: string; reads: MemoryRead[] }> {
  if (memory.closed) throw new Error('Memory is closed.');
  checkFindArgs(memory, args);
  let initialText: string | undefined;
  if (args.offset !== undefined) {
    if (memory.isCold(args.id) && memory.store.scanTextsAsync) {
      await memory.store.scanTextsAsync([args.id], (_index, value) => { initialText = value; });
      if (memory.closed) throw new Error('Memory is closed.');
    }
    initialText ??= memory.root[args.id].text;
    checkOffset(args.id, args.offset, initialText);
  }
  const scan = await scanRangeAsync(memory, args, initialText);
  return { text: render(memory, scan, args), reads: scan.hits.map(hit => ({ id: hit.id, n: 1, offset: hit.from, limit: hit.to - hit.from })) };
}
