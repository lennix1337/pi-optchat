import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { createCompressor } from '../src/compactor.ts';
import { CompactorTrace, sanitizeCompactorDiagnostic, sanitizeRecoveryDiagnostic, writeCompactorDiagnostic, writeRecoveryDiagnostic, type CompactorDiagnostic } from '../src/compactor-diagnostics.ts';
import { emptyUsage, usageErrorCategories, usageOutcomes } from '../src/usage.ts';

async function run(content: AssistantMessage['content'] | (() => AssistantMessage['content']), stopReason: Exclude<AssistantMessage['stopReason'], 'pending'> = 'stop', failure?: { message: string; thrown?: boolean; cause?: unknown; abort?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-diag-'));
  const diagnostics: CompactorDiagnostic[] = [];
  let toolChoice: unknown, declared: unknown;
  const controller = new AbortController();
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-codex-responses',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      toolChoice = options?.toolChoice; declared = context.messages.find(m => m.role === 'system');
      if (failure?.abort) controller.abort('SECRET ABORT REASON');
      if (failure?.thrown) throw new Error(failure.message, { cause: failure.cause });
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: typeof content === 'function' ? content() : content, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason, rawStopReason: 'completed', usage: emptyUsage(), errorMessage: stopReason === 'error' ? failure?.message ?? 'secret credential overloaded' : undefined };
      queueMicrotask(async () => {
        await options?.onPayload?.({ tools: ['synthetic'], tool_choice: toolChoice, instructions: 'SECRET INPUT' }, model);
        await options?.onResponse?.({ status: 200, headers: { 'x-request-id': 'req-123', authorization: 'SECRET AUTH' } }, model);
        await options?.onProviderStreamEvent?.({ type: 'response.completed', response: { status: 'completed', id: 'resp-123', output: [{ type: 'reasoning', summary: [{ text: 'SECRET REASONING' }] }, { type: 'message', content: [{ type: 'output_text', text: 'SECRET OUTPUT' }] }] } }, model);
        stream.push({ type: 'start', partial: message });
        if (stopReason === 'error' || stopReason === 'aborted') stream.push({ type: 'error', reason: stopReason, error: message });
        else stream.push({ type: 'done', reason: stopReason, message });
        stream.end();
      });
      return stream;
    },
  });
  const tools = [{ name: 'read', description: 'Read.', parameters: Type.Object({}) }];
  const compress = createCompressor(new ModelRegistry(runtime), () => ({ provider: 'fixture', model: 'fixture', thinking: 'high' }), undefined, undefined,
    () => ({ systemPrompt: 'shared SECRET SYSTEM', tools }), diagnostic => diagnostics.push(diagnostic));
  let line: string | undefined, error: unknown;
  try { line = await compress({ context: '<chat>SECRET HISTORY</chat>', source: 'user: SECRET INPUT ' + 'x'.repeat(600), part: { l: 1, i: 57 } }, controller.signal); }
  catch (caught) { error = caught; }
  finally { rmSync(dir, { recursive: true, force: true }); }
  return { line, error, diagnostics, toolChoice, declared };
}

test('a summary keeps the shared tools but disables calls, and logs metadata rather than content', async () => {
  const result = await run([{ type: 'text', text: 'talk: SECRET OUTPUT' }]);
  assert.equal(result.toolChoice, 'none');
  assert.match(JSON.stringify(result.declared), /read/);
  assert.equal(result.line, 'talk: SECRET OUTPUT');
  assert.equal(result.diagnostics.length, 1);
  const diagnostic = result.diagnostics[0];
  assert.equal(diagnostic.node, '114+2');
  assert.equal(diagnostic.httpStatus, 200);
  assert.equal(diagnostic.toolChoice, 'none');
  assert.ok(diagnostic.requestBytes! > 0);
  assert.equal(diagnostic.requestId, 'req-123');
  assert.equal(diagnostic.nativeStatus, 'completed');
  assert.equal(diagnostic.outcome, 'text');
  assert.deepEqual(diagnostic.nativeOutputTypes, ['reasoning', 'message']);
  assert.equal(diagnostic.responseId, 'resp-123');
  assert.deepEqual(diagnostic.nativeContentTypes, ['output_text']);
  assert.equal(diagnostic.nativeTextBytes, Buffer.byteLength('SECRET OUTPUT'));
  assert.doesNotMatch(JSON.stringify(diagnostic), /SECRET|credential|authorization/);
});

