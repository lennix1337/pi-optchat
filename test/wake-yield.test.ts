import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { wakeYield } from '../src/wake-yield.ts';

const event = (timestamp: string, body: object) => JSON.stringify({ timestamp, ...body });
const heartbeat = (time: string) => event(time, { type: 'custom_message', content: '[OptChat heartbeat] check' });
const assistant = (time: string, model: string, content: object[] = []) => event(time, { type: 'message', message: { role: 'assistant', model, content } });
const call = (id: string, name: string, args: object) => ({ type: 'toolCall', id, name, arguments: args });
const result = (time: string, toolCallId: string, isError = false, text = '') => event(time, { type: 'message', message: { role: 'toolResult', toolCallId, isError, content: [{ type: 'text', text }] } });
const at = (minute: string) => `2026-01-01T12:${minute}:00Z`;

test('splits wakes at heartbeats and real human messages, and counts deliveries', () => {
  const jsonl = [
    heartbeat(at('00')),
    assistant(at('01'), 'model-a', [call('1', 'bash', { command: 'node scripts/ship.mjs -m fix' })]), result(at('01'), '1'),
    heartbeat(at('02')),
    assistant(at('03'), 'model-b'),
    heartbeat(at('04')),
    assistant(at('05'), 'model-a'),
    event(at('06'), { type: 'message', message: { role: 'user', content: 'hello' } }),
    assistant(at('07'), 'model-c', [call('2', 'bash', { command: 'git commit -m x' })]), result(at('07'), '2'),
  ].join('\n');
  const { wakes, summary } = wakeYield(jsonl, Date.parse(at('00')), Date.parse(at('59')));
  assert.deepEqual(wakes.map(w => [w.start, w.messages, w.models, w.delivered]), [
    [at('00'), 1, ['model-a'], true], [at('02'), 1, ['model-b'], false], [at('04'), 1, ['model-a'], false],
  ]);
  assert.deepEqual(summary, { wakes: 3, delivered: 1, without: 2, messagesWithout: 2, messages: 3 });
});

test('applies the window to the wake start', () => {
  const jsonl = [heartbeat(at('00')), assistant(at('01'), 'a'), heartbeat(at('02')), assistant(at('03'), 'b')].join('\n');
  assert.deepEqual(wakeYield(jsonl, Date.parse(at('02')), Date.parse(at('09'))).wakes.map(w => w.start), [at('02')]);
});

const delivered = (name: string, args: object, isError = false, output = '') =>
  wakeYield([heartbeat(at('00')), assistant(at('01'), 'a', [call('1', name, args)]), result(at('02'), '1', isError, output)].join('\n'), 0).wakes[0]!.delivered;

test('a wake delivered when something was left done without error; opening a worker, sending a message or reading is not that', () => {
  for (const command of ['git add -A && git commit -m "x"', 'git -C /srv/demo commit -m x', 'gh pr create --draft', 'gh pr merge 7', 'npm publish', 'npx wrangler pages deploy dist', 'vercel deploy --prod', 'python3 publica_video.py',
    'printf "- [x] demo page" >> mission.md']) assert.ok(delivered('bash', { command }), command);
  assert.ok(delivered('crew', { action: 'accept' }));
  assert.ok(delivered('edit', { path: '/p/mission.md', edits: [{ oldText: '- [ ] demo', newText: '- [x] demo' }] }));
  assert.ok(!delivered('bash', { command: 'git commit -m x' }, true), 'the commit failed');
  for (const [name, args] of [['spawn', { tasks: ['git commit'] }], ['crew', { action: 'spawn' }], ['slack_send', { text: 'pronto' }], ['bash', { command: 'git log --oneline && cat mission.md' }], ['edit', { path: 'notes.md', edits: [] }]] as const) assert.ok(!delivered(name, args), name);
});

test('ship counts when it ran and something went out: a pipe hides its exit code, not its last line', () => {
  const ship = 'cd /w && ship -m "x" 2>&1 | tail -4';
  for (const output of ['status: queued\npr: 7\nrc: 0', 'reason: review_changes\nrc: 3', '']) assert.ok(delivered('bash', { command: ship }, false, output), output);
  for (const output of ['hint: escolha os arquivos\nrc: 2', 'stage: push\nrc: 1\n', 'status: refused\nerror: dirty', 'status: failed\nstage: commit']) assert.ok(!delivered('bash', { command: ship }, false, output), output);
  for (const command of ['ship --dry-run -m "x" | tail', 'cat ship/prova.mjs', 'node scripts/ship.mjs --dry-run -m "x" | tail', 'node scripts/ship.mjs -m "x" --dry-run', 'node scripts/ship.mjs --help', 'sed -n 1,9p scripts/ship.mjs', 'git log -3 -- scripts/ship.mjs']) assert.ok(!delivered('bash', { command }), command);
  assert.ok(delivered('bash', { command: 'node scripts/ship.mjs --dry-run -m "x" && node scripts/ship.mjs -m "x"' }), 'the real run after the dry one');
});

test('a dated line added to the mission is a result, also from a script that names no section', () => {
  const script = (file: string) => `python3 - <<'E'\np = '/p/${file}'\ns = open(p).read()\nopen(p, 'w').write(s + '- 03/01 09:15 página de exemplo no ar\\n')\nE`;
  assert.ok(delivered('bash', { command: script('mission.md') }));
  assert.ok(!delivered('bash', { command: script('notes.md') }));
});
