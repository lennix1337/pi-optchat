#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createCompressor, type ModelChoice } from '../../src/compactor.ts';
import { LEAN_PROMPT } from '../../src/recipe-prompt.ts';
import type { Compression } from '../../src/memory.ts';
import { realChoice } from '../../src/model-family.ts';

const USAGE = `Which model writes the most faithful memory summaries: each writes the same real ones and a judge, not told who wrote which, counts errors against the source.
node --experimental-transform-types scripts/context-lab/summaries.ts --profile NAME --writer MODEL:THINKING [--writer ...] [--items 60] [--deep] [--judge opus] [--seed 7]
--deep takes only summaries of 16 messages or more. It calls the models: with 3 writers and 120 items, about US$5 at list price and 3 minutes. It writes nothing.
Read "serious" and "missing" over at least 100 items: 20 or 30 swing by chance. A judge of the same family as a writer may favour it.`;
const { values: given } = parseArgs({ options: { profile: { type: 'string' }, writer: { type: 'string', multiple: true }, items: { type: 'string', default: '60' }, deep: { type: 'boolean' },
  judge: { type: 'string', default: 'opus' }, seed: { type: 'string', default: '7' }, help: { type: 'boolean' } } });
if (given.help || !given.profile || !given.writer) { console.log(USAGE); process.exit(given.help ? 0 : 2); }
type Message = { i: number; kind: string; text: string; date: string };
type Line = { l: number; i: number; text: string };
const dir = join(process.env.OPTCHAT_HOME ?? join(homedir(), '.optchat'), 'profiles', given.profile), LATEST_DAYS = 5, LANES = 14, LONG = 560, DEEP = 4;
const read = <T>(folder: string) => readdirSync(join(dir, folder)).filter(name => name.endsWith('.jsonl')).sort().slice(-LATEST_DAYS)
  .flatMap(name => readFileSync(join(dir, folder, name), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as T));
const messages = new Map(read<Message>('main').map(entry => [entry.i, entry]));
const lines = new Map(read<Line>('tree').filter(entry => entry.text).map(entry => [`${entry.l}:${entry.i}`, entry]));
const flat = (text: string) => text.replace(/[\r\n]+/g, ' '), day = (i: number) => new Date(messages.get(i)!.date).toLocaleDateString('en-CA');
let seed = Number(given.seed);
const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
const halves = ({ l, i }: Line) => [lines.get(`${l - 1}:${2 * i}`), lines.get(`${l - 1}:${2 * i + 1}`)].filter(half => half !== undefined);
const whole = ({ l, i }: Line) => messages.has(i * 2 ** l) && messages.has((i + 1) * 2 ** l - 1);
const longMerge = (line: Line) => halves(line).length === 2 && halves(line).reduce((sum, half) => sum + half.text.length, 0) > LONG;
const longWords = ({ kind, text }: Message) => kind !== 'tool' && kind !== 'echo' && text.length > LONG;
const usable = [...lines.values()].filter(line => whole(line) && (line.l ? longMerge(line) && (!given.deep || line.l >= DEEP) : !given.deep && longWords(messages.get(line.i)!)));
const items = Array.from({ length: Math.min(Number(given.items), usable.length) }, () => usable.splice(Math.floor(random() * usable.length), 1)[0]!);
const request = (line: Line): Compression => {
  const from = line.i * 2 ** line.l, half = 2 ** line.l / 2, message = messages.get(from)!, context = '<chat>\n</chat>', part = { l: line.l, i: line.i };
  if (!line.l) return { context, part, source: `${message.kind}: ${message.text.slice(0, 20_000)}`, days: [[day(from), day(from)]] };
  return { context, part, source: halves(line).map(({ text }) => flat(text)).join('\n'), days: [[day(from), day(from + half - 1)], [day(from + half), day(from + 2 * half - 1)]] };
};
const registry = new ModelRegistry(await ModelRuntime.create()), judge = registry.find('anthropic', realChoice(registry, { provider: 'anthropic', model: given.judge }).model);
if (!judge) throw new Error(`Unknown judge: ${given.judge}`);
const tally = given.writer.map(writer => ({ writer, false: 0, serious: 0, missing: 0, best: 0, usd: 0, ms: 0 })), notes: string[] = [];
let scored = 0, failed = 0;
const write = async (entry: typeof tally[number], input: Compression) => {
  const [model, thinking] = entry.writer.split(':') as [string, ModelChoice['thinking']], started = Date.now();
  const compress = createCompressor(registry, () => ({ provider: 'anthropic', model, thinking }), message => { entry.usd += message.usage.cost.total; }, undefined, () => ({ systemPrompt: LEAN_PROMPT, lean: true }));
  const text = await compress(input, AbortSignal.timeout(180_000));
  entry.ms += Date.now() - started;
  return { entry, text, order: random() };
};
const question = (input: Compression, written: { text: string }[]) => `${written.length} writers each compressed <source> into one line of at most 544 bytes for an agent's long-term memory. \
The agent speaks as "I" in talk and tool messages, user is its operator, work is a subagent and echo a tool's output. Dates of the source: ${JSON.stringify(input.days)}. Judge fidelity only, not style.
For each line count: "false" = statements the source contradicts or does not support (wrong actor, planned or started told as done, invented rule, two things joined that the source does not join, \
wrong id or number); "serious" = those that would make the agent act wrongly later; "missing" = important facts left out (decisions, results, ids, open requests) that would fit.
<source>
${input.source}
</source>
${written.map(({ text }, k) => `<line${k + 1}>\n${text}\n</line${k + 1}>`).join('\n')}
Answer with JSON only: {"lines":[{"false":0,"serious":0,"missing":0,"why":"the false statements, under 25 words"}, one per line],"best":1}. "best" is the most useful faithful line, 0 for a tie.`;
const compare = async (line: Line) => {
  const input = request(line), written = (await Promise.all(tally.map(entry => write(entry, input)))).sort((a, b) => a.order - b.order);
  const reply = await registry.streamSimple(judge, { systemPrompt: 'You are a strict, impartial fact checker.', messages: [{ role: 'user', content: question(input, written), timestamp: Date.now() }] },
    { reasoning: 'low', signal: AbortSignal.timeout(120_000) }).result();
  const text = reply.content.map(block => block.type === 'text' ? block.text : '').join('');
  const verdict = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as { lines: { false: number; serious: number; missing: number; why: string }[]; best: number };
  written.forEach(({ entry }, k) => {
    const mark = verdict.lines[k]!;
    entry.false += mark.false; entry.serious += mark.serious; entry.missing += mark.missing;
    if (verdict.best === k + 1) entry.best++;
    if (mark.serious) notes.push(`${entry.writer}: ${mark.why}`);
  });
  scored++;
};
await Promise.all(Array.from({ length: LANES }, async () => {
  for (let line = items.pop(); line; line = items.pop()) await compare(line).catch(error => { if (!failed++) console.error(String(error)); });
}));
console.log(`${scored} summaries scored, ${failed} failed`);
for (const { writer, usd, ms, ...marks } of tally) {
  console.log(`${writer}: ${Object.entries(marks).map(([name, count]) => `${name} ${count}`).join(', ')}, US$${(1000 * usd / scored).toFixed(2)} per thousand, ${(ms / scored / 1000).toFixed(1)} s`);
}
console.log(notes.sort().join('\n'));
process.exit(0);
