import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationJournal, registerOperationSafety } from '../src/operations.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

test('interruption after execution leaves an uncertain operation and prevents repetition after reopening', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operations-'));
  const first = new OperationJournal(dir);
  first.start('session', 'push-1', 'bash', { command: 'git push', token: 'secret-token' });

  const reopened = new OperationJournal(dir);
  assert.equal(reopened.pending().length, 1);
  const push = { command: 'git push', token: 'secret-token' };
  assert.match(reopened.blockReason('bash', push) ?? '', /uncertain/i);
  assert.equal(reopened.blockReason('bash', { command: 'git status' }), undefined, 'other work goes on');
  assert.throws(() => reopened.resolve('session:push-1', ''), /evidence/i);
  reopened.resolve('session:push-1', 'Read remote ref abc using independent readback, transcript message 12');
  assert.equal(new OperationJournal(dir).blockReason('bash', push), undefined);
  assert.doesNotMatch(readFileSync(join(dir, 'operations.jsonl'), 'utf8'), /secret-token|git push/);
  if (existsSync(join(dir, 'operations.json'))) assert.doesNotMatch(readFileSync(join(dir, 'operations.json'), 'utf8'), /secret-token|git push/);
});

test('a recorded response is not a verified external outcome and IDs are session-scoped', () => {
  const journal = new OperationJournal(mkdtempSync(join(tmpdir(), 'operations-')));
  journal.start('a', '1', 'write', { path: 'sensitive' });
  journal.finish('a', '1', false);
  journal.start('b', '1', 'write', { path: 'other' });
  assert.equal(journal.pending().length, 1);
  assert.equal(journal.pending()[0].id, 'b:1');
  assert.equal(journal.snapshot()[0].status, 'response_recorded');
  assert.equal(journal.snapshot()[0].outcome, 'not_verified');
});

test('error responses stay uncertain and settling one session does not stop another', () => {
  const journal = new OperationJournal(mkdtempSync(join(tmpdir(), 'operations-')));
  journal.start('a', '1', 'bash', { command: 'first' });
  journal.start('b', '1', 'bash', { command: 'second' });
  journal.settled('a');
  journal.resolve('a:1', 'Read-only observation shows first action did not complete');
  assert.throws(() => journal.resolve('b:1', 'not observed'), /still executing/);
  journal.finish('b', '1', true);
  assert.match(journal.blockReason('bash', { command: 'second' }) ?? '', /uncertain/);
  assert.throws(() => journal.start('a', '2', 'bash', { command: 'second' }), /uncertain/);
  assert.doesNotThrow(() => journal.start('a', '3', 'bash', { command: 'third' }));
  journal.resolve('b:1', 'Read-only observation of external state in message 12');
  assert.equal(journal.blockReason('bash', { command: 'second' }), undefined);
});

test('failed response persistence immediately blocks other sessions before the failed session settles', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operations-'));
  const journal = new OperationJournal(dir);
  journal.start('child', '1', 'write', {});
  rmSync(join(dir, 'operations.jsonl'), { force: true });
  mkdirSync(join(dir, 'operations.jsonl'));
  assert.throws(() => journal.finish('child', '1', false));
  assert.match(journal.blockReason('write', {}) ?? '', /uncertain/);
  assert.throws(() => journal.start('main', '2', 'write', {}), /uncertain/);
});

test('failed durable intent write leaves in-memory and disk state unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operations-'));
  const journal = new OperationJournal(dir);
  mkdirSync(join(dir, 'operations.jsonl'));
  assert.throws(() => journal.start('a', '1', 'write', {}));
  assert.deepEqual(journal.snapshot(), []);
  rmSync(join(dir, 'operations.jsonl'), { recursive: true, force: true });
  assert.deepEqual(new OperationJournal(dir).snapshot(), []);
});

