import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { FileStore, localDay, type ColdSummaryRecord, type Saved, type Store, type TerminalRecord } from './store.ts';
import { runSliced, runSync, sortSteps } from './sliced.ts';
import { scrubSecrets } from './secret-scrub.ts';
import { operatorWords } from './operator-words.ts';
import { quotaError } from './quota-hold.ts';

export const NODE = 512;
export const VIEW = 128_000;
/** While the prompt cache is warm the chat view puts off its batch merge until it reaches this many times its budget, since
 * the batch rewrites the view from near its top and the next request misses the cache. */
export const DEFER = 1.5;
/** A turn starting this long after the last request finds the provider's 5-minute cache expired, so merging then costs nothing. */
export const COLD_MS = 270_000;
/** With the view's older mark on the 1-hour entry (cache.ts), the batch waits as long as that entry lives: merging sooner rewrites
 * the view under it and throws away the 1-hour write. Same 30-second margin as COLD_MS. */
export const COLD_LONG_MS = 3_570_000;
export const CAP = 30_000;
/** The most characters one zoom into a message returns, so a page stays under the tool output CAP instead of losing its middle. */
export const PAGE = 25_000;
export const KINDS = ['user', 'talk', 'tool', 'echo', 'note', 'work'] as const;
export type Kind = typeof KINDS[number];
export interface Origin { source: 'claude' | 'claude-memory' | 'codex' | 'pi' | 'chatgpt'; conversation: string; message: string; title: string; project?: string }
export interface Entry { i: number; kind: Kind; text: string; size: number; date: string; receipt?: string; origin?: Origin; slack?: string }
export interface HiddenRange { from: number; to: number }
type HiddenBatch = HiddenRange | HiddenRange[];
/** Numeric undo keeps its original single-range shape; one array represents one match batch. */
export interface HiddenState { batches: HiddenBatch[]; slackSeq: number; at?: number }
const isOperatorEntry = (e: Entry) => e.kind === 'user' && !e.origin && (!!e.slack || !!e.receipt || operatorWords(e.text) !== undefined);
function isToolEntry(e?: Entry) {
  switch (e?.kind) {
    case 'tool': case 'echo': return true;
    default: return false;
  }
}
export interface Part { l: number; i: number }
/** `revised`: a later record that replaces a built line's text; the first record of a part builds it.
 * `refused`: a merge the model refused; its text is the start of both halves, shown in the view and never sent to a compactor. */
export interface Summary extends Part { text: string; size: number; revised?: true; refused?: true }
/** `part` is the node to build: a message's leaf, or the merge of its two halves. A tool result can carry the call it answers;
 * a call can carry its output once available, so its summary preserves what it found. */
export interface Compression { context: string; source: string; part: Part; historical?: boolean; result?: string; call?: { i: number; text: string }; revise?: string; days?: [first: string, last: string][] }
/** `route`: the account and model that would answer now. Quota spent on one says nothing about another. */
export type Compressor = ((input: Compression, signal: AbortSignal) => Promise<string>) & { route?: () => string };
const key = ({ l, i }: Part) => l * 2 ** 40 + i;
const POLICY_REFUSAL = 'OPTCHAT_POLICY_REFUSAL' as const;
const UNBUILT = '(not summarized yet: zoom it)';
const WITHHELD = '(the model refused this text: zoom it)';
const HEAD = 400;
export const start = ({ l, i }: Part) => i * 2 ** l;
export const end = (part: Part) => start(part) + 2 ** part.l;
const parentOf = ({ l, i }: Part): Part => ({ l: l + 1, i: Math.floor(i / 2) });
export const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

const RESULT = 12_000;
const QUOTA_BACKOFF_MIN_MS = 60_000;
const QUOTA_BACKOFF_MAX_MS = 15 * 60_000;

/** The newest messages keep their text in RAM, bounded by both count and UTF-8 bytes; older summarized ones are read back from the store when asked for. */
export const HOT_TEXTS = 2048;
export const HOT_TEXT_BYTES = 2 * 1024 * 1024;
const NATIVE_SEARCH_MIN = 10_000;
const LOOKUPS_PER_TURN = 16_384;
const SEARCH_CACHE_QUERIES = 8;
const SEARCH_CACHE_HITS = 20_000;
const SEARCH_CACHE_QUERY_CHARS = 256;

interface HitIndex { scanned: number; hits: number[] }
const KIND_HEAD = new RegExp(`^\\s*(?:${KINDS.join('|')})\\s*:\\s*`, 'i');
/** A cheap model can head a summary with the kind of a <chat> line it copied, so the code sets the message's own. */
export const labeled = (kind: Kind, text: string) => `${kind}: ${text.replace(KIND_HEAD, '')}`;
export const flat = (s: string) => s.replace(/[\r\n]+/g, ' ');
/** A logged zoom or search call or result: it only copies memory, so lookups skip it. */
export const isMemoryCopy = (kind: Kind, text: string) => (kind === 'tool' || kind === 'echo') && /^(zoom|search)[ :]/.test(text);
function lineMayHold(needle: string) {
  const asStored = new RegExp(JSON.stringify(needle).slice(1, -1).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'i');
  return (line: string) => asStored.test(line) || line.includes('\\u');
}
function unbuiltHead(text: string, limit = HEAD, note = UNBUILT) {
  const line = flat(text);
  if (bytes(line) <= limit) return line;
  let head = '', size = 0;
  for (const char of line) {
    const n = bytes(char);
    if (size + n > limit) break;
    head += char; size += n;
  }
  return `${head} …${note}`;
}
const refusedMerge = (halves: string) => halves.split('\n').map(half => unbuiltHead(half, NODE / 2 - 20, '(cut: zoom it)')).join(' ');
const messageScope = (count: number) => count === 0 ? 'Memory has no messages yet.' : `Messages run 0-${count - 1}`;
/** The aligned blocks id+n (n a power of two) that tile messages from..to-1, oldest first. */
export function alignedBlocks(from: number, to: number) {
  const tiles: { id: number; n: number }[] = [];
  for (let at = from; at < to;) {
    let n = 1;
    while (at % (n * 2) === 0 && at + n * 2 <= to) n *= 2;
    tiles.push({ id: at, n }); at += n;
  }
  return tiles;
}
/** The error for a zoom range that does not exist, naming the messages that do. */
export const noLine = (id: number, n: number, count: number) => new Error(`No line ${id}+${n}. ${messageScope(count)}${count ? '; id and n are whole numbers, n at least 1.' : ''}`);
const lineBytes = (s: string) => bytes(flat(s));
const notice = (omitted: number) => `\n[${omitted} characters omitted; head and tail retained. Zoom can recover the full output only when the original is durable.]\n`;
const VIEW_OPEN = '<chat>\n';
const VIEW_FRAME_BYTES = bytes(`${VIEW_OPEN}</chat>`);
export const isView = (text: string) => text.startsWith(VIEW_OPEN);
export function cap(text: string, limit = CAP) {
  if (text.length <= limit) return text;
  const half = Math.floor((limit - notice(text.length).length) / 2);
  const head = text.slice(0, /[\ud800-\udbff]/.test(text[half - 1]) ? half - 1 : half);
  const tail = text.slice(/[\udc00-\udfff]/.test(text[text.length - half]) ? text.length - half + 1 : text.length - half);
  return head + notice(text.length - head.length - tail.length) + tail;
}

const SIZE_WEIGHT = 0.6;
/** The index of the view's most due pair of sibling lines whose parent is built, or -1 (recipe §3.2). A pair is as due as
 * long ago it ended, in its own line size weighed by `SIZE_WEIGHT`; equal pairs go oldest first. The recipe's weight is 1; below it,
 * large old lines merge sooner and the same bytes hold more recent detail. Replayed over five days of one profile, 0.6 showed 36% of the
 * names, paths and PRs its turns took from memory against 33%, and no less of the ones last seen over 50,000 messages before. */
export function mostDue(view: readonly Part[], total: number, built: (part: Part) => boolean, weight = SIZE_WEIGHT) {
  let best = -1, due = -Infinity;
  for (let j = 0; j + 1 < view.length; j++) {
    const a = view[j], b = view[j + 1];
    if (a.l !== b.l || a.i % 2 || b.i !== a.i + 1) continue;
    const age = (total - (end(b) - 1)) / 2 ** (a.l * weight);
    if (age > due && built({ l: a.l + 1, i: a.i / 2 })) { best = j; due = age; }
  }
  return best;
}



export function digits(n: number) {
  let count = 1;
  for (let v = n; v >= 10; v = Math.floor(v / 10)) count++;
  return count;
}

export interface CoarsenOptions {
  /** Whether a parent node `(l, i)` exists and is eligible for merging. */
  hasParent: (l: number, i: number) => boolean;
  /** Return `false` before popping the next pair to stop coarsening. */
  shouldContinue: () => boolean;
  /** Invoked after each merge `step` (1-based) replacing `(left, right)` with `parent` at `(pL, pI)`. */
  onMerge: (
    step: number,
    left: number,
    right: number,
    parent: number,
    aL: number,
    aI: number,
    bI: number,
    pL: number,
    pI: number,
    forEach: (visit: (id: number, l: number, i: number) => void) => void,
  ) => void;
  /** Optional target step (`0..merged`) to roll back the linked list to after the loop exits. */
  rollbackTo?: () => number;
}

export interface CoarsenResult {
  readonly merged: number;
  forEach: (visit: (id: number, l: number, i: number) => void) => void;
}

