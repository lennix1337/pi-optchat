import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { HttpError } from '../src/assistant-client.ts';
import { RELOAD_RESUME } from '../src/self-reload.ts';
import type { HomeWork } from '../src/home-items.ts';
import { plainStep, readOrders } from '../src/orders.ts';
import type { RunInfo } from '../src/runs.ts';
import { registerSlackBridge, SlackBridge } from '../src/slack-bridge.ts';
import { REPORT_TYPE } from '../src/transcript.ts';
import { readSlackCursor, SLACK_CURSOR } from '../src/slack-cursor.ts';
import { hookedPi, tempDir, writeAreas } from './support.ts';

const ORDER_TS = '1793000000.000100', THREAD_TS = '1793000000.000050';
const TESTS = 'fe3ca5df-5507-42ca-a2e1-0dcb7ac99251', BUILD = '0b7d2c11-5507-42ca-a2e1-0dcb7ac99251', LOGO = '2c2c2c2c-5507-42ca-a2e1-0dcb7ac99251';
const MIN = 60_000, IDLE: HomeWork = { prs: [], commitments: [], workers: [] };
const report = (id: string, body: string) => `[${id}] ${body}\n\nFull chat: zoom("${id}")`;
type Post = { text: string; threadTs: string | null; channel?: string; broadcast?: true };
type Inbox = { seq: number; ts: string; thread: string | null; text: string; channel: string; channelName?: string };

const says = (text: string, stopReason = 'stop') => [{ role: 'assistant', content: text ? [{ type: 'text', text }] : [], stopReason }] as unknown as AgentMessage[];
const shellEnd = (id: string, { label, failed, output = 'ok' }: { label?: string; failed?: boolean; output?: string } = {}) =>
  `[shell ${id}] ${failed ? 'failed · exit 1' : 'completed · exit 0'} · ran 2m 3s${label ? `\nFor: ${label}` : ''}\nCommand: cd /srv/app && npm run tudo\nLast output:\n${output}\nFull output: /tmp/x.log\nIt has finished. Do not poll it; use shell_status only to read more of its output.`;
function session(dir: string, extra: Record<string, unknown> = {}, channels = ['wakes']) {
  let now = 1_793_000_000_000, seq = readSlackCursor(dir), refused = () => false;
  const inbox: Inbox[] = [], received: string[] = [], posts: Post[] = [], edits: { channel: string; ts: string; text: string }[] = [], reacts: string[] = [];
  const bridge = new SlackBridge({ sendUserMessage: (text: string) => { received.push(text); } } as never, () => ({ dir, name: 'p' }), {
    now: () => now, schedule: () => {},
    request: async (_owner, path, body) => {
      if (path.startsWith('/v1/slack/inbox')) return { messages: inbox.filter(m => m.seq > Number(new URLSearchParams(path.split('?')[1]).get('after'))) };
      if (path === '/v1/slack/update') { edits.push(body as never); return { ok: true }; }
      if (path === '/v1/slack/react') reacts.push(`${(body as { remove: boolean }).remove ? '-' : '+'}${(body as { name: string }).name}`);
      if (path !== '/v1/slack/send') return {};
      const post = body as Post;
      if (refused()) throw new HttpError(502);
      if (post.channel && !channels.includes(post.channel)) throw new HttpError(400);
      posts.push(post);
      return { parts: 1, ts: `1793000001.00${1000 + posts.length}`, channel: post.channel ? 'C0TEST' : 'D0TEST' };
    }, ...extra,
  });
  const say = async (text: string, thread: string | null = null, ts = `1793000000.0${2000 + seq}`, files?: unknown[], channelName?: string) => { inbox.push({ seq: ++seq, ts, thread, text, channel: channelName ? 'C0TEST' : 'D0TEST', ...(channelName ? { channelName } : {}), ...(files ? { files } : {}) } as Inbox); await bridge.poll(); };
  return { bridge, posts, edits, reacts, received, say, advance: (ms: number) => { now += ms; }, refuse: (when: () => boolean) => { refused = when; },
    dm: () => posts.filter(p => !p.channel),
    order: async (text: string, thread: string | null = null, ts = ORDER_TS) => {
      inbox.push({ seq: ++seq, ts, thread, text, channel: 'D0TEST' });
      await bridge.poll();
      bridge.runStarted(true); bridge.sawUserMessage(received.at(-1)!);
    },
    shell: (id: string, args: Record<string, unknown> = {}) => { bridge.toolStarted('shell_start', { command: 'npm run tudo', ...args }, id); bridge.toolEnded('shell_start', '', { id }, id); },
    end: (text: string) => { bridge.runStarted(true); bridge.sawReportNotice(text); },
    agent: (id: string) => bridge.toolEnded('spawn', `Started: ${id}. Reports will arrive automatically.`),
    agentEnd: (id: string, body: string) => { const text = report(id, body); bridge.reportedJobs(text, [{ text, runIds: [id] }]); bridge.runStarted(true); bridge.sawReportNotice(text); },
    bundle: (...texts: string[]) => { const text = texts.join('\n\n'); bridge.reportedJobs(text, texts.map(text => ({ text, runIds: /^\[(\w{8})\] (?!Message)/.exec(text)?.slice(1) }))); bridge.runStarted(true); bridge.sawReportNotice(text); },
    startAndWaitAMinute: async () => { now += MIN; bridge.start(); await new Promise(setImmediate); now += MIN; await bridge.poll(); await bridge.poll(); await new Promise(setImmediate); } };
}
const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await new Promise(setImmediate); };
const folder = (t: TestContext) => { const { dir, close } = tempDir('orders-'); t.after(close); return dir; };

test('a job that ends after Pi restarted still answers in the thread of its order, and shows in the conversation', async t => {
  const dir = folder(t), before = session(dir);
  await before.order('roda os testes', THREAD_TS);
  before.shell(TESTS, { label: 'testes da API' });
  await before.bridge.runEnded(says('Rodando, aviso quando terminar.'));
  before.bridge.stop();

  const after = session(dir);
  after.end(shellEnd(TESTS, { label: 'testes da API' }));
  await after.bridge.runEnded(says('Testes verdes.'));
  assert.deepEqual(after.dm(), [{ text: 'Testes verdes.', threadTs: THREAD_TS, broadcast: true }]);
});

test('a job end whose turn writes nothing still tells him in one line, once the order has no other job running', async t => {
  const f = session(folder(t));
  await f.order('roda os testes e o build', THREAD_TS);
  f.shell(TESTS); f.shell(BUILD, { label: 'build do site' });
  await f.bridge.runEnded(says('Rodando os dois.'));
  const from = f.posts.length;
  f.end(shellEnd(TESTS));
  await f.bridge.runEnded(says(''));
  assert.deepEqual(f.dm().slice(from), [], 'the build still runs: nothing to close yet');
  f.end(shellEnd(BUILD, { label: 'build do site', failed: true, output: 'compilando\nfalta o arquivo <config>' }));
  await f.bridge.runEnded(says(''));
  const last = f.dm().at(-1)!;
  assert.deepEqual(last, { text: '❌ *build do site* falhou em 2 min 3 s (pedido: “roda os testes e o build”)', threadTs: THREAD_TS, broadcast: true });
  assert.ok(f.posts.every(p => p.channel || !/npm run|Command:/.test(p.text)), 'a command never reaches the DM');
});

test('a job end answered with slack_send, or that is only an alert, adds no line of its own', async t => {
  const f = session(folder(t));
  await f.order('roda os testes', THREAD_TS);
  f.shell(TESTS);
  await f.bridge.runEnded(says('Rodando.'));
  f.end(`[shell ${TESTS}] alert: /erro/ · 1 new match on line 3 · 1 so far\n> 3 | erro`);
  await f.bridge.runEnded(says(''));
  f.end(shellEnd(TESTS));
  await f.bridge.report('Testes verdes.');
  await f.bridge.runEnded(says(''));
  assert.deepEqual(f.dm().map(p => p.text), ['Rodando.', 'Testes verdes.']);
});