test('invalid journal fails closed and read tools do not create effect intents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operations-'));
  const journal = new OperationJournal(dir);
  journal.start('a', 'r', 'read', { path: 'x' });
  assert.equal(journal.snapshot().length, 0);
  writeFileSync(join(dir, 'operations.json'), '{"version":1,"operations":[{"id":"bad"}]}');
  assert.throws(() => new OperationJournal(dir), /Invalid operation journal/);
});

test('only empty, interrupted or timed-out error responses leave the outcome unknown', async () => {
  const { outcomeUnknown } = await import('../src/operations.ts');
  const text = (value: string) => [{ type: 'text', text: value }];
  for (const value of ['', 'partial\nCommand timed out after 30 seconds', 'Command aborted', 'Error: socket hang up', 'HTTP 502 Bad Gateway', 'ETIMEDOUT']) {
    assert.equal(outcomeUnknown(text(value)), true, value);
  }
  for (const value of ['partial\nCommand exited with code 124', 'Command exited with code 137']) {
    assert.equal(outcomeUnknown(text(value)), true, value);
  }

  const completed = ['startup_timeout_sec = 120\n"timeout": 10\n\nCommand exited with code 1', 'src/operations.ts:65: external outcome uncertain\nCommand exited with code 1'];
  for (const value of ['Command exited with code 1', 'Error: Not found (404)', 'AssertionError at line 122', `${'it handles timeout\n'.repeat(50)}${'x'.repeat(500)}\nTests 3 failed`, ...completed]) {
    assert.equal(outcomeUnknown(text(value)), false, value);
  }
  assert.equal(outcomeUnknown(undefined), true);
});

test('terminal native check receipts distinguish test output from an interrupted execution', async () => {
  const { outcomeUnknown } = await import('../src/operations.ts');
  const receipt = (extra: object) => [{ type: 'text', text: JSON.stringify({
    schema: 'pi-ripwire/v1', kind: 'check', status: 'failed', exitCode: 1,
    output: 'handles timeout and interrupted-turn recovery', ...extra,
  }) }];
  assert.equal(outcomeUnknown(receipt({})), false);
  assert.equal(outcomeUnknown(receipt({ status: 'passed', exitCode: 0 })), false);
  for (const exitCode of [124, 137, 143]) assert.equal(outcomeUnknown(receipt({ exitCode })), true);
  assert.equal(outcomeUnknown(receipt({ status: 'timeout' })), true);
  assert.equal(outcomeUnknown(receipt({ exitCode: null })), true);
  assert.equal(outcomeUnknown(receipt({ schema: 'untrusted/v1' })), true);
});

test('a tool that reports its input was not delivered settled the call, even when its hint names a timeout option', async () => {
  const { outcomeUnknown } = await import('../src/operations.ts');
  const text = (value: object) => [{ type: 'text', text: JSON.stringify(value) }];
  const rejected = {
    version: '2.5', ok: false, command: 'mouse-wheel',
    error: { code: 'INVALID_ARGS', message: "error: unexpected argument '--xy' found", disposition: { delivery: 'not_delivered', retry: 'safe' } },
    hint: 'Valid options: --x, --y, --dy, --wait-for, --wait-timeout. Did you mean --x?',
  };
  assert.equal(outcomeUnknown(text(rejected)), false);

  assert.equal(outcomeUnknown(text({ ...rejected, error: { ...rejected.error, disposition: { delivery: 'delivered_unverified', retry: 'unsafe' } } })), true);
  assert.equal(outcomeUnknown(text({ ok: false, error: { code: 'TIMEOUT', message: 'timed out' } })), true);
});

