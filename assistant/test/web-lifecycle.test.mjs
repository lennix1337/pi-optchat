import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coordinatedDiscard, coordinatedDiscardIfAbsent, coordinatedReplay, coordinatedVerify, coordinatedWrite, mutationHash, PanelLifecycle } from '../web/src/state.js';

function storage() {
  const data = new Map();
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k), data };
}

test('confirmed write stays confirmed when history fails', async () => {
  const life = new PanelLifecycle('p', storage());
  const result = await life.write({ requestId: 'r', action: 'create' }, async () => ({ taskId: 't' }), async () => { throw Error('offline'); });
  assert.equal(result.task.taskId, 't'); assert.ok(result.historyError); assert.equal(life.marker, null);
});

test('uncertain marker is persisted before dispatch and only a matching body confirms it after reload', async () => {
  const store = storage(); const life = new PanelLifecycle('p', store);
  await assert.rejects(life.write({ requestId: 'r', taskId: 't', action: 'respond' }, async () => {
    assert.match([...store.data.values()][0], /"requestId":"r"/); throw Error('timeout');
  }, async () => {}));
  const restored = new PanelLifecycle('p', store);
  const entry = { operation: 'respond', event: { profileId: 'p', taskId: 't', source: { sourceEventId: 'r' } }, task: { taskId: 't' } };
  assert.equal(restored.reconcileLookup(restored.marker, { committed: true, entry, body: 'mismatch' }).status, 'mismatch');
  assert.equal(restored.reconcileLookup(restored.marker, { committed: true, entry, body: 'unknown' }).status, 'unverifiable');
  assert.equal(restored.reconcileLookup(restored.marker, { committed: true, entry }).status, 'unverifiable', 'a service that sends no verdict confirms nothing');
  assert.equal(store.data.size, 1);
  assert.equal(restored.reconcileLookup(restored.marker, { committed: true, entry, body: 'match' }).status, 'committed');
  assert.equal(store.data.size, 0);
});

test('storage failure prevents dispatch and pending writes cannot be replayed; stale conflict clears marker', async () => {
  let sent = 0;
  const broken = new PanelLifecycle('p', { getItem: () => null, setItem: () => { throw Error('storage'); } });
  await assert.rejects(broken.write({ requestId: 'r', action: 'create' }, async () => { sent++; }, async () => {}), /storage/);
  assert.equal(sent, 0);
  const life = new PanelLifecycle('p', storage());
  await assert.rejects(life.write({ requestId: 'r', action: 'create' }, async () => { throw Error('timeout'); }, async () => {}));
  await assert.rejects(life.write({ requestId: 's', action: 'create' }, async () => { sent++; }, async () => {}), /pending/);
  assert.equal(sent, 0);
  life.clearMarker();
  await assert.rejects(life.write({ requestId: 's', action: 'respond', taskId: 't' }, async () => { throw Object.assign(Error('stale'), { status: 409 }); }, async () => {}), /stale/);
  assert.equal(life.marker, null);
});

test('an already-open second panel observes another panel’s uncertain marker before sending', async () => {
  const store = storage();
  const first = new PanelLifecycle('p', store); const second = new PanelLifecycle('p', store);
  await assert.rejects(first.write({ requestId: 'first', action: 'create' }, async () => { throw Error('lost response'); }, async () => {}));
  let sent = false;
  await assert.rejects(second.write({ requestId: 'second', action: 'create' }, async () => { sent = true; return {}; }, async () => {}), /pending mutation/);
  assert.equal(sent, false);
});

test('a stale tab never removes a newer marker and observes another tab’s reconciliation', async () => {
  const store = storage(); const first = new PanelLifecycle('p', store);
  const lost = async () => { throw Error('lost'); };
  await assert.rejects(first.write({ requestId: 'A', action: 'create' }, lost, async () => {}));
  const stale = new PanelLifecycle('p', store);
  assert.equal(first.clearMarker(), true);
  await assert.rejects(first.write({ requestId: 'B', action: 'create' }, lost, async () => {}));
  assert.equal(stale.clearMarker(), false);
  assert.equal(JSON.parse(store.getItem(first.key)).requestId, 'B');
  first.clearMarker();
  stale.refreshMarker(); assert.equal(stale.marker, null);
});