test('shell ends leave the DM: the answer of the run that got one covers it', async t => {
  const f = session(folder(t));
  await f.order('publica o site');
  f.shell(TESTS); f.shell(BUILD, { label: 'build do site' });
  await f.bridge.runEnded(says('Publicando.'));
  await f.order('troca o logo', THREAD_TS, '1793000000.000200');
  f.shell(LOGO, { label: 'logo novo' });
  f.end(shellEnd(LOGO, { label: 'logo novo' }));
  await f.bridge.runEnded(says('Trocado.'));
  f.end(shellEnd(TESTS)); f.end(shellEnd(BUILD, { label: 'build do site' })); f.end(shellEnd('77777777-5507-42ca-a2e1-0dcb7ac99251'));
  await f.bridge.runEnded(says('No ar.'));
  assert.deepEqual(f.dm(), [
    { text: 'Publicando.', threadTs: null },
    { text: 'Trocado.', threadTs: THREAD_TS, broadcast: true },
    { text: 'No ar.', threadTs: null },
  ]);
  assert.equal(f.posts.length, 3, 'a shell nobody ordered shows nowhere');
});

test('a job is one thread in the channel of its area: each word once, in order, under the face of who wrote it, and his reply there reaches the worker, or Rika with the job', async t => {
  const heard: string[] = [];
  let working = true;
  const dir = folder(t), f = session(dir, { toWorker: async (id: string, text: string) => working && !!heard.push(`${id} ${text}`) }, ['wakes', 'harness']), run = { id: '3b809131', kind: 'code', project: 'harness', model: 'openai-codex-account-2/gpt-6.2-sol', state: 'running' } as RunInfo;
  writeAreas(dir);
  mkdirSync(join(dir, 'crew', 'ajudante'));
  writeFileSync(join(dir, 'crew', 'ajudante', 'charter.md'), '---\nname: Ajudante\nicon: :robot_face:\n---\n');
  const lone = { id: '4c91a242', model: 'fixture/x', state: 'completed' } as RunInfo;
  f.bridge.say(run, 'order', 'Corrige o filtro.\nAceite: teste verde.');
  f.bridge.say(lone, 'report', 'Nada a ver com o harness.');
  f.bridge.say(run, 'note', 'Posso trocar o parser?');
  f.bridge.say(run, 'tell', 'Pode, <!channel> não.\n\n**Detalhes:**\n- só no Bash');
  f.bridge.say({ ...run, state: 'completed' }, 'report', 'Feito.\n\nDetalhes:\nrc=0');
  f.bridge.say(run, 'tell', 'Falta o Windows.');
  f.bridge.say({ ...run, state: 'failed' }, 'report', 'Task error: 529 overloaded');
  await until(() => f.posts.length === 7);
  const at = (text: string, threadTs: string | null, name?: string) => ({ text, threadTs, channel: 'harness', ...(name ? { persona: { name } } : {}) }), thread = '1793000001.001001';
  assert.deepEqual(f.posts, [
    at('*Forja* · código · gpt-6.2-sol\nCorrige o filtro.\nAceite: teste verde.', null),
    { text: 'Nada a ver com o harness.', threadTs: null, channel: 'wakes', persona: { name: 'Ajudante', icon: ':robot_face:' } },
    at('Posso trocar o parser?', thread, 'Forja'),
    at('Pode, &lt;!channel&gt; não.\n_… o resto ficou com Forja_', thread),
    at('Feito.\n_… o resto ficou com a Rika_', thread, 'Forja'),
    at('Falta o Windows.', thread),
    at('Parei com erro: 529 overloaded', thread, 'Forja'),
  ]);
  await until(() => f.reacts.length === 10);
  assert.deepEqual(f.reacts.slice(2), ['-white_check_mark', '-x', '+white_check_mark', '-x', '-white_check_mark', '-x', '-white_check_mark', '+x']);

  await f.say('usa o parser novo', thread);
  await f.say('Rika, quanto falta?', thread);
  await f.say('conversa fora de um trabalho', '1793000001.009999');
  working = false;
  await f.say('para tudo e me explica', thread);
  assert.deepEqual(heard, ['3b809131 usa o parser novo']);
  assert.equal(f.received.length, 3);
  assert.match(f.received.at(-1)!, /para tudo e me explica[\s\S]*Esta thread é o trabalho \[3b809131\]/);
});

test('what he writes in the thread of a job is answered there, also while another order runs or when a worker speaks in the middle', async t => {
  const f = session(folder(t), {}, ['harness']), A = '1793000000.000300', B = '1793000000.000400';
  const asks = async (text: string, thread: string) => { await f.say(text, thread, undefined, undefined, 'harness'); f.bridge.runStarted(true); f.bridge.sawUserMessage(f.received.at(-1)!); };
  await f.order('escreve o relatório');
  await asks('para o A', A);
  await f.bridge.report('Parei o A.');
  await f.bridge.runEnded(says('Relatório pronto.'));
  await asks('explica o A', A); await asks('e o B?', B);
  await f.bridge.report('B vai bem.', 'harness', 'b');
  await f.bridge.runEnded(says('A corrige o filtro.'));
  await asks('como vai o B?', B);
  f.agentEnd('4c91a242', 'Feito.');
  await f.bridge.runEnded(says('Acabou agora.'));
  assert.deepEqual(f.posts.map(p => [p.channel, p.threadTs, p.text]), [['harness', A, 'Parei o A.'], [undefined, null, 'Relatório pronto.'], ['harness', B, 'B vai bem.'], ['harness', A, 'A corrige o filtro.'], ['harness', B, 'Acabou agora.']]);
});

test('two topics that open at the same time keep a thread each', async t => {
  const f = session(folder(t), {}, ['harness']);
  await Promise.all([f.bridge.post('A', 'harness', 'pr:a#1'), f.bridge.post('B', 'harness', 'pr:b#2')]);
  await f.bridge.post('A de novo', 'harness', 'pr:a#1'); await f.bridge.post('B de novo', 'harness', 'pr:b#2');
  assert.deepEqual(f.posts.map(p => p.threadTs), [null, null, '1793000001.001001', '1793000001.001002']);
});

test('ends that arrive in one message are read one by one', async t => {
  const f = session(folder(t));
  await f.order('roda os testes e o build', THREAD_TS);
  f.shell(TESTS, { label: 'testes' }); f.shell(BUILD, { label: 'build' });
  await f.bridge.runEnded(says('Rodando.'));
  f.bundle(shellEnd(TESTS, { label: 'testes' }), shellEnd(BUILD, { label: 'build', failed: true, output: 'sem espaço' }));
  await f.bridge.runEnded(says(''));
  assert.deepEqual(f.dm().slice(1), [{ text: '✅ *testes* terminou em 2 min 3 s\n❌ *build* falhou em 2 min 3 s (pedido: “roda os testes e o build”)', threadTs: THREAD_TS, broadcast: true }]);
});

test('two messages about one job in the same bundle: only its end counts as the end, once', async t => {
  const alert = `[shell ${BUILD}] alert: /erro/ · 1 new match on line 3 · 1 so far\n> 3 | erro`;
  const own = session(folder(t));
  await own.order('faz o build', THREAD_TS);
  own.shell(BUILD, { label: 'build' });
  own.bundle(alert, shellEnd(BUILD, { label: 'build' }));
  await own.bridge.runEnded(says('Build pronto.'));
  assert.deepEqual(own.dm().map(p => p.text), ['Build pronto.']);

  const f = session(folder(t));
  await f.order('revisa o texto', THREAD_TS);
  f.agent('3b809131');
  await f.bridge.runEnded(says('Passei para um agente.'));
  f.end('[3b809131] Watcher: no activity for 12 min (haiku). It may be stuck: tell it what to do, or stop it.');
  await f.bridge.runEnded(says(''));
  assert.deepEqual(f.dm().map(p => p.text), ['Passei para um agente.'], 'news about an agent is not its end');
  f.bundle('[3b809131] Message from subagent (still running): faltam duas páginas', report('3b809131', 'Texto revisado.'));
  await f.bridge.runEnded(says(''));
  assert.deepEqual(f.dm().slice(1).map(p => p.text), ['🤖 *O agente* terminou (pedido: “revisa o texto”)']);
});

test('an untitled end that lands in the run of another order is not told: the run that got it goes on with it', async t => {
  const f = session(folder(t));
  await f.order('estuda esse repositório', THREAD_TS);
  f.shell(TESTS);
  await f.bridge.runEnded(says('Estou lendo.'));
  await f.order('que horas abre a loja?', null, '1793000000.000200');
  f.end(shellEnd(TESTS));
  await f.bridge.runEnded(says('Às nove.'));
  assert.deepEqual(f.dm().slice(1), [{ text: 'Às nove.', threadTs: null }]);
});