test('a refusal returned before anything ran is an observed outcome even when it mentions timeout or uncertainty', async () => {
  const { outcomeUnknown } = await import('../src/operations.ts');
  const text = (value: string) => [{ type: 'text', text: value }];
  const refusals = [
    '{"status":"error","message":"Invalid timeout: rust-clippy","hint":"use a number of seconds"}',
    'Prior check active or outcome uncertain. Inspect the marker before starting another check.',
    'Invalid timeout: rust-clippy',
  ];
  for (const value of refusals) assert.equal(outcomeUnknown(text(value)), false, value);

  const cutOff = [
    '{"status":"error","message":"check timed out after 600 seconds"}',
    'Invalid response: connection reset by peer',
    'Prior check active, then the process was killed (SIGKILL)',
    'Check running ... timed out after 600 seconds',
    'Check failed: outcome uncertain',
    'Invalid response: HTTP 502',
    'Rejected after dispatch: outcome uncertain',
    'Unsupported response after dispatch: timeout',
    'Not executed: external outcome uncertain for s:c (bash); that earlier call was interrupted or timed out.',
    'Invalid timeout: rust-clippy\nHTTP 502',
    'Prior check active or outcome uncertain. HTTP 503',
    'Invalid timeout: rust-clippy\nprocess terminated',
  ];
  for (const value of cutOff) assert.equal(outcomeUnknown(text(value)), true, value);
});

test('reconciliation accepts a unique fragment of the id, is idempotent, and names the pending ids when it cannot match', () => {
  const journal = new OperationJournal(mkdtempSync(join(tmpdir(), 'operations-')));
  const session = '01a1a451-8480-76a5-9f58-6c9ea1f37128';

  journal.start(session, '5e4f2364:toolu_01PnjQujKk84joPgL9rgVaq3', 'bash', { command: 'touch a' });
  journal.start(session, '9c1d0a77:call_3e41a15397744cb3|fc_0215951b', 'bash', { command: 'touch b' });
  journal.finish(session, '5e4f2364:toolu_01PnjQujKk84joPgL9rgVaq3', true);
  journal.finish(session, '9c1d0a77:call_3e41a15397744cb3|fc_0215951b', true);
  const [first, second] = journal.pending().map(o => o.id);


  assert.throws(() => journal.resolve(session, 'ls shows nothing'), (e: Error) => /Ambiguous/.test(e.message) && e.message.includes(first) && e.message.includes(second));

  assert.throws(() => journal.resolve('Vaq3', 'ls shows nothing'), (e: Error) => /Unknown uncertain operation/.test(e.message) && e.message.includes(first));

  assert.deepEqual(journal.resolve(first.slice(0, -6), 'ls: only a exists'), { id: first, status: 'reconciled' });
  assert.deepEqual(journal.resolve('call_3e41a15397744cb3|fc_0215951b', 'ls: only b exists'), { id: second, status: 'reconciled' });
  assert.deepEqual(journal.pending(), []);

  assert.throws(() => journal.resolve(session, 'x'), /Ambiguous operation id .*matches 2 operations/);

  journal.start('other-session', 'entry:toolu_completedcall1', 'bash', { command: 'git push' });
  journal.finish('other-session', 'entry:toolu_completedcall1', false);
  assert.deepEqual(journal.resolve('toolu_completedcall1', 'x'), { id: 'other-session:entry:toolu_completedcall1', status: 'not_uncertain' });
  assert.equal(journal.snapshot().find(o => o.id.endsWith('completedcall1'))?.evidence, undefined);

  assert.deepEqual(journal.resolve(first, 'a second observation'), { id: first, status: 'already_reconciled' });
  assert.equal(journal.snapshot().find(o => o.id === first)?.evidence, 'ls: only a exists');

  assert.throws(() => journal.resolve('01a19749-d0b4-729a:21558ad1:toolu_01Hdp9', 'x'), /Unknown uncertain operation.*nothing is pending/);
});

