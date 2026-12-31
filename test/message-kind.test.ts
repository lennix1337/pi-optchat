import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { SlackBridge } from '../src/slack-bridge.ts';
import { classifyTrigger } from '../src/turn-share.ts';
import { machineTurn } from '../src/wake-model.ts';
import { operatorWords } from '../src/operator-words.ts';
import { classify } from '../src/work-tracker.ts';
import { wakeTask, wakeText } from '../src/heartbeat.ts';
import { CLAIM_CHECK_PREFIX } from '../src/claim-check.ts';
import { MEMORY_REPLY_RETRY } from '../src/heartbeat-report.ts';
import { fromMachine, inWake, isNotice, kindOf, type MessageKind } from '../src/message-kind.ts';

const WAKE = '[OptChat heartbeat] You have been idle for 30 min and the operator is away. A cheap check (x) woke you and suggests: olhar o CI';

const TABLE: [string, MessageKind][] = [
  ['[gitwatch] org/repo #56 MERGED', 'machine'],
  ['[desktop-watch] "export": happened.', 'machine'],
  ['[shell 1234] finished · exit 0', 'shell'],
  [`${CLAIM_CHECK_PREFIX} confira`, 'claim-check'],
  ['[OptChat status] 1 shell running', 'machine'],
  ['[OptChat health] production failing a probe', 'machine'],
  ['[OptChat presence] 10 min without recorded progress', 'machine'],
  ['[OptChat] The deploy is over.', 'machine'],
  [WAKE, 'wake'],
  [MEMORY_REPLY_RETRY, 'wake-note'],
  ['[optchat-reload-resume] continue', 'machine'],
  ['[3b809131] worker report: done', 'worker'],
  ['[worker-1] Message from subagent (still running): lote', 'worker'],
  ['[Slack] oi', 'slack'],
  ['[Slack #dentai] oi', 'slack'],
  ['[WhatsApp] oi', 'whatsapp'],
  ['bom dia', 'human'],
  ['[nota] confere o #56 amanhã', 'human'],
];

test('kindOf tells every message prefix apart', () => {
  for (const [text, kind] of TABLE) assert.equal(kindOf(text), kind, text);
  assert.equal(kindOf('qualquer coisa', 'gitwatch'), 'machine');
  assert.equal(kindOf('qualquer coisa', 'optchat-reload-resume'), 'machine');
  assert.equal(kindOf('bom dia', 'optchat-report'), 'human');
  assert.equal(kindOf(wakeText('olhar o CI', 'm', 30, { jobs: [], allowed: [], never: [] })), 'wake', 'the prompt OptChat builds');
});

test('operatorWords drops a Slack approval however the head is spaced', () => {
  assert.equal(operatorWords('[Slack]  (aprovação) ok'), undefined);
  assert.equal(operatorWords('[Slack #dentai]   (aprovação) ok'), undefined);
  assert.equal(operatorWords('[Slack]   pode mergear'), 'pode mergear');
  assert.equal(operatorWords('[Slack]\t(aprovação) ok'), undefined);
  assert.equal(operatorWords('[Slack]\tpode mergear'), 'pode mergear');
  assert.equal(classifyTrigger({ type: 'message', message: { role: 'user', content: '[deadbeef] confira este commit' } }), 'human');
});

test('the wake prompt kind is the one wakeTask reads back', () => {
  for (const [text, kind] of TABLE) assert.equal(wakeTask(text) !== undefined, kind === 'wake', text);
  assert.equal(wakeTask(WAKE), 'olhar o CI');
});

test('every consumer reads the same kind', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'message-kind-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wrong: string[] = [];
  const expect = (what: string, text: string, actual: unknown, wanted: unknown) => { if (actual !== wanted) wrong.push(`${what} ${JSON.stringify(text.slice(0, 30))}: ${String(actual)} != ${String(wanted)}`); };
  for (const [text, kind] of TABLE) {
    const sent: string[] = [];
    const b = new SlackBridge({ sendUserMessage: () => {} } as never, () => ({ dir, name: 'p', bot: false }), {
      now: () => 1_000_000, request: async (_o: unknown, path: string) => { if (path === '/v1/slack/send') sent.push(path); return path.startsWith('/v1/slack/inbox') ? { messages: [] } : { parts: 1, ts: '1.1', channel: 'D1' }; },
      schedule: () => {}, everyAnswer: () => true,
    } as never);
    if (kind !== 'wake' && kind !== 'whatsapp') {
      b.sawUserMessage(text);
      await b.runEnded([{ role: 'assistant', content: [{ type: 'text', text: 'Resposta.' }] }] as unknown as AgentMessage[]);
      expect('slack machine-only', text, sent.length === 0, fromMachine(kind));
    }
    expect('wake-model', text, machineTurn('optchat-report', text), isNotice(kind));
    expect('trigger', text, classifyTrigger({ type: 'custom_message', customType: 'optchat-report', content: text }), inWake(kind) ? 'heartbeat' : kind === 'worker' ? 'worker' : 'machine');
    expect('operator words', text, operatorWords(text) !== undefined, kind === 'slack' || (kind === 'human' && !text.startsWith('[')));
    expect('work card', text, classify(text).channel, kind === 'slack' ? (text.includes('#') ? 'Slack #dentai' : 'Slack') : kind === 'wake' ? 'Wake' : kind === 'shell' ? 'Shell' : kind === 'worker' ? 'Subagente' : 'OptChat');
  }
  assert.deepEqual(wrong, []);
});

test('no source file tests a notice prefix with startsWith or an anchored regex outside message-kind.ts', () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
  const matcher = /startsWith\(\s*['"`]\[|\/\^\\\[/;
  const notice = /OptChat|gitwatch|\[shell|\\\[shell|Slack|WhatsApp|reload-resume/;
  const hits = walk(join(import.meta.dirname, '..', 'src')).filter(file => !file.endsWith('message-kind.ts'))
    .flatMap(file => readFileSync(file, 'utf8').split('\n').flatMap((line, i) => matcher.test(line) && notice.test(line) ? [`${file.split('/src/')[1]}:${i + 1}`] : []));
  assert.deepEqual(hits, []);
  const own = readFileSync(join(import.meta.dirname, '..', 'src', 'message-kind.ts'), 'utf8').split('\n').filter(line => matcher.test(line) && notice.test(line));
  assert.ok(own.length > 0, 'the detector sees the prefixes in message-kind.ts');
});
