import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WakeWorkers, WORKER_DELIVERY_MS, WORKER_WAIT_MS } from '../src/wake-workers.ts';

test('only the original successful call and actual launch establish ownership', () => {
  const w = new WakeWorkers(() => 0);
  w.launched('foreign', ['x']); w.result('foreign', ['x']);
  w.called('call'); w.launched('call', ['a']); w.result('call', ['b']);
  assert.equal(w.holding, false);
  w.result('call', ['a'], true); assert.equal(w.holding, false);
  w.result('call', ['a']); assert.equal(w.holding, true);
});

test('duplicate delivery does not extend a missing report deadline', () => {
  let now = 0; const w = new WakeWorkers(() => now);
  w.called('c'); w.launched('c', ['a']); w.result('c', ['a']); w.queued('report', ['a']);
  now = WORKER_DELIVERY_MS - 1; w.queued('report', ['a']);
  now = WORKER_DELIVERY_MS; assert.equal(w.expire(), 'recover');
  assert.equal(w.notVerified, true);
  now += WORKER_DELIVERY_MS; assert.equal(w.expire(), 'finish');
  assert.equal(w.holding, false);
});

test('report before successful result still requires observation, reply and non-aborted settlement', () => {
  const w = new WakeWorkers(() => 0);
  w.called('c'); w.launched('c', ['a']); w.queued('report', ['a']); w.result('c', ['a']);
  w.replied(); w.settled(false); assert.equal(w.holding, true);
  w.observed('report'); w.replied(); w.settled(true); assert.equal(w.holding, true);
  w.settled(false); assert.equal(w.holding, true, 'aborted processing cannot count as a later reply');
  w.replied(); w.settled(false); assert.equal(w.holding, true, 'an independent reply cannot process the aborted report');
  w.observed('report'); w.replied(); w.settled(false); assert.equal(w.holding, false);
});

test('reobserving an aborted report does not renew its delivery deadline', () => {
  let now = 0; const w = new WakeWorkers(() => now);
  w.called('c'); w.launched('c', ['a']); w.result('c', ['a']); w.queued('report', ['a']);
  now = 10; w.observed('report'); w.settled(true);
  now = WORKER_DELIVERY_MS - 1; w.observed('report'); w.settled(true);
  now = WORKER_DELIVERY_MS; assert.equal(w.expire(), 'recover');
});

test('observed report is not treated as lost during a long processing turn', () => {
  let now = 0; const w = new WakeWorkers(() => now);
  w.called('c'); w.launched('c', ['a']); w.result('c', ['a']); w.queued('report', ['a']);
  now = WORKER_DELIVERY_MS - 1; w.observed('report');
  now = WORKER_DELIVERY_MS + 1;
  assert.equal(w.expire(), undefined); assert.equal(w.holding, true);
  now += 2 * WORKER_WAIT_MS;
  assert.equal(w.expire(), undefined);
  w.replied(); w.settled(false); assert.equal(w.holding, false);
});

test('a worker told to go on after its report is awaited again: the report the wake already read is not the new one', () => {
  let now = 0; const w = new WakeWorkers(() => now);
  w.called('c'); w.launched('c', ['a']); w.result('c', ['a']); now = 5; w.queued('first', ['a']); w.observed('first'); w.replied();
  now = 10; w.called('t'); w.launched('t', ['a']); w.result('t', ['a']); w.settled(false);
  assert.equal(w.holding, true);
  w.queued('second', ['a']); w.observed('second'); w.replied(); w.settled(false);
  assert.equal(w.holding, false);
});

test('a peer resumed by a wake-owned partner is owned too, whether the partner\'s launch is confirmed yet or not', () => {
  const w = new WakeWorkers(() => 0);
  w.adopt('author', 'stranger'); assert.equal(w.holding, false, 'a partner the wake does not own adopts nothing');
  w.called('c'); w.launched('c', ['reviewer']);
  w.adopt('author', 'reviewer'); assert.equal(w.holding, false, 'pending until the launch is confirmed');
  w.result('c', ['reviewer']); assert.equal(w.holding, true);
  w.queued('review', ['reviewer']); w.observed('review'); w.replied(); w.settled(false);
  assert.equal(w.holding, true, 'the reviewer is done, the resumed author is still awaited');
  w.queued('fixed', ['author']); w.observed('fixed'); w.replied(); w.settled(false);
  assert.equal(w.holding, false);
  w.called('d'); w.launched('d', ['r2']); w.result('d', ['r2']); w.adopt('a2', 'r2');
  w.queued('r2 done', ['r2']); w.observed('r2 done'); w.replied(); w.settled(false);
  assert.equal(w.holding, true, 'adopted after the partner was owned');
});

test('an overdue shell is let go without a verdict: it may never end, and its end still comes as a notice', () => {
  let now = 0; const w = new WakeWorkers(() => now);
  w.shell('server'); now = WORKER_WAIT_MS;
  assert.equal(w.expire(), 'settle'); assert.equal(w.notVerified, false); assert.equal(w.holding, false);

  w.shell('undelivered'); w.queued('[shell undelivered] exit 0', ['undelivered']); now += WORKER_DELIVERY_MS;
  assert.equal(w.expire(), 'settle', 'a queued end that did not arrive in time is not a lost worker either'); assert.equal(w.notVerified, false);

  w.shell('tests'); now += WORKER_WAIT_MS - 1;
  w.called('c'); w.launched('c', ['a']); w.result('c', ['a']); now += 1;
  assert.equal(w.expire(), undefined); assert.equal(w.owns('tests'), false); assert.equal(w.holding, true, 'the worker is still awaited');
  w.shell('late'); now += WORKER_WAIT_MS - 1;
  assert.equal(w.expire(), 'recover', 'an overdue worker still is a lost one'); assert.equal(w.notVerified, true);
});

test('when the operator speaks only the shells are let go', () => {
  const w = new WakeWorkers(() => 0);
  assert.equal(w.releaseShells(), false);
  w.shell('tests'); w.called('c'); w.launched('c', ['a']); w.result('c', ['a']);
  assert.equal(w.releaseShells(), true); assert.equal(w.owns('tests'), false); assert.equal(w.owns('a'), true); assert.equal(w.holding, true);
});
