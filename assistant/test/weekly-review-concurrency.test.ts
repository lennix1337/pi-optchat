import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { withGoogle } from './google-support.ts';
import { SUNDAY_EVENING, composer, section } from './weekly-support.ts';

function seedThreads(count: number, account: 'personal' | 'dentai', mail: Parameters<Parameters<typeof withGoogle>[0]>[0]['fake']['mail']) {
  const base = Date.parse('2026-10-30T12:00:00.000Z');
  for (let i = 0; i < count; i++) {
    mail[account].push({
      id: `${account}-${i}`,
      from: `Ana <ana${i}@example.test>`,
      subject: `Proposal ${i}`,
      body: 'Can you look?',
      receivedAt: new Date(base + i * 60_000).toISOString(),
    });
  }
}

test('weekly thread checks run a single probe then bounded batches of 6 with measurable speedup and deterministic order', () => withGoogle(async rig => {
  await rig.connect('personal', 'personal');
  rig.fake.pageSize = 50;
  rig.fake.threadDelayMs = 40;
  seedThreads(27, 'personal', rig.fake.mail);
  rig.fake.mail.personal.push(
    { id: 'promo-1', from: 'Deals <deals@shop.example.test>', subject: 'Flash sale', body: 'Unsubscribe', labels: ['CATEGORY_PROMOTIONS'], receivedAt: '2026-10-30T13:00:00.000Z' },
    { id: 'promo-2', from: 'Deals <deals@shop.example.test>', subject: 'Weekend offer', body: 'Unsubscribe', labels: ['CATEGORY_PROMOTIONS'], receivedAt: '2026-10-30T13:01:00.000Z' },
    { id: 'sent-only', from: 'Me <me@example.test>', subject: 'Sent note', body: 'FYI', labels: ['SENT'], receivedAt: '2026-10-30T13:02:00.000Z' },
    { id: 'draft-only', from: 'Me <me@example.test>', subject: 'Draft note', body: 'WIP', labels: ['DRAFT'], receivedAt: '2026-10-30T13:03:00.000Z' },
    { id: 'personal-25-reply', from: 'Me <me@example.test>', subject: 'Re: Proposal 25', body: 'Done', labels: ['SENT'], unlisted: true, threadId: 'thread-personal-25', receivedAt: '2026-10-30T13:10:00.000Z' },
  );
  rig.clock.now = SUNDAY_EVENING;

  let active = 0;
  let peak = 0;
  let waves = 0;
  const waveSizes: number[] = [];
  let currentWave = 0;
  let probeCompletedBeforeBatch = false;
  let probeFinished = false;
  let threadChecksStartedAt = 0;
  let threadChecksEndedAt = 0;
  const originalLastSentAt = rig.google.lastSentAt.bind(rig.google);
  rig.google.lastSentAt = async (connectionId, threadId) => {
    if (threadChecksStartedAt === 0) threadChecksStartedAt = performance.now();
    if (active === 0) {
      if (currentWave > 0) waveSizes.push(currentWave);
      waves++;
      currentWave = 0;
    }
    if (waves === 2 && currentWave === 0) probeCompletedBeforeBatch = probeFinished;
    active++;
    currentWave++;
    peak = Math.max(peak, active);
    try {
      return await originalLastSentAt(connectionId, threadId);
    } finally {
      active--;
      threadChecksEndedAt = performance.now();
      if (waves === 1 && active === 0) probeFinished = true;
    }
  };

  const { briefing } = await composer(rig, ['personal']).weekly();
  const threadChecksElapsedMs = threadChecksEndedAt - threadChecksStartedAt;
  if (currentWave > 0) waveSizes.push(currentWave);

  const threadReads = rig.fake.log.filter(entry => entry.path.startsWith('/gmail/v1/users/me/threads/'));
  assert.equal(threadReads.length, 25, 'caps thread checks at MAX_THREAD_CHECKS (25)');
  assert.equal(probeCompletedBeforeBatch, true, 'the first probe settles before batch 1 starts');
  assert.equal(waves, 5, '25 thread checks complete in 1 probe + 4 batches of 6');
  assert.deepEqual(waveSizes, [1, 6, 6, 6, 6]);
  assert.ok(peak > 1 && peak <= 6, `expected bounded concurrency 2..6, saw ${peak}`);
  assert.ok(rig.fake.peakThreadsInFlight > 1 && rig.fake.peakThreadsInFlight <= 6, `expected fake server peak 2..6, saw ${rig.fake.peakThreadsInFlight}`);
  assert.ok(threadChecksElapsedMs < 650, `expected batched thread checks well under sequential 1000ms+, took ${Math.round(threadChecksElapsedMs)}ms`);

  assert.equal(briefing.distractions, 2, 'preserves low-urgency distraction count');
  const messages = section(briefing, 'messages');
  const expectedRefs = Array.from({ length: 27 }, (_, idx) => 26 - idx)
    .filter(n => n !== 25)
    .map(n => `gmail:personal:personal-${n}`);
  assert.deepEqual(messages.map(item => item.sourceRef), expectedRefs, 'waiting items preserve exact descending receivedAt order');
  assert.deepEqual(
    messages.filter(item => item.reason === 'awaiting_reply_unverified').map(item => item.sourceRef),
    ['gmail:personal:personal-1', 'gmail:personal:personal-0'],
    'only the two candidates beyond the 25-thread cap are marked unverified',
  );
  assert.ok(messages.filter(item => item.reason === 'awaiting_reply_unverified').every(item => item.uncertainty === 'high'));
}));