test('proven pre-mutation HTTP refusals clear a marker, but 500 and transport failures do not', async () => {
  for (const status of [400, 401, 403, 404, 409, 500, undefined]) {
    const life = new PanelLifecycle('p', storage());
    await assert.rejects(life.write({ requestId: 'r', action: 'create' }, async () => { throw Object.assign(Error('refused'), { status }); }, async () => {}));
    assert.equal(Boolean(life.marker), status === 500 || status === undefined, String(status));
  }
});

test('cross-tab lock admission rejects unavailable or held locks before dispatch', async () => {
  const life = new PanelLifecycle('p', storage()); let sent = 0;
  const send = async () => { sent++; return { taskId: 't' }; };
  const marker = { requestId: 'r', action: 'create' };
  await assert.rejects(coordinatedWrite(life, undefined, marker, send, async () => {}), /coordination unavailable/);
  const busy = { request: async (name, options, callback) => { assert.equal(name, life.key); assert.equal(options.ifAvailable, true); return callback(null); } };
  await assert.rejects(coordinatedWrite(life, busy, marker, send, async () => {}), /panel busy/);
  assert.equal(sent, 0);
  assert.equal(life.storage.data.size, 0);
  const admitted = { request: async (name, options, callback) => callback({ name }) };
  const result = await coordinatedWrite(life, admitted, marker, send, async () => {});
  assert.equal(result.task.taskId, 't'); assert.equal(sent, 1);
});

test('a marker without a payload, written by an older tab, has no body hash to compare', async () => {
  assert.equal(await mutationHash({ requestId: 'r', action: 'create', path: '/web/api/tasks' }), null);
  assert.match(await mutationHash({ requestId: 'r', action: 'create', payload: { title: 'x' } }), /^[0-9a-f]{64}$/);
});

test('verification does not look up while another tab holds the lock and never clears a replacement marker', async () => {
  const store = storage(); const life = new PanelLifecycle('p', store);
  await assert.rejects(life.write({ requestId: 'A', action: 'create', payload: { title: 'x' } }, async () => { throw Error('lost'); }, async () => {}));
  const busy = { request: async (name, options, callback) => { assert.equal(name, life.key); assert.equal(options.ifAvailable, true); return callback(null); } };
  let lookups = 0;
  const entry = { operation: 'create', event: { profileId: 'p', taskId: 't', source: { sourceEventId: 'A' } }, task: { taskId: 't' } };
  await assert.rejects(coordinatedVerify(life, busy, async () => { lookups++; return { committed: true, body: 'match', entry }; }), /panel busy/);
  assert.equal(lookups, 0);
  assert.equal(JSON.parse(store.getItem(life.key)).requestId, 'A');
  const free = { request: async (name, options, callback) => callback({ name }) };
  const replaced = { requestId: 'B', action: 'create', payload: { title: 'y' } };
  const verdict = await coordinatedVerify(life, free, async () => { store.setItem(life.key, JSON.stringify(replaced)); return { committed: true, body: 'match', entry }; });
  assert.equal(verdict.status, 'stale');
  assert.equal(JSON.parse(store.getItem(life.key)).requestId, 'B', 'the replacement marker survives');
});

test('clearing a marker cannot remove a replacement identity', async () => {
  const store = storage(); const life = new PanelLifecycle('p', store);
  await assert.rejects(life.write({ requestId: 'A', action: 'create' }, async () => { throw Error('lost'); }, async () => {}));
  const expected = life.marker;
  store.setItem(life.key, JSON.stringify({ requestId: 'B', action: 'create' }));
  assert.equal(life.clearMarker(expected), false);
  assert.equal(JSON.parse(store.getItem(life.key)).requestId, 'B');
});

