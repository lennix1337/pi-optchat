import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTrigger, loadLine, tallySession, turnOwner, type SessionEvent } from '../src/machine-turn-share.ts';

test('classifies user and custom messages, with heartbeat before machine type', () => {
  for (const text of ['[gitwatch] PR', '[optchat-reload-resume] go', '[shell 1] done', '[OptChat claim check] hi']) {
    assert.equal(classifyTrigger({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } }), 'machine');
  }
  assert.equal(classifyTrigger({ type: 'custom_message', customType: 'optchat-report', content: '[OptChat heartbeat] hi' }), 'heartbeat');
  assert.equal(classifyTrigger({ type: 'custom_message', customType: 'gitwatch', content: 'hi' }), 'machine');
  assert.equal(classifyTrigger({ type: 'custom_message', customType: 'optchat-report', content: 'hi' }), 'machine');
  assert.equal(classifyTrigger({ type: 'custom_message', customType: 'optchat-report', content: '[4aae9ebc] worker done' }), 'worker');
  assert.equal(classifyTrigger({ type: 'message', message: { role: 'user', content: '[Slack] hello' } }), 'human');
  assert.equal(classifyTrigger({ type: 'message', message: { role: 'system', content: 'setup' } }), 'unknown');
});

test('tallies JSONL within the window by model, trigger and cut; tool results do not reset trigger', () => {
  const events = [
    { type: 'message', message: { role: 'user', content: 'hello' } },
    { type: 'message', timestamp: '2026-01-01T00:00:00Z', message: { role: 'assistant', model: 'claude-opus-5' } },
    { type: 'custom_message', customType: 'gitwatch', content: 'event' },
    { type: 'message', message: { role: 'toolResult' } },
    { type: 'message', timestamp: '2026-01-01T01:00:00Z', message: { role: 'assistant', model: 'claude-opus-5' } },
    { type: 'message', timestamp: '2026-01-01T02:00:00Z', message: { role: 'assistant', model: 'claude-opus-5' } },
    { type: 'custom_message', customType: 'optchat-report', content: '[OptChat heartbeat] wake' },
    { type: 'message', timestamp: '2026-01-01T03:00:00Z', message: { role: 'assistant', model: 'other' } },
    { type: 'message', message: { role: 'system', content: 'system' } },
    { type: 'message', timestamp: '2026-01-01T04:00:00Z', message: { role: 'assistant', model: 'other' } },
  ];
  const result = tallySession(events.map(e => JSON.stringify(e)).join('\n'), Date.parse('2026-01-01T00:30:00Z'), Date.parse('2026-01-01T02:00:00Z'), Date.parse('2026-01-01T04:00:00Z'));
  assert.deepEqual(result.models.get('claude-opus-5'), { human: 0, machine: 2, heartbeat: 0, unknown: 0, worker: 0 });
  assert.deepEqual(result.models.get('other'), { human: 0, machine: 0, heartbeat: 1, unknown: 1, worker: 0 });
  assert.deepEqual(result.opusBefore, { total: 1, machine: 1 });
  assert.deepEqual(result.opusAfter, { total: 1, machine: 1 });
});

test('counts machine turns after the cut for every model, so a move to another model is visible', () => {
  const events = [
    { type: 'custom_message', customType: 'gitwatch', content: 'event' },
    { type: 'message', timestamp: '2026-01-01T01:00:00Z', message: { role: 'assistant', model: 'claude-opus-5' } },
    { type: 'message', timestamp: '2026-01-01T03:00:00Z', message: { role: 'assistant', model: 'claude-sonnet-5' } },
    { type: 'message', timestamp: '2026-01-01T03:30:00Z', message: { role: 'assistant', model: 'claude-sonnet-5' } },
    { type: 'custom_message', customType: 'optchat-report', content: '[OptChat heartbeat] wake' },
    { type: 'message', timestamp: '2026-01-01T04:00:00Z', message: { role: 'assistant', model: 'claude-sonnet-5' } },
  ];
  const result = tallySession(events.map(e => JSON.stringify(e)).join('\n'), 0, Date.parse('2026-01-01T02:00:00Z'));
  assert.deepEqual([...result.machineAfter], [['claude-sonnet-5', 2]]);
});

