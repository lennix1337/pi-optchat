#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const USAGE = `What the main agent's real turns would have cost, for each view size, kept-turns limit and turn refresh cap.
node scripts/context-lab/cost.mjs [--days 4] --case VIEW:CARRY:REFRESH [--case ...]
VIEW in KB, CARRY and REFRESH in K tokens. Input side only, at the list prices of Pi's models-store.json. An estimate: compare cases, do not read it as a bill.`;
const { values: given } = parseArgs({ options: { days: { type: 'string', default: '4' }, case: { type: 'string', multiple: true }, help: { type: 'boolean' } } });
if (given.help || !given.case) { console.log(USAGE); process.exit(given.help ? 0 : 2); }
const agent = join(homedir(), '.pi', 'agent'), WARM_S = 270, HEAD = 24_000, STATE = 18_000, BRIEF = 10_000, GO_ON = 2500, CHARS = 2;
const prices = new Map(), collect = value => {
  if (!value || typeof value !== 'object') return;
  if (typeof value.id === 'string' && value.cost?.cacheWrite > 0) prices.set(value.id, value.cost);
  Object.values(value).forEach(collect);
};
collect(JSON.parse(readFileSync(join(agent, 'models-store.json'), 'utf8')));
const size = ({ content }) => typeof content === 'string' ? content.length : (content ?? []).reduce((sum, block) => sum + (block.type === 'text' ? block.text.length : block.type === 'thinking' ? block.thinking.length : block.type === 'toolCall' ? JSON.stringify(block.arguments).length + 40 : 4800), 0);
const files = readdirSync(join(agent, 'sessions'), { recursive: true }).filter(name => name.endsWith('.jsonl')).map(name => join(agent, 'sessions', name))
  .map(file => ({ file, at: statSync(file).mtimeMs })).filter(({ at }) => Date.now() - at < Number(given.days) * 864e5).sort((a, b) => a.at - b.at);
const turns = []; let last;
for (const { file } of files) {
  let pending = 0, fresh = true, his = false, turn;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    let entry; try { entry = JSON.parse(line); } catch { continue; }
    const message = entry.message ?? entry;
    if (message.role === 'assistant') {
      if (fresh) turns.push(turn = { model: message.model, gap: last ? message.timestamp / 1000 - last : Infinity, steps: [], his });
      fresh = message.stopReason === 'stop'; if (fresh) his = false;
      turn.steps.push(pending / CHARS); pending = size(message); last = Date.parse(entry.timestamp) / 1000;
    } else if (message.role === 'toolResult' || message.role === 'user' || message.role === 'custom' || entry.type === 'custom_message') { pending += size(message); his ||= message.role === 'user'; }
  }
}
const priced = turns.filter(({ model }) => prices.has(model));
console.log(`${priced.length} turns, ${priced.reduce((sum, { steps }) => sum + steps.length, 0)} calls`);
for (const spec of given.case) {
  const [viewKB, carryK, refreshK] = spec.split(':').map(Number), view = viewKB * 1000 / CHARS, carry = carryK * 1000, refresh = refreshK * 1000;
  let usd = 0, wrote = 0, seen = 0, calls = 0, cuts = 0, kept = 0, tail = 0, model, brief = false;
  for (const turn of priced) {
    const { cacheRead, cacheWrite } = prices.get(turn.model), goesOn = carry && turn.gap < WARM_S && model === turn.model && tail <= carry && !(brief && turn.his);
    let write = GO_ON;
    if (goesOn) kept++; else { tail = 0; brief = !turn.his; write = STATE + (model === turn.model ? 0 : brief ? BRIEF : view); }
    const base = HEAD + (brief ? BRIEF : view); usd += write * cacheWrite / 1e6; wrote += write; model = turn.model;
    for (const step of turn.steps) {
      tail += step; write = step;
      if (tail > refresh) { cuts++; write = 9000 + Math.min(tail / 4, 9000) + step; tail = step; }
      usd += (write * cacheWrite + (base + tail) * cacheRead) / 1e6; wrote += write; seen += base + tail; calls++;
    }
  }
  console.log(`${spec}: US$${usd.toFixed(0)}, wrote ${(wrote / 1e6).toFixed(0)}M tokens, average context ${(seen / calls / 1000).toFixed(0)}K, ${cuts} mid-turn cuts, ${kept} turns went on`);
}
