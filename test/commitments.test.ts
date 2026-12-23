import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addCommitment, boardWaiting, COMMITMENTS_FILE, commitmentsContext, commitmentsReadBytes, commitmentsTool, Presence, PRESENCE_REPORT_MS, PRESENCE_STALL_MS, readCommitments, registerCommitments, STALE_MS, summaryLines, updateCommitment, waitingItems } from '../src/commitments.ts';
import { composeSummary } from '../src/slack-reports.ts';
import { plainToolResult } from './support.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'commitments-'));
const T0 = Date.parse('2026-10-30T21:00:00Z');

test('a commitment is added, shown in the turn block with its deadline in UTC-3, and closed only with evidence', () => {
  const dir = temp();
  try {
    const c = addCommitment(dir, { text: 'Merge PR #31 after CI', source: '91900', next: 'wait CI', dueInMinutes: 90 }, T0);
    assert.match(c.id, /^c_[0-9a-f]{6}$/);
    const block = commitmentsContext(readCommitments(dir), T0 + 30 * 60_000);
    assert.match(block, /Open commitments \(1/);
    assert.match(block, new RegExp(`${c.id} \\[open, due 19:30 \\(in 1h\\)\\] Merge PR #31 after CI — next: wait CI`));
    assert.throws(() => updateCommitment(dir, { id: c.id, status: 'done' }, T0), /PR or commit link/);
    updateCommitment(dir, { id: c.id, status: 'done', evidence: 'gh pr view 31: MERGED https://github.com/o/r/pull/31' }, T0 + 60_000);
    assert.equal(commitmentsContext(readCommitments(dir), T0 + 120_000), '', 'nothing open, nothing in the prompt');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the turn block has room for every open item: far ones as a dated title, near ones with the next step, the 24h rule once', () => {
  const dir = temp();
  try {
    const long = 'x'.repeat(390), day = 24 * 60;
    for (let i = 0; i < 16; i++) addCommitment(dir, { text: `far ${i} ${long}`, source: '1', next: long, dueInMinutes: (i + 5) * day }, T0);
    for (let i = 0; i < 8; i++) addCommitment(dir, { text: `ask ${i}`, source: '1', next: long, owner: 'operator' }, T0);
    const late = [0, 1].map(i => addCommitment(dir, { text: `late ${i}`, source: '1', next: 'rerun', dueInMinutes: 60 }, T0));
    const block = commitmentsContext(readCommitments(dir), T0 + 2 * day * 60_000);
    for (const c of readCommitments(dir)) assert.ok(block.includes(c.id), c.text.slice(0, 8));
    assert.match(block, /\[open, due 2026-11-04\] far 0 x+…/);
    for (const c of late) assert.match(block, new RegExp(`${c.id} \\[open, due 19:00\\] late \\d · overdue 24h.* — next: rerun`));
    assert.equal(block.split('close it with evidence, narrow it').length, 2);
    const allDue = commitmentsContext(readCommitments(dir).slice(0, 24).map(c => c.due ? { ...c, due: new Date(T0 + 60 * 60_000).toISOString() } : c), T0);
    for (const c of readCommitments(dir).slice(16, 24)) assert.ok(allDue.includes(c.id), 'a day full of deadlines does not push out what waits for him');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('closing or dropping needs a merged PR or commit link, or the operator quoted', () => {
  const dir = temp();
  try {
    const a = addCommitment(dir, { text: 'a', source: '1', next: 'x' }, T0), b = addCommitment(dir, { text: 'b', source: '1', next: 'x' }, T0);
    const c = addCommitment(dir, { text: 'c', source: '1', next: 'x' }, T0);
    assert.throws(() => updateCommitment(dir, { id: a.id, status: 'done', evidence: 'tests pass, looks done' }, T0), /PR or commit link that shipped it/);
    assert.throws(() => updateCommitment(dir, { id: b.id, status: 'dropped' }, T0), /PR or commit link that shipped it/);
    assert.throws(() => updateCommitment(dir, { id: b.id, status: 'dropped', evidence: 'operator asked why it is here' }, T0), /operator's order quoted/);
    updateCommitment(dir, { id: a.id, status: 'done', evidence: 'merged https://github.com/o/r/commit/abc1234' }, T0);
    assert.throws(() => updateCommitment(dir, { id: b.id, status: 'dropped', evidence: 'operator: "ok"' }, T0), /operator's order quoted/, 'a two-letter quote is not an order');
    assert.throws(() => updateCommitment(dir, { id: b.id, status: 'dropped', evidence: 'operator: "remove esse compromisso"' }, T0), /operator's order quoted/, 'without a check of his messages a quote never closes');
    const said = (quote: string, since: string) => since === b.createdAt && 'pode, remove esse compromisso'.includes(quote);
    assert.throws(() => updateCommitment(dir, { id: b.id, status: 'dropped', evidence: 'operator: "pode, remove"' }, T0, said), /operator's order quoted/, 'a two-word quote is not an order');
    updateCommitment(dir, { id: b.id, status: 'dropped', evidence: 'operator: "remove esse compromisso"' }, T0, said);
    updateCommitment(dir, { id: c.id, status: 'done', evidence: 'https://github.com/o/r/pull/7 MERGED' }, T0);
    assert.deepEqual(readCommitments(dir).map(i => i.status), ['done', 'dropped', 'done']);
    assert.throws(() => updateCommitment(dir, { id: a.id, status: 'dropped', evidence: 'never mind' }, T0), /PR or commit link that shipped it/, 'done -> dropped needs proof too');
    const d = addCommitment(dir, { text: 'd', source: '1', next: 'x', links: { prs: ['o/r#9'] } }, T0);
    assert.throws(() => updateCommitment(dir, { id: d.id, status: 'done', evidence: 'https://github.com/o/r/pull/7' }, T0), /linked PRs/, 'an unrelated PR does not close a PR-linked item');
    assert.throws(() => updateCommitment(dir, { id: d.id, status: 'done', evidence: 'https://github.com/o/r/commit/abc1234' }, T0), /linked PRs/, 'a commit does not close a PR-linked item');
    updateCommitment(dir, { id: d.id, status: 'done', evidence: 'https://github.com/o/r/pull/9 merged' }, T0);
    const e = addCommitment(dir, { text: 'e', source: '1', next: 'x' }, T0);
    updateCommitment(dir, { id: e.id, status: 'done', evidence: 'https://github.com/o/r/pull/3' }, T0);
    updateCommitment(dir, { id: e.id, status: 'open' }, T0);
    assert.throws(() => updateCommitment(dir, { id: e.id, status: 'dropped' }, T0), /PR or commit link/, 'old proof of done does not justify a drop');
    assert.throws(() => updateCommitment(dir, { id: e.id, status: 'done' }, T0), /PR or commit link/, 'a reopened item needs fresh proof');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('overdue items and day-old items without a next step or progress are flagged and listed first', () => {
  const dir = temp();
  try {
    const fresh = addCommitment(dir, { text: 'fresh', source: '1', next: 'x' }, T0);
    const late = addCommitment(dir, { text: 'late', source: '2', next: 'y', dueInMinutes: 10 }, T0);
    const aimless = addCommitment(dir, { text: 'aimless', source: '3' }, T0);
    const now = T0 + STALE_MS + 60_000;
    const lines = commitmentsContext(readCommitments(dir), now).split('\n').slice(1);
    assert.match(lines[0]!, new RegExp(`^- ⚠ OVERDUE 23h51m · ${late.id}`));
    assert.ok(lines.some(l => l.includes(`⚠ no next step for 24h+ · ${aimless.id}`)));
    assert.ok(lines.some(l => l.includes(`⚠ no progress for 24h1m · ${fresh.id}`)), 'a next step alone does not keep an item fresh forever');
    updateCommitment(dir, { id: fresh.id, progress: 'CI started' }, now);
    assert.ok(!commitmentsContext(readCommitments(dir), now).includes(`⚠ no progress for 24h1m · ${fresh.id}`), 'progress resets the stale clock');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a new operator decision supersedes the old item, which is dropped, not left open', () => {
  const dir = temp();
  try {
    const old = addCommitment(dir, { text: 'deploy Friday', source: '10', owner: 'operator' }, T0);
    assert.equal(old.status, 'waiting_operator');
    const replacement = addCommitment(dir, { text: 'deploy Monday', source: '11', owner: 'operator', supersedes: old.id }, T0 + 1);
    const items = readCommitments(dir);
    assert.equal(items.find(c => c.id === old.id)!.status, 'dropped');
    assert.match(items.find(c => c.id === old.id)!.notes.at(-1)!.text, new RegExp(`superseded by ${replacement.id}`));
    assert.throws(() => addCommitment(dir, { text: 'again', source: '12', supersedes: old.id }, T0 + 2), /already dropped/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the 07:00 summary lists what waits on the operator and my overdue or stuck items', () => {
  const dir = temp();
  try {
    addCommitment(dir, { text: 'Approve the DentAI deploy', source: '1', owner: 'operator' }, T0);
    addCommitment(dir, { text: 'Fix flaky test', source: '2', next: 'rerun', dueInMinutes: 60 }, T0);
    addCommitment(dir, { text: 'On track', source: '3', next: 'z', dueInMinutes: 600 }, T0);
    const lines = summaryLines(readCommitments(dir), T0 + 2 * 3_600_000);
    assert.deepEqual(lines.waiting, ['Approve the DentAI deploy']);
    assert.deepEqual(lines.attention, ['Fix flaky test — atrasado 1h (próximo: rerun)']);
    const text = composeSummary({ day: [], waiting: [], prs: [], approvals: 0, commitments: lines });
    assert.match(text, /\*Precisa de você hoje\*\n• Pendência: Approve the DentAI deploy/);
    assert.match(text, /\*Compromissos meus atrasados ou parados \(1\)\*\n• Fix flaky test — atrasado 1h \(próximo: rerun\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('summary keeps day-overdue operator requests without choices visible and flags them for triage', () => {
  const dir = temp();
  try {
    const mine = addCommitment(dir, { text: 'Resolve stale wait', source: '1', next: 'investigate', dueInMinutes: 1 }, T0);
    updateCommitment(dir, { id: mine.id, status: 'waiting_operator' }, T0 + 1);
    const question = addCommitment(dir, { text: 'Choose deployment', source: '2', next: 'Which day?', choices: ['Monday', 'Tuesday'], dueInMinutes: 1 }, T0);
    updateCommitment(dir, { id: question.id, status: 'waiting_operator' }, T0 + 1);
    addCommitment(dir, { text: 'Operator task', source: '3', owner: 'operator', dueInMinutes: 1 }, T0);
    const approval = addCommitment(dir, { text: 'Autorizar deploy', source: '4', next: 'Aprova o deploy?', dueInMinutes: 1 }, T0);
    updateCommitment(dir, { id: approval.id, status: 'waiting_operator' }, T0 + 1);
    const lines = summaryLines(readCommitments(dir), T0 + STALE_MS + 60_000);
    assert.deepEqual(lines.waiting, ['Resolve stale wait (próximo: investigate)', 'Choose deployment (próximo: Which day?)', 'Operator task', 'Autorizar deploy (próximo: Aprova o deploy?)']);
    assert.deepEqual(lines.attention, ['Resolve stale wait — atrasado 24h · revisar espera (próximo: investigate)', 'Autorizar deploy — atrasado 24h · revisar espera (próximo: Aprova o deploy?)']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('presence: 10 min without a word to the operator, then 30 min without recorded progress, each nudged once until reset', () => {
  const p = new Presence();
  assert.equal(p.check(T0), undefined, 'no turn running');
  p.start(T0);
  assert.equal(p.check(T0 + PRESENCE_REPORT_MS - 1), undefined);
  assert.match(p.check(T0 + PRESENCE_REPORT_MS)!, /10m without a word to the operator.*slack_send/);
  assert.equal(p.check(T0 + PRESENCE_REPORT_MS + 1), undefined, 'once');
  p.reported(T0 + 22 * 60_000);
  assert.equal(p.check(T0 + 25 * 60_000), undefined, 'a Slack line resets the report clock');
  const stall = p.check(T0 + PRESENCE_STALL_MS);
  assert.match(stall!, /30m without recorded progress.*Stop and change course/, 'a Slack line is not progress');
  assert.equal(p.check(T0 + PRESENCE_STALL_MS + 1), undefined);
  p.progressed(T0 + 31 * 60_000); p.reported(T0 + 31 * 60_000);
  assert.equal(p.check(T0 + 40 * 60_000), undefined, 'progress resets the stall clock');
  assert.match(p.check(T0 + 61 * 60_000)!, /30m without recorded progress/, 'and the stall nudge comes back after another 30 min');
  p.start(T0 + 50 * 60_000);
  assert.equal(p.check(T0 + 55 * 60_000), undefined, 'a new turn starts both clocks');
});

test('presence counts the operator as told only when slack_send succeeds, through the registered hooks', () => {
  const dir = temp();
  type Handler = (event: Record<string, unknown>) => unknown;
  const handlers = new Map<string, Handler>();
  const pi = { registerTool: () => {}, on: (name: string, handler: Handler) => { handlers.set(name, handler); } };
  let now = T0;
  registerCommitments(pi as never, () => ({ dir, sourceExists: () => true }), () => now);
  const fire = (name: string, event: Record<string, unknown>) => handlers.get(name)?.(event);
  const send = (isError: boolean) => {
    fire('tool_call', { toolName: 'slack_send', toolCallId: 's', input: {} });
    return fire('tool_result', { toolName: 'slack_send', toolCallId: 's', input: {}, isError, content: [{ type: 'text', text: isError ? 'refused' : 'Sent' }] });
  };
  const otherTool = () => plainToolResult(fire);
  try {
    fire('agent_start', {});
    now = T0 + PRESENCE_REPORT_MS + 60_000;
    const failed = send(true) as { content: { text: string }[] } | undefined;
    assert.match(failed?.content.at(-1)?.text ?? '', /without a word to the operator/, 'a refused or failed send told the operator nothing');
    fire('agent_start', {});
    now += PRESENCE_REPORT_MS + 60_000;
    send(false);
    assert.equal(otherTool(), undefined, 'a delivered send resets the report clock');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the tool requires a real source message and reports progress', async () => {
  const dir = temp();
  let progressed = 0;
  const tool = commitmentsTool(() => ({ dir, sourceExists: id => id === '5' }), () => { progressed++; });
  try {
    await assert.rejects(tool.execute('a', { action: 'add', text: 'x', source: '6' }), /source/);
    const added = await tool.execute('b', { action: 'add', text: 'Answer question 90587', source: '5', next: 'reply' });
    const id = /c_[0-9a-f]{6}/.exec(added.content[0]!.text)![0];
    await tool.execute('c', { action: 'update', id, progress: 'drafted' });
    assert.equal(progressed, 2);
    const listed = await tool.execute('d', { action: 'list' });
    assert.match(listed.content[0]!.text, /Answer question 90587 — next: reply · last: \d\d:\d\d drafted/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a commitment that starts waiting on the operator tells him once, at the change', async () => {
  const dir = temp();
  const waited: string[] = [];
  const tool = commitmentsTool(() => ({ dir, sourceExists: id => id === '5' }), () => {}, () => {}, item => { waited.push(item.id); });
  try {
    const added = await tool.execute('a', { action: 'add', text: 'Build the exe', source: '5' });
    const id = /c_[0-9a-f]{6}/.exec(added.content[0]!.text)![0];
    assert.deepEqual(waited, [], 'an open commitment of mine does not ping him');
    await tool.execute('b', { action: 'update', id, status: 'waiting_operator', next: 'play until the skin goes black' });
    await tool.execute('c', { action: 'update', id, progress: 'still waiting' });
    assert.deepEqual(waited, [id], 'only the change into waiting pings him');
    await tool.execute('d', { action: 'add', text: 'Approve the deploy', source: '5', owner: 'operator' });
    assert.equal(waited.length, 2, 'a new item he owns pings him too');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a commitments file with an unknown status or a damaged item is unreadable, not a commitment that stays open forever', () => {
  const dir = temp();
  try {
    const item = addCommitment(dir, { text: 'ship the fix', source: '1' }, T0);
    const file = join(dir, 'commitments.json');
    const document = JSON.parse(readFileSync(file, 'utf8')) as { version: 1; items: Record<string, unknown>[] };
    for (const damage of [{ status: 'finished' }, { status: undefined }, { notes: undefined }, { createdAt: 'yesterday' }, { owner: 'someone' }]) {
      writeFileSync(file, JSON.stringify({ ...document, items: [{ ...item, ...damage }] }));
      assert.throws(() => readCommitments(dir), /Unreadable commitments file/, JSON.stringify(damage));
      assert.throws(() => updateCommitment(dir, { id: item.id, progress: 'x' }, T0), /Unreadable commitments file/);
    }
    writeFileSync(file, JSON.stringify(document));
    assert.equal(readCommitments(dir).length, 1, 'the undamaged file still reads');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('choices: a waiting item carries the answers the Home offers; an empty list clears them; too many are refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'commit-choices-'));
  try {
    const item = addCommitment(dir, { text: 'Confirmar o DM', source: '1', owner: 'operator', next: 'diga se chegou', choices: ['chegou', 'não chegou', 'chegou'] });
    assert.deepEqual(item.choices, ['chegou', 'não chegou'], 'duplicates folded');
    assert.deepEqual(waitingItems(readCommitments(dir), Date.now()), [{ text: 'Confirmar o DM', since: Date.parse(item.createdAt), ask: 'diga se chegou', choices: ['chegou', 'não chegou'] }]);
    assert.equal(updateCommitment(dir, { id: item.id, progress: 'x' }).choices?.length, 2, 'kept when not named');
    assert.equal(updateCommitment(dir, { id: item.id, choices: [] }).choices, undefined, 'cleared');
    assert.throws(() => updateCommitment(dir, { id: item.id, choices: ['a', 'b', 'c', 'd', 'e'] }), /At most 4/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('source "latest" is the operator\'s latest message, and a missing source names it', async () => {
  const dir = temp();
  let latest: string | undefined = '5';
  const tool = commitmentsTool(() => ({ dir, sourceExists: id => id === '5', latestSource: () => latest }));
  try {
    await assert.rejects(tool.execute('a', { action: 'add', text: 'x' }), /add needs source.*"latest".*now 5/);
    await tool.execute('b', { action: 'add', text: 'Answer the question', source: 'latest' });
    assert.equal(readCommitments(dir)[0]!.source, '5');
    latest = undefined;
    await assert.rejects(tool.execute('c', { action: 'add', text: 'y', source: 'latest' }), /no operator message yet/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the board keeps overdue operator requests without choices visible with their id and age', () => {
  const dir = mkdtempSync(join(tmpdir(), 'commit-board-'));
  try {
    const now = Date.parse('2026-11-11T18:40:00Z'), day = 24 * 3_600_000, hour = 3_600_000;
    const asked = addCommitment(dir, { text: 'DentAI cache HTML: libera o deploy web?', source: '1', owner: 'operator', next: 'sim ou não', choices: ['sim', 'não'] }, now - 44 * hour);
    const mine = addCommitment(dir, { text: 'fechar o PR', source: '1', due: new Date(now - 2 * day).toISOString() }, now - 3 * day);
    updateCommitment(dir, { id: mine.id, status: 'waiting_operator' }, now - hour);
    const question = addCommitment(dir, { text: 'liberar a cota', source: '1', due: new Date(now - 2 * day).toISOString() }, now - 3 * day);
    updateCommitment(dir, { id: question.id, status: 'waiting_operator', choices: ['sim', 'não'] }, now - hour);
    const approval = addCommitment(dir, { text: 'Autorizar deploy', source: '1', next: 'Aprova o deploy?', due: new Date(now - 2 * day).toISOString() }, now - 3 * day);
    updateCommitment(dir, { id: approval.id, status: 'waiting_operator' }, now - hour);
    const board = boardWaiting(readCommitments(dir), now);
    assert.deepEqual(board.map(item => item.id).sort(), [asked.id, mine.id, question.id, approval.id].sort());
    assert.equal(board.find(item => item.id === approval.id)?.ask, 'Aprova o deploy?');
    assert.deepEqual(board.find(item => item.id === asked.id), { id: asked.id, text: asked.text, since: Date.parse(asked.updatedAt), ask: 'sim ou não', choices: ['sim', 'não'] });
    assert.equal(waitingItems(readCommitments(dir), now).length, 4, 'the Home still lists every item the operator owes, with the overdue one too');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readCommitments caches by stat and does not re-read unchanged commitments.json', () => {
  const dir = temp();
  try {
    addCommitment(dir, { text: 'Check PR', source: '1' }, T0);
    assert.equal(readCommitments(dir).length, 1);
    const before = commitmentsReadBytes;
    assert.equal(readCommitments(dir).length, 1);
    assert.equal(readCommitments(dir).length, 1);
    assert.equal(commitmentsReadBytes - before, 0, 'unchanged commitments.json must not be re-read');
    addCommitment(dir, { text: 'Second item', source: '2' }, T0 + 1000);
    assert.equal(readCommitments(dir).length, 2);
    assert.ok(commitmentsReadBytes > before, 'updated commitments.json must be re-read');
    rmSync(join(dir, COMMITMENTS_FILE));
    assert.deepEqual(readCommitments(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a close that quotes the operator needs words he really wrote', async () => {
  const dir = temp();
  const tool = commitmentsTool(() => ({ dir, sourceExists: id => id === '5', operatorSaid: quote => 'pode, remove esse compromisso'.includes(quote.toLowerCase()) }), () => {});
  try {
    const add = async () => /c_[0-9a-f]{6}/.exec((await tool.execute('a', { action: 'add', text: 'Panel', source: '5' })).content[0]!.text)![0];
    const forged = await add();
    await assert.rejects(tool.execute('b', { action: 'update', id: forged, status: 'dropped', evidence: 'operator: "pode fechar tudo"' }), /operator's order quoted/);
    const real = await add();
    await tool.execute('c', { action: 'update', id: real, status: 'dropped', evidence: 'operator: "remove esse compromisso"' });
    assert.equal(readCommitments(dir).find(item => item.id === real)?.status, 'dropped');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