/** Shared O(P log P) typed-array doubly-linked list and max-heap coarsening engine matching `mostDue` priority and oldest-first tie-breaking. */
export function coarsenParts(initial: readonly Part[], total: number, options: CoarsenOptions): CoarsenResult {
  const lines = initial.length;
  if (lines < 2) {
    return {
      merged: 0,
      forEach(visit) {
        for (let k = 0; k < lines; k++) visit(k, initial[k].l, initial[k].i);
      },
    };
  }

  const maxNodes = lines * 2 - 1;
  const nodeL = new Int32Array(maxNodes);
  const nodeI = new Float64Array(maxNodes);
  const nodePrev = new Int32Array(maxNodes);
  const nodeNext = new Int32Array(maxNodes);
  const nodeAlive = new Uint8Array(maxNodes);
  for (let k = 0; k < lines; k++) {
    const p = initial[k];
    nodeL[k] = p.l;
    nodeI[k] = p.i;
    nodePrev[k] = k - 1;
    nodeNext[k] = k + 1 < lines ? k + 1 : -1;
    nodeAlive[k] = 1;
  }

  const heapCap = lines >> 1;
  const heapLeft = new Int32Array(heapCap);
  const heapRight = new Int32Array(heapCap);
  const heapAge = new Float64Array(heapCap);
  const heapStart = new Float64Array(heapCap);
  let heapSize = 0;

  const better = (ageA: number, startA: number, ageB: number, startB: number) =>
    ageA > ageB || (ageA === ageB && startA < startB);

  const pushPair = (left: number, right: number) => {
    const l = nodeL[left];
    if (l !== nodeL[right]) return;
    const aI = nodeI[left], bI = nodeI[right];
    if (aI % 2 || bI !== aI + 1) return;
    if (!options.hasParent(l + 1, aI / 2)) return;
    const span = 2 ** l;
    const pos = aI * span;
    const age = (total - (bI * span + span - 1)) / 2 ** (l * SIZE_WEIGHT);
    let idx = heapSize++;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      const pAge = heapAge[parent], pStart = heapStart[parent];
      if (!better(age, pos, pAge, pStart)) break;
      heapLeft[idx] = heapLeft[parent];
      heapRight[idx] = heapRight[parent];
      heapAge[idx] = pAge;
      heapStart[idx] = pStart;
      idx = parent;
    }
    heapLeft[idx] = left;
    heapRight[idx] = right;
    heapAge[idx] = age;
    heapStart[idx] = pos;
  };

  for (let k = 0; k + 1 < lines; k++) pushPair(k, k + 1);

  const mergeLeft = options.rollbackTo ? new Int32Array(lines - 1) : undefined;
  const mergeRight = options.rollbackTo ? new Int32Array(lines - 1) : undefined;

  let head = 0;
  let nextId = lines;
  let merged = 0;

  const forEach = (visit: (id: number, l: number, i: number) => void) => {
    for (let id = head; id >= 0; id = nodeNext[id]) visit(id, nodeL[id], nodeI[id]);
  };

  while (heapSize > 0 && options.shouldContinue()) {
    const left = heapLeft[0], right = heapRight[0];
    const last = --heapSize;
    if (last > 0) {
      const lLeft = heapLeft[last], lRight = heapRight[last], lAge = heapAge[last], lStart = heapStart[last];
      let idx = 0;
      for (;;) {
        let best = idx;
        let bestAge = lAge, bestStart = lStart;
        const c1 = idx * 2 + 1;
        if (c1 < last && better(heapAge[c1], heapStart[c1], bestAge, bestStart)) {
          best = c1; bestAge = heapAge[c1]; bestStart = heapStart[c1];
        }
        const c2 = c1 + 1;
        if (c2 < last && better(heapAge[c2], heapStart[c2], bestAge, bestStart)) {
          best = c2;
        }
        if (best === idx) break;
        heapLeft[idx] = heapLeft[best];
        heapRight[idx] = heapRight[best];
        heapAge[idx] = heapAge[best];
        heapStart[idx] = heapStart[best];
        idx = best;
      }
      heapLeft[idx] = lLeft;
      heapRight[idx] = lRight;
      heapAge[idx] = lAge;
      heapStart[idx] = lStart;
    }

    if (!nodeAlive[left] || !nodeAlive[right]) continue;

    const aL = nodeL[left], aI = nodeI[left], bI = nodeI[right];
    const pL = aL + 1, pI = aI / 2;

    nodeAlive[left] = 0;
    nodeAlive[right] = 0;
    const p = nextId++;
    const prev = nodePrev[left];
    const next = nodeNext[right];
    nodeL[p] = pL;
    nodeI[p] = pI;
    nodePrev[p] = prev;
    nodeNext[p] = next;
    nodeAlive[p] = 1;
    if (prev >= 0) nodeNext[prev] = p; else head = p;
    if (next >= 0) nodePrev[next] = p;

    if (mergeLeft && mergeRight) {
      mergeLeft[merged] = left;
      mergeRight[merged] = right;
    }
    merged++;
    options.onMerge(merged, left, right, p, aL, aI, bI, pL, pI, forEach);

    if (!options.shouldContinue()) break;

    if (pI % 2 === 0) {
      if (next >= 0) pushPair(p, next);
    } else if (prev >= 0) {
      pushPair(prev, p);
    }
  }

  if (options.rollbackTo && mergeLeft && mergeRight && merged > 0) {
    const target = Math.max(0, Math.min(merged, options.rollbackTo()));
    for (let s = merged - 1; s >= target; s--) {
      const p = lines + s;
      const left = mergeLeft[s];
      const right = mergeRight[s];
      const prev = nodePrev[p];
      const next = nodeNext[p];
      nodePrev[left] = prev;
      nodeNext[left] = right;
      nodePrev[right] = left;
      nodeNext[right] = next;
      if (prev >= 0) nodeNext[prev] = left; else head = left;
      if (next >= 0) nodePrev[next] = right;
    }
  }

  return { merged, forEach };
}

export class Sawtooth {
  readonly parts: Part[] = [];
  private measured = 0;
  merging = false;
  constructor(private readonly high: number, private readonly low: number,
    private readonly hasNode: (l: number, i: number) => boolean,
    private readonly nodeSize: (l: number, i: number) => number | undefined,
    private readonly unbuilt: (i: number) => string, private readonly ceiling = high) {}
  private lineSize(l: number, i: number) {
    const span = 2 ** l;
    return digits(i * span) + digits(span) + 3 + (this.nodeSize(l, i) ?? bytes(this.unbuilt(i)));
  }
  get size() { return VIEW_FRAME_BYTES + this.measured + (this.parts.length ? 0 : 1); }
  push(part: Part) { this.parts.push(part); this.measured += this.lineSize(part.l, part.i); }

  covering(at: number): Part | undefined {
    for (let lo = 0, hi = this.parts.length - 1; lo <= hi;) {
      const mid = (lo + hi) >> 1, p = this.parts[mid];
      if (end(p) <= at) lo = mid + 1;
      else if (start(p) > at) hi = mid - 1;
      else return p;
    }
  }

  reset() { this.parts.length = 0; this.measured = 0; this.merging = false; }

  resized(part: Part, delta: number) { if (this.parts.some(p => p.l === part.l && p.i === part.i)) this.measured += delta; }

  built(i: number) { if (this.covering(i)?.l === 0) this.measured += this.nodeSize(0, i)! - bytes(this.unbuilt(i)); }

  fit(total: number, force = false, cold = false) {
    const lines = this.parts.length;
    if (force || this.size > (cold ? this.high : this.ceiling)) this.merging = true;
    if (!this.merging || this.size <= this.low || lines < 2) {
      if (this.size <= this.low) this.merging = false;
      return false;
    }

    const result = coarsenParts(this.parts, total, {
      hasParent: (l, i) => this.hasNode(l, i),
      shouldContinue: () => this.size > this.low,
      onMerge: (_step, _left, _right, _parent, aL, aI, bI, pL, pI) => {
        this.measured += this.lineSize(pL, pI) - this.lineSize(aL, aI) - this.lineSize(aL, bI);
      },
    });

    if (result.merged > 0) {
      let out = 0;
      result.forEach((id, l, i) => {
        this.parts[out++] = id < lines ? this.parts[id] : { l, i };
      });
      this.parts.length = out;
    }

    if (this.size <= this.low) this.merging = false;
    return result.merged > 0;
  }
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
export function isEntry(value: unknown): value is Entry {
  return object(value) && Number.isSafeInteger(value.i) && typeof value.kind === 'string'
    && KINDS.some(kind => kind === value.kind)
    && typeof value.text === 'string' && typeof value.date === 'string';
}
const FLAG_ORIGIN = 1;
const FLAG_RECEIPT = 2;
const KIND_INDEX = new Map<Kind, number>(KINDS.map((k, i) => [k, i]));


class ColdIndex {
  private kinds = new Uint8Array(0);
  private sizes = new Uint32Array(0);
  private dates = new Float64Array(0);
  private flags = new Uint8Array(0);
  private extraDates?: Map<number, string>;
  private receipts?: Map<number, string>;
  private slackKeys?: Map<number, string>;
  private origins?: Map<number, Origin>;
  constructor(readonly store: Store) {}

  reserve(capacity: number) {
    if (capacity <= this.kinds.length) return;
    const nextKinds = new Uint8Array(capacity); nextKinds.set(this.kinds); this.kinds = nextKinds;
    const nextSizes = new Uint32Array(capacity); nextSizes.set(this.sizes); this.sizes = nextSizes;
    const nextDates = new Float64Array(capacity); nextDates.set(this.dates); this.dates = nextDates;
    const nextFlags = new Uint8Array(capacity); nextFlags.set(this.flags); this.flags = nextFlags;
  }
  set(entry: Entry) {
    const i = entry.i;
    if (i >= this.kinds.length) {
      this.reserve(Math.max(i + 1, this.kinds.length ? this.kinds.length * 2 : 1024));
    }
    this.kinds[i] = KIND_INDEX.get(entry.kind) ?? 0;
    this.sizes[i] = entry.size;
    const ms = Date.parse(entry.date);
    if (!Number.isNaN(ms) && new Date(ms).toISOString() === entry.date) {
      this.dates[i] = ms;
    } else {
      this.dates[i] = Number.NaN;
      (this.extraDates ??= new Map()).set(i, entry.date);
    }
    let f = 0;
    if (entry.origin) {
      f |= FLAG_ORIGIN;
      if (!this.store.readRecord) (this.origins ??= new Map()).set(i, entry.origin);
    }
    if (entry.receipt) {
      f |= FLAG_RECEIPT;
      (this.receipts ??= new Map()).set(i, entry.receipt);
    }
    if (entry.slack) (this.slackKeys ??= new Map()).set(i, entry.slack);
    this.flags[i] = f;
  }

