import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { HttpError } from '../src/assistant-client.ts';
import { RELOAD_RESUME } from '../src/self-reload.ts';
import { plainStep } from '../src/orders.ts';
import { registerSlackBridge, SlackBridge } from '../src/slack-bridge.ts';
import { REPORT_TYPE } from '../src/transcript.ts';
import { SLACK_CURSOR } from '../src/slack-cursor.ts';
import { hookedPi, tempDir } from './support.ts';

const ORDER_TS = '1793000000.000100', THREAD_TS = '1793000000.000050';
const TESTS = 'fe3ca5df-5507-42ca-a2e1-0dcb7ac99251', BUILD = '0b7d2c11-5507-42ca-a2e1-0dcb7ac99251';
const MIN = 60_000;
type Post = { text: string; threadTs: string | null; channel?: string; broadcast?: true };
type Inbox = { seq: number; ts: string; thread: string | null; text: string; channel: string; channelName?: string };

const says = (text: string, stopReason = 'stop') => [{ role: 'assistant', content: text ? [{ type: 'text', text }] : [], stopReason }] as unknown as AgentMessage[];
const shellEnd = (id: string, { label, failed, output = 'ok' }: { label?: string; failed?: boolean; output?: string } = {}) =>
  `[shell ${id}] ${failed ? 'failed · exit 1' : 'completed · exit 0'} · ran 2m 3s${label ? `\nFor: ${label}` : ''}\nCommand: cd /srv/app && npm run tudo\nLast output:\n${output}\nFull output: /tmp/x.log\nIt has finished. Do not poll it; use shell_status only to read more of its output.`;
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
  const say = async (text: string, thread: string | null = null, ts = `1793000000.0${2000 + seq}`, files?: unknown[]) => { inbox.push({ seq: ++seq, ts, thread, text, channel: 'D0TEST', ...(files ? { files } : {}) } as Inbox); await bridge.poll(); };
  return { bridge, posts, edits, reacts, received, say, advance: (ms: number) => { now += ms; },
    dm: () => posts.filter(p => !p.channel),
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
  f.bridge.toolEnded('spawn', 'Started: 3b809131. Reports will arrive automatically.');
  await pass(t, f, 20_000);
  assert.equal(f.edits.at(-1)!.text, '🔧 *Trabalhando nisso*\n> Publica o site\nAgora: rodando comandos\n⏳ Em segundo plano: build do site, 1 comando, 1 agente');
  await f.bridge.runEnded(says('Rodando, aviso quando terminar.'));
  assert.equal(f.edits.at(-1)!.text, '⏳ *Falta terminar:* build do site, 1 comando, 1 agente · Publica o site');
  f.end(shellEnd(TESTS)); f.bridge.toolStarted('read', { path: '/srv/x.ts' });
  await pass(t, f, 40_000);
  assert.equal(f.edits.at(-1)!.text, '🔧 *Trabalhando nisso* há 1 min\n> Publica o site\nAgora: lendo arquivos\n⏳ Em segundo plano: build do site, 1 agente');
  f.bridge.reportedJobs('[3b809131] Revisado.', ['3b809131']);
  f.end('[3b809131] Revisado.'); f.end(shellEnd(BUILD, { label: 'build do site' }));
  await f.bridge.runEnded(says('No ar.'));
  assert.equal(f.edits.at(-1)!.text, '✅ *Respondido* em 1 min · Publica o site');
  assert.ok(f.edits.every(e => e.ts === CARD.ts) && f.posts.filter(p => p.text.startsWith('🔧')).length === 1);
});

test('card: the restart of Pi closes the one it left open, and he hears it when nothing went on with the order', async t => {
  const { dir, f } = carded(t), idle = { items: () => ({ prs: [], commitments: [], jobs: [], workers: [] }) };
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