test('an end that lands in the run of another order is told on its own, in the thread of its order', async t => {
  const f = session(folder(t));
  await f.order('roda os testes e me avisa', THREAD_TS);
  f.shell(TESTS, { label: 'testes' });
  await f.bridge.runEnded(says('Rodando, aviso quando terminar.'));
  await f.order('que horas abre a loja?', null, '1793000000.000200');
  f.end(shellEnd(TESTS, { label: 'testes' }));
  await f.bridge.runEnded(says('Às nove.'));
  assert.deepEqual(f.dm().slice(1), [
    { text: '✅ *testes* terminou em 2 min 3 s (pedido: “roda os testes e me avisa”)', threadTs: THREAD_TS, broadcast: true },
    { text: 'Às nove.', threadTs: null },
  ]);
});

test('a turn woken by an end that dies with an error still tells the end, not the error', async t => {
  const f = session(folder(t));
  await f.order('roda os testes', THREAD_TS);
  f.shell(TESTS, { label: 'testes' });
  await f.bridge.runEnded(says('Rodando.'));
  f.end(shellEnd(TESTS, { label: 'testes' }));
  await f.bridge.runEnded(says('', 'error'));
  assert.deepEqual(f.dm().slice(1).map(p => p.text), ['✅ *testes* terminou em 2 min 3 s (pedido: “roda os testes”)']);
  f.end('[gitwatch] acme/loja #7 MERGED');
  await f.order('publica a loja', THREAD_TS, '1793000000.000200');
  await f.bridge.runEnded(says('', 'error'));
  assert.match(f.dm().at(-1)!.text, /^⚠️ A execução parou sem resposta/, 'with nothing to tell, the error is what he reads');
});

test('a failed end nobody comments is told once, and an agent that stopped with an error never reads as finished', async t => {
  const f = session(folder(t));
  await f.order('faz o build', THREAD_TS);
  f.shell(BUILD, { label: 'build' });
  await f.bridge.runEnded(says('Rodando.'));
  f.end(shellEnd(BUILD, { label: 'build', failed: true, output: 'sem espaço' }));
  await f.bridge.runEnded(says(''));
  assert.deepEqual(f.dm().slice(1).map(p => p.text), ['❌ *build* falhou em 2 min 3 s (pedido: “faz o build”)']);
  await f.order('revisa o texto', THREAD_TS, '1793000000.000200');
  f.agent('3b809131');
  await f.bridge.runEnded(says('Passei para um agente.'));
  f.agentEnd('3b809131', 'Task error: 429 rate_limit_error');
  await f.bridge.runEnded(says(''));
  assert.equal(f.dm().at(-1)!.text, '❌ *O agente* parou com erro (pedido: “revisa o texto”)');
});

test('a reply that was ready when a notice landed goes out, whatever the notice makes of the turn', async t => {
  const f = session(folder(t)), { pi, fire } = hookedPi(), dir = folder(t), posts: Post[] = [], received: string[] = [];
  let inbox = [{ seq: 1, ts: ORDER_TS, thread: null, text: 'confere o estoque', channel: 'D0TEST' }];
  Object.assign(pi as object, { sendUserMessage: (text: string) => received.push(text) });
  const bridge = registerSlackBridge(pi, () => ({ dir, name: 'p' }), undefined, { deferEnd: false, request: async (_o, path, body) => {
    if (path.startsWith('/v1/slack/inbox')) { const messages = inbox; inbox = []; return { messages }; }
    if (path === '/v1/slack/send') posts.push(body as Post); return { parts: 1, ts: '1793000002.000100' }; } });
  const run = async (customType: string, content: string, last: string) => {
    fire('agent_start');
    fire('message_end', { message: { role: 'user', content: [{ type: 'text', text: received.at(-1)! }] } });
    fire('message_end', { message: says('São 12 caixas no estoque.')[0]! });
    fire('message_end', { message: { role: 'custom', customType, content, display: true } });
    if (last) fire('message_end', { message: says(last)[0]! });
    await fire('agent_end', { messages: [...says('São 12 caixas no estoque.'), { role: 'custom', customType, content, display: true }, ...says(last)] });
    return posts.splice(0).map(p => p.text);
  };
  await bridge.poll();
  assert.deepEqual(await run(REPORT_TYPE, shellEnd(TESTS), ''), ['São 12 caixas no estoque.']);
  assert.deepEqual(await run(REPORT_TYPE, shellEnd(TESTS), 'Ok, sem novidade nesse shell.'), ['São 12 caixas no estoque.', 'Ok, sem novidade nesse shell.']);
  assert.deepEqual(await run('gitwatch', '[gitwatch] acme/loja #7 MERGED', 'O PR entrou.'), ['São 12 caixas no estoque.', 'O PR entrou.']);
  assert.deepEqual(await run(REPORT_TYPE, '[OptChat heartbeat] This wake is about to end without delivering a change.', 'Mesclei a #8.'), ['São 12 caixas no estoque.', 'Mesclei a #8.'], 'his order landed inside a wake');
  assert.deepEqual(await run(REPORT_TYPE, '[OptChat claim check] Verifique "12 caixas".', 'São 11 caixas.'), ['São 11 caixas.'], 'a check rewrites the reply on purpose');
  assert.deepEqual(await run(REPORT_TYPE, '[OptChat claim check] Verifique "12 caixas".', ''), ['São 12 caixas no estoque.\n\n⚠️ Parei no meio, sem terminar de conferir esta resposta.'], 'and one that ends in silence leaves it standing, marked as unchecked');
  bridge.stop();

  await f.order('roda os testes e confere o estoque');
  f.shell(TESTS, { label: 'testes' }); f.shell(BUILD);
  f.bridge.assistantSaid(says('12 caixas. Os testes ainda rodam.')[0]!);
  f.bridge.sawReportNotice(shellEnd(TESTS, { label: 'testes' })); f.bridge.sawReportNotice(shellEnd(BUILD));
  await f.bridge.runEnded(says(''));
  assert.deepEqual(f.dm().map(p => p.text).filter(text => !text.endsWith('3 s')), ['12 caixas. Os testes ainda rodam.', '✅ *testes* terminou em 2 min 3 s (pedido: “roda os testes e confere o estoque”)'], 'an end after the reply is still told');
});

test('an end the restart caught before it was told: never "parou no meio", and silent when the work went on', async t => {
  const cut = async (inside: boolean) => {
    const dir = folder(t), f = session(dir);
    await f.order('publica a loja', THREAD_TS);
    f.shell(TESTS, { label: 'testes da loja' }); f.shell(BUILD);
    if (!inside) await f.bridge.runEnded(says('Publicando.'));
    f.end(shellEnd(TESTS, { label: 'testes da loja' })); f.end(shellEnd(BUILD));
    f.bridge.stop();
    return session(dir, { everyAnswer: () => true, items: () => IDLE });
  };
  for (const inside of [true, false]) {
    const alone = await cut(inside);
    await alone.startAndWaitAMinute();
    assert.deepEqual(alone.posts, [{ text: '✅ *testes da loja* terminou em 2 min 3 s (pedido: “publica a loja”)', threadTs: THREAD_TS, broadcast: true }]);
    alone.bridge.stop();
  }
  const went = await cut(true);
  went.advance(MIN); went.bridge.start(); await new Promise(setImmediate);
  went.bridge.runStarted(true); went.bridge.sawUserMessage('Continua de onde parou.');
  await went.bridge.runEnded(says('Loja publicada, testes verdes.'));
  went.advance(MIN);
  await went.bridge.poll();
  assert.deepEqual(went.posts.map(p => p.text), ['Loja publicada, testes verdes.']);
  went.bridge.stop();
});

test('a run Pi restarts on purpose leaves its ends for the session that goes on', async t => {
  for (const [last, told] of [[says('Versão nova no ar.'), []], [says('', 'error'), ['✅ *testes* terminou em 2 min 3 s (pedido: “carrega a versão nova”)']]] as const) {
    const dir = folder(t), before = session(dir, { restarting: () => true });
    await before.order('carrega a versão nova', THREAD_TS);
    before.shell(TESTS, { label: 'testes' });
    before.end(shellEnd(TESTS, { label: 'testes' }));
    await before.bridge.runEnded(says('', 'aborted'));
    before.bridge.stop();
    assert.equal(before.dm().at(-1)!.text, '🔄 Reiniciando o Pi, como pedido; a sessão nova continua daqui.');
    const after = session(dir, { everyAnswer: () => true, items: () => IDLE });
    after.advance(MIN); after.bridge.start(); await new Promise(setImmediate);
    after.bridge.runStarted(true); after.bridge.sawUserMessage('Continua de onde parou.');
    await after.bridge.runEnded(last);
    after.advance(MIN); await after.bridge.poll();
    assert.deepEqual(after.dm().slice(1).map(p => p.text), told);
    after.bridge.stop();
  }
});