test('a stale draft keeps its text and revisions until explicitly rebound to the reviewed task', () => {
  const life = new PanelLifecycle('p', storage());
  const original = { taskId: 't', revision: 2, inputRevision: 3 };
  const current = { taskId: 't', revision: 4, inputRevision: 5 };
  life.saveDraft(original, 'private response');
  life.saveDraft(current, 'edited response');
  assert.deepEqual(life.draft(current), { revision: 2, inputRevision: 3, text: 'edited response' });
  life.rebaseDraft(current);
  assert.deepEqual(life.draft(current), { revision: 4, inputRevision: 5, text: 'edited response' });
  assert.equal(life.storage.data.size, 0);
});

test('paging progress survives polls and drafts retain their original decision', () => {
  const life = new PanelLifecycle('p', storage());
  life.pollPage('page2'); life.nextPage('page3'); life.pollPage('page2');
  assert.equal(life.cursor, 'page3'); life.nextPage(null); life.pollPage('page2'); assert.equal(life.cursor, null);
  const task = { taskId: 't', revision: 2, inputRevision: 3 };
  life.saveDraft(task, 'private response');
  assert.deepEqual(life.draft({ ...task, revision: 4, inputRevision: 5 }), { revision: 2, inputRevision: 3, text: 'private response' });
  assert.equal([...life.storage.data.values()].join(''), '');
});

test('pending action details persist across reloads and coordinatedVerify resolves committed vs absent', async () => {
  const store = storage();
  const life = new PanelLifecycle('p', store);
  const free = { request: async (name, options, callback) => { assert.equal(name, life.key); assert.equal(options.ifAvailable, true); return callback({ name }); } };
  const marker = { requestId: 'req-1', action: 'respond', taskId: 't-1', path: '/web/api/tasks/t-1/respond', payload: { revision: 2, inputRevision: 1, text: 'sim', channelId: 'panel' } };
  await assert.rejects(life.write(marker, async () => { throw Error('timeout'); }, async () => {}));

  const reloaded = new PanelLifecycle('p', store);
  assert.deepEqual(reloaded.marker, marker);

  const absent = await coordinatedVerify(reloaded, free, async () => ({ committed: false, entry: null }));
  assert.equal(absent.status, 'absent');
  assert.equal(reloaded.marker?.requestId, 'req-1', 'absent verification keeps lock until operator chooses retry or discard');

  const mismatched = await coordinatedVerify(reloaded, free, async () => ({
    committed: true,
    body: 'match',
    entry: { event: { profileId: 'other', taskId: 't-1', source: { sourceEventId: 'req-1' } }, task: { taskId: 't-1' } },
  }));
  assert.equal(mismatched.status, 'mismatch');
  assert.equal(reloaded.marker?.requestId, 'req-1');

  const committed = await coordinatedVerify(reloaded, free, async () => ({
    committed: true,
    body: 'match',
    entry: { operation: 'respond', event: { profileId: 'p', taskId: 't-1', channelId: 'panel', source: { sourceEventId: 'req-1' } }, task: { taskId: 't-1', revision: 3, status: 'working' } },
  }));
  assert.equal(committed.status, 'committed');
  assert.equal(committed.entry.task.revision, 3);
  assert.equal(reloaded.marker, null);
  assert.equal(store.data.size, 0);
});

