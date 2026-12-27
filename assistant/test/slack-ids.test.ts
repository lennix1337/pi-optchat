import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SLACK_CHANNEL_ID,
  SLACK_DM_ID,
  SLACK_TS,
  isSlackChannelId,
  isSlackDmId,
  isSlackTs,
} from '../src/channels/slack-ids.ts';
import { homeShape } from '../src/channels/home-view.ts';
import { SlackChannel } from '../src/channels/slack.ts';
import { SlackPoster, SlackRelay } from '../src/channels/slack-relay.ts';
import { object } from '../src/contracts/validation.ts';
import { createAssistantServer } from '../src/http/server.ts';
import { TaskStore } from '../src/store/db.ts';
import { channelFixture, PROFILE } from './channel-support.ts';

test('isSlackChannelId accepts valid C/D/G channel IDs and rejects malformed or non-string values', () => {
  const valid = ['C01', 'D01', 'G01', 'C0123456789', 'D0OWNER', 'G9PRIVATE', `C${'A'.repeat(20)}`];
  for (const id of valid) {
    assert.equal(isSlackChannelId(id), true, id);
    assert.equal(SLACK_CHANNEL_ID.test(id), true, id);
  }
  const invalid: unknown[] = [
    '', 'C', 'C1', 'D1', 'G1', `C${'A'.repeat(21)}`,
    'U012345', 'W012345', 'B012345', 'home', 'forward',
    'c012345', 'C012-45', ' C012345', 'C012345 ', 'C012345\n',
    null, undefined, 12345, {}, ['C012345'],
  ];
  for (const value of invalid) {
    assert.equal(isSlackChannelId(value), false, String(value));
  }
});

test('isSlackDmId accepts valid D channel IDs and rejects non-DM channels and invalid values', () => {
  const valid = ['D01', 'D0OWNER', 'D0123456789ABCDEF', `D${'9'.repeat(20)}`];
  for (const id of valid) {
    assert.equal(isSlackDmId(id), true, id);
    assert.equal(SLACK_DM_ID.test(id), true, id);
  }
  const invalid: unknown[] = [
    '', 'D', 'D1', `D${'9'.repeat(21)}`,
    'C012345', 'G012345', 'U012345', 'd012345', 'D012_45', ' D012345',
    null, undefined, 0, {}, ['D012345'],
  ];
  for (const value of invalid) {
    assert.equal(isSlackDmId(value), false, String(value));
  }
});

test('isSlackTs validates 1..9 fractional digits including 6, 8, and 9 digits and rejects 10-digit or malformed values', () => {
  const valid = [
    '0.0',
    '1.1',
    '1793000000.000100',
    '1793000000.12345678',
    '1793000000.123456789',
    '999999999999.123456789',
  ];
  for (const ts of valid) {
    assert.equal(isSlackTs(ts), true, ts);
    assert.equal(SLACK_TS.test(ts), true, ts);
  }
  const invalid: unknown[] = [
    '',
    '1793000000',
    '1793000000.',
    '.123456',
    '1793000000.1234567890',
    '1234567890123.000001',
    '-1793000000.000001',
    '1793000000.000001 ',
    ' 1793000000.000001',
    '1793000000.00000a',
    '1793000000..000001',
    '2026-10-28T12:00:00Z',
    null,
    undefined,
    1793000000.123456,
    {},
    ['1793000000.000100'],
  ];
  for (const value of invalid) {
    assert.equal(isSlackTs(value), false, String(value));
  }
});

test('assistant boundaries consistently accept 9-digit fractional timestamps and reject 10-digit ones', async () => {
  const ts9 = '1793000000.123456789';
  const ts10 = '1793000000.1234567890';

  const baseHome = { down: [], jarvis: 'ok', status: 'ok', details: [], working: false };
  const validHome = { ...baseHome, items: [{ title: 'Approve', approval: ts9 }] };
  const invalidHome = { ...baseHome, items: [{ title: 'Approve', approval: ts10 }] };
  assert.doesNotThrow(() => object(validHome, homeShape(validHome)));
  assert.throws(() => object(invalidHome, homeShape(invalidHome)));

  const fixture = channelFixture();
  const relay = new SlackRelay({ databasePath: join(fixture.dir, 'relay.sqlite'), profileId: PROFILE });
  fixture.ledger.authorize('slack', 'T0TEST', 'U0OWNER', 'operator', fixture.authority);
  const channel = new SlackChannel({ store: fixture.store, ledger: fixture.ledger, profileId: PROFILE, team: 'T0TEST', appId: 'A0TEST', relay });
  const reactionPayload = (ts: string, eventId: string) => ({
    type: 'event_callback',
    team_id: 'T0TEST',
    api_app_id: 'A0TEST',
    event_id: eventId,
    event: {
      type: 'reaction_added',
      reaction: 'leftwards_arrow_with_hook',
      user: 'U0OWNER',
      item_user: 'U0OWNER',
      item: { type: 'message', channel: 'D0OWNER', ts },
    },
  });
  assert.equal(channel.accept(reactionPayload(ts9, 'Ev9')).outcome, 'relayed');
  assert.equal(channel.accept(reactionPayload(ts10, 'Ev10')).outcome, 'ignored');

  const poster = new SlackPoster({
    botToken: 'xoxb-test-token',
    operator: 'U0OWNER',
    fetch: async url => {
      const target = String(url);
      if (target.endsWith('conversations.info')) return new Response(JSON.stringify({ ok: true, channel: { is_im: true, user: 'U0OWNER' } }));
      if (target.endsWith('reactions.get')) return new Response(JSON.stringify({ ok: true, message: { reactions: [] } }));
      if (target.endsWith('conversations.replies')) return new Response(JSON.stringify({ ok: true, messages: [{ ts: ts9, user: 'U0OWNER', text: 'hi' }], has_more: false }));
      return new Response(JSON.stringify({ ok: true, channel: 'D0OWNER', ts: ts9 }));
    },
  });
  assert.deepEqual(await poster.getReactions('D0OWNER', ts9), { reactions: [] });
  await assert.rejects(() => poster.getReactions('D0OWNER', ts10), /invalid_ts/);
  const thread = await poster.fetchThread('D0OWNER', ts9);
  assert.equal(thread.messages.length, 1);
  assert.equal(thread.messages[0]?.ts, ts9);
  await assert.rejects(() => poster.fetchThread('D0OWNER', ts10), /invalid_thread_ts/);

  const httpDir = mkdtempSync(join(tmpdir(), 'assistant-slack-ids-http-'));
  const store = new TaskStore(join(httpDir, 'store.db'), PROFILE);
  const server = createAssistantServer({ store, token: 'secret', profileId: PROFILE, slack: { relay, poster } });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const sendPost = (body: unknown) => fetch(`http://127.0.0.1:${address.port}/v1/slack/send`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal((await sendPost({ text: 'hello', threadTs: ts9 })).status, 200);
    assert.equal((await sendPost({ text: 'hello', threadTs: ts10 })).status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
    relay.close();
    fixture.close();
    rmSync(httpDir, { recursive: true, force: true });
  }
});
