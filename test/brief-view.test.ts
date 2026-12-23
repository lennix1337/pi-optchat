import { test } from 'node:test';
import assert from 'node:assert/strict';
import { automaticTurn, briefView, viewUpTo } from '../src/brief-view.ts';
import { retroPrompt } from '../src/daily-retro.ts';
import { Memory, type Compressor } from '../src/memory.ts';
import { withTempDir } from './support.ts';

const summary: Compressor = async input => `merged ${input.part.l}:${input.part.i} ${'detail '.repeat(40)}`;
const say = (memory: Memory, n: number) => { for (let k = 0; k < n; k++) memory.append('user', `invented note ${memory.root.length} ${'about the sample shop '.repeat(12)}`, '2026-01-02T12:00:00.000Z'); };
const lines = (view: string) => view.slice('<chat>\n'.length, -'\n</chat>'.length).split('\n').map(line => /^(\d+)\+(\d+)\|/.exec(line)!).map(m => ({ at: Number(m[1]), n: Number(m[2]) }));
const filled = (n: number, run: (memory: Memory) => Promise<void> | void, compress = summary, budget = 96_000) => withTempDir('brief-view-', async dir => {
  const memory = new Memory(dir, compress, () => {}, budget);
  try { say(memory, n); await memory.settle(undefined, 'turn'); await run(memory); } finally { await memory.close(); }
});

test('a brief view tells the whole history in at most 40 KB, with the newest messages one by one', () => filled(500, memory => {
  const view = briefView(memory), parts = lines(view);
  assert.ok(memory.render().length > 45_000 && view.length <= 40_000, `${view.length} of ${memory.render().length}`);
  let next = 0;
  for (const { at, n } of parts) { assert.equal(at, next, 'no gap and no overlap'); next = at + n; }
  assert.equal(next, 500);
  assert.ok(parts.slice(-64).every(({ n }) => n === 1), 'the newest 64 are single messages');
  assert.ok(parts[0].n > 1, 'old messages share a line');
}));

test('the newest 64 keep a line each also when the full view has just merged them', () => filled(500, memory => {
  assert.ok(lines(memory.render()).slice(-64).some(({ n }) => n > 1), 'the full view merged some of them');
  assert.ok(lines(briefView(memory)).slice(-64).every(({ n }) => n === 1));
}, summary, 24_000));

test('a wide summary over the cut is opened down to the cut, not into a line for each of its messages', () => filled(516, async memory => {
  await memory.settle(undefined, 'tree'); memory.cool();
  assert.ok(lines(memory.render()).some(({ at, n }) => at < 448 && at + n > 448), 'one summary covers both sides of the cut');
  const parts = lines(briefView(memory));
  let next = 0;
  for (const { at, n } of parts) { assert.equal(at, next, 'no gap and no overlap'); next = at + n; }
  assert.equal(next, 516);
  assert.ok(parts.filter(({ n }) => n === 1).length <= 128, `${parts.length} lines`);
}, summary, 1_200));

test('his last message keeps its own line up to 128 messages back, past the notices that came after it', () => filled(300, async memory => {
  const alone = () => lines(briefView(memory)).some(({ at, n }) => at === 299 && n === 1), more = async (n: number) => {
    for (let k = 0; k < n; k++) memory.append('talk', `step ${k} ${'about the sample shop '.repeat(12)}`, '2026-01-02T12:00:00.000Z');
    memory.append('user', '[shell s1] ended: exit 0', '2026-01-02T12:00:00.000Z'); await memory.settle(undefined, 'tree');
  };
  await more(99); assert.ok(alone(), '100 back');
  await more(99); assert.ok(!alone(), '200 back it is part of the older history');
}));

test('between two multiples of 32 messages it only grows at its end, so the prompt cache keeps it', () => filled(320, async memory => {
  await memory.settle(undefined, 'tree');
  let before = briefView(memory), chat = memory.view.length, rewrites = 0;
  for (let n = 321; n <= 520; n++) {
    say(memory, 1); await memory.settle(undefined, 'tree');
    const now = briefView(memory);
    if (!now.startsWith(before.slice(0, -'\n</chat>'.length))) { rewrites++; assert.ok(n % 32 === 0 || memory.view.length < chat, `rewritten at ${n}`); }
    before = now; chat = memory.view.length;
  }
  assert.ok(rewrites >= 1 && rewrites <= 7, `${rewrites} rewrites in 200 messages`);
}));

test('a long turn keeps a line for each of its own steps, past a multiple of 32 too', () => filled(300, async memory => {
  await memory.settle(undefined, 'tree');
  const before = briefView(memory);
  say(memory, 150); await memory.settle(undefined, 'tree');
  const view = briefView(memory, 300);
  assert.ok(view.startsWith(before.slice(0, -'\n</chat>'.length)));
  assert.ok(lines(view).filter(({ at }) => at >= 300).every(({ n }) => n === 1));
}, summary, 192_000));

test('a short memory is shown as it is, and a pair not summarized yet is never merged', async () => {
  await filled(20, memory => { assert.equal(briefView(memory), memory.render()); });
  await filled(300, async memory => {
    assert.ok(lines(briefView(memory)).every(({ n }) => n <= 2), 'only pairs of messages have their summary');
  }, async (input, signal) => { if (input.part.l > 1) throw new Error('no summary today'); return summary(input, signal); });
});

test('the view up to a message leaves out what came after it', () => filled(40, memory => {
  const before = memory.render();
  say(memory, 3);
  assert.equal(viewUpTo(memory, 40), before);
}));

test('wakes, notices and reports open an automatic turn; his messages, a resumed reload and the daily retro do not', () => {
  for (const text of ['[OptChat heartbeat] You have been idle for 30 min and the operator is away.', '[OptChat heartbeat] more work', '[shell s1] ended: exit 0', '[0a1b2c3d] the page is done', '[OptChat claim check] show the proof'])
    assert.equal(automaticTurn(text, 'optchat-report'), true, text);
  assert.equal(automaticTurn('PR #12 merged', 'gitwatch'), true);
  for (const text of ['[Slack] how is the sample shop?', '[WhatsApp] any news?', 'fix the header', retroPrompt('2026-01-02')]) assert.equal(automaticTurn(text), false, text);
  assert.equal(automaticTurn('Native Pi reload completed.', 'optchat-reload-resume'), false);
});