test('a reply Slack refuses in the middle of a run goes out when the run ends', async t => {
  let down = true;
  const f = session(folder(t));
  f.refuse(() => down);
  await f.order('confere o estoque');
  f.bridge.assistantSaid(says('São 12 caixas.')[0]!);
  f.bridge.sawReportNotice(shellEnd(TESTS));
  await new Promise(setImmediate);
  down = false;
  await f.bridge.runEnded(says(''));
  assert.deepEqual(f.dm().map(p => p.text), ['São 12 caixas.']);
});

test('an end Slack refuses stays owed and goes out later, once', async t => {
  const dir = folder(t), before = session(dir);
  await before.order('roda os testes', THREAD_TS);
  before.shell(TESTS, { label: 'testes' });
  await before.bridge.runEnded(says('Rodando.'));
  before.bridge.stop();
  let refusals = 0;
  const f = session(dir, { items: () => IDLE }), later = async (ms: number) => { f.advance(ms); await f.bridge.poll(); };
  f.refuse(() => refusals-- > 0);
  refusals = 2;
  await f.startAndWaitAMinute();
  assert.equal(f.posts.length, 0);
  await later(20_000);
  assert.equal(refusals, 1, 'not before its time');
  await later(10_000); await later(30_000);
  assert.equal(f.posts.length, 0, 'each wait is longer than the last');
  await later(30_000); await later(600_000);
  assert.deepEqual(f.posts.map(p => p.text), ['⏹️ *testes* parou no meio: o Pi reiniciou. Manda de novo se ainda precisar (pedido: “roda os testes”)']);

  await f.order('faz o build', THREAD_TS, '1793000000.000200');
  f.shell(BUILD, { label: 'build' });
  await f.bridge.runEnded(says('Rodando.'));
  f.end(shellEnd(BUILD, { label: 'build' }));
  refusals = 1;
  await f.bridge.runEnded(says(''));
  await later(30_000); await later(600_000);
  assert.deepEqual(f.dm().slice(1).map(p => p.text), ['Rodando.', '✅ *build* terminou em 2 min 3 s (pedido: “faz o build”)']);
  f.bridge.stop();
});

test('an order already answered never gets the "sem resposta" notice', async t => {
  const f = session(folder(t));
  await f.order('confere o estoque');
  await f.bridge.report('Estoque conferido: 12 caixas.');
  await f.bridge.runEnded(says(''));
  assert.deepEqual(f.posts, [{ text: 'Estoque conferido: 12 caixas.', threadTs: ORDER_TS, broadcast: true }]);
  assert.deepEqual(f.reacts, ['+eyes', '-eyes', '+white_check_mark'], 'and his message is marked as answered');

  const early = session(folder(t));
  await early.order('confere o estoque');
  early.bridge.assistantSaid(says('12 caixas.')[0]!);
  early.bridge.sawUserMessage('[gitwatch] acme/loja #7 MERGED');
  await early.bridge.runEnded(says(''));
  assert.deepEqual(early.posts.map(p => p.text), ['12 caixas.']);

  const mute = session(folder(t));
  await mute.order('confere o estoque');
  await mute.bridge.runEnded(says(''));
  assert.match(mute.posts[0]!.text, /sem resposta em texto/, 'an order nobody answered still says so');
});

test('a shell the restart killed is told once, a minute later; one still running, or meant to be silent, is not', async t => {
  const dir = folder(t), before = session(dir), SERVER = '5a5a5a5a-5507-42ca-a2e1-0dcb7ac99251';
  await before.order('roda os testes e o build', THREAD_TS);
  before.shell(TESTS, { label: 'testes' }); before.shell(BUILD); before.shell(SERVER, { notify: 'none' });
  await before.bridge.runEnded(says('Rodando.'));
  before.bridge.stop();

  const after = session(dir, { items: () => ({ prs: [], commitments: [], jobs: [], workers: [{ id: BUILD, kind: 'shell', model: '', started: 0 }] }) });
  after.advance(MIN);
  after.bridge.start();
  await new Promise(setImmediate);
  assert.deepEqual(after.posts, []);
  after.advance(MIN);
  await after.bridge.poll(); await after.bridge.poll();
  assert.deepEqual(after.posts, [{ text: '⏹️ *testes* parou no meio: o Pi reiniciou. Manda de novo se ainda precisar (pedido: “roda os testes e o build”)', threadTs: THREAD_TS, broadcast: true }]);
  after.bridge.stop();
});

test('the run that continues after a self reload answers the order that asked for it', async t => {
  const dir = folder(t), before = session(dir, { now: Date.now });
  await before.order('carrega a versão nova', THREAD_TS);
  before.bridge.toolEnded('self_reload', '', { status: 'requested' });
  await before.bridge.runEnded(says('Vou recarregar.'));
  before.bridge.stop();

  const { pi, fire } = hookedPi(), posts: Post[] = [];
  registerSlackBridge(pi, () => ({ dir, name: 'p' }), undefined, { everyAnswer: () => true, deferEnd: false, request: async (_o, path, body) => {
    if (path === '/v1/slack/send') posts.push(body as Post); return { parts: 1, ts: '1793000002.000100', messages: [] }; } });
  fire('agent_start');
  fire('message_end', { message: { role: 'custom', customType: RELOAD_RESUME, content: 'Native Pi reload completed.', display: true } });
  await fire('agent_end', { messages: says('Versão nova no ar.') });
  fire('agent_start');
  fire('message_end', { message: { role: 'custom', customType: REPORT_TYPE, content: '[gitwatch] acme/loja #7 MERGED', display: true } });
  await fire('agent_end', { messages: says('Outra coisa.') });
  assert.deepEqual(posts, [{ text: 'Versão nova no ar.', threadTs: THREAD_TS, broadcast: true }]);
});
const pass = async (t: TestContext, f: ReturnType<typeof session>, ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await new Promise(setImmediate); await new Promise(setImmediate); };
const carded = (t: TestContext, extra: Record<string, unknown> = {}) => { t.mock.timers.enable({ apis: ['setTimeout'] }); const dir = folder(t); return { dir, f: session(dir, extra) }; };
const CARD = { channel: 'D0TEST', ts: '1793000001.001001' };

test('card: within 3 s of an order one post says what is happening, it changes in place and closes when the answer goes out', async t => {
  const { f } = carded(t);
  await f.order('Migra a loja\ne confere o <estoque>');
  await pass(t, f, 2_999);
  assert.deepEqual(f.posts, []);
  await pass(t, f, 1);
  assert.deepEqual(f.posts, [{ text: '🔧 *Trabalhando nisso*\n> Migra a loja e confere o &lt;estoque&gt;\nAgora: lendo o pedido', threadTs: null }]);
  f.bridge.toolStarted('bash', { command: 'cd /srv/loja && npm test -- --token=abc' });
  await pass(t, f, 77_000);
  assert.deepEqual(f.edits.at(-1), { ...CARD, text: '🔧 *Trabalhando nisso* há 1 min\n> Migra a loja e confere o &lt;estoque&gt;\nAgora: rodando os testes' });
  const edits = f.edits.length;
  await pass(t, f, 10_000);
  assert.equal(f.edits.length, edits, 'nothing new to say, nothing to edit');
  await pass(t, f, 270_000);
  await f.bridge.runEnded(says('Loja migrada.'));
  assert.deepEqual(f.posts.slice(1), [{ text: 'Loja migrada.', threadTs: null }], 'the answer is a post of its own');
  assert.deepEqual(f.edits.at(-1), { ...CARD, text: '✅ *Respondido* em 6 min · Migra a loja e confere o &lt;estoque&gt;' });
  const closed = f.edits.length;
  await pass(t, f, 60_000);
  assert.equal(f.edits.length, closed, 'a closed card stays closed');
});