test('operation_state names the pending ids when evidence comes without one', async () => {
  const journal = new OperationJournal(mkdtempSync(join(tmpdir(), 'operations-')));
  journal.start('s', 'c1', 'bash', { command: 'touch a' });
  journal.finish('s', 'c1', true);
  let tool: { execute(id: string, args: { id?: string; evidence?: string }): Promise<{ content: { text: string }[] }> } | undefined;
  const pi = { on() {}, getAllTools() { return []; }, registerTool(t: typeof tool) { tool = t; } } as unknown as ExtensionAPI;
  registerOperationSafety(pi, () => journal);
  await assert.rejects(tool!.execute('t', { evidence: 'ls shows a' }), /Evidence requires an operation ID; pending: s:c1 \(bash\)/);
  const done = JSON.parse((await tool!.execute('t', { id: 's:c1', evidence: 'ls shows a' })).content[0].text);
  assert.deepEqual(done.resolved, { id: 's:c1', status: 'reconciled' });
  assert.deepEqual(done.uncertain, []);
});

test('a call another extension blocked never ran, so nothing stays uncertain', async () => {
  const journal = new OperationJournal(mkdtempSync(join(tmpdir(), 'operations-')));
  const hooks = new Map<string, (...args: any[]) => any>();
  registerOperationSafety({ on: (name: string, fn: (...args: any[]) => any) => hooks.set(name, fn), getAllTools: () => [], registerTool() {} } as unknown as ExtensionAPI, () => journal);
  const ctx = { sessionManager: { getSessionId: () => 's', getLeafId: () => 'leaf' } };
  const call = { toolName: 'bash', toolCallId: 'one', input: { command: 'gh pr create -b "a stored value"' } };
  hooks.get('tool_execution_start')!(call, ctx);
  assert.equal(await hooks.get('tool_call')!(call, ctx), undefined);
  assert.equal(journal.pending().length, 1);
  hooks.get('tool_execution_end')!({ ...call, isError: true }, ctx);
  assert.deepEqual(journal.pending(), []);
});

test('a timed-out deploy, payment or message is the same effect with another timeout or shell; a harmless command is free with a longer one', () => {
  const timedOut = (command: string) => {
    const journal = new OperationJournal(mkdtempSync(join(tmpdir(), 'operations-')));
    journal.start('s', '1', 'bash', { command, timeout: 120 });
    journal.finish('s', '1', true);
    return journal;
  };
  for (const command of ['./deploy-prod.ps1', 'cd C:/projetos/dentai-mono && pwsh -NoProfile -File scripts/release/deploy-changed.ps1 -Commit abc', 'npx wrangler deploy | tail -5',
    'curl -X POST https://api.stripe.com/v1/charges -d amount=100', 'sendmail person@example.com', 'psql -c "DROP TABLE t"']) {
    const journal = timedOut(command);
    for (const [tool, args] of [['bash', { timeout: 600 }], ['bash', {}], ['bash', { timeout: 120, full_output: true }], ['shell_start', { notify: 'none' }], ['powershell', {}], ['vault_run', { timeoutMs: 600_000, secrets: ['A'] }]] as const)
      assert.match(journal.blockReason(tool, { command, ...args }) ?? '', /uncertain/, `${command} by ${tool} ${JSON.stringify(args)}`);
  }
  for (const command of ['npm test', 'rm -rf dist && npm run build', 'node scripts/report.mjs > out.txt', 'curl https://example.com/health', 'pwsh -File scripts/release/deploy-changed.ps1 -PlanOnly', 'git push'])
    for (const tool of ['bash', 'shell_start']) assert.equal(timedOut(command).blockReason(tool, { command, timeout: 600 }), undefined, `${command} by ${tool}`);
  assert.match(timedOut('./deploy.sh | tail -5; echo rc=${PIPESTATUS[0]}').blockReason('shell_start', { command: './deploy.sh | tail -5; echo rc=$?' }) ?? '', /uncertain/, 'the bash hook rewrote the first one');
  const journal = timedOut('timeout 120 ./deploy.sh staging');
  assert.match(journal.blockReason('bash', { command: 'timeout -k 5 600 ./deploy.sh staging' }) ?? '', /uncertain/, 'the limit written in the command is not the effect');
  assert.equal(journal.blockReason('bash', { command: 'timeout 120 ./deploy.sh prod' }), undefined, 'another deploy is another effect');
  assert.throws(() => journal.start('s', '2', 'shell_start', { command: './deploy.sh staging' }), /uncertain/);
  journal.resolve('s:1', 'The release page still shows the old version');
  assert.equal(journal.blockReason('shell_start', { command: './deploy.sh staging' }), undefined);
});