test('coordinatedReplay reuses the original requestId, reconciles 409 conflicts, and respects concurrent tabs', async () => {
  const store = storage();
  const life = new PanelLifecycle('p', store);
  const free = { request: async (name, options, callback) => callback({ name }) };
  const busy = { request: async (name, options, callback) => { assert.equal(options.ifAvailable, true); return callback(null); } };
  const marker = { requestId: 'req-retry', action: 'create', path: '/web/api/tasks', payload: { title: 'Enviar', channelId: 'Pessoal' } };
  await assert.rejects(life.write(marker, async () => { throw Object.assign(Error('500'), { status: 500 }); }, async () => {}));

  let sentRequestId = null;
  await assert.rejects(coordinatedReplay(life, busy, life.marker, async m => { sentRequestId = m.requestId; return {}; }, async () => {}), /panel busy/);
  assert.equal(sentRequestId, null);

  await assert.rejects(coordinatedReplay(life, free, life.marker, async m => {
    sentRequestId = m.requestId;
    throw Object.assign(Error('timeout'), { name: 'TimeoutError' });
  }, async () => {}), /timeout/);
  assert.equal(sentRequestId, 'req-retry');
  assert.equal(life.marker?.requestId, 'req-retry');

  await assert.rejects(coordinatedReplay(life, free, life.marker, async m => {
    sentRequestId = m.requestId;
    throw Object.assign(Error('conflict'), { status: 409 });
  }, async () => {}), /conflict/);
  assert.equal(sentRequestId, 'req-retry');
  assert.equal(life.marker, null, '409 conflict on replay clears the pending marker');

  await assert.rejects(life.write({ ...marker, requestId: 'req-ok' }, async () => { throw Error('offline'); }, async () => {}));
  const result = await coordinatedReplay(life, free, life.marker, async m => {
    assert.equal(m.requestId, 'req-ok');
    return { taskId: 't-new', revision: 1 };
  }, async () => {});
  assert.equal(result.task.taskId, 't-new');
  assert.equal(life.marker, null);
});

test('a 409 on replay clears the marker only after a lookup shows no other operation took the request', async () => {
  const free = { request: async (name, options, callback) => callback({ name }) };
  const conflict = async () => { throw Object.assign(Error('conflict'), { status: 409, body: {} }); };
  const pending = async () => {
    const life = new PanelLifecycle('p', storage());
    await assert.rejects(life.write({ requestId: 'req-9', action: 'respond', taskId: 't-1' }, async () => { throw Error('offline'); }, async () => {}));
    return life;
  };
  const entry = (operation, taskId = 't-1') => ({ operation, event: { profileId: 'p', taskId: 't-1', source: { sourceEventId: 'req-9' } }, task: { taskId, revision: 3, status: 'working' } });

  const other = await pending();
  await assert.rejects(coordinatedReplay(other, free, other.marker, conflict, async () => {}, async () => ({ committed: true, body: 'mismatch', entry: entry('transition') })), /unverified/);
  assert.equal(other.marker?.requestId, 'req-9', 'a different operation under the same ID keeps the marker');

  const offline = await pending();
  await assert.rejects(coordinatedReplay(offline, free, offline.marker, conflict, async () => {}, async () => { throw Error('down'); }), /unverified/);
  assert.equal(offline.marker?.requestId, 'req-9');

  const same = await pending();
  assert.equal((await coordinatedReplay(same, free, same.marker, conflict, async () => {}, async () => ({ committed: true, body: 'match', entry: entry('respond') }))).task.taskId, 't-1');
  assert.equal(same.marker, null, 'the same operation already saved confirms the work');

  const refused = await pending();
  await assert.rejects(coordinatedReplay(refused, free, refused.marker, conflict, async () => {}, async () => ({ committed: false, entry: null })), /conflict/);
  assert.equal(refused.marker, null, 'a real conflict with nothing recorded clears the marker');

  const lateCancel = await pending();
  await assert.rejects(coordinatedReplay(lateCancel, free, lateCancel.marker, conflict, async () => {}, async () => ({ committed: false, entry: null, cancelled: true })), error => error.body?.cancelled === true);
  assert.equal(lateCancel.marker, null, 'a cancellation found by the lookup reaches the panel as a cancellation');

  const cancelled = await pending();
  await assert.rejects(coordinatedReplay(cancelled, free, cancelled.marker, async () => { throw Object.assign(Error('cancelled'), { status: 409, body: { cancelled: true } }); }, async () => {}, async () => { throw Error('not asked'); }), /cancelled/);
  assert.equal(cancelled.marker, null);
});