test('card: an order written inside a thread gets it there; a quick answer gets none, nor does a status chase', async t => {
  const { f } = carded(t);
  await f.order('Troca o logo', THREAD_TS);
  await pass(t, f, 3_000);
  await f.bridge.runEnded(says('Trocado.'));
  assert.deepEqual(f.posts.map(p => [p.text.split('\n')[0], p.threadTs, p.broadcast]), [['🔧 *Trabalhando nisso*', THREAD_TS, undefined], ['Trocado.', THREAD_TS, true]]);
  for (const text of ['Que horas são?', 'eai, terminou?']) {
    const before = f.posts.length;
    await f.order(text);
    if (text.startsWith('eai')) await pass(t, f, 30_000);
    await f.bridge.runEnded(says('Resposta.'));
    await pass(t, f, 30_000);
    assert.deepEqual(f.posts.slice(before).map(p => p.text), ['Resposta.'], text);
  }
});

test('card: a failed run, one he stopped and an answer Slack refused never read as done', async t => {
  let down = false;
  const { f } = carded(t);
  const ending = async (messages: AgentMessage[]) => { await f.order('Publica o site'); await pass(t, f, 3_000); await f.bridge.runEnded(messages); return f.edits.at(-1)!.text; };
  assert.equal(await ending(says('', 'error')), '❌ *Falhou* depois de 3 s · Publica o site');
  assert.equal(await ending(says('')), '❌ *Falhou* depois de 3 s · Publica o site');
  assert.equal(await ending(says('', 'aborted')), '⏹️ *Interrompido* depois de 3 s · Publica o site');
  const refusing = session(folder(t), { request: async (_o: unknown, path: string, body: { text: string }) => {
    if (path.startsWith('/v1/slack/inbox')) return { messages: [{ seq: 1, ts: ORDER_TS, thread: null, text: 'Publica o site', channel: 'D0TEST' }] };
    if (path === '/v1/slack/update') refusing.edits.push(body as never);
    if (path === '/v1/slack/send' && down) throw new Error('Slack fora');
    return { parts: 1, ts: ORDER_TS, channel: 'D0TEST' }; } });
  await refusing.bridge.poll(); refusing.bridge.runStarted(true); refusing.bridge.sawUserMessage(refusing.received[0]!);
  await pass(t, refusing, 3_000);
  down = true;
  await refusing.bridge.runEnded(says('No ar.'));
  assert.match(refusing.edits.at(-1)!.text, /^❌ \*Falhou\*/);
});

test('card: what he writes meanwhile becomes a line on it, and a status chase is answered on the spot without the model', async t => {
  const { f } = carded(t);
  await f.order('Migra a loja');
  await pass(t, f, 3_000);
  await f.say('Aproveita e troca o logo');
  await pass(t, f, 0);
  assert.equal(f.edits.at(-1)!.text, '🔧 *Trabalhando nisso*\n> Migra a loja\nAgora: lendo o pedido\n📩 Recebi também: Aproveita e troca o logo');
  f.bridge.toolStarted('bash', { command: 'npm test' });
  f.bridge.sawUserMessage(f.received[1]!);
  await pass(t, f, 0);
  assert.match(f.edits.at(-1)!.text, /\nAgora: rodando os testes\n/, 'reading it does not hide the step at work');
  const received = f.received.length;
  await f.say('eai? terminou?', THREAD_TS);
  assert.deepEqual(f.posts.at(-1), { text: f.edits.at(-1)!.text, threadTs: THREAD_TS });
  assert.equal(f.received.length, received, 'the chat never saw it');
  await f.say('eai, falta o quê pra gente abrir a loja?');
  assert.equal(f.received.length, received + 1, 'a real question still goes to the chat');
  await f.bridge.report('Logo trocado.');
  await f.bridge.runEnded(says(''));
  assert.match(f.edits.at(-1)!.text, /^✅ \*Respondido\* em 3 s · Migra a loja$/);
  assert.equal(f.posts.filter(p => p.text.startsWith('🔧')).length, 2, 'one card and one answer to the chase');
});

test('card: an order that comes in just as the first one is answered takes over the run, and each gets its answer', async t => {
  const { f } = carded(t);
  await f.order('Migra a loja');
  await pass(t, f, 3_000);
  await f.say('Troca o logo', THREAD_TS);
  f.bridge.toolStarted('bash', { command: 'npm test' });
  f.bridge.assistantSaid(says('Loja migrada.')[0]!);
  f.bridge.sawUserMessage(f.received[1]!);
  await pass(t, f, 0);
  await pass(t, f, 3_000);
  assert.deepEqual(f.posts.slice(1), [{ text: 'Loja migrada.', threadTs: null }, { text: '🔧 *Trabalhando nisso*\n> Troca o logo\nAgora: lendo o pedido', threadTs: THREAD_TS }]);
  assert.equal(f.edits.at(-1)!.text, '✅ *Respondido* em 3 s · Migra a loja');
  await f.bridge.runEnded(says('Logo trocado.'));
  assert.deepEqual(f.posts.at(-1), { text: 'Logo trocado.', threadTs: THREAD_TS, broadcast: true });
  assert.equal(f.edits.at(-1)!.text, '✅ *Respondido* em 3 s · Troca o logo');
});

test('card: it does not wait for the attachments to be read', async t => {
  const reading = Promise.withResolvers<string>(), { f } = carded(t, { transcribe: () => reading.promise });
  const order = f.say('', null, ORDER_TS, [{ id: 'F1', name: 'nota.ogg', mimetype: 'audio/ogg', url: 'https://files.slack.com/nota.ogg' }]);
  await pass(t, f, 0);
  await pass(t, f, 3_000);
  assert.deepEqual([f.posts.map(p => p.text), f.received.length], [['👀 *Recebi*, já pego nisso\n> seu pedido'], 0]);
  reading.resolve('migra a loja');
  await order;
  assert.equal(f.received.length, 1);
});

test('card: an order that arrives while the chat does something else says so until its turn comes', async t => {
  const { f } = carded(t);
  f.end('[gitwatch] acme/loja #7 MERGED');
  await f.say('eai?', null, '1793000000.000090');
  assert.equal(f.received.length, 1, 'no order of his is running: the chat answers');
  await f.say('Migra a loja', null, ORDER_TS);
  await pass(t, f, 3_000);
  assert.equal(f.posts[0]!.text, '👀 *Recebi*, já pego nisso\n> Migra a loja');
  await f.bridge.runEnded(says(''));
  assert.equal(f.edits.length, 0, 'the end of the other run does not close it');
  f.bridge.runStarted(true); f.bridge.sawUserMessage(f.received[1]!);
  await pass(t, f, 0);
  assert.match(f.edits[0]!.text, /^🔧 \*Trabalhando nisso\*/);
  await f.bridge.runEnded(says('Migrada.'));
  assert.match(f.edits.at(-1)!.text, /^✅/);
});

test('card: jobs left running are named, never by their command, and the turn of the last end closes the same card', async t => {
  const { f } = carded(t);
  await f.order('Publica o site');
  await pass(t, f, 3_000);
  f.shell(BUILD, { label: 'build do site' }); f.shell(TESTS);
  f.agent('3b809131');
  await pass(t, f, 20_000);
  assert.equal(f.edits.at(-1)!.text, '🔧 *Trabalhando nisso*\n> Publica o site\nAgora: rodando comandos\n⏳ Em segundo plano: build do site, 1 comando, 1 agente');
  await f.bridge.runEnded(says('Rodando, aviso quando terminar.'));
  assert.equal(f.edits.at(-1)!.text, '⏳ *Falta terminar:* build do site, 1 comando, 1 agente · Publica o site');
  f.end(shellEnd(TESTS)); f.bridge.toolStarted('read', { path: '/srv/x.ts' });
  await pass(t, f, 40_000);
  assert.equal(f.edits.at(-1)!.text, '🔧 *Trabalhando nisso* há 1 min\n> Publica o site\nAgora: lendo arquivos\n⏳ Em segundo plano: build do site, 1 agente');
  f.agentEnd('3b809131', 'Revisado.'); f.end(shellEnd(BUILD, { label: 'build do site' }));
  await f.bridge.runEnded(says('No ar.'));
  assert.equal(f.edits.at(-1)!.text, '✅ *Respondido* em 1 min · Publica o site');
  assert.ok(f.edits.every(e => e.ts === CARD.ts) && f.posts.filter(p => p.text.startsWith('🔧')).length === 1);
});