test('an interrupted call stays uncertain after its end event and stops counting after a day', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const journal = new OperationJournal(mkdtempSync(join(tmpdir(), 'operations-')));
  const hooks = new Map<string, (...args: any[]) => any>();
  registerOperationSafety({ on: (name: string, fn: (...args: any[]) => any) => hooks.set(name, fn), getAllTools: () => [], registerTool() {} } as unknown as ExtensionAPI, () => journal);
  const ctx = { sessionManager: { getSessionId: () => 's', getLeafId: () => 'leaf' } };
  const call = { toolName: 'bash', toolCallId: 'one', input: { command: 'git push' } };
  await hooks.get('tool_call')!(call, ctx);
  await hooks.get('tool_result')!({ ...call, isError: true, content: [{ type: 'text', text: 'Command timed out after 60 seconds' }] }, ctx);
  hooks.get('tool_execution_end')!({ ...call, isError: true }, ctx);
  assert.equal((await hooks.get('tool_call')!({ ...call, toolCallId: 'two' }, ctx)).block, true);
  t.mock.timers.tick(24 * 3_600_000);
  assert.deepEqual(journal.pending(), []);
});

test('start and finish append to operations.jsonl without rewriting operations.json until compaction trims settled entries above LIMIT', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operations-wal-'));
  const jsonFile = join(dir, 'operations.json');
  const walFile = join(dir, 'operations.jsonl');
  const journal = new OperationJournal(dir);

  await journal.startAsync('s', 'unsettled-1', 'write', { path: 'pending-a' });
  await journal.finishAsync('s', 'unsettled-1', true);
  await journal.startAsync('s', 'unsettled-2', 'write', { path: 'pending-b' });
  assert.equal(existsSync(jsonFile), false, 'operations.json is not created before compaction');
  assert.equal(existsSync(walFile), true);

  for (let i = 0; i < 498; i++) {
    await journal.startAsync('s', `settled-${i}`, 'write', { path: `f-${i}` });
    await journal.finishAsync('s', `settled-${i}`, false);
  }
  assert.equal(existsSync(jsonFile), false, 'operations.json stays absent while WAL has <= 1000 records');

  await journal.startAsync('s', 'trigger-compact', 'write', { path: 'trigger' });
  await journal.finishAsync('s', 'trigger-compact', false);
  assert.equal(existsSync(jsonFile), true, 'compaction writes operations.json once WAL exceeds LIMIT');
  assert.equal(statSync(walFile).size, 0, 'compaction truncates operations.jsonl after atomic rename');
  const firstMtime = statSync(jsonFile).mtimeMs;

  await journal.startAsync('s', 'after-compact', 'write', { path: 'after' });
  await journal.finishAsync('s', 'after-compact', false);
  assert.equal(statSync(jsonFile).mtimeMs, firstMtime, 'subsequent appends do not rewrite operations.json');
  assert.ok(statSync(walFile).size > 0);

  for (let i = 498; i < 998; i++) {
    await journal.startAsync('s', `settled-${i}`, 'write', { path: `f-${i}` });
    await journal.finishAsync('s', `settled-${i}`, false);
  }
  const compacted = JSON.parse(readFileSync(jsonFile, 'utf8')) as { version: number; operations: { id: string }[] };
  assert.equal(compacted.version, 1);
  assert.equal(compacted.operations.length, 1000);
  const reopened = new OperationJournal(dir);
  const pendingIds = reopened.pending().map(o => o.id).sort();
  assert.deepEqual(pendingIds, ['s:unsettled-1', 's:unsettled-2']);
  assert.equal(reopened.snapshot().length, 1000);
});

