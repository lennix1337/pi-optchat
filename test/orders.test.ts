import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { HttpError } from '../src/assistant-client.ts';
import { RELOAD_RESUME } from '../src/self-reload.ts';
import { registerSlackBridge, SlackBridge } from '../src/slack-bridge.ts';
import { REPORT_TYPE } from '../src/transcript.ts';
import { hookedPi, tempDir } from './support.ts';

const ORDER_TS = '1793000000.000100', THREAD_TS = '1793000000.000050';
const TESTS = 'fe3ca5df-5507-42ca-a2e1-0dcb7ac99251', BUILD = '0b7d2c11-5507-42ca-a2e1-0dcb7ac99251';
const MIN = 60_000;
type Post = { text: string; threadTs: string | null; channel?: string; broadcast?: true };
type Inbox = { seq: number; ts: string; thread: string | null; text: string; channel: string; channelName?: string };

const says = (text: string, stopReason = 'stop') => [{ role: 'assistant', content: text ? [{ type: 'text', text }] : [], stopReason }] as unknown as AgentMessage[];
const shellEnd = (id: string, { label, failed, output = 'ok' }: { label?: string; failed?: boolean; output?: string } = {}) =>
  `[shell ${id}] ${failed ? 'failed · exit 1' : 'completed · exit 0'} · ran 2m 3s${label ? `\nFor: ${label}` : ''}\nCommand: cd /srv/app && npm run tudo\nLast output:\n${output}\nFull output: /tmp/x.log\nIt has finished. Do not poll it; use shell_status only to read more of its output.`;

/** One Pi process on a profile: the bridge, what it posted and a clock. A second one on the same `dir` is that Pi after a restart. */
function session(dir: string, extra: Record<string, unknown> = {}, channels = ['wakes']) {
  let now = 1_793_000_000_000, seq = 0;
  const inbox: Inbox[] = [], received: string[] = [], posts: Post[] = [], edits: { channel: string; ts: string; text: string }[] = [], reacts: string[] = [];
  const bridge = new SlackBridge({ sendUserMessage: (text: string) => { received.push(text); } } as never, () => ({ dir, name: 'p' }), {
    now: () => now, mirrorJobs: () => true, schedule: () => {},
    request: async (_owner, path, body) => {
      if (path.startsWith('/v1/slack/inbox')) return { messages: inbox.filter(m => m.seq > Number(new URLSearchParams(path.split('?')[1]).get('after'))) };
      if (path === '/v1/slack/update') { edits.push(body as never); return { ok: true }; }
      if (path === '/v1/slack/react') reacts.push(`${(body as { remove: boolean }).remove ? '-' : '+'}${(body as { name: string }).name}`);
      if (path !== '/v1/slack/send') return {};
      const post = body as Post;
      if (post.channel && !channels.includes(post.channel)) throw new HttpError(400);
      posts.push(post);
      return { parts: 1, ts: `1793000001.00${1000 + posts.length}`, channel: post.channel ? 'C0TEST' : 'D0TEST' };
    }, ...extra,
  });
  return { bridge, posts, edits, reacts, received, advance: (ms: number) => { now += ms; },
    dm: () => posts.filter(p => !p.channel),
    /** He writes `text` and the run that answers it begins. */
    order: async (text: string, thread: string | null = null, ts = ORDER_TS) => {
      inbox.push({ seq: ++seq, ts, thread, text, channel: 'D0TEST' });
      await bridge.poll();
      bridge.runStarted(true); bridge.sawUserMessage(received.at(-1)!);
    },
    shell: (id: string, args: Record<string, unknown> = {}) => { bridge.toolStarted('shell_start', { command: 'npm run tudo', ...args }, id); bridge.toolEnded('shell_start', '', { id }, id); },
    end: (text: string) => { bridge.runStarted(true); bridge.sawReportNotice(text); } };
}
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
  assert.deepEqual(after.posts, [
    { text: '✅ *testes da API* terminou em 2 min 3 s', threadTs: THREAD_TS },
    { text: 'Testes verdes.', threadTs: THREAD_TS, broadcast: true },
  ]);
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
  assert.deepEqual(last, { text: '❌ *build do site* falhou em 2 min 3 s: falta o arquivo &lt;config&gt; (pedido: “roda os testes e o build”)', threadTs: THREAD_TS, broadcast: true });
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

