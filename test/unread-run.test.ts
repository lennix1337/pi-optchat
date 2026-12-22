import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SlackBridge } from '../src/slack-bridge.ts';

const bridge = (everyAnswer: boolean) => {
  const b = new SlackBridge({ sendUserMessage() {} } as never, () => undefined, { everyAnswer: () => everyAnswer });
  b.runStarted();
  return b;
};

test('a run of machine notices alone is read by no one when nobody watches the terminal', () => {
  const b = bridge(true);
  b.sawUserMessage('[gitwatch] o/r · 10:14\n#1 merged');
  assert.equal(b.unread, true);
  b.sawUserMessage('e o deploy?');
  assert.equal(b.unread, false, 'his message joined the run: he reads the answer');
});

test('a watched terminal, a wake and his own message are read', () => {
  const watched = bridge(false);
  watched.sawUserMessage('[gitwatch] o/r · 10:14\n#1 merged');
  assert.equal(watched.unread, false);
  const wake = bridge(true);
  wake.sawUserMessage('[OptChat heartbeat] You have been idle for 30 min and the operator is away. Deliver.');
  assert.equal(wake.unread, false, 'a wake report goes to its log');
  const his = bridge(true);
  his.sawUserMessage('[Slack] terminou?');
  assert.equal(his.unread, false);
});
