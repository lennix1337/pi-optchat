import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimNext, MissionConflict, missionId, openMission, readMission, shouldStop, undoMission, updateMission } from '../src/mission-plan.ts';

const T0 = Date.parse('2026-12-10T12:00:00Z');
const MIN = 60_000;
const temp = () => mkdtempSync(join(tmpdir(), 'mission-plan-'));
const ref = { profile: 'swlucas05', channel: 'C0123', threadTs: '1765360000.000100', owner: 'U_OWNER' };
const open = (dir: string, items: string[] = []) => openMission(dir, { ...ref, items }, T0);
const states = (dir: string, id: string) => readMission(dir, id)!.items.map(item => `${item.id}:${item.status}`);

test('the mission id is stable per profile/channel/thread and bound to one owner', () => {
  const dir = temp();
  try {
    const id = missionId(ref.profile, ref.channel, ref.threadTs);
    assert.equal(id, missionId(ref.profile, ref.channel, ref.threadTs));
    assert.match(id, /^m_[0-9a-f]{12}$/);
    for (const [profile, channel, threadTs] of [['other', ref.channel, ref.threadTs], [ref.profile, 'C9', ref.threadTs], [ref.profile, ref.channel, '1765360000.000200']])
      assert.notEqual(id, missionId(profile, channel, threadTs));
    assert.throws(() => missionId('a\0b', 'c', 'd'), /invalid/);
    const first = open(dir, ['a', 'b']);
    assert.equal(first.id, id);
    assert.equal(first.owner, 'U_OWNER');
    const again = openMission(dir, { ...ref, items: ['ignored'] }, T0 + MIN);
    assert.equal(again.revision, first.revision, 'reopening the same thread changes nothing');
    assert.deepEqual(again.items.map(item => item.text), ['a', 'b']);
    assert.throws(() => openMission(dir, { ...ref, owner: 'U_OTHER' }, T0), /owner/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('two updates on the same revision never lose an item: the second one is refused and retries on the fresh plan', () => {
  const dir = temp();
  try {
    const plan = open(dir);
    updateMission(dir, plan.id, 1, 'U_OWNER', [{ add: 'first' }], T0);
    assert.throws(() => updateMission(dir, plan.id, 1, 'U_OWNER', [{ add: 'second' }], T0 + 1), (error: unknown) =>
      error instanceof MissionConflict && error.expected === 1 && error.current === 2);
    assert.deepEqual(readMission(dir, plan.id)!.items.map(item => item.text), ['first'], 'the refused write left no trace');
    updateMission(dir, plan.id, readMission(dir, plan.id)!.revision, 'U_OWNER', [{ add: 'second' }], T0 + 2);
    assert.deepEqual(readMission(dir, plan.id)!.items.map(item => item.text), ['first', 'second']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('two processes racing for the same revision: exactly one wins, no torn file', async () => {
  const dir = temp();
  try {
    const plan = open(dir);
    const script = `import { updateMission } from ${JSON.stringify(new URL('../src/mission-plan.ts', import.meta.url).href)};
      try { updateMission(process.argv[1], process.argv[2], 1, 'U_OWNER', [{ add: process.argv[3] }], Date.now()); console.log('won'); }
      catch (error) { console.log(error?.name); }`;
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const run = (text: string) => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--input-type=module', '-e', script, dir, plan.id, text], { env });
      let out = ''; child.stdout.on('data', chunk => { out += chunk; });
      child.on('error', reject).on('close', () => resolve(out.trim()));
    });
    const outcomes = (await Promise.all([run('x'), run('y')])).sort();
    assert.deepEqual(outcomes, ['MissionConflict', 'won']);
    assert.equal(readMission(dir, plan.id)!.items.length, 1);
    assert.equal(readMission(dir, plan.id)!.revision, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('done needs evidence, dropped needs a reason, and a closed item stays closed', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['a', 'b']);
    assert.throws(() => updateMission(dir, plan.id, 1, 'U_OWNER', [{ item: 'i1', status: 'done' }], T0), /evidence/);
    assert.throws(() => updateMission(dir, plan.id, 1, 'U_OWNER', [{ item: 'i1', status: 'done', evidence: '  ' }], T0), /evidence/);
    assert.throws(() => updateMission(dir, plan.id, 1, 'U_OWNER', [{ item: 'i2', status: 'dropped' }], T0), /reason/);
    assert.throws(() => updateMission(dir, plan.id, 1, 'U_OWNER', [{ item: 'i9', status: 'doing' }], T0), /no item i9/);
    assert.throws(() => updateMission(dir, plan.id, 1, 'U_OWNER', [{ item: 'i1', status: 'finished' as 'done' }], T0), /status/);
    assert.equal(readMission(dir, plan.id)!.revision, 1, 'a refused update writes nothing');
    updateMission(dir, plan.id, 1, 'U_OWNER', [{ item: 'i1', status: 'done', evidence: 'PR #1 merged' }, { item: 'i2', status: 'dropped', reason: 'operator said stop' }], T0);
    const closed = readMission(dir, plan.id)!;
    assert.equal(closed.items[0].evidence, 'PR #1 merged');
    assert.equal(closed.items[1].reason, 'operator said stop');
    assert.throws(() => updateMission(dir, plan.id, 2, 'U_OWNER', [{ item: 'i1', status: 'todo' }], T0), /closed/);
    assert.throws(() => updateMission(dir, plan.id, 2, 'U_OWNER', [{ item: 'i2', status: 'doing' }], T0), /closed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only the owner changes the plan; a claimer changes its own item', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['a', 'b']);
    const claim = claimNext(dir, plan.id, 'worker-1', T0)!;
    const revision = claim.plan.revision;
    assert.throws(() => updateMission(dir, plan.id, revision, 'stranger', [{ item: 'i2', status: 'dropped', reason: 'x' }], T0), /not allowed/);
    assert.throws(() => updateMission(dir, plan.id, revision, 'worker-1', [{ item: 'i2', status: 'doing' }], T0), /not allowed/);
    assert.throws(() => updateMission(dir, plan.id, revision, 'worker-1', [{ add: 'c' }], T0), /not allowed/);
    updateMission(dir, plan.id, revision, 'worker-1', [{ item: 'i1', status: 'done', evidence: 'ok' }], T0);
    assert.deepEqual(states(dir, plan.id), ['i1:done', 'i2:todo']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('claimNext gives each todo item to one claimer only, in order', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['a', 'b']);
    const one = claimNext(dir, plan.id, 'worker-1', T0)!, two = claimNext(dir, plan.id, 'worker-2', T0 + 1)!;
    assert.deepEqual([one.item.id, one.item.claimedBy], ['i1', 'worker-1']);
    assert.deepEqual([two.item.id, two.item.claimedBy], ['i2', 'worker-2']);
    assert.equal(claimNext(dir, plan.id, 'worker-3', T0 + 2), undefined, 'nothing left to claim');
    assert.deepEqual(states(dir, plan.id), ['i1:doing', 'i2:doing']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('claimNext refuses a blank claimer and leaves the item todo', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['a']);
    assert.throws(() => claimNext(dir, plan.id, ' ', T0), /claimer/);
    assert.deepEqual(states(dir, plan.id), ['i1:todo']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('claimNext skips waiting_you items: a review request does not block independent items', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['review me', 'independent']);
    updateMission(dir, plan.id, 1, 'U_OWNER', [{ item: 'i1', status: 'waiting_you', commitment: 'c_abc123' }], T0);
    const claim = claimNext(dir, plan.id, 'worker-1', T0 + 1)!;
    assert.equal(claim.item.id, 'i2');
    assert.equal(readMission(dir, plan.id)!.items[0].commitment, 'c_abc123');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('after a restart a done or doing step is never started again', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['build', 'test', 'ship']);
    const first = claimNext(dir, plan.id, 'run-1', T0)!;
    updateMission(dir, plan.id, first.plan.revision, 'run-1', [{ item: 'i1', status: 'done', evidence: 'commit abc1234' }], T0 + 1);
    claimNext(dir, plan.id, 'run-1', T0 + 2);
    const after = claimNext(dir, plan.id, 'run-2', T0 + 3)!;
    assert.equal(after.item.id, 'i3', 'neither the done step nor the step still marked doing is handed out again');
    assert.equal(claimNext(dir, plan.id, 'run-2', T0 + 4), undefined);
    assert.deepEqual(states(dir, plan.id), ['i1:done', 'i2:doing', 'i3:doing']);
    assert.equal(readMission(dir, plan.id)!.items[0].claimedBy, 'run-1');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an update returns a receipt and a short undo bound to that version', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['a']);
    const { receipt } = updateMission(dir, plan.id, 1, 'U_OWNER', [{ add: 'b' }], T0 + MIN);
    assert.equal(receipt.revision, 2);
    assert.equal(receipt.author, 'U_OWNER');
    assert.match(receipt.summary, /add b/);
    assert.equal(receipt.undo, `${plan.id}@2`);
    assert.ok(receipt.undo.length < 24);
    assert.throws(() => undoMission(dir, receipt.undo, 'stranger', T0 + 2 * MIN), /not allowed/);
    const undone = undoMission(dir, receipt.undo, 'U_OWNER', T0 + 2 * MIN);
    assert.deepEqual(undone.plan.items.map(item => item.text), ['a']);
    assert.equal(undone.plan.revision, 3, 'an undo is a new version, history is kept');
    assert.throws(() => undoMission(dir, receipt.undo, 'U_OWNER', T0 + 3 * MIN), /newer version/, 'the same undo twice');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('undo is refused once a newer version exists, so it cannot revert later work', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['a']);
    const { receipt } = updateMission(dir, plan.id, 1, 'U_OWNER', [{ add: 'b' }], T0);
    updateMission(dir, plan.id, 2, 'U_OWNER', [{ add: 'c' }], T0 + 1);
    assert.throws(() => undoMission(dir, receipt.undo, 'U_OWNER', T0 + 2), /newer version/);
    assert.deepEqual(readMission(dir, plan.id)!.items.map(item => item.text), ['a', 'b', 'c']);
    assert.throws(() => undoMission(dir, `${plan.id}@1`, 'U_OWNER', T0 + 2), /newer version/);
    assert.throws(() => undoMission(dir, `${plan.id}@9`, 'U_OWNER', T0 + 2), /No such version/);
    assert.throws(() => undoMission(dir, 'nonsense', 'U_OWNER', T0 + 2), /undo token/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('undoing a claim frees the item again; the creation cannot be undone', () => {
  const dir = temp(), other = temp();
  try {
    const plan = open(dir, ['a']);
    const claim = claimNext(dir, plan.id, 'worker-1', T0)!;
    undoMission(dir, claim.receipt.undo, 'worker-1', T0 + 1);
    assert.deepEqual(states(dir, plan.id), ['i1:todo']);
    assert.equal(readMission(dir, plan.id)!.items[0].claimedBy, undefined);
    assert.throws(() => undoMission(dir, `${plan.id}@3`, 'U_OWNER', T0 + 2), /undo of an undo/);
    assert.deepEqual(states(dir, plan.id), ['i1:todo'], 'undoing the undo would hand i1 back to worker-1 without a claim');
    assert.throws(() => claimNext(dir, plan.id, 'x'.repeat(201), T0 + 3), /claimer/);
    assert.throws(() => claimNext(dir, plan.id, 'a\0b', T0 + 3), /claimer/);
    const created = open(other);
    assert.throws(() => undoMission(other, `${created.id}@1`, 'U_OWNER', T0), /creation/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});

test('undo cannot reopen an item that the undone version closed, and the owner cannot take over a claimed item', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['a', 'b']);
    const claim = claimNext(dir, plan.id, 'worker-1', T0)!;
    assert.throws(() => updateMission(dir, plan.id, claim.plan.revision, 'U_OWNER', [{ item: 'i1', status: 'doing' }], T0), /already taken by worker-1/);
    const closed = updateMission(dir, plan.id, claim.plan.revision, 'worker-1', [{ item: 'i1', status: 'done', evidence: 'commit abc1234' }], T0 + 1);
    assert.throws(() => undoMission(dir, closed.receipt.undo, 'worker-1', T0 + 2), /closed item stays closed/);
    assert.equal(readMission(dir, plan.id)!.items[0].evidence, 'commit abc1234');
    updateMission(dir, plan.id, closed.plan.revision, 'U_OWNER', [{ item: 'i2', status: 'doing' }], T0 + 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a legacy free-text mission imports as a note, never as done items', () => {
  const dir = temp();
  try {
    const legacy = '- [x] deploy staging\n- [ ] write docs\nWaiting for the operator on billing.';
    const plan = openMission(dir, { ...ref, legacyText: legacy }, T0);
    assert.deepEqual(plan.items, []);
    assert.equal(plan.notes.length, 1);
    assert.equal(plan.notes[0].source, 'legacy');
    assert.equal(plan.notes[0].text, legacy);
    assert.deepEqual(shouldStop(plan, { now: T0 }), { stop: true, reason: 'empty' }, 'a note proves nothing was finished');
    const again = openMission(dir, { ...ref, legacyText: legacy }, T0 + MIN);
    assert.equal(again.notes.length, 1, 'importing twice does not duplicate the note');
    assert.equal(again.revision, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('shouldStop: all done, waiting on a person, no progress, budget, operator stop', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['a', 'b']);
    type Status = 'todo' | 'doing' | 'waiting_you' | 'done' | 'dropped';
    const withStatus = (...statuses: Status[]) => ({ ...plan, items: statuses.map((status, index) => ({ ...plan.items[0], id: `i${index + 1}`, status })) });
    assert.deepEqual(shouldStop(withStatus('todo', 'done'), { now: T0 }), { stop: false });
    assert.deepEqual(shouldStop(withStatus('done', 'dropped'), { now: T0 }), { stop: true, reason: 'all_done' });
    assert.deepEqual(shouldStop(withStatus('waiting_you', 'done'), { now: T0 }), { stop: true, reason: 'waiting_you' });
    assert.deepEqual(shouldStop(withStatus('waiting_you', 'todo'), { now: T0 }), { stop: false }, 'independent work continues');
    assert.deepEqual(shouldStop(withStatus('waiting_you', 'doing'), { now: T0 + MIN }), { stop: true, reason: 'waiting_you' }, 'nothing is left to claim, and the person is what is missing');
    assert.deepEqual(shouldStop(withStatus('doing', 'done'), { now: T0 + MIN }), { stop: true, reason: 'in_progress' });
    assert.deepEqual(shouldStop(withStatus('doing', 'todo'), { now: T0 + 31 * MIN }), { stop: true, reason: 'no_progress' });
    assert.deepEqual(shouldStop(withStatus('todo'), { now: T0 + 5 * MIN }), { stop: false });
    assert.deepEqual(shouldStop(withStatus('todo'), { now: T0 + 5 * MIN, budget: { used: 10, limit: 10 } }), { stop: true, reason: 'budget' });
    assert.deepEqual(shouldStop(withStatus('todo'), { now: T0 + 5 * MIN, budget: { used: 9, limit: 10 } }), { stop: false });
    assert.deepEqual(shouldStop(withStatus('todo'), { now: T0, stopped: true }), { stop: true, reason: 'stopped' });
    assert.deepEqual(shouldStop({ ...plan, items: [] }, { now: T0 }), { stop: true, reason: 'empty' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a claim counts as progress for the no-progress stop', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['a', 'b', 'c']);
    claimNext(dir, plan.id, 'w', T0 + 25 * MIN);
    assert.deepEqual(shouldStop(readMission(dir, plan.id)!, { now: T0 + 40 * MIN }), { stop: false });
    assert.deepEqual(shouldStop(readMission(dir, plan.id)!, { now: T0 + 60 * MIN }), { stop: true, reason: 'no_progress' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('revisions are immutable files and a half-written temp file never becomes the plan', () => {
  const dir = temp();
  try {
    const plan = open(dir, ['a']);
    updateMission(dir, plan.id, 1, 'U_OWNER', [{ add: 'b' }], T0);
    const folder = join(dir, 'missions', plan.id);
    const revisions = readdirSync(folder).filter(name => name.endsWith('.json')).sort();
    assert.equal(revisions.length, 2);
    writeFileSync(join(folder, '.tmp-crash'), '{"revision": 9, "items": [');
    assert.equal(readMission(dir, plan.id)!.revision, 2);
    assert.equal(JSON.parse(readFileSync(join(folder, revisions[0]), 'utf8')).items.length, 1, 'revision 1 is unchanged by later updates');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