test('reopening replays operations.json plus operations.jsonl, ignores an unterminated trailing line, and rejects corrupt committed WAL lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'operations-recovery-'));
  const jsonFile = join(dir, 'operations.json');
  const walFile = join(dir, 'operations.jsonl');
  const first = new OperationJournal(dir);
  first.start('s', 'base', 'write', { path: 'base' });
  const baseOp = first.snapshot()[0];
  writeFileSync(jsonFile, JSON.stringify({ version: 1, operations: [baseOp] }));
  writeFileSync(walFile, '');

  const second = new OperationJournal(dir);
  second.finish('s', 'base', false);
  second.start('s', 'pending', 'bash', { command: 'git push' });
  const committedWal = readFileSync(walFile, 'utf8');

  writeFileSync(walFile, `${committedWal}{"op":"start","id":"s:torn"`);
  const withTornTail = new OperationJournal(dir);
  assert.deepEqual(withTornTail.snapshot().map(o => [o.id, o.status]), [['s:base', 'response_recorded'], ['s:pending', 'started']]);
  assert.match(withTornTail.blockReason('bash', { command: 'git push' }) ?? '', /uncertain/);

  writeFileSync(walFile, `${committedWal}{"op":"finish","id":"s:pending","error":false,"responseAt":123}`);
  const withUnterminatedValidJson = new OperationJournal(dir);
  assert.equal(withUnterminatedValidJson.pending().length, 1, 'valid JSON without commit newline is discarded');

  writeFileSync(walFile, `${committedWal}{not-json\n`);
  assert.throws(() => new OperationJournal(dir), /Invalid operation journal/);

  writeFileSync(walFile, `${committedWal}${JSON.stringify({ op: 'finish', id: 's:pending', error: 'yes', responseAt: 1 })}\n`);
  assert.throws(() => new OperationJournal(dir), /Invalid operation journal/);
});

test('onceOnlyCommand and fingerprintOf run once per non-read-only tool_call and blockReason does not clone all entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operations-perf-'));
  let onceCalls = 0;
  let hashCalls = 0;
  const baseJournal = new OperationJournal(dir);
  for (let i = 0; i < 50; i++) {
    baseJournal.start('seed', `c-${i}`, 'write', { path: `p-${i}` });
    baseJournal.finish('seed', `c-${i}`, false);
  }
  const journal = new OperationJournal(dir, {
    onceOnlyCommand: (tool, args) => {
      onceCalls++;
      return tool === 'bash' && (args as { command?: string })?.command === './deploy.sh' ? './deploy.sh' : undefined;
    },
    fingerprintOf: call => {
      hashCalls++;
      return `${String(call).length}`.padStart(64, '0');
    },
  });
  let snapshotCalls = 0;
  const origSnapshot = journal.snapshot.bind(journal);
  journal.snapshot = () => { snapshotCalls++; return origSnapshot(); };

  const hooks = new Map<string, (...args: any[]) => any>();
  registerOperationSafety({ on: (name: string, fn: (...args: any[]) => any) => hooks.set(name, fn), getAllTools: () => [], registerTool() {} } as unknown as ExtensionAPI, () => journal);
  const ctx = { sessionManager: { getSessionId: () => 's', getLeafId: () => 'leaf' } };
  assert.equal(await hooks.get('tool_call')!({ toolName: 'bash', toolCallId: 'one', input: { command: './deploy.sh' } }, ctx), undefined);
  assert.equal(onceCalls, 1);
  assert.equal(hashCalls, 1);
  assert.equal(snapshotCalls, 0);

  journal.settled('s');
  assert.match(journal.blockReason('bash', { command: './deploy.sh' }) ?? '', /uncertain/);
  assert.equal(snapshotCalls, 0);
});