test('card: an order dropped by "parar" before its turn is closed, and the next one gets a card of its own', async t => {
  for (const stoppedBy of ['parar', undefined]) {
    const { f } = carded(t, { abort: () => true });
    f.end('[gitwatch] acme/loja #7 MERGED');
    await f.say('Migra a loja', null, ORDER_TS);
    await pass(t, f, 3_000);
    if (stoppedBy) {
      await f.say(stoppedBy);
      await pass(t, f, 0);
      assert.equal(f.edits.at(-1)!.text, '⏹️ *Interrompido* depois de 3 s · Migra a loja');
    }
    await f.bridge.runEnded(says('', 'aborted'));
    await f.order('Troca o logo', null, '1793000000.000200');
    await pass(t, f, 0);
    assert.equal(f.edits.at(-1)!.text, '⏹️ *Interrompido* depois de 3 s · Migra a loja');
    await pass(t, f, 3_000);
    assert.equal(f.dm().at(-1)!.text, '🔧 *Trabalhando nisso*\n> Troca o logo\nAgora: lendo o pedido');
    await f.bridge.runEnded(says('Trocado.'));
    assert.equal(f.edits.at(-1)!.text, '✅ *Respondido* em 3 s · Troca o logo');
    t.mock.timers.reset();
  }
});

test('card: it ends the way its last end did when the bridge is the one that tells it', async t => {
  const { f } = carded(t);
  for (const [failed, stop, how] of [[true, 'stop', '❌ *Falhou* depois de'], [false, 'error', '✅ *Respondido* em']] as const) {
    await f.order('Faz o build', null, `1793000000.0003${failed ? '01' : '02'}`);
    await pass(t, f, 3_000);
    f.shell(failed ? BUILD : LOGO, { label: 'build' });
    await f.bridge.runEnded(says('Rodando.'));
    f.end(shellEnd(failed ? BUILD : LOGO, { label: 'build', failed }));
    await f.bridge.runEnded(says('', stop));
    assert.equal(f.edits.at(-1)!.text, `${how} 3 s · Faz o build`);
  }
  await f.order('Roda os testes', THREAD_TS, '1793000000.000303');
  await pass(t, f, 3_000);
  f.shell(TESTS, { label: 'testes' });
  await f.bridge.runEnded(says('Rodando.'));
  await f.order('Que horas são?', null, '1793000000.000304');
  f.end(shellEnd(TESTS, { label: 'testes', failed: true }));
  await f.bridge.runEnded(says('Dez e meia.'));
  assert.equal(f.edits.at(-1)!.text, '❌ *Falhou* depois de 3 s · Roda os testes', 'also when it landed in the run of another order');
});

test('card: a reply that goes out early in the turn of an end leaves its card to be closed', async t => {
  const { f } = carded(t);
  await f.order('Faz o build');
  await pass(t, f, 3_000);
  f.shell(BUILD, { label: 'build' });
  await f.bridge.runEnded(says('Rodando.'));
  f.end(shellEnd(BUILD, { label: 'build' }));
  f.bridge.assistantSaid(says('Build pronto.')[0]!);
  f.bridge.sawReportNotice('[gitwatch] acme/loja #7 MERGED');
  f.bridge.toolStarted('bash', { command: 'git pull' });
  await pass(t, f, 20_000);
  assert.match(f.edits.at(-1)!.text, /Agora: mexendo no git$/);
  await f.bridge.runEnded(says(''));
  assert.deepEqual([f.dm().at(-1)!.text, f.edits.at(-1)!.text], ['Build pronto.', '✅ *Respondido* em 23 s · Faz o build']);
});

test('card: the restart of Pi closes the one it left open, and he hears it when nothing went on with the order', async t => {
  const { dir, f } = carded(t), idle = { items: () => IDLE };
  await f.order('Migra a loja', THREAD_TS);
  await pass(t, f, 3_000);
  f.bridge.stop();
  const after = session(dir, idle);
  after.advance(10_000);
  after.bridge.start();
  await after.bridge.poll();
  assert.deepEqual(after.edits, []);
  after.advance(60_000);
  await after.bridge.poll();
  assert.deepEqual(after.edits, [{ ...CARD, text: '⏹️ *Interrompido* pelo reinício do Pi · Migra a loja' }]);
  assert.deepEqual(after.posts, [{ text: '⏹️ Parei no meio: o Pi reiniciou. Manda de novo se ainda precisar (pedido: “Migra a loja”)', threadTs: THREAD_TS, broadcast: true }]);
  after.bridge.stop();
  const again = session(dir, idle);
  again.bridge.start(); again.advance(60_000);
  await again.bridge.poll();
  assert.deepEqual([again.edits, again.posts], [[], []], 'told once');
  again.bridge.stop();
});

test('card: an order the restart cut is told even when he got another answer meanwhile or Slack was down, with what had ended in it', async t => {
  const { dir, f } = carded(t);
  await f.order('Migra a loja', THREAD_TS);
  await pass(t, f, 3_000);
  f.shell(BUILD, { label: 'build' }); f.bridge.sawReportNotice(shellEnd(BUILD, { label: 'build' }));
  f.bridge.stop();
  const after = session(dir, { items: () => IDLE });
  after.advance(MIN); after.bridge.start(); await new Promise(setImmediate);
  await after.order('Que horas são?', null, '1793000000.000200');
  await after.bridge.runEnded(says('Dez e meia.'));
  let down = true;
  after.refuse(() => down);
  after.advance(MIN);
  await after.bridge.poll();
  assert.deepEqual(after.edits, [], 'the card waits for the message that tells him');
  down = false;
  after.advance(MIN);
  await after.bridge.poll();
  assert.deepEqual(after.posts.slice(1), [{ text: '✅ *build* terminou em 2 min 3 s\n⏹️ Parei no meio: o Pi reiniciou. Manda de novo se ainda precisar (pedido: “Migra a loja”)', threadTs: THREAD_TS, broadcast: true }]);
  assert.deepEqual(after.edits, [{ ...CARD, text: '⏹️ *Interrompido* pelo reinício do Pi · Migra a loja' }]);
  after.bridge.stop();
});

test('card: a restart in the turn of an end cuts no order: he hears the end, and a card with jobs left goes back to waiting', async t => {
  const { dir, f } = carded(t);
  await f.order('Publica o site');
  await pass(t, f, 3_000);
  f.shell(TESTS, { label: 'testes' });
  await f.bridge.runEnded(says('Rodando.'));
  f.end(shellEnd(TESTS, { label: 'testes' }));
  f.shell(BUILD, { label: 'build' });
  f.bridge.toolStarted('bash', { command: 'git pull' });
  await pass(t, f, 20_000);
  f.bridge.stop();
  const live: { id: string; kind: 'shell'; model: string; started: number }[] = [{ id: BUILD, kind: 'shell', model: '', started: 0 }];
  const after = session(dir, { items: () => ({ ...IDLE, workers: live }) });
  await after.startAndWaitAMinute();
  assert.deepEqual([after.posts.map(p => p.text), after.edits.map(e => e.text)], [['✅ *testes* terminou em 2 min 3 s (pedido: “Publica o site”)'], ['⏳ *Falta terminar:* build · Publica o site']]);
  after.end(shellEnd(BUILD, { label: 'build' }));
  await after.bridge.runEnded(says(''));
  assert.deepEqual(after.dm().slice(1).map(p => p.text), ['✅ *build* terminou em 2 min 3 s (pedido: “Publica o site”)']);
  assert.match(after.edits.at(-1)!.text, /^✅ \*Respondido\*/);
  after.bridge.stop();
});

test('card: an order the next Pi reads again goes on with the card it already has', async t => {
  const { dir, f } = carded(t);
  await f.order('Migra a loja');
  await pass(t, f, 3_000);
  f.bridge.stop();
  rmSync(join(dir, SLACK_CURSOR));
  const after = session(dir);
  await after.order('Migra a loja');
  await pass(t, after, 20_000);
  await after.bridge.runEnded(says('Migrada.'));
  assert.deepEqual(after.posts, [{ text: 'Migrada.', threadTs: null }]);
  assert.deepEqual(after.edits.at(-1), { ...CARD, text: '✅ *Respondido* em 20 s · Migra a loja' });
});

