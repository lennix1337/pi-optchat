import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { HttpError } from '../src/assistant-client.ts';
import { readOrders } from '../src/orders.ts';
import { SlackBridge } from '../src/slack-bridge.ts';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const replies = (...texts: string[]) => texts.map(text => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' }) as unknown as AgentMessage);

function streamingFixture(inbox: { seq: number; ts: string; thread: string | null; text: string; channel?: string; channelName?: string | null }[], options: {
  failStart?: Error;
  failStop?: Error;
  abort?: () => boolean;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'slack-streaming-bridge-'));
  const owner = { dir, name: 'p', bot: false };
  const sentToPi: string[] = [];
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  let now = 1_000_000;
  let aborted = 0;
  const bridge = new SlackBridge(
    { sendUserMessage: ((text: string) => { sentToPi.push(text); }) as never },
    () => owner,
    {
      now: () => now,
      abort: options.abort ?? (() => { aborted++; return true; }),
      request: async (_owner, path, body) => {
        if (path === '/v1/slack/home') return { ok: true };
        calls.push({ path, body: body as Record<string, unknown> | undefined });
        if (path.startsWith('/v1/slack/inbox')) {
          const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
          return { messages: inbox.filter(m => m.seq > after) };
        }
        if (path === '/v1/slack/stream/start') {
          if (options.failStart) throw options.failStart;
          return { channel: (body as { channel?: string })?.channel ?? 'D01', ts: '1700.900', streamed: true };
        }
        if (path === '/v1/slack/stream/append') {
          return { channel: (body as { channel: string }).channel, ts: (body as { ts: string }).ts };
        }
        if (path === '/v1/slack/stream/stop') {
          if (options.failStop) throw options.failStop;
          return { channel: (body as { channel: string }).channel, ts: (body as { ts: string }).ts };
        }
        if (path === '/v1/slack/status') return { ok: true };
        return { parts: 1, ts: '1700.500', channel: 'D01' };
      },
    },
  );
  return {
    dir, owner, bridge, inbox, sentToPi, calls,
    aborted: () => aborted,
    advance: (ms: number) => { now += ms; },
    close: () => { bridge.stop(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('threaded run sets native thread status, streams task_update/plan_update within 2s, completes in one message without closedCard, and clears status', async () => {
  const f = streamingFixture([
    { seq: 1, ts: '1700.002', thread: '1700.001', channel: 'D01', text: 'Confira os testes e o git status.' },
  ]);
  try {
    assert.equal(await f.bridge.poll(), 1);
    const prompt = f.sentToPi[0]!;
    f.bridge.runStarted();
    f.bridge.sawUserMessage(prompt);
    await settle();

    f.bridge.toolStarted('bash', { command: 'npm test -- --secret sk-1234567890abcdef1234567890abcdef' }, 'c1');
    await settle();
    f.advance(1_600);
    f.bridge.toolStarted('edit', { path: '/app/src/orders.ts' }, 'c2');
    await settle();

    await f.bridge.runEnded(replies('Tudo corrigido e testado.'));
    await settle();

    const statuses = f.calls.filter(c => c.path === '/v1/slack/status').map(c => c.body);
    assert.ok(statuses.length >= 3, 'should set initial status, step status, and final clear');
    assert.equal(statuses[0]!.threadTs, '1700.001');
    assert.equal(statuses[0]!.status, 'lendo o pedido');
    assert.equal(statuses.at(-1)!.status, '', 'status must be cleared on completion');

    const start = f.calls.find(c => c.path === '/v1/slack/stream/start');
    const appends = f.calls.filter(c => c.path === '/v1/slack/stream/append');
    const stop = f.calls.find(c => c.path === '/v1/slack/stream/stop');
    assert.ok(start, 'stream/start should be called on first tool');
    assert.equal(appends.length, 1, 'second tool transition within 2s should append task_update');
    assert.ok(stop, 'stream/stop should complete the final answer');

    const startChunks = start.body!.chunks as { type: string; title?: string; status?: string }[];
    assert.equal(startChunks[0]!.type, 'plan_update');
    assert.equal(startChunks[1]!.type, 'task_update');
    assert.equal(startChunks[1]!.status, 'in_progress');
    assert.equal(startChunks[1]!.title, 'rodando os testes');

    const stopChunks = stop.body!.chunks as { type: string; text?: string; status?: string }[];
    assert.ok(stopChunks.some(c => c.type === 'task_update' && c.status === 'complete'));
    assert.ok(stopChunks.some(c => c.type === 'markdown_text' && c.text === 'Tudo corrigido e testado.'));

    const allPayload = JSON.stringify([...statuses, start.body, ...appends.map(a => a.body), stop.body]);
    assert.doesNotMatch(allPayload, /npm test|sk-1234567890|bash/, 'raw tool names, commands, and secrets must never leak');
    assert.equal(f.calls.filter(c => c.path === '/v1/slack/send').length, 0, 'no separate chat.postMessage needed');
    assert.equal(f.calls.filter(c => c.path === '/v1/slack/update').length, 0, 'no separate closedCard update posted');
  } finally { f.close(); }
});

test('agent_session_stopped aborts active run, finalizes open stream cleanly as interrupted, clears thread status, and avoids duplicate abort posts', async () => {
  const f = streamingFixture([
    { seq: 1, ts: '1700.002', thread: '1700.001', channel: 'D01', text: 'Rode uma tarefa longa.' },
  ]);
  try {
    assert.equal(await f.bridge.poll(), 1);
    f.bridge.runStarted();
    f.bridge.sawUserMessage(f.sentToPi[0]!);
    f.bridge.toolStarted('bash', { command: 'npm test' }, 'c1');
    await settle();

    f.inbox.push({ seq: 2, ts: '1700.003', thread: '1700.001', channel: 'agent-stop', text: 'D01' });
    assert.equal(await f.bridge.poll(), 0);
    assert.equal(f.aborted(), 1, 'agent_session_stopped must trigger abort()');

    const abortedMsg = { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Aborted' } as unknown as AgentMessage;
    await f.bridge.runEnded([abortedMsg]);
    await settle();

    const stops = f.calls.filter(c => c.path === '/v1/slack/stream/stop');
    assert.equal(stops.length, 1, 'stream should be stopped exactly once');
    const stopChunks = stops[0]!.body!.chunks as { type: string; text?: string; status?: string }[];
    assert.ok(stopChunks.some(c => c.type === 'task_update' && c.status === 'error'));
    assert.ok(stopChunks.some(c => c.type === 'markdown_text' && c.text?.includes('Interrompido')));
    assert.equal(f.calls.filter(c => c.path === '/v1/slack/send').length, 0, 'no duplicate abort notice posted');
    assert.equal(f.calls.filter(c => c.path === '/v1/slack/status').at(-1)?.body?.status, '');
  } finally { f.close(); }
});

test('fallback: non-threaded DM uses chat.postMessage without calling stream endpoints', async () => {
  const f = streamingFixture([
    { seq: 1, ts: '1700.002', thread: null, channel: 'D01', text: 'Pergunta solta na DM.' },
  ]);
  try {
    assert.equal(await f.bridge.poll(), 1);
    f.bridge.runStarted();
    f.bridge.sawUserMessage(f.sentToPi[0]!);
    f.bridge.toolStarted('bash', { command: 'npm test' }, 'c1');
    await f.bridge.runEnded(replies('Respondido na DM.'));

    assert.equal(f.calls.filter(c => c.path.startsWith('/v1/slack/stream/')).length, 0);
    assert.equal(f.calls.filter(c => c.path === '/v1/slack/status').length, 0);
    const sends = f.calls.filter(c => c.path === '/v1/slack/send');
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.body!.text, 'Respondido na DM.');
  } finally { f.close(); }
});

test('fallback: workspace rejecting stream API or failing mid-run falls back to chat.postMessage without losing the reply', async () => {
  for (const mode of ['start', 'stop'] as const) {
    const f = streamingFixture(
      [{ seq: 1, ts: '1700.002', thread: '1700.001', channel: 'D01', text: 'Verifique a fila.' }],
      mode === 'start' ? { failStart: new HttpError(502) } : { failStop: new HttpError(502) },
    );
    try {
      assert.equal(await f.bridge.poll(), 1);
      f.bridge.runStarted();
      f.bridge.sawUserMessage(f.sentToPi[0]!);
      f.bridge.toolStarted('bash', { command: 'npm test' }, 'c1');
      await settle();
      await f.bridge.runEnded(replies('Resposta final preservada.'));

      const sends = f.calls.filter(c => c.path === '/v1/slack/send');
      assert.equal(sends.length, 1, `mode=${mode} must fall back to /v1/slack/send`);
      assert.equal(sends[0]!.body!.text, 'Resposta final preservada.');
      assert.equal(sends[0]!.body!.threadTs, '1700.001');
    } finally { f.close(); }
  }
});

test('fallback: plan card reply closes open stream and posts interactive plan via /v1/slack/send', async () => {
  const f = streamingFixture([
    { seq: 1, ts: '1700.002', thread: '1700.001', channel: 'D01', text: 'Monte um plano.' },
  ]);
  try {
    assert.equal(await f.bridge.poll(), 1);
    f.bridge.runStarted();
    f.bridge.sawUserMessage(f.sentToPi[0]!);
    f.bridge.toolStarted('bash', { command: 'ls' }, 'c1');
    await settle();
    const planText = '<proposed_plan>\nMigrar streaming\n- [ ] Atualizar manifest\n- [ ] Implementar endpoints\n</proposed_plan>';
    await f.bridge.runEnded(replies(planText));

    assert.equal(f.calls.filter(c => c.path === '/v1/slack/stream/stop').length, 1);
    const sends = f.calls.filter(c => c.path === '/v1/slack/send');
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.body!.text, planText);
  } finally { f.close(); }
});

test('background job tracking in orders.json remains intact during a streamed threaded run', async () => {
  const f = streamingFixture([
    { seq: 1, ts: '1700.002', thread: '1700.001', channel: 'D01', text: 'Rode o build em segundo plano.' },
  ]);
  try {
    assert.equal(await f.bridge.poll(), 1);
    f.bridge.runStarted();
    f.bridge.sawUserMessage(f.sentToPi[0]!);
    f.bridge.toolStarted('shell_start', { label: 'Build', command: 'npm run build' }, 'c1');
    f.bridge.toolEnded('shell_start', 'Started shell sh1234567890', { id: 'sh1234567890' }, 'c1');
    await settle();
    await f.bridge.runEnded(replies('Build iniciado em segundo plano.'));

    const orders = readOrders(f.dir);
    assert.ok(orders.jobs['sh1234567890'], 'background job must still be tracked in orders.json');
    assert.equal(orders.jobs['sh1234567890']!.order.thread, '1700.001');
  } finally { f.close(); }
});