test('async persistence failures stay fail-closed and clear inFlight on finishAsync error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operations-async-fail-'));
  const journal = new OperationJournal(dir);
  mkdirSync(join(dir, 'operations.jsonl'));
  await assert.rejects(journal.startAsync('a', '1', 'write', {}));
  assert.deepEqual(journal.snapshot(), []);
  rmSync(join(dir, 'operations.jsonl'), { recursive: true, force: true });

  await journal.startAsync('child', '1', 'write', {});
  rmSync(join(dir, 'operations.jsonl'), { force: true });
  mkdirSync(join(dir, 'operations.jsonl'));
  await assert.rejects(journal.finishAsync('child', '1', false));
  assert.match(journal.blockReason('write', {}) ?? '', /uncertain/);
  await assert.rejects(journal.startAsync('main', '2', 'write', {}), /uncertain/);
});

test('compaction triggered by helper startAsync never erases a concurrent main-session sync operation', async () => {
  const seedWal = (dir: string) => {
    const lines: string[] = [];
    for (let i = 0; i < 500; i++) {
      lines.push(JSON.stringify({ op: 'start', id: `seed:s${i}`, tool: 'write', fingerprint: '0'.repeat(64), status: 'started', outcome: 'not_verified', startedAt: 1000 + i }));
      lines.push(JSON.stringify({ op: 'finish', id: `seed:s${i}`, error: false, responseAt: 2000 + i }));
    }
    writeFileSync(join(dir, 'operations.jsonl'), `${lines.join('\n')}\n`);
  };

  for (let round = 0; round < 10; round++) {
    const dir = mkdtempSync(join(tmpdir(), 'operations-compact-race-'));
    seedWal(dir);
    const journal = new OperationJournal(dir);
    const childStart = journal.startAsync('child', `c-${round}`, 'write', { path: `child-${round}` });
    while (!journal.snapshot().some(o => o.id === `child:c-${round}`)) {
      await new Promise(resolve => setImmediate(resolve));
    }
    journal.start('main', `in-flight-${round}`, 'bash', { command: 'git push' });
    await childStart;

    const inMemoryIds = new Set(journal.pending().map(o => o.id));
    assert.equal(inMemoryIds.has(`main:in-flight-${round}`), true, `round ${round}: main in-flight op preserved in memory`);
    assert.equal(inMemoryIds.has(`child:c-${round}`), true, `round ${round}: child op preserved in memory`);

    const reopened = new OperationJournal(dir);
    const onDiskIds = new Set(reopened.pending().map(o => o.id));
    assert.equal(onDiskIds.has(`main:in-flight-${round}`), true, `round ${round}: main in-flight op preserved on disk`);
    assert.equal(onDiskIds.has(`child:c-${round}`), true, `round ${round}: child op preserved on disk`);
    assert.match(reopened.blockReason('bash', { command: 'git push' }) ?? '', /uncertain/);
  }
});

test('sync compaction defers while startAsync is appending so neither operation is lost on disk', async () => {
  for (let round = 0; round < 5; round++) {
    const dir = mkdtempSync(join(tmpdir(), 'operations-sync-defer-'));
    const lines: string[] = [];
    for (let i = 0; i < 500; i++) {
      lines.push(JSON.stringify({ op: 'start', id: `seed:s${i}`, tool: 'write', fingerprint: '0'.repeat(64), status: 'started', outcome: 'not_verified', startedAt: 1000 + i }));
      lines.push(JSON.stringify({ op: 'finish', id: `seed:s${i}`, error: false, responseAt: 2000 + i }));
    }
    writeFileSync(join(dir, 'operations.jsonl'), `${lines.join('\n')}\n`);
    const journal = new OperationJournal(dir);
    const childStart = journal.startAsync('child', `c-${round}`, 'write', { path: `child-${round}` });
    await Promise.resolve();
    journal.start('main', `m-${round}`, 'write', { path: `main-${round}` });
    await childStart;

    const reopened = new OperationJournal(dir);
    const pendingIds = new Set(reopened.pending().map(o => o.id));
    assert.equal(pendingIds.has(`child:c-${round}`), true, `round ${round}: child op preserved on disk`);
    assert.equal(pendingIds.has(`main:m-${round}`), true, `round ${round}: main op preserved on disk`);
  }
});

