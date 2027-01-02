import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeSlack, noService, pause, startService, type Service } from './service-host.ts';

async function withSlackService(run: (ctx: { service: Service; slack: FakeSlack; post: (route: string, body: unknown) => Promise<{ status: number; body: string }> }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-pool-'));
  const slack = new FakeSlack(dir);
  await slack.open();
  let service: Service | undefined;
  try {
    service = await startService({
      database: join(dir, 'store.db'),
      profileId: 'profile',
      config: { slack: { appToken: 'xapp-1-disposable', team: 'T0TEAM', appId: 'A0APP', operators: ['U0DONO'], botToken: 'xoxb-disposable' } },
      env: { ...slack.env, OPTCHAT_HOME: join(dir, 'home'), HOME: dir },
    });
    await slack.linked();
    const post = async (route: string, body: unknown) => {
      const response = await fetch(service!.endpoint + route, {
        method: 'POST',
        headers: { authorization: `Bearer ${service!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.text() };
    };
    await run({ service, slack, post });
  } finally {
    await service?.kill();
    await slack.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('TLS keep-alive pool reuses connections across 20 sequential Slack API calls and recovers after idle drop', { skip: noService, timeout: 30_000 }, () => withSlackService(async ({ service, slack, post }) => {
  slack.answer = call => {
    if (call.call === 'users.info') {
      const user = (call.sent as { user?: string } | undefined)?.user ?? 'U00000001';
      return { ok: true, user: { id: user, name: `user-${user}`, profile: { display_name: `User ${user}` } } };
    }
    return { ok: true };
  };

  const tlsBefore = slack.tlsConnections;
  for (let i = 1; i <= 20; i++) {
    const id = `U${String(i).padStart(8, '0')}`;
    const res = await post('/v1/slack/member', { user: id });
    assert.equal(res.status, 200);
  }
  const tlsUsed = slack.tlsConnections - tlsBefore;
  assert.ok(tlsUsed <= 2, `expected TLS connection reuse across 20 calls, got ${tlsUsed} handshakes`);

  slack.dropIdleConnections();
  await pause(50);

  const tlsAfterDrop = slack.tlsConnections;
  const recovered = await post('/v1/slack/member', { user: 'U00000099' });
  assert.equal(recovered.status, 200);
  const tlsAfterRecovery = slack.tlsConnections;
  assert.ok(tlsAfterRecovery > tlsAfterDrop, 'expected a fresh TLS handshake after idle socket drop');

  for (let i = 100; i < 105; i++) {
    const res = await post('/v1/slack/member', { user: `U${String(i).padStart(8, '0')}` });
    assert.equal(res.status, 200);
  }
  assert.equal(slack.tlsConnections, tlsAfterRecovery, 'expected post-recovery calls to reuse the fresh TLS socket');

  const [code] = await service.stop();
  assert.equal(code, 0);
}));

test('history and private-channel fallback run bounded parallel lookups with reduced latency', { skip: noService, timeout: 30_000 }, () => withSlackService(async ({ slack, post }) => {
  const speakerCount = 20;
  const channelCount = 16;
  const delayMs = 60;

  let userInFlight = 0;
  let maxUserInFlight = 0;
  let userCalls = 0;
  let memberInFlight = 0;
  let maxMemberInFlight = 0;
  let memberCalls = 0;

  const messages = Array.from({ length: speakerCount }, (_, idx) => {
    const n = idx + 1;
    return {
      ts: `1700000${String(n).padStart(3, '0')}.000100`,
      user: `U${String(n).padStart(8, '0')}`,
      text: `message ${n}`,
    };
  });

  const privateChannels = Array.from({ length: channelCount }, (_, idx) => {
    const n = idx + 1;
    return {
      id: `G${String(n).padStart(8, '0')}`,
      name: `priv-${n}`,
      is_private: true,
      is_member: true,
    };
  });

  slack.answer = async call => {
    if (call.call === 'conversations.info') {
      return { ok: true, channel: { id: 'C01234567', is_channel: true, is_private: false } };
    }
    if (call.call === 'conversations.history') {
      return { ok: true, messages, has_more: false };
    }
    if (call.call === 'users.info') {
      userCalls++;
      userInFlight++;
      if (userInFlight > maxUserInFlight) maxUserInFlight = userInFlight;
      try {
        await pause(delayMs);
        const id = (call.sent as { user?: string } | undefined)?.user ?? '';
        return { ok: true, user: { id, profile: { display_name: `Speaker ${id}` } } };
      } finally {
        userInFlight--;
      }
    }
    if (call.call === 'conversations.list') {
      return { ok: true, channels: privateChannels };
    }
    if (call.call === 'users.conversations') {
      return { ok: false, error: 'missing_scope' };
    }
    if (call.call === 'conversations.members') {
      memberCalls++;
      memberInFlight++;
      if (memberInFlight > maxMemberInFlight) maxMemberInFlight = memberInFlight;
      try {
        await pause(delayMs);
        const ch = (call.sent as { channel?: string } | undefined)?.channel ?? '';
        const num = Number(ch.slice(1));
        return { ok: true, members: num % 2 === 1 ? ['U0DONO'] : ['U0OTHER'] };
      } finally {
        memberInFlight--;
      }
    }
    return { ok: true };
  };

  const historyStart = performance.now();
  const historyRes = await post('/v1/slack/history', { channel: 'C01234567', limit: speakerCount });
  const historyMs = performance.now() - historyStart;
  assert.equal(historyRes.status, 200);
  const historyJson = JSON.parse(historyRes.body) as { messages: Array<{ user: string; author: string }> };
  assert.equal(historyJson.messages.length, speakerCount);
  for (const m of historyJson.messages) {
    assert.equal(m.author, `Speaker ${m.user}`);
  }
  assert.equal(userCalls, speakerCount);
  assert.ok(maxUserInFlight >= 2 && maxUserInFlight <= 4, `expected 2..4 concurrent users.info calls, got ${maxUserInFlight}`);
  assert.ok(historyMs < speakerCount * delayMs * 0.65, `expected parallel history speedup, took ${Math.round(historyMs)} ms`);

  const cachedHistoryRes = await post('/v1/slack/history', { channel: 'C01234567', limit: speakerCount });
  assert.equal(cachedHistoryRes.status, 200);
  const cachedHistoryJson = JSON.parse(cachedHistoryRes.body) as { messages: Array<{ user: string; author: string }> };
  assert.equal(cachedHistoryJson.messages.length, speakerCount);
  for (const m of cachedHistoryJson.messages) {
    assert.equal(m.author, `Speaker ${m.user}`);
  }
  assert.equal(userCalls, speakerCount, 'expected repeat history request to hit user cache with zero extra users.info calls');

  const channelsStart = performance.now();
  const channelsRes = await post('/v1/slack/channels', { types: 'private_channel', limit: 50 });
  const channelsMs = performance.now() - channelsStart;
  assert.equal(channelsRes.status, 200);
  const channelsJson = JSON.parse(channelsRes.body) as { channels: Array<{ id: string }> };
  assert.equal(channelsJson.channels.length, channelCount / 2);
  assert.equal(memberCalls, channelCount);
  assert.ok(maxMemberInFlight >= 2 && maxMemberInFlight <= 4, `expected 2..4 concurrent conversations.members calls, got ${maxMemberInFlight}`);
  assert.ok(channelsMs < channelCount * delayMs * 0.65, `expected parallel channels speedup, took ${Math.round(channelsMs)} ms`);

  const cachedChannelsRes = await post('/v1/slack/channels', { types: 'private_channel', limit: 50 });
  assert.equal(cachedChannelsRes.status, 200);
  const cachedChannelsJson = JSON.parse(cachedChannelsRes.body) as { channels: Array<{ id: string }> };
  assert.equal(cachedChannelsJson.channels.length, channelCount / 2);
  assert.equal(memberCalls, channelCount, 'expected repeat channels request to hit member cache for both positive and negative entries');
}));

test('channels caches successful private-channel lookups even when another lookup fails', { skip: noService, timeout: 30_000 }, () => withSlackService(async ({ slack, post }) => {
  const privateChannels = Array.from({ length: 6 }, (_, idx) => {
    const n = idx + 1;
    return {
      id: `G${String(n).padStart(8, '0')}`,
      name: `priv-${n}`,
      is_private: true,
      is_member: true,
    };
  });

  let failFifth = true;
  const queried: string[] = [];

  slack.answer = call => {
    if (call.call === 'conversations.list') {
      return { ok: true, channels: privateChannels };
    }
    if (call.call === 'users.conversations') {
      return { ok: false, error: 'missing_scope' };
    }
    if (call.call === 'conversations.members') {
      const ch = (call.sent as { channel?: string } | undefined)?.channel ?? '';
      queried.push(ch);
      if (ch === 'G00000005' && failFifth) {
        return { ok: false, error: 'channel_not_found' };
      }
      const num = Number(ch.slice(1));
      return { ok: true, members: num % 2 === 1 ? ['U0DONO'] : ['U0OTHER'] };
    }
    return { ok: true };
  };

  const first = await post('/v1/slack/channels', { types: 'private_channel', limit: 50 });
  assert.equal(first.status, 502);
  assert.equal(queried.length, 6);

  failFifth = false;
  queried.length = 0;

  const second = await post('/v1/slack/channels', { types: 'private_channel', limit: 50 });
  assert.equal(second.status, 200);
  const secondJson = JSON.parse(second.body) as { channels: Array<{ id: string }> };
  assert.deepEqual(secondJson.channels.map(c => c.id), ['G00000001', 'G00000003', 'G00000005']);
  assert.deepEqual(queried, ['G00000005'], 'expected retry to query only the failed channel while serving prior Ok(true) and Ok(false) results from cache');
}));