test('a 401 on replay keeps the marker so the original request is looked up after signing in again', async () => {
  const life = new PanelLifecycle('p', storage());
  const free = { request: async (name, options, callback) => callback({ name }) };
  await assert.rejects(life.write({ requestId: 'req-401', action: 'create' }, async () => { throw Object.assign(Error('500'), { status: 500 }); }, async () => {}));
  await assert.rejects(coordinatedReplay(life, free, life.marker, async () => { throw Object.assign(Error('signed out'), { status: 401 }); }, async () => {}), /signed out/);
  assert.equal(life.marker?.requestId, 'req-401');
});

test('a 403 on replay keeps the marker: it does not prove what happened to the original request', async () => {
  const life = new PanelLifecycle('p', storage());
  const free = { request: async (name, options, callback) => callback({ name }) };
  await assert.rejects(life.write({ requestId: 'req-403', action: 'create' }, async () => { throw Object.assign(Error('500'), { status: 500 }); }, async () => {}));
  await assert.rejects(coordinatedReplay(life, free, life.marker, async () => { throw Object.assign(Error('csrf'), { status: 403 }); }, async () => {}), /csrf/);
  assert.equal(life.marker?.requestId, 'req-403');
});

test('a lookup that reports the request as cancelled is its own status, never absent', async () => {
  const life = new PanelLifecycle('p', storage());
  await assert.rejects(life.write({ requestId: 'req-c', action: 'create' }, async () => { throw Error('offline'); }, async () => {}));
  assert.equal(life.reconcileLookup(life.marker, { committed: false, entry: null, cancelled: true }).status, 'cancelled');
  assert.equal(life.reconcileLookup(life.marker, { committed: false, entry: null }).status, 'absent');
});

test('the service compares the full mutation body: same ID, task and channel with different reply text is a mismatch that keeps the marker and the draft', async () => {
  const free = { request: async (name, options, callback) => callback({ name }) };
  const task = { taskId: 't-1', revision: 3, inputRevision: 2 };
  const sent = { requestId: 'req-t', action: 'respond', taskId: 't-1', path: '/web/api/tasks/t-1/respond', payload: { channelId: 'panel', revision: 3, inputRevision: 2, text: 'texto pendente' } };
  const recorded = async text => mutationHash({ ...sent, payload: { ...sent.payload, text } });
  const service = recordedText => async marker => ({
    committed: true,
    body: await mutationHash(marker) === await recorded(recordedText) ? 'match' : 'mismatch',
    entry: { operation: 'respond', event: { profileId: 'p', taskId: 't-1', source: { sourceEventId: 'req-t' } }, task: { taskId: 't-1', revision: 4, status: 'working' } },
  });
  const pending = async () => {
    const life = new PanelLifecycle('p', storage());
    life.saveDraft(task, 'texto pendente');
    await assert.rejects(life.write(sent, async () => { throw Error('offline'); }, async () => {}));
    return life;
  };

  const other = await pending();
  const verdict = await coordinatedVerify(other, free, service('outro texto'));
  assert.equal(verdict.status, 'mismatch');
  assert.equal(other.marker?.requestId, 'req-t', 'the marker stays');
  assert.equal(other.draft(task).text, 'texto pendente', 'the draft stays');

  const same = await pending();
  assert.equal((await coordinatedVerify(same, free, service('texto pendente'))).status, 'committed');
  assert.equal(same.marker, null);

  const noVerdict = await pending();
  const legacy = await coordinatedVerify(noVerdict, free, async () => ({ committed: true, body: 'unknown', entry: { operation: 'respond', event: { profileId: 'p', source: { sourceEventId: 'req-t' } }, task } }));
  assert.equal(legacy.status, 'unverifiable', 'an action saved before the service kept hashes cannot be checked');
  assert.equal(noVerdict.marker?.requestId, 'req-t');
  assert.equal(noVerdict.draft(task).text, 'texto pendente');
  assert.equal(await coordinatedDiscard(noVerdict, free, legacy.marker), true, 'the notice can be dismissed');
  assert.equal(noVerdict.marker, null);
});

