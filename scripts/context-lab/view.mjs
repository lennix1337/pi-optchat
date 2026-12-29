#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const USAGE = `How much of what the agent used from memory was in sight, for each view size and kept-turns limit.
node scripts/context-lab/view.mjs --profile NAME [--days 7] --case LOW:HIGH:WEIGHT:CARRY[:MINUTES] [--case ...]
LOW and HIGH in KB, CARRY in K tokens (0 keeps no turn), WEIGHT is the merge weight (memory.ts SIZE_WEIGHT). Reads only; about 30 s and 2 GB for a week.`;
const { values: given } = parseArgs({ options: { profile: { type: 'string' }, days: { type: 'string', default: '7' }, case: { type: 'string', multiple: true }, help: { type: 'boolean' } } });
if (given.help || !given.profile || !given.case) { console.log(USAGE); process.exit(given.help ? 0 : 2); }
const dir = join(process.env.OPTCHAT_HOME ?? join(homedir(), '.optchat'), 'profiles', given.profile), DAY = 864e5;
const since = new Date(Date.now() - Number(given.days) * DAY).toISOString().slice(0, 10), COLD_MS = 270_000, TERMS_FROM = 20_000;
const lines = file => readFileSync(file, 'utf8').split('\n').filter(Boolean), days = folder => readdirSync(join(dir, folder)).filter(name => name.endsWith('.jsonl')).sort();
const messages = []; let first;
for (const name of days('main').filter(name => name.slice(0, 10) >= since)) for (const line of lines(join(dir, 'main', name))) {
  const entry = JSON.parse(line); first ??= entry.i; messages[entry.i - first] = { kind: entry.kind, text: entry.text, at: Date.parse(entry.date) };
}
const key = (level, index) => level * 2 ** 40 + index, nodes = new Map(), sizes = new Map();
for (const name of days('tree')) for (const line of lines(join(dir, 'tree', name))) {
  const head = /^\{"l":(\d+),"i":(\d+)/.exec(line); if (!head) continue;
  const level = Number(head[1]), index = Number(head[2]);
  if (name.slice(0, 10) < since && (index + 1) * 2 ** level < first - 60_000 && level < 6) continue;
  const { text } = JSON.parse(line); if (text) nodes.set(key(level, index), text.replace(/[\r\n]+/g, ' '));
}
const built = (level, index) => nodes.has(key(level, index));
const textOf = (level, index) => nodes.get(key(level, index)) ?? (level ? '' : (messages[index - first]?.text ?? '').replace(/\s+/g, ' ').slice(0, 400));
const sizeOf = (level, index) => { const id = key(level, index); let size = sizes.get(id); if (size === undefined) sizes.set(id, size = Buffer.byteLength(textOf(level, index)) + String(index * 2 ** level).length + String(2 ** level).length + 3); return size; };

class View {
  parts = []; size = 0;
  constructor(low, high, weight, count) {
    Object.assign(this, { low, high, weight });
    for (let at = 0; at < count;) {
      let level = 0;
      for (let k = 18; k > 0; k--) if (at % 2 ** k === 0 && at + 2 ** k <= count && built(k, at / 2 ** k) && count - at > 2 ** k * 6) { level = k; break; }
      this.push(level, at / 2 ** level); at += 2 ** level;
    }
    this.merge(count);
  }
  push(level, index) { this.parts.push([level, index]); this.size += sizeOf(level, index); }
  fit(count, cold) { if (this.size > (cold ? this.high : this.high * 1.5)) this.merge(count); }
  merge(count) {
    if (this.size <= this.low) return;
    const list = this.parts.map(([level, index]) => ({ level, index, live: true })), heap = [];
    list.forEach((node, k) => { node.before = list[k - 1]; node.after = list[k + 1]; });
    const sooner = (a, b) => a.due > b.due || a.due === b.due && a.start < b.start;
    const add = (a, b) => {
      if (!a || !b || a.level !== b.level || a.index % 2 || b.index !== a.index + 1 || !built(a.level + 1, a.index / 2)) return;
      heap.push({ a, b, due: (count - (b.index + 1) * 2 ** a.level + 1) / 2 ** (a.level * this.weight), start: a.index * 2 ** a.level });
      for (let k = heap.length - 1; k;) { const up = (k - 1) >> 1; if (!sooner(heap[k], heap[up])) break; [heap[k], heap[up]] = [heap[up], heap[k]]; k = up; }
    };
    const take = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) { heap[0] = last; for (let k = 0; ;) { let child = 2 * k + 1; if (child >= heap.length) break; if (child + 1 < heap.length && sooner(heap[child + 1], heap[child])) child++; if (!sooner(heap[child], heap[k])) break; [heap[k], heap[child]] = [heap[child], heap[k]]; k = child; } }
      return top;
    };
    for (const node of list) add(node, node.after);
    let head = list[0];
    while (this.size > this.low && heap.length) {
      const { a, b } = take(); if (!a.live || !b.live) continue;
      a.live = b.live = false;
      const merged = { level: a.level + 1, index: a.index / 2, live: true, before: a.before, after: b.after };
      if (merged.before) merged.before.after = merged; else head = merged;
      if (merged.after) merged.after.before = merged;
      this.size += sizeOf(merged.level, merged.index) - sizeOf(a.level, a.index) - sizeOf(b.level, b.index); add(merged.before, merged); add(merged, merged.after);
    }
    this.parts = []; for (let node = head; node; node = node.after) this.parts.push([node.level, node.index]);
  }
  text() { return this.parts.map(([level, index]) => textOf(level, index)).join('\n').toLowerCase(); }
}

const TERM = /#\d{2,5}\b|\bc_[0-9a-f]{6}\b|[\w.~-]*\/[\w./-]{5,}[\w]|\b[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z]{4,}\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,10}\b/g;
const terms = text => new Set([...text.slice(0, TERMS_FROM).matchAll(TERM)].map(match => match[0].toLowerCase().replace(/^[./~-]+|[.]$/g, '')).filter(term => term.length >= 4 && term.length < 90));
const always = ['AGENTS.md', 'SELF.md', 'commitments.json', 'mission.md'].map(name => join(dir, name)).filter(existsSync).map(file => readFileSync(file, 'utf8').toLowerCase()).join('\n');
const byMessage = messages.map(message => message ? terms(message.text) : new Set()), common = new Map(), seen = new Map(), turns = [];
for (const set of byMessage) for (const term of set) common.set(term, (common.get(term) ?? 0) + 1);
const MACHINE = /^\[(gitwatch|OptChat|shell|machine|Subagent)|^Shell |^<|heartbeat/i, warm = Math.floor(messages.length / 4); let turn;
messages.forEach((message, i) => {
  if (!message) return;
  if (message.kind === 'user') { turn = { at: i, used: [], known: new Set(byMessage[i]), looked: new Map(), his: !MACHINE.test(message.text) }; if (i >= warm) turns.push(turn); }
  else if (turn && (message.kind === 'echo' || message.kind === 'work')) {
    const lookup = message.kind === 'echo' && /^(zoom|search)\b/.test(message.text);
    for (const term of byMessage[i]) if (!lookup) turn.known.add(term); else if (!turn.looked.has(term) && seen.get(term) < turn.at) turn.looked.set(term, true);
  } else if (turn) for (const term of byMessage[i]) {
    if (turn.known.has(term)) continue;
    turn.known.add(term);
    if (!turn.looked.has(term) && !(seen.get(term) < turn.at) || common.get(term) > 400 || always.includes(term)) continue;
    turn.used.push({ term, looked: turn.looked.has(term) });
  }
  for (const term of byMessage[i]) seen.set(term, i);
});
const plain = messages.map(message => message ? (message.kind === 'user' || message.kind === 'talk' ? message.text : message.text.slice(0, 16_000)).toLowerCase() : '');
console.log(`${turns.length} turns, ${turns.reduce((sum, { used }) => sum + used.length, 0)} names, paths and ids taken from memory`);
for (const spec of given.case) {
  const [low, high, weight, carry, minutes = 4.5] = spec.split(':').map(Number), view = new View(low * 1000, high * 1000, weight, first);
  const all = [0, 0], his = [0, 0], looked = [0, 0]; let next = 0, last = 0, from = 0, shown = '', kept = 0;
  messages.forEach((message, i) => {
    if (turns[next]?.at === i) {
      const gap = message.at - last; let tail = 0;
      for (let k = from; k < i && tail <= carry * 4000; k++) tail += plain[k].length;
      if (carry && shown && tail <= carry * 4000 && gap <= minutes * 60_000) kept++;
      else { view.fit(first + i, gap > COLD_MS); from = i; shown = view.text(); }
      const sight = `${shown}\n${plain.slice(from, i).join('\n')}`, { used, his: mine } = turns[next++];
      for (const { term, looked: fetched } of used) { const hit = sight.includes(term); for (const [tally, counts] of [[all, true], [his, mine], [looked, fetched]]) if (counts) { tally[1]++; tally[0] += hit; } }
    }
    if (message) { view.push(0, first + i); view.fit(first + i + 1, false); last = message.at; }
  });
  const share = ([hits, total]) => `${(100 * hits / Math.max(1, total)).toFixed(1)}%`;
  console.log(`${spec}: in sight ${share(all)}, in his turns ${share(his)}, of what it had to look up ${share(looked)}; ${kept} of ${turns.length} turns went on`);
}