  kind(i: number): Kind { return KINDS[this.kinds[i]]; }
  size(i: number): number { return this.sizes[i]; }
  date(i: number): string {
    const ms = this.dates[i];
    return Number.isNaN(ms) ? (this.extraDates?.get(i) ?? '') : new Date(ms).toISOString();
  }
  hasOrigin(i: number): boolean { return (this.flags[i] & FLAG_ORIGIN) !== 0; }
  slack(i: number) { return this.slackKeys?.get(i); }
  receipt(i: number): string | undefined { return (this.flags[i] & FLAG_RECEIPT) !== 0 ? this.receipts?.get(i) : undefined; }
  origin(i: number): Origin | undefined {
    if ((this.flags[i] & FLAG_ORIGIN) === 0) return undefined;
    if (this.origins?.has(i)) return this.origins.get(i);
    const rec = this.store.readRecord?.(i);
    return rec && object(rec.origin) ? (rec.origin as unknown as Origin) : undefined;
  }
  text(i: number): string { return this.store.reader?.(i)?.() ?? ''; }
}


class ColdEntry implements Entry {
  constructor(readonly i: number, private readonly cold: ColdIndex) {}
  get kind(): Kind { return this.cold.kind(this.i); }
  get size(): number { return this.cold.size(this.i); }
  get date(): string { return this.cold.date(this.i); }
  get receipt(): string | undefined { return this.cold.receipt(this.i); }
  get slack(): string | undefined { return this.cold.slack(this.i); }
  get origin(): Origin | undefined { return this.cold.origin(this.i); }
  get text(): string { return this.cold.text(this.i); }
  toJSON() {
    const { receipt, origin, slack } = this;
    return { i: this.i, kind: this.kind, text: this.text, size: this.size, date: this.date, ...(receipt ? { receipt } : {}), ...(origin ? { origin } : {}), ...(slack ? { slack } : {}) };
  }
}

function isColdRecord(value: unknown): boolean {
  return object(value) && !('text' in value) && Number.isSafeInteger(value.i) && KINDS.some(kind => kind === value.kind)
    && typeof value.size === 'number' && typeof value.date === 'string';
}

class ColdSummary implements Summary {
  constructor(readonly l: number, readonly i: number, readonly size: number, private readonly store: Store) {}
  get text() { return this.store.nodeText!(this.l, this.i); }
}
const MAX_TREE_LEVEL = 32;
const MAX_TREE_INDEX = 10_000_000;

class ColdTreeMap implements Map<number, Summary> {
  private readonly warm = new Map<number, Summary>();
  private readonly coldLevels: Uint32Array[] = [];
  private coldCount = 0;
  constructor(private readonly store: Store) {}
  get size() { return this.warm.size + this.coldCount; }
  get warmSize() { return this.warm.size; }
  get coldSize() { return this.coldCount; }
  get levelCount() { return this.coldLevels.length; }
  coldLevel(l: number): Uint32Array | undefined { return this.coldLevels[l]; }
  warmValues() { return this.warm.values(); }
  hasPart(l: number, i: number) {
    if (this.warm.has(l * 2 ** 40 + i)) return true;
    return l >= 0 && l < this.coldLevels.length && i >= 0 && i < (this.coldLevels[l]?.length ?? 0) && this.coldLevels[l][i] !== 0;
  }
  partSize(l: number, i: number): number | undefined {
    const w = this.warm.get(l * 2 ** 40 + i);
    if (w !== undefined) return w.size;
    if (l >= 0 && l < this.coldLevels.length) {
      const level = this.coldLevels[l];
      if (level && i >= 0 && i < level.length) {
        const v = level[i];
        if (v !== 0) return v - 1;
      }
    }
    return undefined;
  }
  has(k: number) {
    if (this.warm.has(k)) return true;
    const l = Math.floor(k / 2 ** 40), i = k - l * 2 ** 40;
    return this.hasPart(l, i);
  }
  get(k: number): Summary | undefined {
    const w = this.warm.get(k);
    if (w !== undefined) return w;
    const l = Math.floor(k / 2 ** 40), i = k - l * 2 ** 40;
    if (l >= 0 && l < this.coldLevels.length && i >= 0 && i < (this.coldLevels[l]?.length ?? 0)) {
      const v = this.coldLevels[l][i];
      if (v !== 0) return new ColdSummary(l, i, v - 1, this.store);
    }
    return undefined;
  }
  setCold(l: number, i: number, size: number): this {
    if (l >= 0 && l < MAX_TREE_LEVEL && i >= 0 && i < MAX_TREE_INDEX && size >= 0 && size < 0xffffffff) {
      this.warm.delete(l * 2 ** 40 + i);
      let level = this.coldLevels[l];
      if (!level || i >= level.length) {
        const next = new Uint32Array(Math.max(i + 1, level ? level.length * 2 : 1024));
        if (level) next.set(level);
        level = this.coldLevels[l] = next;
      }
      if (level[i] === 0) this.coldCount++;
      level[i] = size + 1;
      return this;
    }
    return this.set(l * 2 ** 40 + i, new ColdSummary(l, i, size, this.store));
  }
  set(k: number, value: Summary): this {
    if (value instanceof ColdSummary && value.l >= 0 && value.l < MAX_TREE_LEVEL && value.i >= 0 && value.i < MAX_TREE_INDEX
      && value.size >= 0 && value.size < 0xffffffff && k === value.l * 2 ** 40 + value.i) {
      return this.setCold(value.l, value.i, value.size);
    }
    const l = Math.floor(k / 2 ** 40), i = k - l * 2 ** 40;
    if (l >= 0 && l < this.coldLevels.length && i >= 0 && i < (this.coldLevels[l]?.length ?? 0) && this.coldLevels[l][i] !== 0) {
      this.coldLevels[l][i] = 0;
      this.coldCount--;
    }
    this.warm.set(k, value);
    return this;
  }
  delete(k: number) {
    let removed = this.warm.delete(k);
    const l = Math.floor(k / 2 ** 40), i = k - l * 2 ** 40;
    if (l >= 0 && l < this.coldLevels.length && i >= 0 && i < (this.coldLevels[l]?.length ?? 0) && this.coldLevels[l][i] !== 0) {
      this.coldLevels[l][i] = 0;
      this.coldCount--;
      removed = true;
    }
    return removed;
  }
  clear() { this.warm.clear(); this.coldLevels.length = 0; this.coldCount = 0; }
  *entries(): MapIterator<[number, Summary]> {
    yield* this.warm.entries();
    for (let l = 0; l < this.coldLevels.length; l++) {
      const level = this.coldLevels[l];
      if (!level) continue;
      for (let i = 0; i < level.length; i++) if (level[i] !== 0) yield [l * 2 ** 40 + i, new ColdSummary(l, i, level[i] - 1, this.store)];
    }
  }
  *keys(): MapIterator<number> { for (const [k] of this.entries()) yield k; }
  *values(): MapIterator<Summary> {
    yield* this.warm.values();
    for (let l = 0; l < this.coldLevels.length; l++) {
      const level = this.coldLevels[l];
      if (!level) continue;
      for (let i = 0; i < level.length; i++) if (level[i] !== 0) yield new ColdSummary(l, i, level[i] - 1, this.store);
    }
  }
  forEach(cb: (value: Summary, key: number, map: Map<number, Summary>) => void, thisArg?: unknown) {
    for (const [k, v] of this.entries()) cb.call(thisArg, v, k, this);
  }
  [Symbol.iterator]() { return this.entries(); }
  readonly [Symbol.toStringTag] = 'Map';
}
function isSummary(value: unknown): value is Summary {
  return object(value) && Number.isSafeInteger(value.l) && Number.isSafeInteger(value.i)
    && typeof value.text === 'string';
}
function isColdSummary(value: unknown): value is ColdSummaryRecord {
  return object(value) && !('text' in value) && Number.isSafeInteger(value.l) && Number.isSafeInteger(value.i)
    && typeof value.size === 'number' && value.size > 0;
}
function isTerminalRecord(value: unknown): value is TerminalRecord {
  return object(value) && !('text' in value) && (value.type === 'terminal' || value.type === 'retry')
    && Number.isSafeInteger(value.l) && Number.isSafeInteger(value.i) && value.code === POLICY_REFUSAL;
}
function isPolicyRefusal(error: unknown) {
  return object(error) && error.code === POLICY_REFUSAL;
}

/** The log is authoritative. The tree and the view follow the recipe: the view grows a line per message and, once it passes
 * `budget`, merges its most due pairs in one batch down to half of it, so between batches it only grows at its end. With `defer`
 * above 1 it waits for a cold turn (`cool`) or `defer` times the budget, so warm turns keep the cached prefix.
 * Compactions get their own view (recipe §4): the chat's merged further, to between an eighth and a quarter of the budget,
 * and again whenever the chat's merges, so parallel compactions read it from the cache. */
export class Memory {
  readonly root: Entry[] = [];
  readonly tree: ColdTreeMap;
  private readonly events = new EventEmitter();
  private controller = new AbortController();
  private batches: HiddenBatch[] = [];
  private slackSeq = 0;
  private hidden: HiddenRange[] = [];
  private safeBefore = Infinity;
  private safeAfter = Infinity;
  private quotaCooldownUntil = 0;
  private quotaRoute?: string;
  private quotaProbing = false;
  private readonly projected = new Map<number, Summary>();
  private readonly busy = new Map<number, Promise<void>>();
  private readonly retryAt = new Map<number, number>();
  private readonly terminal = new Map<number, typeof POLICY_REFUSAL>();
  /** Refusals of temporary lines: nothing on disk tells of them, so a change of visibility asks again. */
  private readonly temporaryRefusals = new Set<number>();
  /** Refused messages asked again by hand whose summary is not stored yet. */
  private readonly retried = new Set<number>();
  private readonly refusedMerges = new Set<number>();
  /** Stored merges older than a line below them; one that covers a hidden message waits until it is visible again. */
  private readonly outdated = new Map<number, Part>();
  private readonly reported = new Set<number>();
  /** Messages without their node, and merges whose halves are built, oldest first, so the scheduler never scans the tree for work (recipe §4). */
  private readonly unbuilt = new Set<number>();
  private readonly merges = new Map<number, Part>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryTimerAt = Infinity;
  /** The most summaries owed at once since none were last owed. */
  private peak = 0;
  private scheduled = false;
  private stopped = false;
  /** Waiters that need every line now, so a call's summary stops waiting for its result. */
  private flushing = 0;
  private readonly chat: Sawtooth;
  private readonly compaction: Sawtooth;
  /** Hit indexes per lowercased query, extended as messages arrive; `before` pages filter this bounded result. */
  private readonly searchCache = new Map<string, HitIndex>();
  /** What this memory holds in RAM, for diagnostics only: counts and byte sizes, never text. */
  stats() {
    let liveTexts = 0, liveTextBytes = 0;
    for (const entry of this.root) if (Object.getOwnPropertyDescriptor(entry, 'text')?.writable) { liveTexts++; liveTextBytes += Buffer.byteLength(entry.text); }

    let treeTextBytes = 0, treeColdNodes = this.tree.coldSize;
    for (const node of this.tree.warmValues()) {
      if (Object.getOwnPropertyDescriptor(node, 'text')) treeTextBytes += Buffer.byteLength(node.text); else treeColdNodes++;
    }
    let searchCacheHits = 0;
    for (const held of this.searchCache.values()) searchCacheHits += held.hits.length;
    return { root: this.root.length, liveTexts, liveTextBytes, treeNodes: this.tree.size, treeColdNodes, treeTextBytes, storeLines: this.store.lineIndexSize?.() ?? 0,
      searchCacheQueries: this.searchCache.size, searchCacheHits, unbuilt: this.unbuilt.size };
  }
  /** Messages examined by search so far; tests read it to prove a repeated query does not rescan history. */
  private scans = 0;
  get searchScans() { return this.scans; }
  /** The last store write still running, if any. Once an append fails, later writes are skipped and appends throw, as after a failed file write. */
  private writing?: Promise<void>;
  private failed?: string;
  /** Where this memory's local files live: all of it for a FileStore, and the browser page, runs and imports for any store. */
  readonly directory: string;
  readonly store: Store;
  private readonly cold: ColdIndex;
  private hotBytes = 0;
  private unbuiltHotBytes = 0;
  private hotCursor = 0;
  lastError?: string;