const says = (content: string) => ({ type: 'message', message: { role: 'user', content } });
const notice = (content: string) => ({ type: 'custom_message', customType: 'optchat-report', content });
const answers = (stopReason: string) => ({ type: 'message', message: { role: 'assistant', stopReason } });
const owners = (events: SessionEvent[]) => { const track = turnOwner(); return events.flatMap(e => { const { owner, turn } = track(e); return e.message?.role === 'assistant' ? [`${turn} ${owner}`] : []; }); };

test('the message that opens a turn owns it: a notice in the middle changes nothing, and his own message takes the rest', () => {
  assert.deepEqual(owners([says('[Slack] arruma o site'), answers('toolUse'), notice('[shell 7] done'), answers('toolUse'), answers('stop'), notice('[shell 8] done'), answers('stop')]),
    ['1 human', '1 human', '1 human', '2 machine'], 'after the final answer a notice opens an automatic turn');
  assert.deepEqual(owners([{ type: 'custom_message', customType: 'gitwatch', content: '[gitwatch] CI red' }, answers('toolUse'), says('[Slack] espera'), answers('stop')]), ['1 machine', '1 human']);
  assert.deepEqual(owners([{ type: 'message', message: { role: 'system', content: '' } }, notice('[OptChat heartbeat] wake'), answers('stop')]), ['1 heartbeat'], 'a system entry before the opener owns nothing');
});

test('a watched group that arrives as a user message is not the operator; his own chats are', () => {
  assert.equal(classifyTrigger(says('[WhatsApp watch: demo group] new message')), 'machine');
  assert.equal(classifyTrigger(says('[WhatsApp] oi')), 'human');
  assert.equal(classifyTrigger(says('arruma o site')), 'human');
});

test('per trigger, before and after the cut: turns, requests, what Claude read and how many requests zoomed', () => {
  const asked = (hour: number, cacheRead: number, tool?: string, model = 'claude-sonnet-5') => ({ type: 'message', timestamp: `2026-01-01T0${hour}:00:00Z`,
    message: { role: 'assistant', model, usage: { input: 1_000, cacheRead, cacheWrite: 4_000 }, content: tool ? [{ type: 'toolCall', name: tool }] : [{ type: 'text', text: 'done' }] } });
  const events = [
    { type: 'custom_message', customType: 'gitwatch', content: 'event' }, asked(1, 80_000, 'bash'), asked(1, 90_000),
    { type: 'custom_message', customType: 'gitwatch', content: 'event' }, asked(2, 100_000),
    { type: 'message', message: { role: 'user', content: '[Slack] any news of the sample shop?' } }, asked(3, 60_000), asked(3, 0, undefined, 'gpt-6'),
    { type: 'custom_message', customType: 'gitwatch', content: 'event' }, asked(4, 40_000, 'zoom'), asked(4, 44_000),
  ];
  const { loads } = tallySession(events.map(e => JSON.stringify(e)).join('\n'), 0, Date.parse('2026-01-01T03:30:00Z'));
  assert.deepEqual(loads.before, { machine: { turns: 2, requests: 3, context: 285_000, reread: 270_000, zoom: 0 }, human: { turns: 1, requests: 1, context: 65_000, reread: 60_000, zoom: 0 } });
  assert.deepEqual(loads.after, { machine: { turns: 1, requests: 2, context: 94_000, reread: 84_000, zoom: 1 } });
  assert.equal(loadLine('after', 'machine', { turns: 100, requests: 400, context: 24_000_000, reread: 21_000_000, zoom: 6 }), 'after\tmachine\t100\t400\t4.0\t60.0K\t21.0M\t6 (1.5%)');
});