test('empty, tool-only, truncated and provider-error replies have distinct diagnostics and are never saved as summaries', async () => {
  const cases: [AssistantMessage['content'], Exclude<AssistantMessage['stopReason'], 'pending'>, string][] = [
    [[], 'stop', 'empty'],
    [[{ type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'SECRET FILE' } }], 'toolUse', 'tool_call'],
    [[{ type: 'text', text: 'truncated SECRET OUTPUT' }], 'length', 'length'],
    [[], 'error', 'error'],
    [[], 'aborted', 'aborted'],
  ];
  for (const [content, stop, outcome] of cases) {
    const result = await run(content, stop);
    assert.ok(result.error, outcome);
    assert.equal(result.line, undefined);
    assert.equal(result.diagnostics[0].outcome, outcome);
    assert.equal(result.diagnostics[0].events.start, 1);
    assert.doesNotMatch(JSON.stringify(result.diagnostics), /SECRET|credential/);
  }
});

test('an empty reply is asked again in the same compaction, so one blank answer is not an error', async () => {
  // external: Claude Haiku may return an empty end-turn response.

  const replies: AssistantMessage['content'][] = [[], [{ type: 'text', text: 'talk: SECRET OUTPUT' }]];
  const result = await run(() => replies.shift() ?? []);
  assert.equal(result.error, undefined);
  assert.equal(result.line, 'talk: SECRET OUTPUT');
  assert.deepEqual(result.diagnostics.map(d => d.outcome), ['empty', 'text']);
  assert.equal(new Set(result.diagnostics.map(d => d.incidentId)).size, 1, 'both attempts belong to one compaction');
});

test('a reply that only thinks is empty too, and the same request is asked again', async () => {
  // external: A provider can return different results for byte-identical requests.

  const replies: AssistantMessage['content'][] = [
    [{ type: 'thinking', thinking: 'SECRET REASONING' }],
    [{ type: 'thinking', thinking: 'SECRET REASONING' }, { type: 'text', text: 'talk: SECRET OUTPUT' }],
  ];
  const result = await run(() => replies.shift() ?? []);
  assert.equal(result.error, undefined);
  assert.equal(result.line, 'talk: SECRET OUTPUT');
  assert.deepEqual(result.diagnostics.map(d => d.outcome), ['empty', 'text']);
  assert.equal(result.diagnostics[0].requestBytes, result.diagnostics[1].requestBytes, 'the retry resends the same request');
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /SECRET/);
});

test('a compactor that keeps answering with nothing still fails, naming the empty reply, after bounded tries', async () => {
  const result = await run([]);
  assert.match(String(result.error), /Compactor returned no text/);
  assert.equal(result.line, undefined);
  assert.ok(result.diagnostics.length > 1 && result.diagnostics.length <= 5, `bounded retries: ${result.diagnostics.length}`);
  assert.ok(result.diagnostics.every(d => d.outcome === 'empty'));
});

test('interrupted streams are identified without saving partial text or adding immediate retries', async () => {
  for (const message of ['terminated', 'Codex stream ended without a stop reason', 'read ECONNRESET', 'UND_ERR_SOCKET']) {


    const result = await run([{ type: 'text', text: 'partial SECRET OUTPUT' }], 'error', { message });
    assert.match(String(result.error), /stream interrupted before a usable summary/);
    assert.match(String(result.error), /fixture\/fixture/);
    assert.match(String(result.error), /original messages are retained/i);
    assert.equal(result.line, undefined);
    assert.equal(result.diagnostics.length, 1, `no immediate provider retry after response start: ${message}`);
    assert.equal(result.diagnostics[0].errorCategory, 'stream_interrupted');
    assert.doesNotMatch(JSON.stringify(result.diagnostics), /SECRET|ECONNRESET|terminated/);
  }
});