  /** Resolves only when the complete memory is ready for use. */
  static async open(directory: string, compress: Compressor, warn: (s: string) => void = console.error, budget = VIEW, jobs = 8, retryMs?: number, defer = 1) {
    const store = new FileStore(directory, warn), saved = await store.loadAsync(HOT_TEXTS, HOT_TEXT_BYTES);
    const memory = new Memory({ directory, store, saved }, compress, warn, budget, jobs, retryMs, defer, true);
    await runSliced(memory.initialize(saved));
    return memory;
  }
  /** A directory alone opens a FileStore there. `jobs`: summaries built at once, and how many unbuilt lines a new message's node
   * waits behind. Chat keeps 8; imports pass the "Import: summaries at once" setting. */
  constructor(source: string | { directory: string; store: Store; saved: Saved }, private readonly compress: Compressor,
    private readonly warn: (s: string) => void = console.error,
    readonly budget = VIEW, private readonly jobs = 8, private readonly retryMs?: number, defer = 1, initializeLater = false) {
    this.chat = new Sawtooth(budget, budget / 2, (l, i) => this.hasNode(l, i), (l, i) => this.nodeSize(l, i), i => this.unbuiltText(i), budget * Math.max(1, defer));
    this.compaction = new Sawtooth(budget / 4, budget / 8, (l, i) => this.hasNode(l, i), (l, i) => this.nodeSize(l, i), i => this.unbuiltText(i));
    let saved: Saved;
    if (typeof source === 'string') { const store = new FileStore(source, warn); this.directory = source; this.store = store; this.tree = new ColdTreeMap(store); saved = store.load(HOT_TEXTS, HOT_TEXT_BYTES); }
    else { ({ directory: this.directory, store: this.store, saved } = source); this.tree = new ColdTreeMap(this.store); }
    this.cold = new ColdIndex(this.store);
    if (!initializeLater) runSync(this.initialize(saved));
  }
  private *initialize(saved: Saved): Generator<void, void> {
    const entries = saved.entries as Entry[];
    for (let i = 0; i < entries.length; i++) {
      if (!isEntry(entries[i]) && !isColdRecord(entries[i])) throw new Error('Invalid/noncontiguous OptChat log; refusing to change it.');
      if ((i & 255) === 0) yield;
    }
    yield* sortSteps(entries, (a, b) => a.i - b.i);
    for (let i = 0; i < entries.length; i++) { if (entries[i].i !== i) throw new Error('Invalid/noncontiguous OptChat log; refusing to change it.'); if ((i & 255) === 0) yield; }
    this.cold.reserve(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const value = entries[i];
      if (isColdRecord(value)) { this.cold.set(value); this.root.push(new ColdEntry(value.i, this.cold)); }
      else {
        const textBytes = bytes(value.text);
        this.root.push({ ...value, size: textBytes + value.kind.length + 2 });
        this.hotBytes += textBytes;
      }
      if ((i & 255) === 0) yield;
    }
    entries.length = 0;
    yield* this.loadTree(saved.tree);
    saved.tree.length = 0;
    const hidden = this.store.loadHidden?.();
    if (hidden !== undefined) {
      const validRange = (r: unknown) => object(r) && Number.isSafeInteger(r.from) && Number.isSafeInteger(r.to)
        && Number(r.from) >= 0 && Number(r.from) < Number(r.to) && Number(r.to) <= this.root.length;
      if (!object(hidden) || !Number.isSafeInteger(hidden.slackSeq) || Number(hidden.slackSeq) < 0
        || !Array.isArray(hidden.batches) || !hidden.batches.every(b => Array.isArray(b) ? b.length > 0 && b.every(validRange) : validRange(b))
        || (hidden.at !== undefined && (!Number.isSafeInteger(hidden.at) || Number(hidden.at) < 0 || Number(hidden.at) > this.root.length)))
        throw new Error('Invalid OptChat hidden ranges; refusing to expose the chat.');
      this.slackSeq = Number(hidden.slackSeq);
      this.setHidden(hidden.batches, typeof hidden.at === 'number' ? hidden.at : undefined);
    }
    if (this.hasHidden) {
      yield* this.rebuildProjection();
      yield* this.chillTree();
      this.schedule();
      return;
    }
    let step = 0;
    for (const node of this.tree.warmValues()) { this.queueParentPart(node.l, node.i); if ((++step & 255) === 0) yield; }
    for (let l = 0; l < this.tree.levelCount; l++) {
      const level = this.tree.coldLevel(l);
      if (!level) continue;
      for (let i = 0; i < level.length; i++) {
        if (level[i] !== 0) {
          this.queueParentPart(l, i);
          if ((++step & 255) === 0) yield;
        }
      }
    }
    for (let i = 0; i < this.root.length; i++) {
      if (!this.hasNode(0, i)) {
        this.unbuilt.add(i);
        const entry = this.root[i];
        if (Object.getOwnPropertyDescriptor(entry, 'text')?.writable) this.unbuiltHotBytes += bytes(entry.text);
        this.queueParentPart(0, i);
      }
      if ((i & 255) === 0) yield;
    }
    this.chillHot();
    yield;

    const loaded = this.load(saved.view);
    for (const part of this.view) this.compaction.push(part);
    this.compaction.fit(loaded, true);
    for (let i = loaded; i < this.root.length; i++) { this.push(i); this.fit(i + 1); yield; }
    this.fit(); this.save();
    yield;
    yield* this.chillTree();
    this.schedule();
  }
  /** Summaries outside the shown views are read back from disk when needed instead of held as text. */
  private *chillTree(): Generator<void, void> {
    if (!this.store.hasNode) return;
    const shown = new Set<number>();
    let step = 0;
    for (const part of [...this.chat.parts, ...this.compaction.parts]) {
      const id = key(part);
      if (shown.has(id)) continue;
      shown.add(id);
      const node = this.tree.get(id);
      if (node instanceof ColdSummary) this.tree.set(id, { l: node.l, i: node.i, text: node.text, size: node.size });
      if ((++step & 63) === 0) yield;
    }
    for (const node of [...this.tree.warmValues()]) {
      if (!shown.has(key(node)) && Object.getOwnPropertyDescriptor(node, 'text')?.writable && this.store.hasNode(node.l, node.i)) {
        this.tree.setCold(node.l, node.i, node.size);
      }
      if ((++step & 255) === 0) yield;
    }
    this.store.close?.();
  }
  private chillUnshownTree() {
    if (!this.store.hasNode || this.tree.warmSize <= this.chat.parts.length + this.compaction.parts.length + 64) return;
    const shown = new Set([...this.chat.parts, ...this.compaction.parts].map(key));
    for (const node of [...this.tree.warmValues()]) {
      const id = key(node);
      if (!shown.has(id) && Object.getOwnPropertyDescriptor(node, 'text')?.writable && this.store.hasNode(node.l, node.i)) {
        this.tree.set(id, new ColdSummary(node.l, node.i, node.size, this.store));
      }
    }
  }
  private *loadTree(records: unknown[]): Generator<void, void> {
    const revisions: (Summary | ColdSummaryRecord)[] = [], originals: (Summary | ColdSummaryRecord)[] = [], terminal: TerminalRecord[] = [];
    const asked = new Set<number>(), outdated = new Set<number>();
    for (let i = 0; i < records.length; i++) {
      const value = records[i];
      if (isSummary(value) || isColdSummary(value)) {
        if (value.revised) revisions.push(value); else originals.push(value);
        if (asked.size) outdated.delete(key(value));
        if (value.revised ? asked.size : value.l === 0 && asked.has(value.i)) for (let p = parentOf(value); p.l < MAX_TREE_LEVEL; p = parentOf(p)) outdated.add(key(p));
      } else if (isTerminalRecord(value)) { terminal.push(value); if (value.l === 0 && value.type === 'retry') asked.add(value.i); }
      else this.warn('Skipped an invalid OptChat summary record.');
      if ((i & 255) === 0) yield;
    }
    yield* sortSteps(originals, (a, b) => a.l - b.l || a.i - b.i);
    const refused = new Set<number>();
    for (const record of terminal) refused.add(key(record));
    yield* this.loadSummaries(originals, refused);
    originals.length = 0;
    for (let i = 0; i < revisions.length; i++) {
      if ((i & 255) === 0) yield;
      const value = revisions[i];
      if (!this.tree.hasPart(value.l, value.i) || (!isColdSummary(value) && !value.text.trim())) { this.warn('Skipped a revision of a missing OptChat summary.'); continue; }
      this.markRefused(value, value.refused);
      if (isColdSummary(value) && this.store.hasNode?.(value.l, value.i)) this.tree.setCold(value.l, value.i, value.size);
      else this.tree.set(key(value), { l: value.l, i: value.i, text: isColdSummary(value) ? this.store.nodeText!(value.l, value.i) : value.text, size: isColdSummary(value) ? value.size : lineBytes(value.text) });
    }
    yield* this.loadTerminalRecords(terminal);
    for (const i of asked) {
      let part: Part = { l: 0, i };
      while (part.l < MAX_TREE_LEVEL && !outdated.has(key(part))) part = parentOf(part);
      this.outdate(part);
    }
  }
  private outdate(part: Part) {
    if (!this.tree.hasPart(part.l, part.i)) return;
    this.outdated.set(key(part), part);
    if (this.canPersist(part)) this.merges.set(key(part), part);
  }
  private isRefused(part: Part) { return this.canPersist(part) ? this.refusedMerges.has(key(part)) : !!this.projected.get(key(part))?.refused; }
  private markRefused(part: Part, refused?: boolean) { if (refused) this.refusedMerges.add(key(part)); else this.refusedMerges.delete(key(part)); }
  private *loadSummaries(summaries: (Summary | ColdSummaryRecord)[], refused: ReadonlySet<number>): Generator<void, void> {
    const built = (l: number, i: number) => this.tree.hasPart(l, i) || refused.has(key({ l, i }));
    for (let i = 0; i < summaries.length; i++) {
      if ((i & 255) === 0) yield;
      const value = summaries[i];
      const children = value.l === 0 || (built(value.l - 1, 2 * value.i) && built(value.l - 1, 2 * value.i + 1));
      if (value.l < 0 || value.i < 0 || (!isColdSummary(value) && !value.text.trim()) || end(value) > this.root.length || !children || this.tree.hasPart(value.l, value.i)) {
        this.warn('Skipped an incomplete or invalid OptChat summary record.');
        continue;
      }
      this.markRefused(value, value.refused);
      if (isColdSummary(value) && this.store.hasNode?.(value.l, value.i)) this.tree.setCold(value.l, value.i, value.size);
      else this.tree.set(key(value), isColdSummary(value)
        ? { l: value.l, i: value.i, text: this.store.nodeText!(value.l, value.i), size: value.size }
        : { ...(value as Summary), size: lineBytes((value as Summary).text) });
    }
  }
  private *loadTerminalRecords(records: TerminalRecord[]): Generator<void, void> {
    for (const value of records) {
      yield;
      if (value.l > 0) continue;
      const part = { l: value.l, i: value.i };
      if (part.l < 0 || part.i < 0 || end(part) > this.root.length) {
        this.warn('Skipped an invalid OptChat terminal record.');
        continue;
      }
      if (value.type === 'terminal') { this.terminal.set(part.i, value.code); this.retried.delete(part.i); }
      else { this.terminal.delete(part.i); if (!this.tree.has(part.i)) this.retried.add(part.i); }
    }
    for (const id of this.terminal.keys()) { if (this.tree.has(id)) this.terminal.delete(id); yield; }
    if (this.terminal.size) this.lastError = 'Summary blocked by policy refusal; explicit retry required.';
  }
  append(kind: Kind, text: string, date = new Date().toISOString(), receipt?: string, origin?: Origin, slack?: string) {
    if (this.stopped) throw new Error('Memory is closed.');
    if (this.failed) throw new Error(`Memory could not be saved: ${this.failed}`);
    const clean = kind === 'echo' ? scrubSecrets(text) : text;
    const textBytes = bytes(clean);
    const entry: Entry = { i: this.root.length, kind, text: clean, date, size: textBytes + kind.length + 2, ...(receipt ? { receipt } : {}), ...(origin ? { origin } : {}), ...(slack ? { slack } : {}) };

    if (Date.now() >= this.quotaCooldownUntil) this.retryAt.clear();
    void this.enqueue(() => this.store.append(entry), error => {
      this.failed ??= error instanceof Error ? error.message : String(error);
      this.warn(`Memory could not be saved: ${this.failed}`);
    });
    this.root.push(entry); this.hotBytes += textBytes; this.unbuiltHotBytes += textBytes; this.push(entry.i); this.chillHot(); if (this.fit()) this.save(); this.schedule();
    return entry;
  }
  /** Drops a summarized message's text from RAM when the store can read it back: the entry keeps a `text` that reads it. */
  private chill(i: number) {
    const entry = this.root[i];
    if (!entry || !this.node({ l: 0, i }) || !Object.getOwnPropertyDescriptor(entry, 'text')?.writable) return false;
    if (!this.store.reader?.(i)) return false;
    this.hotBytes = Math.max(0, this.hotBytes - bytes(entry.text));
    this.cold.set(entry);
    this.root[i] = new ColdEntry(i, this.cold);
    return true;
  }
  private chillHot() {
    if (!this.store.reader) return;
    const countLimit = Math.max(0, this.root.length - HOT_TEXTS);
    let firstHot = -1;
    for (let i = this.hotCursor; i < this.root.length; i++) {
      const overCount = i < countLimit;
      const overBytes = this.hotBytes > HOT_TEXT_BYTES && this.hotBytes > this.unbuiltHotBytes;
      if (!overCount && !overBytes) break;
      const entry = this.root[i];
      if (!Object.getOwnPropertyDescriptor(entry, 'text')?.writable) continue;
      if (!this.chill(i) && firstHot < 0) firstHot = i;
    }
    if (firstHot >= 0) this.hotCursor = firstHot;
    else while (this.hotCursor < this.root.length && !Object.getOwnPropertyDescriptor(this.root[this.hotCursor], 'text')?.writable) this.hotCursor++;
  }
  get hasHidden() { return this.hidden.length > 0; }
  isHidden(from: number, to = from + 1) {
    let lo = 0, hi = this.hidden.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.hidden[mid].to <= from) lo = mid + 1;
      else hi = mid;
    }
    return lo < this.hidden.length && this.hidden[lo].from < to;
  }
  private setHidden(batches: HiddenBatch[], at = Infinity) {
    this.batches = batches;
    this.hidden = [];
    for (const r of batches.flat().sort((a, b) => a.from - b.from)) {
      const last = this.hidden.at(-1);
      if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
      else this.hidden.push({ ...r });
    }
    let cutoff = this.hidden[0]?.from ?? Infinity;
    while (cutoff > 0 && cutoff < this.root.length && isToolEntry(this.root[cutoff - 1])) cutoff--;
    this.safeBefore = cutoff;
    this.safeAfter = this.hidden.length ? at : Infinity;
  }
  private toolRange(i: number): HiddenRange {
    let from = i, to = i + 1;
    while (isToolEntry(this.root[from - 1])) from--;
    while (isToolEntry(this.root[to])) to++;
    return { from, to };
  }
  private canPersist(part: Part): boolean {
    if (!this.hasHidden || end(part) <= this.safeBefore) return true;
    if (start(part) < this.safeAfter || this.isHidden(start(part), end(part))) return false;
    if (part.l > 0 || !isToolEntry(this.root[part.i])) return true;
    const { from, to } = this.toolRange(part.i);
    return !this.isHidden(from, to);
  }
  private *rebuildProjection(): Generator<void, void> {
    this.chat.reset(); this.compaction.reset(); this.projected.clear();
    for (const id of this.temporaryRefusals) this.terminal.delete(id);
    this.temporaryRefusals.clear();
    this.unbuilt.clear(); this.merges.clear(); this.unbuiltHotBytes = 0;
    for (const [id, part] of this.outdated) if (this.canPersist(part)) this.merges.set(id, part);
    for (let i = 0, step = 0; i < this.root.length;) {
      if ((step++ & 255) === 0) yield;
      if (this.isHidden(i)) { i++; continue; }
      let part = { l: 0, i };
      while (part.i % 2 === 0) {
        const parent = { l: part.l + 1, i: part.i / 2 };
        if (!this.node(parent)) break;
        part = parent;
      }
      this.queueParent(part);
      for (; i < end(part); i++) {
        this.chat.push({ l: 0, i });
        if (this.hasNode(0, i)) continue;
        this.unbuilt.add(i);
        if (Object.getOwnPropertyDescriptor(this.root[i], 'text')?.writable) this.unbuiltHotBytes += bytes(this.root[i].text);
      }
    }
    this.fit();
    for (const part of this.view) this.compaction.push(part);
    this.compaction.fit(this.root.length, true);
    this.save();
  }
  handledSlackCommand(seq: number | undefined) { return seq !== undefined && seq <= this.slackSeq; }
  private changeHidden(batches: HiddenBatch[], seq: number | undefined, at = this.safeAfter) {
    if (this.stopped || this.failed || this.writing || !this.store.saveHidden) throw new Error('OptChat memory is not ready to change visibility.');
    const slackSeq = seq ?? this.slackSeq;
    const savedAt = batches.length && Number.isFinite(at) ? at : undefined;
    this.store.saveHidden({ batches, slackSeq, ...(savedAt !== undefined ? { at: savedAt } : {}) });
    this.slackSeq = slackSeq;
    this.controller.abort(new DOMException('memory_visibility', 'AbortError'));
    this.controller = new AbortController();
    this.retryAt.clear(); this.reported.clear(); this.quotaCooldownUntil = 0; this.quotaProbing = false;
    this.setHidden(batches, savedAt ?? Infinity);
    runSync(this.rebuildProjection());
    this.schedule();
  }
  private exchangeRange(i: number): HiddenRange {
    const entry = this.root[i];
    const sameInput = (candidate: Entry | undefined) => candidate?.kind === 'user' && (entry.slack ? candidate.slack === entry.slack : !!entry.receipt && candidate.receipt === entry.receipt);
    let from = i, to = i + 1;
    while (to < this.root.length && (!isOperatorEntry(this.root[to]) || sameInput(this.root[to]))) to++;
    while (sameInput(this.root[from - 1])) from--;
    return { from, to };
  }
  undo(n = 1, slack?: string, seq?: number): HiddenRange | undefined {
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('Use /undo [N], com um número inteiro positivo.');
    let from = this.root.length, to = from;
    if (slack !== undefined || n === 1) {
      const i = this.root.findLastIndex(e => !this.isHidden(e.i) && isOperatorEntry(e) && (slack === undefined || e.slack === slack));
      if (i < 0) return;
      ({ from, to } = this.exchangeRange(i));
    } else {
      while (from > 0 && n > 0) { from--; if (!this.isHidden(from)) n--; }
      if (n > 0) return;
      while (to > from && this.isHidden(to - 1)) to--;
    }
    const range = { from, to };
    this.changeHidden([...this.batches, range], seq, this.root.length);
    return range;
  }
  undoMatch(term: string, seq?: number): HiddenRange[] | undefined {
    const text = term.trim();
    if ([...text].length < 3) return;
    const needle = text.toLowerCase();
    const selected = new Uint8Array(this.root.length);
    for (let i = 0; i < this.root.length;) {
      const entry = this.root[i];
      if (this.isHidden(i) || !entry.text.toLowerCase().includes(needle)) { i++; continue; }
      const { from, to } = isToolEntry(entry) ? this.toolRange(i) : isOperatorEntry(entry) ? this.exchangeRange(i) : { from: i, to: i + 1 };
      selected.fill(1, from, to);
      i = to;
    }
    for (const { from, to } of this.hidden) selected.fill(0, from, to);
    const ranges: HiddenRange[] = [];
    for (let i = 0; i < selected.length;) {
      if (!selected[i]) { i++; continue; }
      const from = i++;
      while (selected[i]) i++;
      ranges.push({ from, to: i });
    }
    if (ranges.length) this.changeHidden([...this.batches, ranges], seq, this.root.length);
    return ranges;
  }
  redo(seq?: number): HiddenBatch | undefined {
    const last = this.batches.at(-1);
    if (last) this.changeHidden(this.batches.slice(0, -1), seq);
    return last;
  }
  private canPersistPart(l: number, i: number): boolean {
    if (!this.hasHidden) return true;
    return this.canPersist({ l, i });
  }
  private hasNode(l: number, i: number): boolean {
    return this.canPersistPart(l, i) ? this.tree.hasPart(l, i) : this.projected.has(l * 2 ** 40 + i);
  }
  private nodeSize(l: number, i: number): number | undefined {
    return this.canPersistPart(l, i) ? this.tree.partSize(l, i) : this.projected.get(l * 2 ** 40 + i)?.size;
  }
  node(part: Part) { return (this.canPersist(part) ? this.tree : this.projected).get(key(part)); }
  *visibleNodes() {
    for (const node of this.tree.values()) if (this.canPersist(node)) yield node;
    yield* this.projected.values();
  }
  /** Explicitly reset a policy-refused node; normal appends never clear this terminal block. */
  async retryRefused(part: Part) {
    if (this.stopped) throw new Error('Memory is closed.');
    if (!Number.isSafeInteger(part.l) || !Number.isSafeInteger(part.i) || part.l < 0 || part.i < 0 || end(part) > this.root.length) return false;
    const id = key(part);
    if (!this.terminal.has(id) && (part.l > 0 || this.hasNode(0, part.i) || this.unbuilt.has(part.i))) return false;
    if (this.failed) throw new Error(`Memory could not be saved: ${this.failed}`);
    await this.writeTerminal(part, 'retry');
    if (this.failed) return false;
    this.terminal.delete(id); this.reported.delete(id); this.retried.add(part.i);
    this.unbuilt.add(part.i);
    if (!this.terminal.size && !this.retryAt.size) this.lastError = undefined;
    this.schedule(); this.events.emit('change');
    return true;
  }
  private unbuiltText(i: number) { return unbuiltHead(this.root[i].text); }
  private withheld(i: number) { return this.terminal.has(i) || this.retried.has(i); }
  /** What a compactor reads for a part: text a model refused never goes back to one. */
  private text(part: Part) {
    const node = this.isRefused(part) ? undefined : this.node(part);
    return node?.text ?? (part.l ? WITHHELD : `${this.root[part.i].kind}: ${WITHHELD}`);
  }
  /** Runs a store write at once when none is running, so a store that finishes its writes as it returns (FileStore) throws here
   * as before; otherwise after the running ones, so writes land in the order Memory makes them. Returns the queued write, settled
   * through `failed`, unless it finished at once. */
  private enqueue(write: () => Promise<void> | undefined, failed: (error: unknown) => void) {
    const run = () => this.failed ? undefined : write();
    const started = this.writing ? this.writing.then(run) : run();
    if (!started) return;
    const settled = started.catch(failed);
    const tail: Promise<void> = settled.catch(() => {}).then(() => { if (this.writing === tail) this.writing = undefined; });
    this.writing = tail;
    return settled;
  }
  private async writeTerminal(part: Part, type: TerminalRecord['type']) {
    if (!this.store.appendTerminal) {
      this.warn('This store cannot persist policy-refusal state; the node may be retried after reopening.');
      return;
    }
    const record: TerminalRecord = { type, ...part, code: POLICY_REFUSAL };
    const written = this.enqueue(() => this.store.appendTerminal!(record), () => {
      this.failed ??= 'Could not persist policy-refusal state.';
      this.warn('Could not persist policy-refusal state; automatic retries remain disabled only in this session.');
    });
    if (written) await written;
  }
  /** Takes the saved view if it still tiles the log from the start, and returns how many messages it covers. */
  private load(view: string | undefined) {
    if (view === undefined) return 0;
    const rebuild = () => { this.warn('Rebuilt the memory view: the saved one does not match the log.'); return 0; };
    let saved: unknown;
    try { saved = JSON.parse(view); } catch { return rebuild(); }
    const merging = object(saved) && saved.merging === true;
    if (object(saved) && typeof saved.merging === 'boolean') saved = saved.parts;
    if (!Array.isArray(saved)) return rebuild();
    const parts: Part[] = [];
    let covered = 0;
    for (const value of saved) {
      const [l, i] = Array.isArray(value) ? value : [];
      const part = { l, i };
      if (!Number.isSafeInteger(l) || !Number.isSafeInteger(i) || l < 0 || start(part) !== covered || end(part) > this.root.length || (l > 0 && !this.hasNode(l, i)))
        return rebuild();
      parts.push(part); covered = end(part);
    }
    for (const part of parts) this.chat.push(part);
    this.chat.merging = merging;
    return covered;
  }
  /** Saved when it merges or changes batch state: a view that only grew is the saved one plus later messages, as `load` replays it.
   * The log stays authoritative, so a failed save only warns. */
  private save() {
    if (this.hasHidden) return;
    const failed = (error: unknown) => { this.warn(`Could not save the memory view: ${error instanceof Error ? error.message : String(error)}`); };
    try { void this.enqueue(() => this.store.saveView(JSON.stringify({ parts: this.view.map(p => [p.l, p.i]), merging: this.chat.merging })), failed); }
    catch (error) { failed(error); }
  }
  private push(i: number) {
    const part = { l: 0, i };
    this.chat.push(part); this.compaction.push(part);
    if (!this.hasNode(0, i)) this.unbuilt.add(i);
  }
  get view(): readonly Part[] { return this.chat.parts; }
  /** Cache a displayed summary so repeated renders do not reread it from disk. */
  viewNode(part: Part) {
    const node = this.node(part);
    if (!(node instanceof ColdSummary)) return node;
    const warm = { l: node.l, i: node.i, size: node.size, text: node.text };
    if (this.canPersist(part)) this.tree.set(key(part), warm);
    return warm;
  }
  render(parts: readonly Part[] = this.view) { return `${VIEW_OPEN}${parts.map(p => `${start(p)}+${2 ** p.l}|${flat(this.viewNode(p)?.text ?? (p.l === 0 ? this.unbuiltText(p.i) : UNBUILT))}`).join('\n')}\n</chat>`; }
  get ready() { return this.readyBefore(Infinity); }
  /** Every line of the view that starts before message `before` is summarized, or refused for good. */
  readyBefore(before: number) { return this.view.every(p => start(p) >= before || this.node(p) || p.l === 0 && this.terminal.has(key(p))); }
  get pending() { return this.unbuilt.size; }
  get active() { return this.busy.size; }
  get size() { return this.chat.size; }
  /** Summaries built out of the backlog since it was last empty, and when the next failed one is retried. */
  progress(now = Date.now()) {
    const due = Math.min(...[...this.retryAt.values()].filter(t => t > now));
    return { done: this.peak - this.owed(), total: this.peak, retryIn: Number.isFinite(due) ? due - now : undefined };
  }
  private owed() { return this.hasHidden ? this.unbuilt.size + this.merges.size : this.expectedNodes() - this.tree.size; }
  onChange(listener: () => void) { this.events.on('change', listener); return () => { this.events.off('change', listener); }; }
  /** The view line covering message `at`. */
  covering(at: number) { return this.chat.covering(at); }
  /** The prompt cache has expired: start the batch merge the view put off, if it is over budget. Returns whether the view merged. */
  cool() {
    const merged = this.fit(this.root.length, true);
    if (merged) this.save();
    return merged;
  }
  /** Returns whether the chat's view or batch state changed. */
  private fit(total = this.root.length, cold = false) {
    const merging = this.chat.merging;
    const merged = this.chat.fit(total, false, cold);
    this.compaction.fit(total, merged);
    const owed = this.owed();
    this.peak = owed > 0 ? Math.max(this.peak, owed) : 0;
    this.events.emit('change');
    return merged || merging !== this.chat.merging;
  }
  private schedule() {
    if (this.scheduled || this.stopped) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; this.pump(); });
  }
  private pump() {
    if (this.stopped) return;

    const now = Date.now();
    if (this.quotaCooldownUntil && this.quotaRoute !== this.compress.route?.()) {
      this.quotaCooldownUntil = 0; this.quotaProbing = false; this.retryAt.clear();
    }
    if (now < this.quotaCooldownUntil) {
      this.scheduleRetry(this.quotaCooldownUntil, now);
      if (this.stalled) this.events.emit('change');
      return;
    }
    const probeOnly = this.quotaCooldownUntil > 0;
    if (probeOnly && (this.busy.size > 0 || this.quotaProbing)) return;
    const run = (part: Part) => {
      const id = key(part);
      if (this.busy.has(id) || this.terminal.has(id) || (this.retryAt.get(id) ?? 0) > now) return false;
      if (probeOnly) this.quotaProbing = true;
      const signal = this.controller.signal, route = this.compress.route?.();
      const promise = this.build(part, signal).catch(error => { if (!signal.aborted) return this.handleFailure(part, error, route); })
        .finally(() => { this.busy.delete(id); this.schedule(); this.events.emit('change'); });
      this.busy.set(id, promise);
      return true;
    };

    const mergeFirst = this.chat.merging || this.compaction.merging;
    if (mergeFirst) {
      for (const part of this.merges.values()) {
        if (this.busy.size >= this.jobs) return;
        if (run(part) && probeOnly) return;
      }
    }
    let ahead = 0;
    for (const i of this.unbuilt) {
      if (this.terminal.has(i)) continue;
      if (ahead++ === this.jobs) break;
      if (this.busy.size >= this.jobs) return;
      if (!this.flushing && this.awaitingResult(i)) continue;
      if (run({ l: 0, i }) && probeOnly) return;
    }
    if (!mergeFirst) {
      for (const part of this.merges.values()) {
        if (this.busy.size >= this.jobs) return;
        if (run(part) && probeOnly) return;
      }
    }

    const deadlines = [...this.retryAt.values()].filter(t => t > now && Number.isFinite(t));
    if (deadlines.length) this.scheduleRetry(Math.min(...deadlines), now);
    if (this.stalled) this.events.emit('change');
  }
  /** Schedules a wakeup at `at`, replacing any later pending timer so an earlier quota/retry deadline is never shadowed. */
  private scheduleRetry(at: number, now = Date.now()) {
    if (this.stopped || (this.retryTimer && at >= this.retryTimerAt)) return;
    clearTimeout(this.retryTimer);
    this.retryTimerAt = at;
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.retryTimerAt = Infinity; this.schedule(); }, Math.max(1, at - now));
  }
  private async handleFailure(part: Part, error: unknown, route?: string) {
    if (this.stopped) return;
    this.quotaProbing = false;
    const id = key(part), refused = isPolicyRefusal(error);
    this.lastError = refused ? 'Summary blocked by policy refusal; explicit retry required.'
      : error instanceof Error ? error.message : String(error);
    if (!this.reported.has(id)) { this.reported.add(id); this.warn(`Compactor ${start(part)}+${2 ** part.l}: ${this.lastError}`); }
    if (refused) {
      this.terminal.set(id, POLICY_REFUSAL); this.retryAt.delete(id); this.retried.delete(id);
      if (this.canPersist(part)) await this.writeTerminal(part, 'terminal'); else this.temporaryRefusals.add(id);
      this.queueParent(part);
    } else {
      const now = Date.now(), quota = quotaError(this.lastError, now);
      if (quota) {
        if (route !== this.compress.route?.()) return;
        this.quotaRoute = route;
        const delay = quota.retryAt ? Math.min(Math.max(quota.retryAt - now, QUOTA_BACKOFF_MIN_MS), QUOTA_BACKOFF_MAX_MS) : QUOTA_BACKOFF_MIN_MS;
        this.quotaCooldownUntil = Math.max(this.quotaCooldownUntil, now + delay);
        this.retryAt.set(id, this.quotaCooldownUntil);
        this.scheduleRetry(this.quotaCooldownUntil, now);
        return;
      }
      this.quotaCooldownUntil = 0;
      this.retryAt.set(id, this.retryMs ? now + this.retryMs : Infinity);
      if (this.retryMs) this.scheduleRetry(now + this.retryMs, now);
    }
  }
  /** Nothing is being built, nothing more can start, and a failed or explicitly blocked node prevents progress. */
  private get stalled() { return this.busy.size === 0 && !this.scheduled && (this.retryAt.size > 0 || this.terminal.size > 0); }
  /** The results logged for a run of parallel calls follow it in call order: tool A, tool B, echo A, echo B. */
  private resultEntry(i: number) {
    let first = i, last = i;
    while (this.root[first - 1]?.kind === 'tool') first--;
    while (this.root[last + 1]?.kind === 'tool') last++;
    const echo = this.root[last + 1 + i - first];
    return echo?.kind === 'echo' && !this.isHidden(echo.i) ? echo : undefined;
  }
  private resultOf(i: number) { return this.resultEntry(i)?.text; }
  /** Rewrites, through the compactor, each shown line for which `stale` returns a note (what to drop); the new text is appended
   * as a revision record, so it wins on load too. Returns how many lines changed. Used once to clean closed conflicts. */
  async revise(stale: (text: string) => string | undefined, signal: AbortSignal = this.controller.signal) {
    if (this.hasHidden) return 0;
    const projection = this.controller.signal;
    let changed = 0;
    for (const part of [...this.view]) {
      const node = this.node(part), note = node && stale(node.text);

      if (!node || this.isRefused(part) || note === undefined || part.l === 0 && node.text === `${this.root[part.i].kind}: ${this.root[part.i].text}`) continue;
      let text = (await this.compress({ context: `${VIEW_OPEN}</chat>`, source: node.text, part, revise: note }, signal)).trim();
      if (text && part.l === 0) text = labeled(this.root[part.i].kind, text);
      if (projection.aborted) break;
      if (!text || text === node.text || this.stopped) continue;
      const revised: Summary = { ...part, text, size: lineBytes(text), revised: true };
      const written = this.enqueue(() => this.store.appendNode(revised), error => { throw error; });
      if (written) await written;
      this.tree.set(key(part), { ...part, text, size: revised.size });
      this.chat.resized(part, revised.size - node.size); this.compaction.resized(part, revised.size - node.size);
      changed++;
    }
    return changed;
  }
  /** A call's summary waits for its result, while only calls and results follow it. */
  private awaitingResult(i: number) {
    if (this.root[i].kind !== 'tool' || this.resultOf(i) !== undefined) return false;
    for (let j = i + 1; j < this.root.length; j++) if (this.root[j].kind !== 'tool' && this.root[j].kind !== 'echo') return false;
    return true;
  }
  private hasOriginInRange(from: number, to: number) {
    for (let i = from; i < to && i < this.root.length; i++) {
      const entry = this.root[i];
      if (entry instanceof ColdEntry ? this.cold.hasOrigin(i) : !!entry.origin) return true;
    }
    return false;
  }
  /** The local days each half of a node was written, in order; a call's own day runs on to the day its result arrived. */
  private writtenDays(part: Part, result?: { date: string }): [string, string][] {
    const day = (date: string) => localDay(new Date(date));
    const lines = part.l ? [0, 1].map(offset => ({ l: part.l - 1, i: 2 * part.i + offset })) : [part];
    return lines.map(line => [day(this.root[start(line)].date), day((result ?? this.root[end(line) - 1]).date)]);
  }
  private async build(part: Part, signal: AbortSignal) {
    const leaf = part.l === 0 ? this.root[part.i] : undefined;
    const leafText = leaf ? (leaf.kind === 'echo' ? scrubSecrets(leaf.text) : leaf.text) : '';
    const halves = () => [0, 1].map(offset => this.text({ l: part.l - 1, i: 2 * part.i + offset })).join('\n');
    const source = leaf ? `${leaf.kind}: ${leafText}` : halves();
    const before = this.nodeSize(part.l, part.i);
    let refused = false;
    const mergeSource = part.l > 0 ? [0, 1].map(offset => flat(this.text({ l: part.l - 1, i: 2 * part.i + offset }))).join('\n')
      : leaf?.kind === 'echo' ? cap(source) : source;
    const rawResult = leaf?.kind === 'tool' && !this.withheld(this.resultEntry(part.i)?.i ?? -1) ? this.resultOf(part.i) : undefined;
    const result = rawResult === undefined ? undefined : scrubSecrets(rawResult);
    const call = part.l === 0 ? this.callOf(part.i) : undefined;
    const compressed = () => this.compress({ context: this.compactionView(part), source: mergeSource, part,
      historical: this.hasOriginInRange(start(part), end(part)),
      days: this.writtenDays(part, result === undefined ? undefined : this.resultEntry(part.i)),
      ...(result === undefined ? {} : { result: cap(result, RESULT) }),
      ...(call ? { call: { i: call.i, text: cap(`tool: ${call.text}`, 4000) } } : {}) }, signal);
    let text = bytes(source) <= NODE ? source : (await compressed().catch(error => {
      if (!part.l || !isPolicyRefusal(error)) throw error;
      refused = true;
      return refusedMerge(mergeSource);
    })).trim();

    if (text && part.l === 0 && text !== source) text = labeled(this.root[part.i].kind, text);
    if (signal.aborted) return;
    if (!text) throw new Error('Compactor returned an empty summary.');
    if (part.l && halves() !== source) return;
    const node = { ...part, text, size: lineBytes(text) };

    const record: Summary = { ...node, ...(before === undefined ? {} : { revised: true }), ...(refused ? { refused } : {}) };
    if (this.canPersist(part)) {
      const written = this.enqueue(() => this.store.appendNode(record), error => { throw error; });
      if (written) await written;
      this.tree.set(key(part), node);
      this.markRefused(part, refused); this.outdated.delete(key(part));
      if (before !== undefined || this.retried.has(part.i) && !part.l) this.outdate(parentOf(part));
    } else this.projected.set(key(part), record);
    if (before !== undefined) { this.chat.resized(part, node.size - before); this.compaction.resized(part, node.size - before); }
    if (signal.aborted) return;
    this.quotaCooldownUntil = 0; this.quotaProbing = false;
    this.retryAt.delete(key(part)); this.merges.delete(key(part));
    const parent = parentOf(part), answered = !part.l && this.retried.has(part.i);
    if (answered && this.canPersist(part)) this.retried.delete(part.i);
    if ((answered || before !== undefined) && this.hasNode(parent.l, parent.i)) this.merges.set(key(parent), parent);
    else this.queueParent(part);
    if (!part.l) {
      const wasUnbuilt = this.unbuilt.delete(part.i); this.chat.built(part.i); this.compaction.built(part.i);
      const leafEntry = this.root[part.i];
      if (wasUnbuilt && Object.getOwnPropertyDescriptor(leafEntry, 'text')?.writable)
        this.unbuiltHotBytes = Math.max(0, this.unbuiltHotBytes - bytes(leafEntry.text));
      this.chillHot();
    }
    if (!this.retryAt.size && !this.terminal.size) this.lastError = undefined;
    if (this.fit()) this.save();
    this.chillUnshownTree();
  }
  /** The tool call a result answers: a run of calls is followed by their results in the same order. A result that doesn't
   * start with the call's tool name (an `Agent error`, an odd import) has none. */
  private callOf(i: number) {
    if (this.root[i].kind !== 'echo') return;
    let results = i;
    while (this.root[results - 1]?.kind === 'echo') results--;
    let calls = results;
    while (this.root[calls - 1]?.kind === 'tool') calls--;
    const call = calls + i - results < results ? this.root[calls + i - results] : undefined;
    return call && !this.withheld(call.i) && !this.isHidden(call.i) && this.root[i].text.startsWith(`${call.text.split(' ', 1)[0]}:`) ? call : undefined;
  }
  /** The compactions' view ends before the first unbuilt line so an unbuilt placeholder cannot distort a summary. */
  private compactionView(part: Part) {
    const boundary = part.l === 0 ? start(part) : end(part), lines: string[] = [];
    for (const p of this.compaction.parts) {
      if (end(p) > boundary) break;
      if (p.l === 0 && this.terminal.has(p.i) || this.insideRefused(p)) continue;
      if (!this.node(p)) break;
      lines.push(`${start(p)}+${2 ** p.l}|${flat(this.text(p))}`);
    }
    return `${VIEW_OPEN}${lines.join('\n')}\n</chat>`;
  }
  private insideRefused(part: Part) {
    if (this.refusedMerges.size || this.projected.size) for (let p = part; p.l < MAX_TREE_LEVEL; p = parentOf(p)) if (this.isRefused(p)) return true;
    return false;
  }
  private settled(l: number, i: number) { return this.hasNode(l, i) || l === 0 && this.terminal.has(i); }
  private queueParentPart(l: number, i: number) {
    const pL = l + 1, pI = Math.floor(i / 2);
    const span = 2 ** pL, pStart = pI * span;
    if (!this.isHidden(pStart, pStart + span) && !this.hasNode(pL, pI) && this.settled(l, 2 * pI) && this.settled(l, 2 * pI + 1)) {
      this.merges.set(pL * 2 ** 40 + pI, { l: pL, i: pI });
    }
  }
  private queueParent({ l, i }: Part) {
    this.queueParentPart(l, i);
  }
  /** A 'turn' waits until every part of the view is built, or until everything pending has failed: it then goes on with placeholders
   * for the missing lines, `lastError` says why, and failed nodes stay available for retry. 'tree' waits through retryable failures,
   * but rejects if a policy refusal makes the complete tree impossible. As in the recipe, the view may run over budget until pending
   * merges land. 'ahead' (imports) waits until a new message's node would start at once. Due merges count too: messages go first, so
   * a steady stream of them would otherwise take every worker and the views could never merge; it rejects if a policy refusal leaves
   * no work that can make the threshold. */
  private isWaitBlocked(until: 'turn' | 'tree' | 'ahead') {
    return this.terminal.size > 0 && (until === 'tree'
      || until === 'ahead' && this.busy.size === 0 && !this.scheduled && !this.retryTimer);
  }
  /** `graceMs` (turn only): past it, a turn stops waiting for summaries of single messages, which it shows as not summarized yet
   * (zoomable); a merged line still waits, since its placeholder would hide several. `before` (turn only): lines from that message
   * on are not waited for, because the request holds those messages whole. */
  async settle(signal?: AbortSignal, until: 'turn' | 'tree' | 'ahead' = 'turn', graceMs?: number, before = Infinity): Promise<void> {
    let graceOver = false;
    const done = () => until === 'tree' ? this.ready && this.busy.size === 0 && (this.hasHidden ? this.owed() === 0 : this.tree.size === this.expectedNodes())
      : until === 'ahead' ? this.unbuilt.size + this.merges.size < this.jobs
      : this.readyBefore(before) || this.stalled || graceOver && this.view.every(p => p.l === 0 || this.node(p));
    const blockedError = () => new Error('Memory wait blocked by policy refusal; explicit retry required.');
    if (done()) return;
    if (this.stopped || signal?.aborted) throw new Error('Memory wait cancelled.');
    if (this.isWaitBlocked(until)) throw blockedError();
    const flush = until !== 'ahead';
    if (flush) { this.flushing++; this.schedule(); }
    await new Promise<void>((resolve, reject) => {
      const timer = until === 'turn' && graceMs !== undefined ? setTimeout(() => { graceOver = true; check(); }, graceMs) : undefined;
      const cleanup = () => { clearTimeout(timer); if (flush) this.flushing--; this.events.off('change', check); signal?.removeEventListener('abort', abort); };
      const abort = () => { cleanup(); reject(new Error('Memory wait cancelled.')); };
      const check = () => {
        if (this.stopped) abort();
        else if (done()) { cleanup(); resolve(); }
        else if (this.isWaitBlocked(until)) { cleanup(); reject(blockedError()); }
      };
      this.events.on('change', check); signal?.addEventListener('abort', abort, { once: true }); check();
    });
  }
  private expectedNodes() {
    let count = 0;
    for (let n = this.root.length; n > 0; n = Math.floor(n / 2)) count += n;
    return count;
  }
  /** Messages id..to-1, which are no single line of the tree: the lines of the aligned blocks that cover them. */
  private zoomUnaligned(id: number, to: number, offset?: number): string {
    if (this.isHidden(id, to)) throw new Error('This range contains hidden messages.');
    return alignedBlocks(id, to).map(block => {
      if (block.n > 1 || offset !== undefined) return this.zoom(block.id, block.n, offset);
      const node = this.node({ l: 0, i: block.id });
      if (!node && !this.withheld(block.id)) throw new Error('This range is not summarized yet.');
      return `${block.id}+1|${flat(node?.text ?? this.unbuiltText(block.id))}`;
    }).join('\n');
  }
  /** n = 1 gives the message whole, or, when it is longer than `limit` or `offset` is given, the page of up to `limit` characters from `offset`. */
  zoom(id: number, n: number, offset?: number, limit?: number) {
    if (!Number.isSafeInteger(id) || id < 0 || !Number.isSafeInteger(n) || n < 1 || id >= this.root.length) throw noLine(id, n, this.root.length);
    const to = Math.min(id + n, this.root.length);
    n = to - id;
    if (id % n || !Number.isInteger(Math.log2(n))) return this.zoomUnaligned(id, to, offset);
    if (this.isHidden(id, to)) throw new Error('This range contains hidden messages.');
    if (n === 1) {
      const { kind, text } = this.root[id], page = Math.min(limit ?? PAGE, PAGE);
      if (!Number.isSafeInteger(page) || page < 1) throw new Error('limit must be a positive integer.');
      if (offset === undefined && text.length <= page) return `${id}+1|${kind}: ${text}`;
      if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset >= Math.max(1, text.length)))
        throw new Error(`Message ${id} has ${text.length} characters; offset must be 0 to ${Math.max(0, text.length - 1)}.`);

      const from = /[\udc00-\udfff]/.test(text[offset ?? 0] ?? '') ? (offset ?? 0) - 1 : offset ?? 0;
      let to = Math.min(text.length, from + page);

      if (to < text.length && /[\ud800-\udbff]/.test(text[to - 1])) to += to - 1 === from ? 1 : -1;
      const hint = text.length <= PAGE ? `\n[note: this message is only ${text.length.toLocaleString('en-US')} characters and fits in one zoom; offset/limit are for messages over ${PAGE.toLocaleString('en-US')}]` : '';
      return `${id}+1|${kind}: ${text.slice(from, to)}\n[showing characters ${from}-${to} of ${text.length}${to < text.length ? `; next page: offset ${to}` : ''}]${hint}`;
    }
    if (offset !== undefined) throw new Error('offset and limit page one message: use them with n = 1.');
    const l = Math.log2(n) - 1, i = 2 * id / n;
    return [0, 1].map(offset => {
      const part = { l, i: i + offset }, node = this.node(part);
      if (!node && (l || !this.withheld(part.i))) throw new Error('This range is not summarized yet.');
      return `${start(part)}+${2 ** l}|${flat(node?.text ?? this.unbuiltText(part.i))}`;
    }).join('\n');
  }
  /** Reads message texts one after another for a long scan, giving the event loop a turn every 5 ms, so even several scans at
   * once hold it briefly. `dayFiles` reads old texts a day file at a time, which pays when most lines are wanted. The memory can change meanwhile: a scan fixes its end first and drops messages hidden by the time it ends. */
  scanTexts(signal?: AbortSignal, candidate?: (line: string) => boolean, dayFiles = true) {
    const cold = dayFiles ? this.store.scanReader?.(candidate) : undefined;
    let started = performance.now();
    return async (i: number) => {
      if (performance.now() - started >= 5) {
        await yieldLoop();
        signal?.throwIfAborted();
        started = performance.now();
      }
      const entry = this.root[i];
      return cold && entry instanceof ColdEntry ? cold(i) : entry.text;
    };
  }
  /** Original messages containing `text`, ignoring case, newest first, older than message `before`. Never summaries,
   * nor the logged zoom/search calls and results, which only copy memory. Tree changes do not affect original-message hits. */
  async search(text: string, before = this.root.length, signal?: AbortSignal) {
    const needle = text.toLowerCase(), limit = Math.min(before, this.root.length);
    const hits = await this.hitIndexes(needle, limit, signal), page: Entry[] = [];
    for (let k = hits.length - 1; k >= 0; k--) if (hits[k] < limit && !this.isHidden(hits[k])) page.push(this.root[hits[k]]);
    return page;
  }
  /** Ascending indexes of the messages containing `needle`. History is append-only, so a retained query is extended over
   * the messages added since it last ran instead of being rescanned; a query too broad to retain scans only below `limit`.
   * Each search extends its own copy, so searches for the same text at once never record a hit twice. */
  private async hitIndexes(needle: string, limit: number, signal?: AbortSignal): Promise<readonly number[]> {
    const retained = needle.length > 0 && needle.length <= SEARCH_CACHE_QUERY_CHARS;
    const held = retained ? this.searchCache.get(needle) : undefined;
    const index: HitIndex = { scanned: held?.scanned ?? 0, hits: [...held?.hits ?? []] };
    await this.extendHits(needle, index, retained ? this.root.length : limit, signal);
    if (retained) this.retainHits(needle, index);
    return index.hits;
  }
  private async extendHits(needle: string, index: HitIndex, end: number, signal?: AbortSignal) {
    const mayHold = end - index.scanned >= NATIVE_SEARCH_MIN ? await this.store.linesHolding?.(needle, signal) : undefined;
    const read = mayHold ? this.scanTexts(signal, undefined, false) : this.scanTexts(signal, lineMayHold(needle));
    for (let i = index.scanned; i < end; i++) {
      this.scans++;
      if (mayHold) {
        if (i % LOOKUPS_PER_TURN === 0) await yieldLoop();
        if (this.root[i] instanceof ColdEntry && !mayHold(i)) continue;
      }
      const text = await read(i);
      if (text !== undefined && !isMemoryCopy(this.root[i].kind, text) && text.toLowerCase().includes(needle)) index.hits.push(i);
    }
    index.scanned = Math.max(index.scanned, end);
  }
  /** Keeps the query most recently used, evicting the least recent queries past the query and total-index budgets. */
  private retainHits(needle: string, index: HitIndex) {
    this.searchCache.delete(needle);
    if (index.hits.length > SEARCH_CACHE_HITS) return;
    this.searchCache.set(needle, index);
    const retainedHits = () => [...this.searchCache.values()].reduce((sum, held) => sum + held.hits.length, 0);
    while (this.searchCache.size > SEARCH_CACHE_QUERIES || retainedHits() > SEARCH_CACHE_HITS) {
      const oldest = this.searchCache.keys().next().value;
      if (oldest === undefined || oldest === needle) break;
      this.searchCache.delete(oldest);
    }
  }
  date(id: number) {
    if (!Number.isSafeInteger(id) || !this.root[id]) throw new Error(`No message ${id}. ${messageScope(this.root.length)}${this.root.length ? '.' : ''}`);
    return new Date(this.root[id].date).toString();
  }
  async close(reason: 'reload' | 'shutdown' | 'import' | 'memory_close' = 'memory_close') {
    this.stopped = true; this.controller.abort(new DOMException(reason, 'AbortError')); clearTimeout(this.retryTimer); this.retryTimer = undefined; this.retryTimerAt = Infinity;
    this.events.emit('change'); await Promise.allSettled(this.busy.values()); await this.writing;
    this.searchCache.clear(); this.store.close?.();
  }
}