for (const status of [401, 429]) {
  test(`mid-run batch HTTP ${status} stops subsequent batches while keeping other connections isolated`, () => withGoogle(async rig => {
    await rig.connect('personal', 'personal');
    await rig.connect('dentai', 'dentai');
    rig.fake.pageSize = 50;
    seedThreads(15, 'personal', rig.fake.mail);
    seedThreads(2, 'dentai', rig.fake.mail);
    rig.fake.failures.set('/gmail/v1/users/me/threads/thread-personal-11', status);
    rig.clock.now = SUNDAY_EVENING;

    const { briefing } = await composer(rig).weekly();
    const personalReads = rig.fake.log
      .filter(entry => entry.account === 'personal' && entry.path.startsWith('/gmail/v1/users/me/threads/'))
      .map(entry => entry.path.split('/').at(-1));
    const dentaiReads = rig.fake.log
      .filter(entry => entry.account === 'dentai' && entry.path.startsWith('/gmail/v1/users/me/threads/'));

    assert.equal(personalReads.length, 7, 'runs probe (1) + first batch (6) and starts no later batch');
    assert.equal(personalReads[0], 'thread-personal-14', 'probe checks newest thread first');
    assert.deepEqual(
      new Set(personalReads.slice(1)),
      new Set(['thread-personal-13', 'thread-personal-12', 'thread-personal-11', 'thread-personal-10', 'thread-personal-9', 'thread-personal-8']),
      'only the first batch of 6 ran after the probe',
    );
    assert.equal(dentaiReads.length, 2, 'other connection keeps checking all of its threads');
    assert.equal(briefing.sources.find(s => s.sourceId === 'personal:mail')?.state, 'partial');
    assert.equal(briefing.sources.find(s => s.sourceId === 'dentai:mail')?.state, 'ok');

    const personalMessages = section(briefing, 'messages').filter(item => item.sourceRef.startsWith('gmail:personal:'));
    assert.deepEqual(
      personalMessages.map(item => item.sourceRef),
      Array.from({ length: 15 }, (_, idx) => `gmail:personal:personal-${14 - idx}`),
      'preserves deterministic candidate order after mid-run block',
    );
    const expectedUnverified = new Set([
      'gmail:personal:personal-11',
      ...Array.from({ length: 8 }, (_, idx) => `gmail:personal:personal-${7 - idx}`),
    ]);
    for (const item of personalMessages) {
      if (expectedUnverified.has(item.sourceRef)) {
        assert.equal(item.reason, 'awaiting_reply_unverified');
        assert.equal(item.uncertainty, 'high');
      } else {
        assert.equal(item.reason, 'awaiting_reply');
        assert.notEqual(item.uncertainty, 'high');
      }
    }
  }));
}

for (const status of [404, 500]) {
  test(`mid-run batch HTTP ${status} marks only that thread unverified and runs remaining batches`, () => withGoogle(async rig => {
    await rig.connect('personal', 'personal');
    rig.fake.pageSize = 50;
    seedThreads(15, 'personal', rig.fake.mail);
    rig.fake.failures.set('/gmail/v1/users/me/threads/thread-personal-11', status);
    rig.clock.now = SUNDAY_EVENING;

    const { briefing } = await composer(rig, ['personal']).weekly();
    const personalReads = rig.fake.log.filter(entry => entry.account === 'personal' && entry.path.startsWith('/gmail/v1/users/me/threads/'));
    assert.equal(personalReads.length, 15, 'all 15 candidate threads are checked');
    assert.equal(briefing.sources.find(s => s.sourceId === 'personal:mail')?.state, 'partial');
    const unverified = section(briefing, 'messages').filter(item => item.reason === 'awaiting_reply_unverified');
    assert.deepEqual(unverified.map(item => item.sourceRef), ['gmail:personal:personal-11']);
    assert.equal(unverified[0].uncertainty, 'high');
  }));
}