test('card: an end Slack did not take is written again', async t => {
  let down = false;
  const later: (() => void)[] = [], edits: string[] = [];
  const { f } = carded(t, { schedule: (run: () => void) => { later.push(run); }, request: async (_o: unknown, path: string, body: { text: string }) => {
    if (path.startsWith('/v1/slack/inbox')) return { messages: [{ seq: 1, ts: ORDER_TS, thread: null, text: 'Migra a loja', channel: 'D0TEST' }] };
    if (path === '/v1/slack/update') { if (down) throw new HttpError(502); edits.push(body.text); }
    return { parts: 1, ts: CARD.ts, channel: 'D0TEST' }; } });
  await f.bridge.poll(); f.bridge.runStarted(true); f.bridge.sawUserMessage(f.received[0]!);
  await pass(t, f, 3_000);
  down = true;
  await f.bridge.runEnded(says('Migrada.'));
  assert.deepEqual(edits, []);
  down = false;
  for (const run of later.splice(0)) run();
  await new Promise(setImmediate);
  assert.deepEqual(edits, ['✅ *Respondido* em 3 s · Migra a loja']);
});

test('card: the run after a self reload goes on with the card of its order', async t => {
  const { dir, f } = carded(t);
  await f.order('Carrega a versão nova');
  await pass(t, f, 3_000);
  f.bridge.toolEnded('self_reload', '', { status: 'requested' });
  await f.bridge.runEnded(says('Vou recarregar.'));
  f.bridge.stop();
  const after = session(dir);
  after.advance(20_000);
  after.bridge.runStarted(true); after.bridge.reloadResumed();
  after.bridge.toolStarted('bash', { command: 'echo ok' });
  await after.bridge.runEnded(says('No ar.'));
  assert.deepEqual([after.posts.length, after.edits.at(-1)], [1, { ...CARD, text: '✅ *Respondido* em 20 s · Carrega a versão nova' }]);
});

test('card: a secret in the order never reaches it, and no step names a command, a query or a tool', async t => {
  const { f } = carded(t);
  await f.order(`Entra em https://fixture:${'a'.repeat(135)}@example.invalid/ e confere`);
  await pass(t, f, 3_000);
  assert.match(f.posts[0]!.text, /https:\/\/\[segredo:url_auth\]@example\.invalid/);
  const step = (tool: string, args: unknown = {}) => plainStep(tool, args);
  assert.deepEqual([step('bash', { command: 'npm run -s test:one -- test/x.test.ts' }), step('bash', { command: 'git push origin main' }), step('bash', { command: 'gh pr checks 12 --watch' }), step('bash', { command: 'git status' }), step('bash', { command: 'cd /srv && grep -n senha x.log | head' }), step('bash', { command: 'cat > /srv/x.txt <<E' }), step('bash', { command: 'curl https://a.b/?key=1' })],
    ['rodando os testes', 'publicando o código', 'esperando os testes do GitHub', 'mexendo no git', 'lendo arquivos', 'rodando comandos', 'rodando comandos']);
  assert.deepEqual([step('edit', { path: '/srv/loja/preço.ts' }), step('read', { path: '/x' }), step('browser_harness'), step('web_search', { query: 'segredo' }), step('spawn'), step('zoom'), step('ferramenta_nova')],
    ['editando preço.ts', 'lendo arquivos', 'usando o navegador', 'pesquisando na internet', 'passando trabalho para um agente', 'consultando a memória', 'trabalhando']);
});

const WAKE = '[OptChat heartbeat] You have been idle for 30 min and the operator is away. Confere as filas.', CHECK = '[OptChat claim check] Verifique "12 caixas".';
const seen = (content: string) => ({ role: 'custom', customType: REPORT_TYPE, content, display: true }) as unknown as AgentMessage;
const heldWake = (t: TestContext) => {
  let idle = true;
  const { f } = carded(t, { idle: () => idle });
  f.bridge.runStarted(true); f.bridge.sawUserMessage(WAKE);
  return { f, ask: async (text: string, thread: string | null = null, ts = ORDER_TS) => { idle = true; await f.order(text, thread, ts); idle = false; await pass(t, f, 3_000); },
    hold: async (...said: AgentMessage[]) => { for (const message of said) f.bridge.assistantSaid(message); await f.bridge.answerDuringHold(); await pass(t, f, 0); } };
};

test('an end that woke a turn is still told when another order takes that turn over, and its card says how it ended', async t => {
  const { f } = carded(t);
  await f.order('roda os testes', THREAD_TS);
  await pass(t, f, 3_000);
  f.shell(TESTS, { label: 'testes' });
  await f.bridge.runEnded(says('Rodando.'));
  f.end(shellEnd(TESTS, { label: 'testes', failed: true, output: '3 quebrados' }));
  await f.say('que horas abre a loja?', null, '1793000000.000200');
  f.bridge.sawUserMessage(f.received.at(-1)!);
  await f.bridge.runEnded(says('Às nove.'));
  assert.deepEqual(f.dm().slice(2), [
    { text: '❌ *testes* falhou em 2 min 3 s (pedido: “roda os testes”)', threadTs: THREAD_TS, broadcast: true },
    { text: 'Às nove.', threadTs: null },
  ]);
  assert.equal(f.edits.at(-1)!.text, '❌ *Falhou* depois de 3 s · roda os testes');
});

test('an order answered early in the run leaves it to the next one, which gets its answer in its own thread', async t => {
  const { f } = carded(t);
  await f.order('confere o estoque');
  f.bridge.assistantSaid(says('São 12 caixas.')[0]!);
  f.bridge.sawReportNotice('[gitwatch] acme/loja #7 MERGED');
  await pass(t, f, 0);
  await f.say('troca o logo', THREAD_TS, '1793000000.000200');
  f.bridge.sawUserMessage(f.received.at(-1)!);
  await f.bridge.runEnded(says('Logo trocado.'));
  assert.deepEqual(f.dm(), [{ text: 'São 12 caixas.', threadTs: null }, { text: 'Logo trocado.', threadTs: THREAD_TS, broadcast: true }]);
  assert.equal(f.reacts.filter(name => name === '+white_check_mark').length, 2, 'both messages are marked as answered');
});

test('a checked answer that already went out is not sent again to the order that came after it', async t => {
  const f = session(folder(t));
  await f.order('confere o estoque', THREAD_TS);
  f.bridge.assistantSaid(says('São 12 caixas.')[0]!);
  f.bridge.runStarted(true); f.bridge.sawReportNotice(CHECK);
  await f.say('e o frete?', null, '1793000000.000200');
  f.bridge.assistantSaid(says('São 11 caixas.')[0]!);
  f.bridge.sawUserMessage(f.received.at(-1)!);
  await f.bridge.runEnded([...says('São 12 caixas.'), seen(CHECK), ...says('São 11 caixas.'), ...says('', 'aborted')]);
  assert.deepEqual(f.dm(), [{ text: 'São 11 caixas.', threadTs: THREAD_TS, broadcast: true }, { text: '⚠️ A execução parou sem resposta: foi interrompida no meio.', threadTs: null }]);
});

test('a reply he got before its check is never repeated, and one Slack refused still reaches him once', async t => {
  for (const [refused, second, expected] of [
    [false, '', 'São 12 caixas.'], [false, '[nada]', 'São 12 caixas.'], [false, 'O frete também mudou.', 'São 12 caixas.|O frete também mudou.'],
    [true, 'São 11 caixas.', 'São 11 caixas.'], [true, '', 'São 12 caixas.\n\n⚠️ Parei no meio, sem terminar de conferir esta resposta.'],
  ] as const) {
    const f = session(folder(t)); let down: boolean = refused; f.refuse(() => down);
    await f.order('confere o estoque');
    f.bridge.assistantSaid(says('São 12 caixas.')[0]!);
    assert.equal(await f.bridge.deliverReady('machine'), !refused);
    down = false; f.bridge.sawReportNotice(CHECK);
    if (second) f.bridge.assistantSaid(says(second)[0]!);
    await f.bridge.runEnded([...says('São 12 caixas.'), seen(CHECK), ...says(second)]);
    assert.equal(f.dm().map(p => p.text).join('|'), expected);
  }
  const f = session(folder(t));
  await f.order('confere o estoque');
  f.bridge.assistantSaid(says('São 12 caixas.')[0]!); await f.bridge.deliverReady('machine'); f.bridge.sawReportNotice(CHECK);
  await f.say('e o frete?', null, '1793000000.000200'); f.bridge.sawUserMessage(f.received.at(-1)!);
  await f.bridge.runEnded([...says('São 12 caixas.'), seen(CHECK), ...says('', 'aborted')]);
  assert.match(f.dm().map(p => p.text).join('|'), /^São 12 caixas\.\|⚠️ A execução parou sem resposta: foi interrompida no meio\.$/, 'he wrote while it was checked, and that run was stopped');
});