test('rate limits and cancellation are not mislabeled as interrupted streams', async () => {
  for (const [message, category] of [['429 rate_limit_error', 'rate_or_usage_limit'], ['operation aborted', 'cancelled'], ['request timeout', 'timeout']]) {
    const result = await run([], 'error', { message });
    assert.equal(result.diagnostics[0].errorCategory, category);
    assert.doesNotMatch(String(result.error), /stream interrupted/);
    assert.equal(result.line, undefined);
  }
});

test('policy refusals retain their category even when their text contains auth or transient cues', async () => {
  const result = await run([], 'error', { message: 'OPTCHAT_POLICY_REFUSAL: authentication 401; timeout' });
  assert.equal(result.diagnostics[0].errorCategory, 'policy_refusal');
  assert.equal(result.diagnostics[0].failed, true);
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /authentication 401|timeout/);
});

test('abort source is allowlisted and persisted without arbitrary signal reasons', () => {
  const model = { provider: 'fixture', id: 'fixture', api: 'openai-codex-responses' } as Model<Api>;
  for (const [reason, expected] of [['reload', 'reload'], ['shutdown', 'shutdown'], ['import', 'import'], ['memory_close', 'memory_close'], ['SECRET REASON', 'unknown']] as const) {
    const trace = new CompactorTrace({ context: '', source: '', part: { l: 0, i: 0 } }, model, 'high', 'high', 1, 0);
    const controller = new AbortController(); controller.abort(new DOMException(reason, 'AbortError'));
    const diagnostic = trace.finish(controller.signal);
    assert.equal(diagnostic.abortSource, expected);
    const dir = mkdtempSync(join(tmpdir(), 'oc-abort-diag-'));
    try {
      writeCompactorDiagnostic(dir, diagnostic);
      const saved = readFileSync(join(dir, 'compactor-diagnostics.jsonl'), 'utf8');
      assert.equal(JSON.parse(saved).abortSource, expected);
      assert.doesNotMatch(saved, /SECRET/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('transport diagnostics allowlist observable nested codes and record abort state and last-event timing', async () => {
  const model = { provider: 'fixture', id: 'fixture', api: 'openai-codex-responses' } as Model<Api>;
  const trace = new CompactorTrace({ context: '', source: '', part: { l: 1, i: 57 } }, model, 'high', 'high', 0, 0);
  const nested = new Error('SECRET ERROR', { cause: new Error('SECRET CAUSE', { cause: { code: 'ECONNRESET', address: 'SECRET HOST' } }) });
  trace.failure(nested);
  const reset = trace.finish(new AbortController().signal);
  assert.equal(reset.transportCode, 'ECONNRESET');
  assert.equal(reset.errorCategory, 'stream_interrupted');
  assert.equal(reset.aborted, false);
  assert.equal(reset.lastEventElapsedMs, undefined);
  assert.doesNotMatch(JSON.stringify(reset), /SECRET|address|cause/);

  // external: Pi lazy streams convert provider setup exceptions to errorMessage and discard their causes.
  const flattened = await run([], 'error', { message: 'SECRET ERROR', thrown: true, cause: nested });
  assert.equal(flattened.diagnostics[0].transportCode, undefined);
  assert.equal(flattened.diagnostics[0].errorCategory, 'other');
  assert.equal(flattened.diagnostics[0].events.error, 1);
  assert.doesNotMatch(JSON.stringify(flattened.diagnostics), /SECRET/);

  const unknown = await run([], 'error', { message: 'SECRET ERROR', thrown: true, cause: { code: 'SECRET_TOKEN' } });
  assert.equal(unknown.diagnostics[0].transportCode, undefined);
  assert.doesNotMatch(JSON.stringify(unknown.diagnostics), /SECRET/);

  const cancelled = await run([], 'aborted', { message: 'operation aborted', abort: true });
  assert.equal(cancelled.diagnostics[0].aborted, true);
  assert.equal(cancelled.diagnostics[0].abortSource, 'unknown');
  assert.ok(cancelled.diagnostics[0].lastEventElapsedMs! >= 0);
  assert.ok(cancelled.diagnostics[0].lastEventElapsedMs! <= cancelled.diagnostics[0].elapsedMs);
  assert.doesNotMatch(JSON.stringify(cancelled.diagnostics), /SECRET/);

  const timeout = new CompactorTrace({ context: '', source: '', part: { l: 1, i: 57 } }, model, 'high', 'high', 0, 0);
  timeout.failure(new Error('SECRET ERROR', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }));
  assert.equal(timeout.diagnostic.transportCode, 'UND_ERR_HEADERS_TIMEOUT');
  assert.equal(timeout.diagnostic.errorCategory, 'timeout');
  assert.doesNotMatch(JSON.stringify(timeout.diagnostic), /SECRET/);
});

test('compaction attempts share a local incident id and persisted zero-output failures contain metadata only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-diag-incident-'));
  const model = { provider: 'sk-ant-api03-SECRET', id: 'gpt-6-luna', api: 'https://SECRET-PROMPT.invalid' } as Model<Api>;
  const reportedUsage = { ...emptyUsage(), input: 15, totalTokens: 15, rawPrompt: 'SECRET PROMPT' } as AssistantMessage['usage'];
  try {
    const traces = [1, 2].map(attempt => {
      const trace = new CompactorTrace({ context: 'SECRET CONTEXT', source: 'SECRET SOURCE', part: { l: 1, i: 57 } }, model, 'high', 'high', attempt, 0, 'incident-42');
      Object.assign(trace.diagnostic, { sessionId: 'session-9', recoveryIncidentId: 'recovery-77' });
      trace.response({ status: 200, headers: { 'x-request-id': 'sk-ant-api03-SECRET', authorization: 'SECRET AUTH' } });
      trace.result({ role: 'assistant', content: [], api: 'openai-codex-responses', provider: 'fixture', model: 'fixture', stopReason: 'error',
        errorMessage: 'SECRET API KEY', rawStopReason: 'sk-ant-api03-SECRET', timestamp: Date.now(), usage: reportedUsage });
      return trace.finish(new AbortController().signal);
    });
    assert.deepEqual(traces.map(trace => [trace.incidentId, trace.recoveryIncidentId, trace.sessionId, trace.attempt, trace.outcome, trace.failed]), [
      ['incident-42', 'recovery-77', 'session-9', 1, 'error', true], ['incident-42', 'recovery-77', 'session-9', 2, 'error', true],
    ]);
    assert.equal(traces[0].usage?.input, 15);
    assert.equal(traces[0].usage?.output, 0);
    assert.equal(traces[0].requestId, undefined);
    assert.equal(traces[0].provider, 'unknown');
    assert.equal(traces[0].api, 'unknown');
    const corrupted = { ...traces[0], model: 'SECRET PROMPT', injectedPrompt: 'SECRET SOURCE', requestId: 'sk-ant-api03-SECRET' } as CompactorDiagnostic;
    for (const diagnostic of [traces[0], traces[1], corrupted]) writeCompactorDiagnostic(dir, diagnostic);
    const records = readFileSync(join(dir, 'compactor-diagnostics.jsonl'), 'utf8');
    const parsed = records.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(parsed.length, 3);
    assert.deepEqual(parsed.slice(0, 2).map(({ incidentId, recoveryIncidentId, sessionId, attempt, failed }: CompactorDiagnostic) => [incidentId, recoveryIncidentId, sessionId, attempt, failed]), [
      ['incident-42', 'recovery-77', 'session-9', 1, true], ['incident-42', 'recovery-77', 'session-9', 2, true],
    ]);
    assert.equal(parsed[2].model, 'unknown');
    assert.equal('injectedPrompt' in parsed[2], false);
    assert.doesNotMatch(records, /SECRET|authorization|rawPrompt|injectedPrompt/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('recovery incidents persist allowlisted metadata and correlate by incident and session id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-recovery-diag-'));
  const event = { incidentId: 'recovery-77', phase: 'recovering', category: 'policy_refusal', provider: 'anthropic', model: 'claude-haiku-5-5', sessionId: 'session-9',
    error: 'SECRET ERROR', prompt: 'SECRET PROMPT', account: 'sk-ant-api03-SECRET' } as const;
  try {
    assert.deepEqual(sanitizeRecoveryDiagnostic(event, '2026-01-02T03:04:05.000Z'), {
      date: '2026-01-02T03:04:05.000Z', kind: 'recovery', incidentId: 'recovery-77', phase: 'recovering', category: 'policy_refusal',
      provider: 'anthropic', model: 'claude-haiku-5-5', sessionId: 'session-9',
    });
    writeRecoveryDiagnostic(dir, event);
    const records = readFileSync(join(dir, 'recovery-diagnostics.jsonl'), 'utf8');
    const persisted = JSON.parse(records);
    assert.equal(persisted.incidentId, 'recovery-77');
    assert.equal(persisted.sessionId, 'session-9');
    assert.equal(persisted.kind, 'recovery');
    assert.doesNotMatch(records, /SECRET|error|prompt|account/);
    assert.equal(sanitizeRecoveryDiagnostic({ ...event, incidentId: 'sk-ant-api03-SECRET' }), undefined);
    assert.equal(sanitizeRecoveryDiagnostic({ ...event, category: 'PatientName' }), undefined);
    assert.equal(sanitizeRecoveryDiagnostic({ ...event, phase: 'retry' }), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('diagnostic files rotate instead of growing without bound', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-diag-file-'));
  try {
    const diagnostic = (await run([])).diagnostics[0];
    writeFileSync(join(dir, 'compactor-diagnostics.jsonl'), 'x'.repeat(1_000_000));
    writeCompactorDiagnostic(dir, diagnostic);
    assert.equal(readFileSync(join(dir, 'compactor-diagnostics.jsonl.1'), 'utf8').length, 1_000_000);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'compactor-diagnostics.jsonl'), 'utf8')), diagnostic);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('each attempt records why its summary was accepted or refused', async () => {
  let calls = 0;
  const result = await run(() => [{ type: 'text', text: calls++ === 0 ? 'talk: ' + 'y'.repeat(700) : 'talk: short' }]);
  assert.equal(result.line, 'talk: short');
  assert.deepEqual(result.diagnostics.map(d => d.verdict), ['too_long', 'accepted']);
  assert.ok(result.diagnostics[0].summaryBytes! > result.diagnostics[0].limitBytes!);
  assert.equal(result.diagnostics[1].summaryBytes, 11);
  const dir = mkdtempSync(join(tmpdir(), 'oc-verdict-'));
  try {
    writeCompactorDiagnostic(dir, { ...result.diagnostics[0], verdict: 'SECRET' as never });
    writeCompactorDiagnostic(dir, result.diagnostics[0]);
    const rows = readFileSync(join(dir, 'compactor-diagnostics.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(rows[0].verdict, undefined);
    assert.equal(rows[1].verdict, 'too_long');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a refused reply records the size of its text too', async () => {
  const result = await run([{ type: 'text', text: 'talk: cut' }], 'length');
  assert.ok(result.error);
  assert.ok(result.diagnostics.length >= 1);
  for (const diagnostic of result.diagnostics) {
    assert.equal(diagnostic.verdict, 'truncated');
    assert.equal(diagnostic.summaryBytes, 9);
    assert.ok(diagnostic.limitBytes! > 0);
  }
});

test('sanitizeCompactorDiagnostic accepts every shared usage outcome and error category and drops unknown values', () => {
  const base: CompactorDiagnostic = {
    date: '2026-01-02T03:04:05.000Z',
    node: '1+2',
    attempt: 1,
    provider: 'fixture',
    model: 'fixture',
    api: 'openai-codex-responses',
    requestedThinking: 'high',
    elapsedMs: 10,
    sourceBytes: 100,
    viewBytes: 200,
    tools: 1,
    events: { start: 1 },
  };
  for (const outcome of usageOutcomes) {
    const sanitized = sanitizeCompactorDiagnostic({ ...base, outcome, stopReason: outcome });
    assert.equal(sanitized?.outcome, outcome);
    assert.equal(sanitized?.stopReason, outcome);
  }
  for (const errorCategory of usageErrorCategories) {
    const sanitized = sanitizeCompactorDiagnostic({ ...base, errorCategory });
    assert.equal(sanitized?.errorCategory, errorCategory);
  }
  const unknown = sanitizeCompactorDiagnostic({
    ...base,
    outcome: 'unknown_outcome' as never,
    stopReason: 'unknown_stop_reason',
    errorCategory: 'unknown_category' as never,
  });
  assert.ok(unknown);
  assert.equal(unknown.outcome, undefined);
  assert.equal(unknown.stopReason, undefined);
  assert.equal(unknown.errorCategory, undefined);
});