test('shell ends leave the DM: a titled or failed one goes to its order’s thread, the rest to #wakes', async t => {
  const f = session(folder(t));
  await f.order('publica o site');
  f.shell(TESTS); f.shell(BUILD, { label: 'build do site' });
  await f.bridge.runEnded(says('Publicando.'));
  f.end(shellEnd(TESTS)); f.end(shellEnd(BUILD, { label: 'build do site' })); f.end(shellEnd('77777777-5507-42ca-a2e1-0dcb7ac99251'));
  await f.bridge.runEnded(says('No ar.'));
  assert.deepEqual(f.dm(), [
    { text: 'Publicando.', threadTs: null },
    { text: '✅ *build do site* terminou em 2 min 3 s', threadTs: ORDER_TS },
    { text: 'No ar.', threadTs: null },
  ]);
  assert.equal(f.posts.filter(p => p.channel === 'wakes').length, 2);

  const without = session(folder(t), {}, []);
  without.end(shellEnd(TESTS));
  await new Promise(setImmediate);
  assert.deepEqual(without.posts, [], 'no #wakes: a shell nobody ordered stays out of the DM');
});

test('what an agent says stays visible: in the thread of its order under one summary line, else in #wakes, else in the DM', async t => {
  const report = (id: string, body: string) => `[${id}] ${body}\n\nFull chat: zoom("${id}")`;
  const f = session(folder(t));
  await f.order('revisa o texto', THREAD_TS);
  f.bridge.toolEnded('spawn', 'Started: 3b809131. Reports will arrive automatically.');
  await f.bridge.runEnded(says('Passei para um agente.'));
  f.end('[3b809131] Message from subagent (still running): faltam duas páginas');
  f.bridge.reportedJobs(report('3b809131', 'Texto revisado.\n\n- 3 trechos trocados'), ['3b809131']);
  f.end(report('3b809131', 'Texto revisado.\n\n- 3 trechos trocados'));
  f.end(report('4c91a242', 'Nada a ver com o pedido.'));
  await new Promise(setImmediate);
  assert.deepEqual(f.posts.slice(1), [
    { text: '🤖 *Recado do agente:* faltam duas páginas', threadTs: THREAD_TS },
    { text: '🤖 *O agente terminou:* Texto revisado.\n\n- 3 trechos trocados', threadTs: THREAD_TS },
    { text: '🤖 *O agente terminou:* Nada a ver com o pedido.', threadTs: null, channel: 'wakes' },
  ]);
  const without = session(folder(t), {}, []);
  without.end(report('4c91a242', 'Relatório.'));
  await new Promise(setImmediate);
  assert.deepEqual(without.posts, [{ text: '🤖 *O agente terminou:* Relatório.', threadTs: null }]);
});

test('ends that arrive in one message are read one by one', async t => {
  const f = session(folder(t));
  await f.order('roda os testes e o build', THREAD_TS);
  f.shell(TESTS, { label: 'testes' }); f.shell(BUILD, { label: 'build' });
  await f.bridge.runEnded(says('Rodando.'));
  const bundle = `${shellEnd(TESTS, { label: 'testes' })}\n\n${shellEnd(BUILD, { label: 'build', failed: true, output: 'sem espaço' })}`;
  f.bridge.reportedJobs(bundle, [TESTS, BUILD]);
  f.end(bundle);
  await f.bridge.runEnded(says('Testes verdes, build falhou.'));
  assert.deepEqual(f.posts.slice(1), [
    { text: '✅ *testes* terminou em 2 min 3 s', threadTs: THREAD_TS },
    { text: '❌ *build* falhou em 2 min 3 s: sem espaço', threadTs: THREAD_TS },
    { text: 'Testes verdes, build falhou.', threadTs: THREAD_TS, broadcast: true },
  ]);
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