test('a mismatch hands back the marker so the panel can dismiss the notice, and dismissing clears only that marker', async () => {
  const free = { request: async (name, options, callback) => callback({ name }) };
  const life = new PanelLifecycle('p', storage());
  await assert.rejects(life.write({ requestId: 'req-m', action: 'respond', taskId: 't-1' }, async () => { throw Error('offline'); }, async () => {}));
  const taken = { committed: true, body: 'mismatch', entry: { operation: 'transition', event: { profileId: 'p', taskId: 't-1', source: { sourceEventId: 'req-m' } }, task: { taskId: 't-1', revision: 3, status: 'working' } } };
  const verified = await coordinatedVerify(life, free, async () => taken);
  assert.equal(verified.status, 'mismatch');
  assert.equal(verified.marker?.requestId, 'req-m', 'a mismatch carries the marker it refers to');
  assert.equal(life.marker?.requestId, 'req-m', 'the mismatch itself keeps the marker');
  const changed = { ...verified.marker, requestId: 'req-other' };
  assert.equal(await coordinatedDiscard(life, free, changed), false, 'a marker the operator did not see is not dismissed');
  assert.equal(life.marker?.requestId, 'req-m');
  assert.equal(await coordinatedDiscard(life, free, verified.marker), true);
  assert.equal(life.marker, null);
});

test('discard asks the service to cancel the request under the lock and keeps the work when it committed first', async () => {
  const free = { request: async (name, options, callback) => callback({ name }) };
  const pending = async () => {
    const life = new PanelLifecycle('p', storage());
    await assert.rejects(life.write({ requestId: 'req-d', action: 'create' }, async () => { throw Error('offline'); }, async () => {}));
    return life;
  };
  const cancelled = await pending();
  assert.equal((await coordinatedDiscardIfAbsent(cancelled, free, cancelled.marker, async () => ({ committed: false, entry: null, cancelled: true }))).status, 'discarded');
  assert.equal(cancelled.marker, null);

  const unconfirmed = await pending();
  assert.equal((await coordinatedDiscardIfAbsent(unconfirmed, free, unconfirmed.marker, async () => ({ committed: false, entry: null }))).status, 'absent', 'a service that only reports absence has not stopped a late POST');
  assert.equal(unconfirmed.marker?.requestId, 'req-d');

  const committed = await pending();
  const entry = { operation: 'create', event: { profileId: 'p', taskId: 't', source: { sourceEventId: 'req-d' } }, task: { taskId: 't' } };
  assert.equal((await coordinatedDiscardIfAbsent(committed, free, committed.marker, async () => ({ committed: true, body: 'match', entry }))).status, 'committed');
  assert.equal(committed.marker, null);

  const unknown = await pending();
  assert.equal((await coordinatedDiscardIfAbsent(unknown, free, unknown.marker, async () => ({}))).status, 'unknown');
  assert.equal(unknown.marker?.requestId, 'req-d');
});

test('coordinatedDiscard acquires the profile lock and never clears a replacement marker from another tab', async () => {
  const store = storage();
  const tabA = new PanelLifecycle('p', store);
  const tabB = new PanelLifecycle('p', store);
  const free = { request: async (name, options, callback) => { assert.equal(name, tabA.key); assert.equal(options.ifAvailable, true); return callback({ name }); } };
  const busy = { request: async (name, options, callback) => callback(null) };

  await assert.rejects(tabA.write({ requestId: 'req-a', action: 'create' }, async () => { throw Error('offline'); }, async () => {}));
  const staleMarker = tabA.marker;
  await assert.rejects(coordinatedDiscard(tabA, busy, staleMarker), /panel busy/);
  assert.equal(JSON.parse(store.getItem(tabA.key)).requestId, 'req-a');

  assert.equal(await coordinatedDiscard(tabB, free, staleMarker), true);
  assert.equal(store.data.size, 0);

  await assert.rejects(tabB.write({ requestId: 'req-b', action: 'create' }, async () => { throw Error('offline'); }, async () => {}));
  assert.equal(await coordinatedDiscard(tabA, free, staleMarker), false);
  assert.equal(JSON.parse(store.getItem(tabA.key)).requestId, 'req-b');
});