test('a report that reaches the chat twice is told once', async t => {
  const f = session(folder(t));
  await f.order('roda os testes', THREAD_TS);
  f.shell(TESTS, { label: 'testes' });
  await f.bridge.runEnded(says('Rodando.'));
  for (const text of ['Testes verdes.', '']) { f.end(shellEnd(TESTS, { label: 'testes' })); await f.bridge.runEnded(says(text)); }
  assert.deepEqual(f.dm().map(p => p.text), ['Rodando.', 'Testes verdes.']);
});

test('while the run that went on after a restart is posting its answer, nothing says "parei no meio"', async t => {
  for (const reloaded of [true, false]) {
    const { dir, f } = carded(t), sending = Promise.withResolvers<void>(), sent: string[] = [];
    await f.order('Migra a loja');
    await pass(t, f, 3_000);
    if (reloaded) { f.bridge.toolEnded('self_reload', '', { status: 'requested' }); await f.bridge.runEnded(says('Vou recarregar.')); }
    f.bridge.stop();
    const after = session(dir, { everyAnswer: () => true, items: () => IDLE, request: async (_o: unknown, path: string, body: { text: string }) => {
      if (path === '/v1/slack/send') { sent.push(body.text); await sending.promise; }
      return { messages: [], parts: 1, ts: '1793000009.000100', channel: 'D0TEST' }; } });
    after.advance(MIN); after.bridge.start(); await new Promise(setImmediate);
    after.bridge.runStarted(true);
    if (reloaded) after.bridge.reloadResumed(); else after.bridge.sawUserMessage('Continua de onde parou.');
    after.advance(2 * MIN);
    const ending = after.bridge.runEnded(says('Loja migrada.')), read = after.bridge.poll();
    await new Promise(setImmediate);
    sending.resolve();
    await ending; await read; await after.bridge.poll();
    assert.deepEqual(sent, ['Loja migrada.']);
    after.bridge.stop(); t.mock.timers.reset();
  }
});

test('held wake: an order he already has the answer to is not answered again, its card closes and the next one is its own', async t => {
  const early = heldWake(t);
  await early.ask('confere o estoque', THREAD_TS);
  early.f.bridge.assistantSaid(says('São 12 caixas.')[0]!);
  early.f.bridge.sawReportNotice('[gitwatch] acme/loja #7 MERGED');
  await early.hold(...says(''));
  assert.deepEqual(early.f.dm().slice(1).map(p => p.text), ['São 12 caixas.']);
  t.mock.timers.reset();

  const { f, ask, hold } = heldWake(t);
  await ask('confere o estoque');
  await f.bridge.report('São 12 caixas.');
  await hold(...says(''));
  assert.equal(f.edits.at(-1)!.text, '✅ *Respondido* em 3 s · confere o estoque');
  await ask('troca o logo', THREAD_TS, '1793000000.000200');
  await hold(...says('Logo trocado.'));
  assert.deepEqual(f.dm().at(-1), { text: 'Logo trocado.', threadTs: THREAD_TS, broadcast: true });
  assert.equal(f.edits.at(-1)!.text, '✅ *Respondido* em 3 s · troca o logo');
});

test('held wake: an order that died never reads as answered; he is told once, unless something resumed it', async t => {
  const failover = 'Provider failover activated: switched to b after a hit a quota or rate limit.', other = report('4c91a242', 'PR revisado.');
  for (const [resumed, reportFirst] of [[false, true], [true, false], [true, true]]) {
    const { f, ask, hold } = heldWake(t);
    await ask('migra a loja', THREAD_TS);
    await f.bridge.report('Vou publicar.');
    await hold(...says('', 'error'));
    if (reportFirst) { f.agentEnd('4c91a242', 'PR revisado.'); f.bridge.assistantSaid(says('Revisão feita.')[0]!); }
    if (resumed) { f.bridge.sawUserMessage(failover); f.bridge.assistantSaid(says('Loja migrada.')[0]!); f.agentEnd('5d02b353', 'Outro PR revisado.'); }
    await f.bridge.runEnded([...says('', 'error'), seen(other), ...says(resumed ? 'Loja migrada.' : 'Revisão feita.')], undefined, false, true, true);
    const own = f.dm().slice(2).filter(p => p.threadTs === THREAD_TS).map(p => p.text);
    if (resumed) assert.deepEqual(own, ['Loja migrada.']); else assert.match(own.join('|'), /^Recebi, mas a execução terminou sem resposta em texto[^|]*$/);
    assert.match(f.edits.at(-1)!.text, resumed ? /^✅ \*Respondido\*/ : /^❌ \*Falhou\*/);
    t.mock.timers.reset();
  }
  const { f, ask, hold } = heldWake(t);
  await ask('migra a loja', THREAD_TS);
  await hold(...says('', 'error'));
  await ask('troca o logo', null, '1793000000.000200');
  await hold(...says('Logo trocado.'));
  assert.deepEqual(f.dm().filter(p => !p.text.startsWith('🔧')).map(p => [p.text.slice(0, 13), p.threadTs]), [['Recebi, mas a', THREAD_TS], ['Logo trocado.', null]], 'also when the next order comes first');
});

test('card: the same words sent twice are two orders, and the first one is not shown as interrupted', async t => {
  const { f } = carded(t);
  f.end('[gitwatch] acme/loja #7 MERGED');
  await f.say('Migra a loja', null, ORDER_TS);
  await pass(t, f, 3_000);
  await f.say('Migra a loja', null, '1793000000.000200');
  for (const text of f.received) f.bridge.sawUserMessage(text);
  await f.bridge.runEnded(says('Migrada.'));
  assert.deepEqual(f.edits.map(e => e.text.split('\n')[0]), ['👀 *Recebi*, já pego nisso', '🔧 *Trabalhando nisso*', '✅ *Respondido* em 3 s · Migra a loja']);
  assert.ok(f.reacts.includes('+white_check_mark'));
});

test('a shell that ended before the restart, with its report still waiting for the model, is told as it ended, once', async t => {
  const dir = folder(t), before = session(dir), end = shellEnd(TESTS, { label: 'testes' });
  await before.order('roda os testes e o build', THREAD_TS);
  before.shell(TESTS, { label: 'testes' }); before.shell(BUILD, { label: 'build' });
  await before.bridge.runEnded(says('Rodando.'));
  before.bridge.stop();
  const f = session(dir, { items: () => IDLE, pending: () => [{ text: `[shell ${BUILD}] alert: /erro/ · 1 new match on line 3 · 1 so far\n> 3 | erro` }, { text: end }] });
  await f.startAndWaitAMinute();
  assert.deepEqual(f.dm().map(p => p.text), ['✅ *testes* terminou em 2 min 3 s\n⏹️ *build* parou no meio: o Pi reiniciou. Manda de novo se ainda precisar (pedido: “roda os testes e o build”)']);
  f.advance(60 * MIN); f.end(end);
  await f.bridge.runEnded(says(''));
  assert.equal(f.dm().length, 1);
  f.bridge.stop();
});

test('card: one whose "parei no meio" Slack keeps refusing is forgotten after two days, like the jobs', async t => {
  const { dir, f } = carded(t);
  await f.order('Migra a loja', THREAD_TS);
  await pass(t, f, 3_000);
  f.bridge.stop();
  const after = session(dir, { items: () => IDLE });
  after.refuse(() => true);
  await after.startAndWaitAMinute();
  assert.equal(Object.keys(readOrders(dir).cards).length, 1);
  after.advance(48 * 60 * MIN);
  await after.order('Que horas são?', null, '1793000000.000200');
  after.shell(TESTS);
  assert.deepEqual(readOrders(dir).cards, {});
  after.bridge.stop();
});

test('news that lands between a held reply and its check does not send the unchecked reply out', async t => {
  const f = session(folder(t));
  await f.order('quantas caixas tem no estoque?');
  f.shell(BUILD);
  f.bridge.assistantSaid(says('São 12 caixas.')[0]!);
  f.bridge.holdReply();
  f.bridge.sawReportNotice(shellEnd(BUILD));
  f.bridge.sawReportNotice(CHECK);
  assert.deepEqual(f.dm().map(p => p.text), []);
  f.bridge.assistantSaid(says('São 11 caixas.')[0]!);
  await f.bridge.runEnded([...says('São 12 caixas.'), seen(shellEnd(BUILD)), seen(CHECK), ...says('São 11 caixas.')]);
  assert.deepEqual(f.dm().map(p => p.text), ['São 11 caixas.']);
});
