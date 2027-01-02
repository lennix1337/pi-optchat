import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { HomeBody } from '../assistant/src/channels/home-view.ts';
import { SLACK_CHANNEL_ID, SLACK_FILE_ID, SLACK_TS, type SlackLifecycleEvent } from '../assistant/src/channels/slack-ids.ts';
import { kindOf } from '../src/message-kind.ts';
import { HttpError } from '../src/assistant-client.ts';
import { defaults, loadConfig, saveConfig } from '../src/profiles.ts';
import { SELF_RESTART_DIR, SLACK_PREFIX, SlackBridge, selfRestartPending, finalText, memoryShapedFinal, registerSlackBridge, sameAnswer, wakeChannel } from '../src/slack-bridge.ts';
import { QuotaOutage } from '../src/quota-hold.ts';
import { budgetNote, words } from '../src/slack-policy.ts';
import { readSlackCursor } from '../src/slack-cursor.ts';
import { readUnansweredMessages, SLACK_METRICS } from '../src/slack-metrics.ts';
import { readOrders } from '../src/orders.ts';
import { readDay } from '../src/home-day.ts';
import { clipWords } from '../src/home-items.ts';
import { REPORT_TYPE, SLACK_EVENT_TYPE } from '../src/transcript.ts';
import type { RunInfo } from '../src/runs.ts';
import { AREAS, hookedPi, writeAreas } from './support.ts';
import { DEFAULT_HEARTBEAT, wakeText } from '../src/heartbeat.ts';
import { wakeEffects } from '../src/wake-log.ts';
import { CLAIM_CHECK_PREFIX, claimRetryText, unbackedNote } from '../src/claim-check.ts';
import { ACCEPT_CALL, acceptResult, FAILED, SHIPPED, UNCERTAIN } from './accept-answer.ts';



const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(inbox: { seq: number; ts: string; thread: string | null; text: string; channelName?: string | null; channel?: string; sender?: string; slash?: boolean; responseUrl?: string; approvalAction?: 'aprovar' | 'negar' | 'aprovar sessão'; lifecycleEvent?: SlackLifecycleEvent }[] = [], extra: Record<string, unknown> = {}, channels: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-'));
  writeAreas(dir);
  const owner = { dir, name: 'p', bot: false };
  const sent: { text: string; options: unknown }[] = [];
  const customMessages: { message: { customType: string; content: string; display: boolean }; options: { triggerTurn?: boolean; deliverAs?: string } }[] = [];
  const requests: { path: string; body?: unknown }[] = [], homes: HomeBody[] = [];
  let now = 1_000_000;
  let fail: Error | undefined;
  const timers: { run: () => void; ms: number }[] = [];
  const bridge = new SlackBridge({
    sendUserMessage: ((text: string, options: unknown) => { sent.push({ text, options }); }) as never,
    sendMessage: ((message: { customType: string; content: string; display: boolean }, options: { triggerTurn?: boolean; deliverAs?: string }) => { customMessages.push({ message, options }); }) as never,
  }, () => owner, {
    now: () => now,
    request: async (_owner, path, body) => {
      if (path === '/v1/slack/home') { homes.push(body as HomeBody); return { ok: true }; }
      if (path === '/v1/slack/send' && (body as { channel?: string }).channel === 'wakes' && !channels.includes('wakes')) throw new HttpError(400);
      if (path === '/v1/slack/send' && (body as { channel?: string }).channel === 'ghost') throw new HttpError(400);
      requests.push({ path, body });
      if (fail) throw fail;
      if (path.startsWith('/v1/slack/inbox')) {
        const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
        return { messages: inbox.filter(m => m.seq > after) };
      }
      return { parts: 1, ts: '1.1', channel: 'D1' };
    },
    schedule: (run, ms) => { timers.push({ run, ms }); },
    ...extra,
  });
  return { dir, owner, bridge, timers, sent, customMessages, requests, homes, inbox, advance: (ms: number) => { now += ms; }, fail: (error?: Error) => { fail = error; }, close: () => rmSync(dir, { recursive: true, force: true }) };
}

const replies = (...texts: string[]) => texts.map(text => ({ role: 'assistant', content: [{ type: 'text', text }] }) as unknown as AgentMessage);

test('a bot replays a handoff after process loss until its turn completes', async t => {
  const inbox = [
    { seq: 1, ts: '', thread: null, channel: 'optchat-handoff', text: 'Atlas: verifique a fila.' },
    { seq: 2, ts: '', thread: null, channel: 'optchat-handoff', text: 'Atlas: confira os testes.' },
  ];
  const first = fixture(inbox); t.after(() => first.close());
  first.owner.bot = true;
  assert.equal(await first.bridge.poll(), 1);
  assert.equal(readSlackCursor(first.dir), 0, 'delivery alone must not acknowledge the handoff');

  const next = fixture(inbox); t.after(() => next.close());
  Object.assign(next.owner, first.owner);
  assert.equal(await next.bridge.poll(), 1);
  assert.deepEqual(next.sent, first.sent);
  assert.equal(await next.bridge.poll(), 0, 'a later inbox row must not overtake the unconfirmed handoff');
  assert.equal(next.sent.length, 1);
  const input: AgentMessage = { role: 'user', content: next.sent[0]!.text, timestamp: Date.now() };
  const reply = { ...replies('Conferido.')[0]!, stopReason: 'stop' } as AgentMessage;
  await next.bridge.runEnded([reply]);
  assert.equal(readSlackCursor(first.dir), 0, 'an unrelated turn cannot acknowledge the handoff');
  await next.bridge.runEnded([input, reply], undefined, false, false);
  assert.equal(readSlackCursor(first.dir), 0, 'an interrupted turn cannot acknowledge the handoff');
  assert.equal(await next.bridge.poll(), 1, 'an interrupted handoff can be retried in the same process');
  assert.deepEqual(next.sent[1], first.sent[0]);
  await next.bridge.runEnded([input, reply]);
  assert.equal(readSlackCursor(first.dir), 1);
  assert.equal(await next.bridge.poll(), 1);
  assert.match(next.sent[2]!.text, /confira os testes/);
});

test('a bot tells the service, on each inbox read, whether its session is in a turn', async t => {
  const f = fixture(); t.after(() => f.close());
  f.owner.bot = true;
  await f.bridge.poll();
  f.bridge.runStarted();
  await f.bridge.poll();
  const reads = f.requests.filter(r => r.path.startsWith('/v1/slack/inbox')).map(r => new URLSearchParams(r.path.split('?')[1]).get('busy'));
  assert.deepEqual(reads, [null, '1']);
});

test('a coordinator confirms an inherited handoff without posting its result, even with every answer on', async t => {
  const f = fixture([{ seq: 1, ts: '', thread: null, channel: 'optchat-handoff', text: 'Atlas: verifique a fila.' }], { everyAnswer: () => true });
  t.after(() => f.close());
  assert.equal(await f.bridge.poll(), 1);
  const input: AgentMessage = { role: 'user', content: f.sent[0]!.text, timestamp: Date.now() };
  const reply = { ...replies('Fila verificada.')[0]!, stopReason: 'stop' } as AgentMessage;
  await f.bridge.runEnded([input, reply]);
  assert.equal(readSlackCursor(f.dir), 1);
  assert.deepEqual(f.requests.filter(r => r.path === '/v1/slack/send'), []);
});

test('a machine-notice run that crashed reports to the coordinator, never to the DM of a bot, and a handoff turn that crashed stays silent too', async t => {
  const crash = [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'quota' } as unknown as AgentMessage];
  const sends = (f: ReturnType<typeof fixture>) => f.requests.filter(r => r.path === '/v1/slack/send').length;
  const coordinator = fixture([], { everyAnswer: () => true }); t.after(() => coordinator.close());
  coordinator.bridge.sawUserMessage('[gitwatch] lennix1337/pi-optchat #57 MERGED');
  await coordinator.bridge.runEnded(crash);
  assert.equal(sends(coordinator), 1, 'the coordinator still hears about a crashed machine-notice run');
  const bot = fixture([], { everyAnswer: () => true }); t.after(() => bot.close());
  bot.owner.bot = true;
  bot.bridge.sawUserMessage('[gitwatch] lennix1337/pi-optchat #57 MERGED');
  await bot.bridge.runEnded(crash);
  assert.equal(sends(bot), 0, 'a bot posts no per-answer text, machine notice or not');
  const handoff = fixture([{ seq: 1, ts: '', thread: null, channel: 'optchat-handoff', text: 'Atlas: verifique a fila.' }], { everyAnswer: () => true }); t.after(() => handoff.close());
  assert.equal(await handoff.bridge.poll(), 1);
  handoff.bridge.sawUserMessage('[gitwatch] lennix1337/pi-optchat #57 MERGED');
  await handoff.bridge.runEnded([{ role: 'user', content: handoff.sent[0]!.text, timestamp: Date.now() } as AgentMessage, ...crash]);
  assert.equal(sends(handoff), 0, 'a handoff turn that crashed posts nothing; the handoff stays unconfirmed and is redelivered');
  assert.equal(readSlackCursor(handoff.dir), 0);
});

const TASK_TS = '1793000000.000100';
const TOPIC_TS = '1793000000.000200';

const CARD_TEXT = '🔧 *Trabalhando nisso*\n> Confira a fila e os testes.\nAgora: lendo o pedido';
function taskThreadFixture(taskThreadAfterMs?: number, cardPost?: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'slack-task-thread-'));
  const { pi, fire } = hookedPi();
  const received: string[] = [];
  const posted: unknown[] = [], edits: string[] = [];
  const inbox = [{ seq: 1, ts: TASK_TS, thread: null as string | null, channel: 'D0TEST', text: 'Confira a fila\ne os testes.\n\nDetalhes para depois.' }];
  let send!: (text: string, topic?: string) => Promise<unknown>;
  Object.assign(pi as object, {
    sendUserMessage: (text: string) => received.push(text),
    registerTool: (tool: { name?: string; execute(id: string, params: { text: string; topic?: string }): Promise<unknown> }) => {
      if (tool.name === 'slack_send') send = (text, topic) => tool.execute('fixture', { text, ...(topic ? { topic } : {}) });
    },
  });
  const owner = { dir, name: 'fixture' };
  const bridge = registerSlackBridge(pi, () => owner, undefined, {
    taskThreadAfterMs: () => taskThreadAfterMs,
    request: async (_owner, path, body) => {
      if (path.startsWith('/v1/slack/inbox')) return { messages: inbox };
      if (path === '/v1/slack/send') {
        posted.push(body);
        if ((body as { text: string }).text === CARD_TEXT) await cardPost?.();
      }
      if (path === '/v1/slack/update') edits.push((body as { text: string }).text);
      if (path === '/v1/slack/delete') edits.push('card removed');
      return { parts: 1, ts: TOPIC_TS, channel: 'D0TEST' };
    },
  });
  const say = (text: string) => {
    const message: AgentMessage = { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() };
    fire('message_end', { message });
  };
  return { bridge, owner, inbox, posted, edits, send: (text: string, topic?: string) => send(text, topic), say,
    start: () => fire('agent_start'),
    receive: async () => { await bridge.poll(); return received.at(-1)!; },
    finish: (text: string) => fire('agent_end', { messages: replies(text) }),
    close: () => { bridge.stop(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('order card: the profile sets how long an answer may take before the card, and being queued counts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = taskThreadFixture(5_000);
  try {
    const dm = await f.receive();
    t.mock.timers.tick(2_000);
    f.start(); f.say(dm);
    t.mock.timers.tick(2_999);
    assert.deepEqual(f.posted, []);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(f.posted, [{ text: CARD_TEXT, threadTs: null }]);
    await f.finish('Testes concluídos.');
    f.start(); f.say('[shell deadbeef] exit 0');
    await f.finish('Fila validada.');
    assert.deepEqual(f.posted.slice(1), [{ text: 'Testes concluídos.', threadTs: null }], 'a shell he did not ask for posts nothing');
  } finally { f.close(); }
});

test('order card: slack_send goes under his message and shows in the conversation; explicit topics open and reuse their own threads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = taskThreadFixture(5_000);
  try {
    const dm = await f.receive();
    f.start(); f.say(dm);
    t.mock.timers.tick(5_000);
    await f.send('Fila lida.');
    await f.send('Relatório separado.', 'outro-assunto');
    await f.send('Mais detalhes.', 'outro-assunto');
    await f.finish('Feito.');
    assert.deepEqual(f.posted, [
      { text: CARD_TEXT, threadTs: null },
      { text: 'Fila lida.', threadTs: TASK_TS, broadcast: true },
      { text: 'Relatório separado.', threadTs: null, broadcast: true },
      { text: 'Mais detalhes.', threadTs: TOPIC_TS, broadcast: true },
      { text: 'Feito.', threadTs: TASK_TS, broadcast: true },
    ]);
  } finally { f.close(); }
});

test('order card: what arrives meanwhile does not move the answer of the order that opened the run', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = taskThreadFixture(5_000);
  try {
    const dm = await f.receive();
    f.start(); f.say(dm);
    f.inbox.push({ seq: 2, ts: '1793000000.000300', channel: 'D0TEST', text: 'Responda aqui.', thread: TOPIC_TS });
    f.say(await f.receive());
    t.mock.timers.tick(5_000);
    await f.send('Recebido.');
    await f.finish('Feito.');
    assert.deepEqual(f.posted, [
      { text: `${CARD_TEXT}\n📩 Recebi também: Responda aqui.`, threadTs: null },
      { text: 'Recebido.', threadTs: TASK_TS, broadcast: true },
      { text: 'Feito.', threadTs: TASK_TS, broadcast: true },
    ]);
    f.inbox.push({ seq: 3, ts: '1793000000.000400', channel: 'D0TEST', text: 'Nova tarefa.', thread: TOPIC_TS });
    const next = await f.receive();
    f.start(); f.say(next);
    await f.finish('Nova resposta.');
    assert.deepEqual(f.posted.at(-1), { text: 'Nova resposta.', threadTs: TOPIC_TS, broadcast: true });
  } finally { f.close(); }
});

test('order card: the answer waits for the card on its way, and goes out also when Slack refuses the card', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const refusedCard of [false, true]) {
    const confirmation = Promise.withResolvers<void>();
    const f = taskThreadFixture(5_000, () => confirmation.promise);
    try {
      const dm = await f.receive();
      f.start(); f.say(dm);
      t.mock.timers.tick(5_000);
      const final = f.finish('Feito.');
      await settle();
      assert.equal(f.posted.length, 1, 'never above the card');
      if (refusedCard) confirmation.reject(new Error('fake Slack post failed')); else confirmation.resolve();
      await final;
      assert.deepEqual(f.posted, [{ text: CARD_TEXT, threadTs: null }, { text: 'Feito.', threadTs: null }]);
      assert.deepEqual(f.edits, refusedCard ? [] : ['card removed']);
    } finally { f.close(); }
  }
});

for (const sameProfile of [true, false]) {
  test(`order card: Pi closes while the card is on its way ${sameProfile ? 'and the card still ends' : 'and nothing goes to a different profile'}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const confirmation = Promise.withResolvers<void>(), warnings: string[] = [];
    const f = taskThreadFixture(5_000, () => confirmation.promise);
    (f.bridge as unknown as { options: { warn(text: string): void } }).options.warn = text => warnings.push(text);
    try {
      const dm = await f.receive();
      f.start(); f.say(dm);
      t.mock.timers.tick(5_000);
      const final = sameProfile ? undefined : f.finish('Feito.');
      f.bridge.stop();
      if (!sameProfile) f.owner.dir = join(f.owner.dir, 'other');
      confirmation.resolve();
      await final; await settle();
      assert.equal(f.posted.length, 1);
      assert.deepEqual(f.edits, ['⏹️ *Interrompido* pelo reinício do Pi · Confira a fila e os testes.']);
      assert.deepEqual(warnings, sameProfile ? [] : ['Slack final answer not sent: Slack profile changed before delivery.']);
      t.mock.timers.tick(60_000);
      assert.equal(f.posted.length, 1);
    } finally { f.close(); }
  });
}

test('order card: profile config preserves the custom threshold and rejects invalid timers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-task-thread-config-'));
  try {
    saveConfig(dir, defaults);
    assert.equal(loadConfig(dir).slack, undefined);
    for (const taskThreadAfterMs of [0, 5_000]) {
      saveConfig(dir, { ...defaults, slack: { taskThreadAfterMs } });
      assert.equal(loadConfig(dir).slack?.taskThreadAfterMs, taskThreadAfterMs);
    }
    for (const taskThreadAfterMs of [-1, 2.5, 2_147_483_648]) {
      saveConfig(dir, { ...defaults, slack: { taskThreadAfterMs } });
      assert.throws(() => loadConfig(dir), /slack\.taskThreadAfterMs/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('operator DMs become [Slack] user messages in order, once, across restarts', async () => {
  const f = fixture([{ seq: 1, ts: '1.0', thread: null, text: 'como ta o deploy?' }, { seq: 2, ts: '2.0', thread: null, text: 'e o CI?' }]);
  try {
    assert.equal(await f.bridge.poll(), 2);
    assert.deepEqual(f.sent.map(s => s.text), [`${SLACK_PREFIX}como ta o deploy?\n\n${budgetNote(100)}`, `${SLACK_PREFIX}e o CI?\n\n${budgetNote(100)}`]);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'slack-cursor.json'), 'utf8')), { seq: 2 });
    assert.equal(await f.bridge.poll(), 0, 'the cursor keeps a message from arriving twice');
    f.inbox.push({ seq: 3, ts: '3.0', thread: null, text: 'oi' });
    assert.equal(await f.bridge.poll(), 1);
  } finally { f.close(); }
});

test('the final answer of a run that received a Slack message goes back to the DM, in its thread', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'status?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    await f.bridge.runEnded(replies('rodando', 'Tudo verde.'));
    const reply = f.requests.find(r => r.path === '/v1/slack/send');
    assert.deepEqual(reply?.body, { text: 'Tudo verde.', threadTs: '4.0', broadcast: true });
  } finally { f.close(); }
});

test('a final answer that repeats a slack_send to the same DM is not posted again', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'e o deploy?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    await f.bridge.report('O deploy do web ainda não está no ar: está rodando agora. Começou às 20:09, depois do merge do PR #215.', 'dm');
    const before = f.requests.filter(r => r.path === '/v1/slack/send').length;
    await f.bridge.runEnded(replies('O deploy do web ainda não está no ar: está rodando agora. Começou às 20:09, depois do merge do PR #215.'));
    assert.equal(f.requests.filter(r => r.path === '/v1/slack/send').length, before, 'the same reply is not sent twice');
  } finally { f.close(); }
});

test('a final answer that says something new after a slack_send still goes to the DM', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'e o deploy?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    await f.bridge.report('Deploy começou, aviso quando terminar.', 'dm');
    const before = f.requests.filter(r => r.path === '/v1/slack/send').length;
    await f.bridge.runEnded(replies('No ar às 20:40: URLs 200, cta-check verde.'));
    assert.equal(f.requests.filter(r => r.path === '/v1/slack/send').length, before + 1);
  } finally { f.close(); }
});

test('a final answer that flips the status of a slack_send still goes to the DM', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'e o deploy?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    await f.bridge.report('O deploy falhou.', 'dm');
    const before = f.requests.filter(r => r.path === '/v1/slack/send').length;
    await f.bridge.runEnded(replies('O deploy não falhou.'));
    assert.equal(f.requests.filter(r => r.path === '/v1/slack/send').length, before + 1);
  } finally { f.close(); }
});

test('sameAnswer drops only exact repeats, ignoring only surrounding whitespace', () => {
  assert.equal(sameAnswer('Concluído.', ' Concluído.\n'), true);
  assert.equal(sameAnswer('`jobid`', '`job_id`'), false);
  assert.equal(sameAnswer('```\nif ok:\n    run()\n```', '```\nif ok:\nrun()\n```'), false);
  assert.equal(sameAnswer('*Concluído.*', 'Concluído.'), false);
  assert.equal(sameAnswer('✅', '✅'), true);
  assert.equal(sameAnswer('Saldo: +5', 'Saldo: -5'), false);
  assert.equal(sameAnswer('Não, reinicie o serviço', 'Não reinicie o serviço'), false);
  assert.equal(sameAnswer('Região: 🇧🇷', 'Região: 🇵🇹'), false);
  assert.equal(sameAnswer('Às 12:30 houve falha. Às 13:30 houve recuperação', 'Às 13:30 houve falha. Às 12:30 houve recuperação'), false);
  const done = 'O deploy terminou com sucesso.';
  assert.equal(sameAnswer(done, `${done} Rollback iniciado.`), false);
  assert.equal(sameAnswer('', ''), false);
});

test('a final answer that swaps which service failed still goes to the DM', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'e o deploy?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    await f.bridge.report('O serviço A falhou e o serviço B passou.', 'dm');
    const before = f.requests.filter(r => r.path === '/v1/slack/send').length;
    await f.bridge.runEnded(replies('O serviço A passou e o serviço B falhou.'));
    assert.equal(f.requests.filter(r => r.path === '/v1/slack/send').length, before + 1);
  } finally { f.close(); }
});

test('internal compaction blocks in a final answer are not relayed to the DM', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'status?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    await f.bridge.runEnded(replies('Tudo verde.\n\n<compaction-line>22/11 10:34 BRT: internal summary</compaction-line>'));
    const reply = f.requests.find(r => r.path === '/v1/slack/send');
    assert.deepEqual(reply?.body, { text: 'Tudo verde.', threadTs: '4.0', broadcast: true });
  } finally { f.close(); }
});

test('the answer sent during a hold also omits internal blocks', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'status?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.assistantSaid(replies('Pronto.\n<compaction-line>internal</compaction-line>')[0]!);
    await f.bridge.answerDuringHold();
    assert.deepEqual(f.requests.find(r => r.path === '/v1/slack/send')?.body, { text: 'Pronto.', threadTs: '4.0', broadcast: true });
  } finally { f.close(); }
});

test('final answer defence removes repeated and unfinished internal blocks', () => {
  assert.equal(finalText(replies('Antes <compaction-line>um</compaction-line> meio <compaction-line>dois</compaction-line> depois')), 'Antes  meio  depois');
  assert.equal(finalText(replies('Resposta.\n<compaction-line>unfinished')), 'Resposta.');
  assert.equal(finalText(replies('<compaction-line>secret</compaction-line>')), '');
  assert.equal(finalText(replies('- O Pi precisa de reload.\n\nCompaction line for 219610-219623 (27/11 ~14:09 BRT):\n\nuser: gitwatch 219610 ...\n\nOpen: #681 CI rerun unread.')), '- O Pi precisa de reload.');
  assert.equal(finalText(replies('Feito.\nLinha de compactação para 219457: resumo interno')), 'Feito.');
  assert.equal(finalText(replies('A linha de compactação para 3 mensagens ficou curta.')), 'A linha de compactação para 3 mensagens ficou curta.');
  assert.equal(finalText(replies('Ok.\nLinha de compactação de 120 itens concluída. Resto.')), 'Ok.\nLinha de compactação de 120 itens concluída. Resto.');
});

test('a final answer shaped like a memory line is not relayed to the DM', async () => {
  const leaked = '22/11 pi-optchat 185512-15 OptChat: bash ran tests; echo: 31 pass. Home live UNVERIFIED.';
  assert.equal(finalText(replies(leaked)), '');
  assert.equal(finalText(replies('talk: Rodada 7 entregue.\ntool: bash ran tests')), '');
  assert.equal(finalText(replies('22/11 12:30: o PR #528 foi mesclado.')), '22/11 12:30: o PR #528 foi mesclado.');
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'status?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    await f.bridge.runEnded(replies(leaked));
    const reply = f.requests.find(r => r.path === '/v1/slack/send');
    assert.match(String((reply?.body as { text: string }).text), /sem resposta em texto/);
  } finally { f.close(); }
});

test('a memory-line reply is flagged for a rewrite, and a job end answered that way posts no empty-run notice', async () => {
  const leaked = '27/12 255812-255814 (OptChat, no user order): shell 4e32e389 ended rc=2, review_blocked; nothing pushed.';
  assert.equal(memoryShapedFinal(replies(leaked)), true);
  assert.equal(memoryShapedFinal(replies('O PR #602 foi mesclado.')), false);
  assert.equal(memoryShapedFinal(replies('')), false);
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'manda o PR' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    await f.bridge.runEnded(replies('Enviei, aviso quando voltar.'));
    f.bridge.sawUserMessage(ended(SHELL_A));
    await f.bridge.runEnded(replies(leaked));
    assert.ok(!posts(f).some(p => /sem resposta em texto/.test(String((p as { text: string }).text))), JSON.stringify(posts(f)));
  } finally { f.close(); }
});

test('a notice steering a Slack run does not swallow the answer the operator was waiting for', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: null, text: 'pode revisar no meu nome?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(`${SLACK_PREFIX}pode revisar no meu nome?`);
    f.bridge.assistantSaid(replies('Fechado. Regra registrada.')[0]!);
    f.bridge.sawUserMessage('[gitwatch] lennix1337/pi-optchat #56 ready to merge');
    f.bridge.assistantSaid(replies('O #56 espera o #57.')[0]!);
    await f.bridge.runEnded(replies('Fechado. Regra registrada.', 'O #56 espera o #57.'));
    await new Promise(resolve => setImmediate(resolve));
    const sent = f.requests.filter(r => r.path === '/v1/slack/send').map(r => (r.body as { text: string }).text);
    assert.deepEqual(sent.sort(), ['Fechado. Regra registrada.', 'O #56 espera o #57.']);
  } finally { f.close(); }
});

test('the claim check sending a reply back keeps its draft from the operator: only the checked reply goes out, marked', async () => {
  const f = fixture([{ seq: 1, ts: '6.0', thread: null, text: 'passou?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(`${SLACK_PREFIX}passou?`);
    f.bridge.assistantSaid(replies('API 31/31 verde.')[0]!);
    f.bridge.sawUserMessage(claimRetryText(['31/31']));
    f.bridge.assistantSaid(replies('API: 27 de 31 passaram, 4 falharam.')[0]!);
    await f.bridge.runEnded(replies('API: 27 de 31 passaram, 4 falharam.'), unbackedNote(['27 de 31']));
    await new Promise(resolve => setImmediate(resolve));
    const sent = f.requests.filter(r => r.path === '/v1/slack/send').map(r => (r.body as { text: string }).text);
    assert.deepEqual(sent, [`${unbackedNote(['27 de 31'])}\n\nAPI: 27 de 31 passaram, 4 falharam.`]);
  } finally { f.close(); }
});

test('an answer the claim check held is not posted while the retry works, and still arrives when the retry fails or is stopped', async t => {
  const said = (text: string) => ({ ...replies(text)[0]!, stopReason: 'stop' }) as AgentMessage, held = said('A fila tem 14 itens. Corrijo a lentidão?'), check = { role: 'custom', customType: REPORT_TYPE, content: claimRetryText([], [], [], [], ['Corrijo a lentidão?']), display: true } as unknown as AgentMessage;
  const stopped = (stopReason: string, errorMessage?: string) => ({ role: 'assistant', content: [], stopReason, errorMessage }) as unknown as AgentMessage;
  const halted = '⚠️ Parei no meio, sem terminar de conferir esta resposta', note = `A fila tem 14 itens. Corrijo a lentidão?\n\n${halted}`;
  for (const [opening, end, expected] of [
    [`${SLACK_PREFIX}mede a fila`, [held, check, stopped('error', '529')], `${note} (error): 529`],
    [`${SLACK_PREFIX}mede a fila`, [held, check, stopped('aborted')], `${note}: foi interrompida no meio.`],
    [`${SLACK_PREFIX}mede a fila`, [held, check, stopped('stop')], `${note}.`],
    [`${SLACK_PREFIX}mede a fila`, [held, check, said('Corrigi; a fila tem 2 itens.')], 'Corrigi; a fila tem 2 itens.'],
    [`${SLACK_PREFIX}mede a fila`, [held, check, said('Corrigi; a fila tem 2 itens.'), stopped('error', '529')], `Corrigi; a fila tem 2 itens.\n\n${halted} (error): 529`],
    ['mede a fila', [held, check, stopped('error', '529')], `${note} (error): 529`],
  ] as const) for (const asReport of [true, false]) {
    const f = fixture([], { everyAnswer: () => true }); t.after(() => f.close());
    const text = (check as { content: string }).content;
    f.bridge.sawUserMessage(opening);
    f.bridge.assistantSaid(held);
    if (asReport) f.bridge.sawReportNotice(text); else f.bridge.sawUserMessage(text);
    f.bridge.sawUserMessage('texto digitado no terminal');
    await settle();
    assert.deepEqual(posts(f), [], 'nothing leaves before the retry ends');
    await f.bridge.runEnded([...end], undefined, false, false);
    assert.deepEqual(posts(f).map(p => (p as { text: string }).text), [expected]);
  }
  const f = fixture([], { everyAnswer: () => true }), done = said('Corrigi; a fila tem 2 itens.'); t.after(() => f.close());
  f.bridge.sawUserMessage(`${SLACK_PREFIX}mede a fila`);
  f.bridge.sawReportNotice((check as { content: string }).content);
  f.bridge.assistantSaid(done);
  f.bridge.sawUserMessage('texto digitado no terminal');
  await f.bridge.runEnded([held, check, done, stopped('error', '529')], undefined, false, false);
  await settle();
  assert.deepEqual(posts(f).map(p => (p as { text: string }).text), ['Corrigi; a fila tem 2 itens.', '⚠️ A execução parou sem resposta (error): 529'], 'what already left is not sent again');
});

test('a project channel message is marked with its channel and the run answers in that channel', async () => {
  const f = fixture([{ seq: 1, ts: '7.0', thread: null, text: 'como ta a release?', channelName: 'genexus18mcp' }]);
  try {
    await f.bridge.poll();
    assert.equal(f.sent[0].text, `[Slack #genexus18mcp] como ta a release?\n\n${budgetNote(100)}`);
    f.bridge.sawUserMessage(f.sent[0].text);
    await f.bridge.runEnded(replies('v4.0.5 publicada.'));
    assert.deepEqual(f.requests.find(r => r.path === '/v1/slack/send')?.body, { text: 'v4.0.5 publicada.', threadTs: null, channel: 'genexus18mcp' });
  } finally { f.close(); }
});

test('a DM that arrives mid-run tells the agent to answer with slack_send and keep working, not end the run', async () => {
  const f = fixture([{ seq: 1, ts: '1.0', thread: null, text: 'que horas são?' }, { seq: 2, ts: '2.0', thread: null, text: 'e agora?' }]);
  try {
    await f.bridge.poll();
    assert.equal(f.sent[0].text, `${SLACK_PREFIX}que horas são?\n\n${budgetNote(100)}`, 'an idle session gets the plain message: the run exists to answer it');
    f.bridge.runStarted();
    await f.bridge.poll();
    f.bridge.runStarted();
    f.inbox.push({ seq: 3, ts: '3.0', thread: null, text: 'status?' });
    await f.bridge.poll();
    const busy = f.sent.at(-1)!.text;
    assert.ok(busy.startsWith(`${SLACK_PREFIX}status?`));
    assert.match(busy, /slack_send/);
    assert.match(busy, /continue/i);
    f.bridge.sawUserMessage(busy);
    await f.bridge.runEnded(replies('feito'));
    f.inbox.push({ seq: 4, ts: '4.0', thread: null, text: 'oi' });
    await f.bridge.poll();
    assert.equal(f.sent.at(-1)!.text, `${SLACK_PREFIX}oi\n\n${budgetNote(100)}`, 'after the run ends the session is idle again');
  } finally { f.close(); }
});

test('a run without a Slack message posts nothing; an empty run still answers the DM', async () => {
  const f = fixture();
  try {
    f.bridge.sawUserMessage('typed at the terminal');
    await f.bridge.runEnded(replies('ok'));
    await settle();
    assert.equal(f.requests.filter(r => r.path === '/v1/slack/send').length, 0);
    f.bridge.sawUserMessage(`${SLACK_PREFIX}oi`);
    await f.bridge.runEnded([]);
    assert.match(String((f.requests.filter(r => r.path === '/v1/slack/send').at(-1)?.body as { text: string }).text), /sem resposta/);
  } finally { f.close(); }
});

test('a run cut by a restart it requested itself reports the restart, not an aborted run', async () => {
  let restarting = false;
  const f = fixture([], { everyAnswer: () => true, restarting: () => restarting });
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => (r.body as { text: string }).text);
  const aborted = { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'This operation was aborted' };
  const endWith = async (prompt: string) => {
    const before = sends().length;
    f.bridge.sawUserMessage(prompt);
    await f.bridge.runEnded([aborted] as unknown as AgentMessage[]);
    assert.equal(sends().length, before + 1, 'each run posts exactly one message');
    return sends().at(-1)!;
  };
  try {
    restarting = true;
    for (const prompt of [`${SLACK_PREFIX}reinicia o pi`, 'reinicia de novo']) {
      const text = await endWith(prompt);
      assert.doesNotMatch(text, /parou sem resposta|interrompida/);
      assert.match(text, /Reiniciando o Pi/);
    }
    restarting = false;
    assert.match(await endWith('roda o build'), /parou sem resposta: foi interrompida/, 'an abort while no restart of this Pi is pending is still reported');
  } finally { f.close(); }
});

test('only a fresh restart marker for this very process counts as a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'self-restart-'));
  try {
    const now = 10_000_000;
    assert.equal(selfRestartPending(dir, 4242, now), false, 'no marker');
    mkdirSync(join(dir, SELF_RESTART_DIR), { recursive: true });
    const marker = join(dir, SELF_RESTART_DIR, '4242');
    writeFileSync(marker, '');
    utimesSync(marker, new Date(now - 5_000), new Date(now - 5_000));
    assert.equal(selfRestartPending(dir, 4242, now), true);
    assert.equal(selfRestartPending(dir, 4243, now), false, 'another process');
    utimesSync(marker, (now + 0.5) / 1000, (now + 0.5) / 1000);
    assert.equal(selfRestartPending(dir, 4242, now), true, 'a marker written earlier in the same millisecond');
    utimesSync(marker, new Date(now - 10 * 60_000), new Date(now - 10 * 60_000));
    assert.equal(selfRestartPending(dir, 4242, now), false, 'a stale marker from a reused pid');
    utimesSync(marker, new Date(now + 60_000), new Date(now + 60_000));
    assert.equal(selfRestartPending(dir, 4242, now), false, 'a marker dated in the future after a clock change');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('with every answer on, a run the operator started outside Slack or WhatsApp sends its answer or its error to the DM', async () => {
  const f = fixture([], { everyAnswer: () => true });
  const texts = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; threadTs: null });
  try {
    f.bridge.sawUserMessage('confere o #56');
    await f.bridge.runEnded(replies('O #56 entrou.'));
    assert.deepEqual(texts(), [{ text: 'O #56 entrou.', threadTs: null }]);
    f.bridge.sawUserMessage('[WhatsApp] teste');
    await f.bridge.runEnded(replies('Chegou.'));
    assert.equal(texts().length, 1, 'the WhatsApp bridge answers its own run');
    f.bridge.sawUserMessage('roda o build');
    await f.bridge.runEnded([{ role: 'assistant', content: [], stopReason: 'error', errorMessage: '429 rate limited' } as unknown as AgentMessage]);
    assert.match(texts().at(-1)!.text, /429 rate limited/);
  } finally { f.close(); }
});

test('with every answer on, a failover or compaction continuation right after an answer does not send it again', async () => {
  const f = fixture([], { everyAnswer: () => true });
  const sent = () => f.requests.filter(r => r.path === '/v1/slack/send').length;
  try {
    f.bridge.sawUserMessage('confere o #56');
    await f.bridge.runEnded(replies('O #56 entrou.'));
    f.bridge.sawUserMessage('Provider failover activated: switched to x/y after a/b hit a quota or rate limit. Continue the interrupted task.');
    await f.bridge.runEnded(replies('O #56 entrou, conferi de novo.'));
    f.bridge.sawUserMessage('The conversation history above was just compacted automatically: carry on.');
    await f.bridge.runEnded(replies('O #56 continua na main.'));
    assert.equal(sent(), 1, 'the same answer goes out once');
    f.advance(31 * 60_000);
    f.bridge.sawUserMessage('Provider failover activated: switched to x/y after a/b hit a quota or rate limit.');
    await f.bridge.runEnded(replies('Retomei e terminei.'));
    assert.equal(sent(), 2, 'a continuation long after the last answer still reports');
  } finally { f.close(); }
});

test('with every answer on, an answer owed since a failure notice goes out once when the run continues, and a failed retry says nothing new', async () => {
  const f = fixture([], { everyAnswer: () => true }), resume = 'Provider quota recovery activated: a/b is usable again. Continue the interrupted task.';
  const texts = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => (r.body as { text: string }).text);
  const failed = [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: '429' } as unknown as AgentMessage], notice = '⚠️ A execução parou sem resposta (error): 429';
  const run = async (opening: string, end: AgentMessage[]) => { f.advance(60_000); f.bridge.sawUserMessage(opening); await f.bridge.runEnded(end); };
  try {
    for (const ask of [`${SLACK_PREFIX}e o #57?`, 'e o #57?']) {
      f.requests.length = 0;
      await run(`${SLACK_PREFIX}confere o #56`, replies('O #56 entrou.'));
      await run(ask, failed);
      await run(resume, failed);
      f.bridge.answered(null);
      await run(resume, replies('O #57 entrou.'));
      await run(resume, replies('O #57 entrou, conferi de novo.'));
      assert.deepEqual(texts(), ['O #56 entrou.', notice, 'O #57 entrou.'], ask);
    }
  } finally { f.close(); }
});

test('a held worker report waits for the answer he is owed, and never takes its place', async () => {
  let state = {}, idle = true, timer: (() => void) | undefined;
  const f = fixture([], { everyAnswer: () => true, failover: () => state, idle: () => idle }), sent: string[] = [], report = '[3b809131] Message from subagent: pronto.';
  const hold = new QuotaOutage<string>({ now: () => 0, until: () => undefined, answerFirst: () => f.bridge.answerComing, notice: () => {}, send: items => { sent.push(...items); }, setTimer: run => { timer = run; }, clearTimer: () => {} });
  const texts = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => (r.body as { text: string }).text);
  const armed = { pendingOwner: `${process.pid}:1:x`, pendingReason: 'assistant error: 429 rate_limit_error' };
  const failed = [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: '429' } as unknown as AgentMessage];
  try {
    state = armed;
    f.bridge.sawReportNotice(report);
    await f.bridge.runEnded(failed);
    assert.equal(hold.offer(report), false, 'the failed turn was about a report: he is owed nothing');

    f.bridge.sawUserMessage(`${SLACK_PREFIX}e o #57?`);
    await f.bridge.runEnded(failed);
    assert.equal(hold.offer(report), true);
    timer!();
    assert.deepEqual(sent, [], 'the resume that brings his answer is armed');
    state = {}; idle = false; timer!();
    assert.deepEqual(sent, [], 'its run is starting');
    f.bridge.sawUserMessage('Provider quota recovery activated: a/b is usable again. Continue the interrupted task.'); timer!();
    assert.deepEqual(sent, [], 'its run goes on');
    await f.bridge.runEnded(replies('O #57 entrou.'));
    timer!();
    assert.deepEqual(sent, [report]);
    f.bridge.sawReportNotice(report);
    await f.bridge.runEnded(replies('Relatório tratado.'));
    assert.equal(texts().filter(text => !text.startsWith('⏳')).join(), 'O #57 entrou.');
  } finally { f.close(); }
});

test('with default everyAnswer off, DM and threaded DM requests deliver quota-resumed answers to their exact origin even hours later, suppress duplicate failure notices, and never repeat', async t => {
  const armed = { pendingOwner: `${process.pid}:1:x`, pendingReason: 'assistant error: 429 rate_limit_error' };
  let state: unknown = armed;
  const f = fixture([], { failover: () => state });
  t.after(() => f.close());
  const resume = 'Provider quota recovery activated: a/b is usable again. Continue the interrupted task.';
  const failed = [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: '429' } as unknown as AgentMessage];
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; threadTs: string | null; channel?: string; broadcast?: boolean });
  const doneReacts = () => f.requests.filter(r => r.path === '/v1/slack/react' && (r.body as { name?: string }).name === 'white_check_mark').map(r => r.body as { channel: string; ts: string; name: string });

  f.inbox.push({ seq: 1, ts: '10.1', thread: null, channel: 'D0TEST', text: 'e o #57?' });
  await f.bridge.poll();
  f.bridge.sawUserMessage(f.sent[0]!.text);
  await f.bridge.runEnded(failed);
  assert.equal(sends().length, 1);
  assert.match(sends()[0]!.text, /^⏳/);
  assert.equal(sends()[0]!.threadTs, null);

  f.advance(4 * 60 * 60_000);
  f.bridge.sawUserMessage(resume);
  await f.bridge.runEnded(failed);
  assert.equal(sends().length, 1, 'a failed retry after hours posts no duplicate failure notice');

  state = {};
  f.advance(10 * 60_000);
  f.bridge.sawUserMessage(resume);
  await f.bridge.runEnded(replies('O #57 entrou.'));
  assert.deepEqual(sends().at(-1), { text: 'O #57 entrou.', threadTs: null });
  assert.ok(doneReacts().some(r => r.channel === 'D0TEST' && r.ts === '10.1'));

  f.bridge.sawUserMessage(resume);
  await f.bridge.runEnded(replies('O #57 entrou, conferi de novo.'));
  assert.equal(sends().length, 2, 'a subsequent continuation does not repeat the delivered answer');

  f.requests.length = 0;
  state = armed;
  f.inbox.push({ seq: 2, ts: '11.2', thread: '11.1', channel: 'D0TEST', text: 'confere a thread' });
  await f.bridge.poll();
  f.bridge.sawUserMessage(f.sent[1]!.text);
  await f.bridge.runEnded(failed);
  assert.equal(sends().length, 1);
  assert.equal(sends()[0]!.threadTs, '11.1');

  f.advance(3 * 60 * 60_000);
  f.bridge.sawUserMessage(resume);
  await f.bridge.runEnded(failed);
  assert.equal(sends().length, 1, 'failed retry in threaded DM posts no duplicate notice');

  state = {};
  f.bridge.sawUserMessage(resume);
  await f.bridge.runEnded(replies('Thread respondida.'));
  assert.deepEqual(sends().at(-1), { text: 'Thread respondida.', threadTs: '11.1', broadcast: true });
  assert.ok(doneReacts().some(r => r.channel === 'D0TEST' && r.ts === '11.2'));
});

test('a project bot delivers quota-resumed answers to the originating channel or channel thread, and never leaks terminal turns', async t => {
  const armed = { pendingOwner: `${process.pid}:1:x`, pendingReason: 'assistant error: 429 rate_limit_error' };
  const f = fixture([], { failover: () => armed });
  t.after(() => f.close());
  f.owner.bot = true;
  const resume = 'Provider quota recovery activated: a/b is usable again. Continue the interrupted task.';
  const failed = [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: '429' } as unknown as AgentMessage];
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; threadTs: string | null; channel?: string });
  const doneReacts = () => f.requests.filter(r => r.path === '/v1/slack/react' && (r.body as { name?: string }).name === 'white_check_mark').map(r => r.body as { channel: string; ts: string; name: string });

  f.inbox.push({ seq: 1, ts: '20.1', thread: null, channel: 'C0TEST', channelName: 'genexus18mcp', text: 'como ta a release?' });
  await f.bridge.poll();
  f.bridge.sawUserMessage(f.sent[0]!.text);
  await f.bridge.runEnded(failed);
  assert.equal(sends().length, 1);
  assert.equal(sends()[0]!.channel, 'genexus18mcp');
  assert.equal(sends()[0]!.threadTs, null);

  f.bridge.sawUserMessage(resume);
  await f.bridge.runEnded(failed);
  assert.equal(sends().length, 1, 'failed retry on project bot posts no duplicate notice');

  f.advance(2 * 60 * 60_000);
  f.bridge.sawUserMessage(resume);
  await f.bridge.runEnded(replies('Release pronta.'));
  assert.deepEqual(sends().at(-1), { text: 'Release pronta.', threadTs: null, channel: 'genexus18mcp' });
  assert.ok(doneReacts().some(r => r.channel === 'C0TEST' && r.ts === '20.1'));

  f.requests.length = 0;
  f.inbox.push({ seq: 2, ts: '21.2', thread: '21.1', channel: 'C0TEST', channelName: 'genexus18mcp', text: 'detalhes da thread' });
  await f.bridge.poll();
  f.bridge.sawUserMessage(f.sent[1]!.text);
  await f.bridge.runEnded(failed);
  assert.equal(sends().length, 1);
  assert.equal(sends()[0]!.channel, 'genexus18mcp');
  assert.equal(sends()[0]!.threadTs, '21.1');

  f.bridge.sawUserMessage(resume);
  await f.bridge.runEnded(replies('Thread do bot respondida.'));
  assert.deepEqual(sends().at(-1), { text: 'Thread do bot respondida.', threadTs: '21.1', channel: 'genexus18mcp' });
  assert.ok(doneReacts().some(r => r.channel === 'C0TEST' && r.ts === '21.2'));

  f.requests.length = 0;
  f.bridge.sawUserMessage('comando local no terminal');
  await f.bridge.runEnded(failed);
  f.bridge.sawUserMessage(resume);
  await f.bridge.runEnded(replies('Saida local.'));
  assert.deepEqual(sends(), [], 'terminal turns on a project bot never leak to Slack');
});

test('mid-run slack_send and background jobs started during a resumed Slack run inherit the restored origin', async t => {
  const f = fixture();
  t.after(() => f.close());
  const resume = 'Provider quota recovery activated: a/b is usable again. Continue the interrupted task.';
  const failed = [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: '429' } as unknown as AgentMessage];
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; threadTs: string | null; channel?: string; broadcast?: boolean });

  f.inbox.push({ seq: 1, ts: '30.2', thread: '30.1', channel: 'D1', text: 'roda o build' });
  await f.bridge.poll();
  f.bridge.sawUserMessage(f.sent[0]!.text);
  await f.bridge.runEnded(failed);
  assert.equal(sends().length, 1);

  f.bridge.sawUserMessage(resume);
  await f.bridge.report('Andamento da retomada.');
  assert.deepEqual(sends().at(-1), { text: 'Andamento da retomada.', threadTs: '30.1', broadcast: true });

  f.bridge.toolStarted('shell_start', { label: 'build' }, 'c1');
  f.bridge.toolEnded('shell_start', 'started', { id: 'sh-resume-1' }, 'c1');
  await f.bridge.runEnded(replies('Iniciei o build.'));
  assert.deepEqual(sends().at(-1), { text: 'Iniciei o build.', threadTs: '30.1', broadcast: true });

  f.bridge.sawUserMessage('[shell sh-resume-1] finished · exit 0 · ran 2s');
  await f.bridge.runEnded(replies('Build verde.'));
  assert.deepEqual(sends().at(-1), { text: 'Build verde.', threadTs: '30.1', broadcast: true });
});

test('a new non-continuation operator message clears a stale owed Slack origin and terminal turns never leak when everyAnswer is off', async t => {
  const f = fixture();
  t.after(() => f.close());
  const resume = 'Provider quota recovery activated: a/b is usable again. Continue the interrupted task.';
  const failed = [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: '429' } as unknown as AgentMessage];
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; threadTs: string | null });

  f.inbox.push({ seq: 1, ts: '40.2', thread: '40.1', channel: 'D1', text: 'pergunta antiga' });
  await f.bridge.poll();
  f.bridge.sawUserMessage(f.sent[0]!.text);
  await f.bridge.runEnded(failed);
  assert.equal(sends().length, 1);

  f.bridge.sawUserMessage('esquece aquilo, roda outra coisa');
  await f.bridge.runEnded(replies('Feito no terminal.'));
  assert.equal(sends().length, 1, 'terminal turn does not leak when everyAnswer is off');

  f.bridge.sawUserMessage(resume);
  await f.bridge.runEnded(replies('Continuacao do terminal.'));
  assert.equal(sends().length, 1, 'stale owed Slack origin was cleared by the new operator message');
});

test('QuotaOutage holds worker reports via answerComing for an owed Slack origin even when everyAnswer is off', async t => {
  let state: unknown = {}, idle = true, timer: (() => void) | undefined;
  const f = fixture([], { failover: () => state, idle: () => idle }), sent: string[] = [], report = '[3b809131] Message from subagent: pronto.';
  t.after(() => f.close());
  const hold = new QuotaOutage<string>({ now: () => 0, until: () => undefined, answerFirst: () => f.bridge.answerComing, notice: () => {}, send: items => { sent.push(...items); }, setTimer: run => { timer = run; }, clearTimer: () => {} });
  const armed = { pendingOwner: `${process.pid}:1:x`, pendingReason: 'assistant error: 429 rate_limit_error' };
  const failed = [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: '429' } as unknown as AgentMessage];
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; threadTs: string | null; broadcast?: boolean });

  state = armed;
  f.inbox.push({ seq: 1, ts: '50.2', thread: '50.1', channel: 'D1', text: 'e o #58?' });
  await f.bridge.poll();
  f.bridge.sawUserMessage(f.sent[0]!.text);
  await f.bridge.runEnded(failed);
  assert.equal(hold.offer(report), true);
  timer!();
  assert.deepEqual(sent, [], 'worker report waits while quota resume is armed');

  state = {}; idle = false;
  f.bridge.sawUserMessage('Provider quota recovery activated: a/b is usable again. Continue the interrupted task.');
  timer!();
  assert.deepEqual(sent, [], 'worker report waits while the resumed Slack run is active');

  await f.bridge.runEnded(replies('O #58 entrou.'));
  assert.deepEqual(sends().at(-1), { text: 'O #58 entrou.', threadTs: '50.1', broadcast: true });
  idle = true;
  timer!();
  assert.deepEqual(sent, [report], 'worker report releases once the owed Slack answer lands');
});

test('the same failure on consecutive machine-notice runs is told once, and told again after the operator writes', async () => {
  const f = fixture([], { everyAnswer: () => true });
  const sent = () => f.requests.filter(r => r.path === '/v1/slack/send').length;
  const crash = [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'quota' } as unknown as AgentMessage];
  const notice = async () => { f.bridge.sawUserMessage('[gitwatch] lennix1337/pi-optchat #57 MERGED'); await f.bridge.runEnded(crash); };
  try {
    await notice(); await notice(); await notice();
    assert.equal(sent(), 1);
    f.bridge.sawUserMessage('e aí?');
    await f.bridge.runEnded(replies('Voltei.'));
    await notice();
    assert.equal(sent(), 3);
  } finally { f.close(); }
});
test('with every answer on, a run woken only by machine notices (gitwatch, shell, workers, OptChat checks) posts nothing to the DM', async () => {
  const f = fixture([], { everyAnswer: () => true });
  const sent = () => f.requests.filter(r => r.path === '/v1/slack/send').length;
  try {
    for (const notice of ['[3b809131] Message from subagent (still running): lote concluído', '[worker-1] Message from subagent (still running): lote', '[gitwatch] lennix1337/pi-optchat #56 MERGED',
      '[shell fe3ca5df-5507-42ca-a2e1-0dcb7ac99251] finished · exit 0', envelope('3b809131', 'done'), '[OptChat status] 1 shell running', `${CLAIM_CHECK_PREFIX} confira`]) {
      f.bridge.sawUserMessage(notice);
      await f.bridge.runEnded(replies('Nada novo para você.'));
    }
    assert.equal(sent(), 0);
    f.bridge.sawUserMessage('[gitwatch] lennix1337/pi-optchat #57 MERGED');
    await f.bridge.runEnded([{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'quota' } as unknown as AgentMessage]);
    assert.equal(sent(), 1, 'a machine-notice run that crashed still reports the failure');
    await f.bridge.runEnded(replies('Rodada sem mensagem vista.'));
    assert.equal(sent(), 2, 'a run with no message seen is not a machine-only run');
    f.bridge.sawUserMessage('[nota] confere o #56 amanhã');
    await f.bridge.runEnded(replies('Anotado.'));
    assert.equal(sent(), 3, 'an operator message that merely starts with a bracket still answers');
    f.bridge.sawUserMessage('[gitwatch] lennix1337/pi-optchat #56 MERGED');
    f.bridge.sawUserMessage('e o #56?');
    await f.bridge.runEnded(replies('O #56 entrou.'));
    assert.equal(sent(), 4, 'a run that also carries the operator\'s words still answers');
  } finally { f.close(); }
});

const calling = (calls: [string, unknown][], answer: string) => [
  { role: 'assistant', content: calls.map(([name, args], i) => ({ type: 'toolCall', id: `c${i}`, name, arguments: args })) },
  ...replies(answer),
] as unknown as AgentMessage[];

const WAKE = wakeText('fix the flaky test', 'haiku', 30, DEFAULT_HEARTBEAT, '# Wake radar');
const SCHEDULED = wakeText('', 'haiku', 30, DEFAULT_HEARTBEAT);

test('a wake that delivered something reports it in the channel of the repo it changed; an empty wake posts nothing', async () => {
  const f = fixture();
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body);
  try {
    f.bridge.sawUserMessage(WAKE);
    await f.bridge.runEnded(calling([['read', { path: 'C:/projetos/dentai-mono/a.ts' }], ['bash', { command: 'git status' }]], 'Nada a fazer.'));
    assert.deepEqual(sends(), [], 'reads and checks deliver nothing');

    f.bridge.sawUserMessage(WAKE);
    await f.bridge.runEnded(calling([['read', { path: 'C:/projetos/dentai-mono/a.ts' }], ['edit', { path: 'C:\\projetos\\Genexus18MCP\\src\\x.cs' }],
      ['bash', { command: 'cd C:/projetos/Genexus18MCP && git commit -m fix && git push' }]], 'Corrigi o teste.'));
    assert.deepEqual(sends().at(-1), { text: '*Wake* \u00b7 Corrigi o teste.', threadTs: null, channel: 'genexus18mcp' });

    f.bridge.sawUserMessage(SCHEDULED);
    await f.bridge.runEnded(calling([['bash', { command: 'cd C:/projetos/dotfiles && git commit -qm x && git push origin main' }]], 'Publiquei.'));
    assert.deepEqual(sends().at(-1), { text: '*Wake* \u00b7 Publiquei.', threadTs: null, channel: 'harness' }, 'a scheduled wake routes too');

    f.bridge.sawUserMessage('typed at the terminal');
    await f.bridge.runEnded(calling([['edit', { path: 'C:/projetos/pi-optchat/x.ts' }]], 'ok'));
    assert.equal(sends().length, 2, 'only wakes report themselves');
  } finally { f.close(); }
});

test('a wake delivered the way OptChat really sends it, as a report custom message, still reports through the session hooks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-hooks-'));
  writeAreas(dir);
  const { pi, fire } = hookedPi();
  const bodies: unknown[] = [];
  registerSlackBridge(pi, () => ({ dir, name: 'p' }), undefined, { request: async (_o, path, body) => {
    if (path === '/v1/slack/send' && (body as { channel?: string }).channel === 'wakes') throw new HttpError(400);
    if (path === '/v1/slack/send') bodies.push(body); return { parts: 1, ts: '1.0' }; } });
  try {

    fire('message_end', { message: { role: 'custom', customType: REPORT_TYPE, content: WAKE, display: true } });
    fire('agent_start');
    await fire('agent_end', { messages: calling([['bash', { command: 'cd C:/projetos/pi-optchat && git commit -qm x && git push' }]], 'Corrigi.') });
    assert.deepEqual(bodies, [{ text: '*Wake* \u00b7 Corrigi.', threadTs: null, channel: 'harness' }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a wake that self-reloaded and ends in the resumed run is still logged in #wakes', async () => {
  const f = fixture([], {}, ['wakes']);
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; channel?: string });
  try {
    f.bridge.sawUserMessage('[optchat-reload-resume] system continuation after native Pi reload. Checkpoint: verify the fleet.');
    await f.bridge.runEnded(calling([['bash', { command: 'cd C:/projetos/pi-optchat && git commit -qm x && git push' }]], 'Verifiquei a frota.'), undefined, false, true, true);
    assert.equal(sends().length, 1, 'the host knows the run is a wake even when its opener is the reload continuation');
    assert.equal(sends()[0]!.channel, 'wakes');
    assert.match(sends()[0]!.text, /\*Relato:\* Verifiquei a frota\.$/);
  } finally { f.close(); }
});

test('with a #wakes channel every wake is logged there, idle ones too, with the effects its calls had', async () => {
  const f = fixture([], {}, ['wakes']);
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; channel?: string });
  try {
    f.bridge.sawUserMessage(WAKE);
    await f.bridge.runEnded(calling([['read', { path: 'C:/projetos/dentai-mono/a.ts' }]], 'Nada novo.'));
    assert.equal(sends().length, 1, 'an idle wake is logged');
    assert.equal(sends()[0]!.channel, 'wakes');
    assert.match(sends()[0]!.text, /^\*Wake\* \d\d:\d\d→\d\d:\d\d \(0 min, 0 passos\) · sem entrega\n\*Relato:\* Nada novo\.$/);

    f.bridge.sawUserMessage(WAKE);
    const wakeCalls = calling([['edit', { path: 'C:\\projetos\\Genexus18MCP\\src\\x.cs' }], ['bash', { command: 'cd C:/projetos/Genexus18MCP && gh pr merge 12 --squash' }],
      ['slack_send', { text: 'pronto', channel: 'genexus18mcp' }]], 'Corrigi.');
    wakeCalls.push(...['c0', 'c1', 'c2'].map(toolCallId => ({ role: 'toolResult', toolCallId, content: 'ok' } as unknown as AgentMessage)));
    await f.bridge.runEnded(wakeCalls);
    const log = sends().at(-1)!;
    assert.equal(sends().length, 2, 'one post per wake, and not in the repo channel as well');
    assert.equal(log.channel, 'wakes', 'logged even when the wake already used slack_send');
    assert.ok(log.text.includes('• Genexus18MCP: editou x.cs\n• Genexus18MCP: merge da PR #12\n• Slack: mensagem para #genexus18mcp\n*Relato:* Corrigi.'), log.text);

    f.bridge.sawUserMessage('typed at the terminal');
    await f.bridge.runEnded(calling([['edit', { path: 'C:/projetos/pi-optchat/x.ts' }]], 'ok'));
    assert.equal(sends().length, 2, 'only wakes are logged');
  } finally { f.close(); }
});

test('a quiet wake sends its text nowhere, and with no effect either it posts nothing; a quiet flag never silences an answer to the operator', async () => {
  const f = fixture([], {}, ['wakes']);
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string });
  try {
    f.bridge.sawUserMessage(WAKE);
    await f.bridge.runEnded(calling([['read', { path: 'C:/projetos/dentai-mono/a.ts' }]], '15/11 164386-: 17:12 wake heartbeat (machine notice, not user words)'), undefined, true);
    assert.equal(sends().length, 0);
    f.bridge.sawUserMessage(WAKE);
    await f.bridge.runEnded(calling([['self_reload', {}]], '15/11 164386-: 17:12 wake heartbeat (machine notice, not user words)'), undefined, true);
    assert.equal(sends().length, 1);
    assert.doesNotMatch(sends()[0]!.text, /Relato|164386/);
    assert.match(sends()[0]!.text, /pediu reload do Pi/);
    f.bridge.sawUserMessage(WAKE);
    await f.bridge.runEnded(replies('nada'), 'Continuação do worker não verificada.', true);
    assert.match(sends().at(-1)!.text, /Continuação do worker não verificada/, 'a failure warning is never hushed');
    const before = sends().length;
    f.bridge.sawUserMessage(`${SLACK_PREFIX}oi`);
    await f.bridge.runEnded(replies('Oi!'), undefined, true);
    assert.equal(sends().length, before + 1);
    assert.match(sends().at(-1)!.text, /Oi!/);
  } finally { f.close(); }
});

test('wakeEffects reads what ship, gh and git actually did, and marks the calls that failed', () => {
  const messages = [
    { role: 'assistant', content: [
      { type: 'toolCall', id: 's', name: 'bash', arguments: { command: 'cd C:/projetos/Genexus18MCP && ship -m x a.cs' } },
      { type: 'toolCall', id: 'c', name: 'bash', arguments: { command: 'cd C:/projetos/Genexus18MCP && gh issue comment 886 --body x' } },
      { type: 'toolCall', id: 'd', name: 'bash', arguments: { command: 'cd C:/projetos/Genexus18MCP && git push -q origin --delete fix/888' } },
      { type: 'toolCall', id: 'w', name: 'write', arguments: { path: 'C:/Users/me/AppData/Local/Temp/pr.md', content: 'x' } },
      { type: 'toolCall', id: 'r', name: 'read', arguments: { path: 'C:/projetos/Genexus18MCP/b.cs' } },
      { type: 'toolCall', id: 'k', name: 'commitments', arguments: { action: 'update', id: 'c_a0ae29', status: 'done' } },
    ] },
    { role: 'toolResult', toolCallId: 's', content: [{ type: 'text', text: 'status: queued\nbranch: fix/889\ncommit: "1004742"\npush: sent\npr: 895\nurl: "https://github.com/lennix1337/Genexus18MCP/pull/895"\n' }] },
    { role: 'toolResult', toolCallId: 'd', isError: true, content: [{ type: 'text', text: 'refused' }] },
    { role: 'toolResult', toolCallId: 'c', content: 'ok' },
    { role: 'toolResult', toolCallId: 'w', content: 'ok' },
    { role: 'toolResult', toolCallId: 'k', content: 'ok' },
  ];
  assert.deepEqual(wakeEffects(messages), [
    'fora dos projetos: editou `pr.md` (`+1 -0`)',
    'Genexus18MCP: ship: commit 1004742, <https://github.com/lennix1337/Genexus18MCP/pull/895|PR #895> (auto-merge na fila)',
    'Genexus18MCP: comentou na issue #886',
    'Genexus18MCP: apagou a branch remota fix/888 (falhou)',
    'compromisso c_a0ae29 fechado',
  ]);
});

test('a worker\'s branch shipped with crew accept is an effect of the wake: #wakes names its PR instead of "sem entrega"; a failed or uncertain accept is none', async () => {
  const accept = (id: string) => ({ role: 'assistant', content: [{ type: 'toolCall', id, name: 'crew', arguments: ACCEPT_CALL }] });
  const logged = (toolCallId: string, answer: { text: string; isError: boolean }) => ({ role: 'toolResult', toolCallId, isError: answer.isError, content: [{ type: 'text', text: answer.text }] });

  const accepted = await acceptResult(SHIPPED);
  const failed = await acceptResult(FAILED), uncertain = await acceptResult(UNCERTAIN);
  assert.deepEqual([accepted.isError, failed.isError, uncertain.isError], [false, true, false]);
  assert.match(failed.text, /ship failed \(exit 1\): gh recusou\nPR: https:\/\/github\.com\/acme\/app\/pull\/7$/, 'the error itself has a second line shaped like the PR line');
  assert.match(uncertain.text, /UNCERTAIN/);
  const effect = 'app: abriu <https://github.com/acme/app/pull/7|PR #7> (crew accept)';
  assert.deepEqual(wakeEffects([accept('a'), logged('a', accepted)]), [effect]);
  assert.deepEqual(wakeEffects([accept('f'), logged('f', failed), accept('u'), logged('u', uncertain), accept('n')]), []);
  assert.deepEqual(wakeEffects([{ role: 'assistant', content: [{ type: 'toolCall', id: 'v', name: 'crew', arguments: { action: 'read', project: 'harness' } }] }, logged('v', accepted)]), [], 'an accept answer under another crew action');

  const f = fixture([], {}, ['wakes']);
  const posts = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; channel?: string });
  try {
    f.bridge.sawUserMessage(WAKE);
    await f.bridge.runEnded([accept('a'), logged('a', accepted), ...replies('Entreguei o trabalho do worker.')] as unknown as AgentMessage[]);
    assert.equal(posts().at(-1)!.channel, 'wakes');
    assert.doesNotMatch(posts().at(-1)!.text, /sem entrega/);
    assert.ok(posts().at(-1)!.text.endsWith(`\n*Efeitos:*\n• ${effect}\n*Relato:* Entreguei o trabalho do worker.`), posts().at(-1)!.text);

    f.bridge.sawUserMessage(WAKE);
    await f.bridge.runEnded([accept('f'), logged('f', failed), ...replies('O aceite falhou.')] as unknown as AgentMessage[]);
    assert.equal(posts().length, 2);
    assert.match(posts().at(-1)!.text, / · sem entrega\n\*Relato:\* O aceite falhou\.$/);
  } finally { f.close(); }
});

test('wakeEffects ignores commands quoted in scripts, searches, heredocs and message bodies', () => {
  const commands = [
    `node -e "console.log('git push; gh pr merge 5; node scripts/ship.mjs')"`,
    `grep -n 'gh pr merge 7' test/autowatch.test.ts`,
    `python - <<'PY'\ncommand = 'git commit -m x; git push; gh pr merge 5'\nPY`,
    `git log --format='git push; gh pr merge 7'`,
    `gh issue comment 12 --body 'example: gh pr merge 7; git push'`,
    `git push origin main; gh pr merge 21 --squash`,
  ];
  const messages = commands.flatMap((command, i) => [
    { role: 'assistant', content: [{ type: 'toolCall', id: String(i), name: 'bash', arguments: { command } }] },
    { role: 'toolResult', toolCallId: String(i), content: [{ type: 'text', text: '[main abc1234] example output' }] },
  ]);
  assert.deepEqual(wakeEffects(messages), ['comentou na issue #12', 'push', 'merge da PR #21']);
});

test('wakeChannel: most-touched repo wins, unmapped work goes to the DM, a wake that already used slack_send is not repeated', () => {
  assert.equal(wakeChannel(calling([['edit', { path: 'C:/projetos/pi-goal-x/a.ts' }], ['write', { path: 'C:/projetos/pi-optchat/b.ts' }], ['edit', { path: 'C:/projetos/dentai-mono/c.ts' }]], 'x'), AREAS), 'harness');
  assert.equal(wakeChannel(calling([['edit', { path: 'C:/Users/me/.optchat/profiles/p/AGENTS.md' }]], 'x'), AREAS), null);
  assert.equal(wakeChannel(calling([['edit', { path: 'C:/projetos/dentai-mono/c.ts' }], ['slack_send', { text: 'pronto', channel: 'dentai' }]], 'x'), AREAS), undefined);
  assert.equal(wakeChannel(calling([['bash', { command: 'cd C:/projetos/dotfiles && gh pr create --fill' }]], 'x'), AREAS), 'harness');
});

test('wakeChannel: an issue comment delivers to its repo, and an evidence draft in local-validation belongs to no project', () => {

  const draft: [string, unknown] = ['write', { path: 'C:/projetos/local-validation/runs/gx-746/comment.md', content: 'x' }];
  const comment: [string, unknown] = ['bash', { command: 'cd C:/projetos/Genexus18MCP && gh issue comment 746 --body-file C:/projetos/local-validation/runs/gx-746/comment.md' }];
  assert.equal(wakeChannel(calling([draft, comment], 'x'), AREAS), 'genexus18mcp');
  assert.equal(wakeChannel(calling([draft], 'x'), AREAS), null, 'evidence alone is not harness work');
});

test('without a Slack chat in the service (404) the bridge backs off instead of polling every tick', async () => {
  const f = fixture();
  try {
    f.fail(new HttpError(404));
    await f.bridge.poll();
    const count = f.requests.length;
    f.advance(60_000);
    await f.bridge.poll();
    assert.equal(f.requests.length, count, 'still backing off');
    f.advance(5 * 60_000);
    f.fail();
    await f.bridge.poll();
    assert.equal(f.requests.length, count + 1);
    await assert.rejects(() => (f.fail(new HttpError(503)), f.bridge.send('x')), /bot token/);
  } finally { f.close(); }
});

test('a refused channel post says the channel may belong to another bot, not only that it is unconfigured', async () => {
  const f = fixture();
  try {
    f.fail(new HttpError(400));
    await assert.rejects(() => f.bridge.send('x', null, 'genexus18mcp'), /^Error: Unknown Slack channel "genexus18mcp".*slack\.channels/);
  } finally { f.close(); }
});

test('slack_send to a channel the service refuses lands in the DM with the channel named, so the message is not lost', async () => {
  const f = fixture();
  try {
    assert.equal((await f.bridge.report('**Feito**: correção na main.', 'ghost')).channel, null);
    const sends = f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; channel?: string });
    assert.equal(sends.length, 1, 'only the DM is recorded');
    assert.equal(sends[0]!.channel, undefined);
    assert.match(sends[0]!.text, /^\*#ghost\* \(esse canal não está configurado, então veio para cá\)\n\*\*Feito\*\*/);
  } finally { f.close(); }
});

test('slack_send raises HTTP 500 without retrying in the DM', async () => {
  const f = fixture();
  try {
    f.fail(new HttpError(500));
    await assert.rejects(() => f.bridge.report('x', 'dentai'), /Slack send failed \(HTTP 500\)/);
    assert.equal(f.requests.filter(r => r.path === '/v1/slack/send').length, 1);
  } finally { f.close(); }
});

test('an approval post is decided only by aprovar/negar in its own DM thread, once, before expiry', async () => {
  const f = fixture();
  try {
    const decisions: boolean[] = [];
    let live = true;
    const ask = (expires: number) => f.bridge.askApproval({ token: '1'.repeat(24), summary: 'git push origin main', label: 'push', expires, decide: approve => { decisions.push(approve); const was = live; live = false; return was; } });
    await ask(1_000_000 + 600_000);
    const post = f.requests.find(r => r.path === '/v1/slack/send')?.body as { text: string; threadTs: null; approval?: boolean };
    assert.match(post.text, /Aprovação pendente.*push: git push origin main/s);
    assert.equal(post.approval, true, 'the post carries the Aprovar/Negar buttons');

    f.inbox.push({ seq: 1, ts: '2.0', thread: null, text: 'aprovar' }, { seq: 2, ts: '3.0', thread: '9.9', text: 'aprovar' });
    assert.equal(await f.bridge.poll(), 2);
    assert.deepEqual(decisions, [], 'a bare "aprovar" outside the approval thread approves nothing');
    f.inbox.push({ seq: 3, ts: '4.0', thread: '1.1', text: 'Aprovar' });
    await f.bridge.poll();
    assert.deepEqual(decisions, [true]);
    assert.match(f.sent.at(-1)!.text, /^\[Slack\] \(aprovação\) O operador aprovou no celular: git push origin main/);
    assert.deepEqual(f.requests.at(-1)!.body, { text: 'Aprovado: git push origin main. Vou rodar agora.', threadTs: '1.1' });
    f.inbox.push({ seq: 4, ts: '5.0', thread: '1.1', text: 'aprovar' });
    const before = f.sent.length;
    await f.bridge.poll();
    assert.deepEqual(decisions, [true], 'a decided post is forgotten: a second reply is an ordinary message');
    assert.equal(f.sent.length, before + 1);
  } finally { f.close(); }
});

test('an approval post shows the whole command in a code block', async () => {
  const f = fixture();
  try {
    const detail = `bash (em /repo):\nssh prod "psql -c 'SELECT ${'x, '.repeat(80)}y'"`;
    await f.bridge.askApproval({ token: '5'.repeat(24), summary: 'ssh prod "psql…', detail, label: 'production-write', expires: 1_000_000 + 600_000, decide: () => true });
    const post = f.requests.find(r => r.path === '/v1/slack/send')?.body as { text: string };
    assert.ok(post.text.includes(`\`\`\`${detail}\`\`\``), 'the full invocation, untruncated');
  } finally { f.close(); }
});

test('an approval still reaches Slack, without buttons, when the service predates them', async () => {
  const f = fixture();
  try {
    let refused = 0;
    const original = (f.bridge as unknown as { options: { request: (...args: unknown[]) => Promise<unknown> } }).options.request;
    (f.bridge as unknown as { options: { request: (...args: unknown[]) => Promise<unknown> } }).options.request = async (owner, path, body) => {
      if ((body as { approval?: boolean })?.approval) { refused++; throw new HttpError(400); }
      return original(owner, path, body);
    };
    await f.bridge.askApproval({ token: '2'.repeat(24), summary: 'git push', label: 'push', expires: 1_000_000 + 600_000, decide: () => true });
    assert.equal(refused, 1);
    const plain = f.requests.find(r => r.path === '/v1/slack/send')?.body as { text: string; approval?: boolean };
    assert.match(plain.text, /responda \*aprovar\* ou \*negar\*/i);
    assert.equal(plain.approval, undefined);
    f.inbox.push({ seq: 1, ts: '4.0', thread: '1.1', text: 'aprovar' });
    await f.bridge.poll();
    assert.match(f.sent.at(-1)!.text, /aprovou no celular/);
  } finally { f.close(); }
});

test('negar drops the call, and an expired approval decides nothing', async () => {
  const f = fixture();
  try {
    const decisions: boolean[] = [];
    await f.bridge.askApproval({ token: '3'.repeat(24), summary: 'npm publish', label: 'publish', expires: 1_000_000 + 60_000, decide: approve => (decisions.push(approve), true) });
    f.inbox.push({ seq: 1, ts: '2.0', thread: '1.1', text: 'negar' });
    await f.bridge.poll();
    assert.deepEqual(decisions, [false]);
    assert.match(f.sent.at(-1)!.text, /negou no celular: npm publish\. Não rode/);
    await f.bridge.askApproval({ token: '4'.repeat(24), summary: 'deploy', label: 'deploy', expires: 1_000_000 + 60_000, decide: approve => (decisions.push(approve), true) });
    f.advance(120_000);
    f.inbox.push({ seq: 2, ts: '3.0', thread: '1.1', text: 'sim' });
    await f.bridge.poll();
    assert.deepEqual(decisions, [false], 'expired: decide is never called');
    assert.match((f.requests.at(-1)!.body as { text: string }).text, /expirou/);
  } finally { f.close(); }
});

test('an approval decided at the terminal rewrites its Slack post without buttons, and its thread no longer decides', async () => {

  const f = fixture();
  try {
    const decisions: boolean[] = [];
    await f.bridge.askApproval({ token: 'a'.repeat(24), summary: 'git worktree remove x', label: 'discard', expires: 1_000_000 + 600_000, decide: approve => (decisions.push(approve), true) });
    await f.bridge.settled('a'.repeat(24), 'approved');
    assert.deepEqual(f.requests.at(-1), { path: '/v1/slack/update', body: { channel: 'D1', ts: '1.1', text: '\u2705 *Aprovado no terminal* \u00b7 discard: git worktree remove x' } });
    f.inbox.push({ seq: 1, ts: '2.0', thread: '1.1', text: 'aprovar' });
    await f.bridge.poll();
    assert.deepEqual(decisions, [], 'a post already decided at the terminal decides nothing');
    const count = f.requests.length;
    await f.bridge.settled('a'.repeat(24), 'denied');
    assert.equal(f.requests.length, count, 'settled once');

    await f.bridge.askApproval({ token: 'b'.repeat(24), summary: 'npm publish', label: 'publish', expires: 1_000_000 + 600_000, decide: () => true });
    await f.bridge.settled('b'.repeat(24), 'denied');
    assert.match((f.requests.at(-1)!.body as { text: string }).text, /^\u{1f6ab} \*Negado no terminal\* \u00b7 publish: npm publish$/u);
    await f.bridge.askApproval({ token: 'c'.repeat(24), summary: 'rm x', label: 'delete', expires: 1_000_000 + 600_000, decide: () => true });
    await f.bridge.settled('c'.repeat(24), 'superseded');
    assert.match((f.requests.at(-1)!.body as { text: string }).text, /Substitu\u00edda/);

    await f.bridge.askApproval({ token: 'd'.repeat(24), summary: 'deploy', label: 'deploy', expires: 1_000_000 + 600_000, decide: () => true });
    await f.bridge.settled('d'.repeat(24), 'approved', 'WhatsApp');
    assert.match((f.requests.at(-1)!.body as { text: string }).text, /^\u2705 \*Aprovado no WhatsApp\* \u00b7 deploy: deploy$/u);
  } finally { f.close(); }
});

test('an approval post nobody decided says it expired when its time runs out', async () => {
  const f = fixture();
  try {
    await f.bridge.askApproval({ token: 'd'.repeat(24), summary: 'deploy', label: 'deploy', expires: 1_000_000 + 60_000, decide: () => true });
    assert.equal(f.timers.length, 1);
    assert.equal(f.timers[0].ms, 60_000);
    f.advance(60_000);
    f.timers[0].run();
    await f.bridge.idle();
    assert.match((f.requests.at(-1)!.body as { text: string }).text, /^\u231b \*Expirou sem decis\u00e3o\* \u00b7 deploy: deploy$/u);
  } finally { f.close(); }
});

test('a decision that cannot rewrite the post (a service without update) is said in its thread instead', async () => {
  const f = fixture();
  try {
    await f.bridge.askApproval({ token: 'e'.repeat(24), summary: 'git push', label: 'push', expires: 1_000_000 + 600_000, decide: () => true });
    const original = (f.bridge as unknown as { options: { request: (...args: unknown[]) => Promise<unknown> } }).options.request;
    (f.bridge as unknown as { options: { request: (...args: unknown[]) => Promise<unknown> } }).options.request = async (owner, path, body) => {
      if (path === '/v1/slack/update') throw new HttpError(404);
      return original(owner, path, body);
    };
    await f.bridge.settled('e'.repeat(24), 'approved');
    assert.deepEqual(f.requests.at(-1), { path: '/v1/slack/send', body: { text: '\u2705 *Aprovado no terminal* \u00b7 push: git push', threadTs: '1.1' } });
  } finally { f.close(); }
});

test('aprovar in the thread also rewrites the post, so its buttons cannot be pressed afterwards', async () => {
  const f = fixture();
  try {
    await f.bridge.askApproval({ token: 'f'.repeat(24), summary: 'git push', label: 'push', expires: 1_000_000 + 600_000, decide: () => true });
    f.inbox.push({ seq: 1, ts: '2.0', thread: '1.1', text: 'aprovar' });
    await f.bridge.poll();
    const update = f.requests.find(r => r.path === '/v1/slack/update');
    assert.deepEqual(update?.body, { channel: 'D1', ts: '1.1', text: '\u2705 *Aprovado no Slack* \u00b7 push: git push' });
  } finally { f.close(); }
});

test('posts with a topic open a message once, then reply in its thread; the sent hook sees every post', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-topic-'));
  const bodies: unknown[] = [], logged: [string | null, string][] = [];
  let ts = 0;
  const bridge = new SlackBridge({ sendUserMessage: () => {} }, () => ({ dir, name: 'p' }), {
    request: async (_o, _path, body) => { bodies.push(body); return { parts: 1, ts: `${++ts}.0` }; }, sent: (channel, text) => logged.push([channel, text]) });
  try {
    await bridge.post('PR aberto', 'harness', 'pr:x#1');
    await bridge.post('CI verde', 'harness', 'pr:x#1');
    await bridge.post('outro', 'harness', 'pr:x#2');
    await bridge.post('sem tópico', 'dentai');
    assert.deepEqual(bodies, [
      { text: 'PR aberto', threadTs: null, channel: 'harness' },
      { text: 'CI verde', threadTs: '1.0', channel: 'harness' },
      { text: 'outro', threadTs: null, channel: 'harness' },
      { text: 'sem tópico', threadTs: null, channel: 'dentai' },
    ]);
    assert.deepEqual(logged.map(l => l[0]), ['harness', 'harness', 'harness', 'dentai']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});



test('slack_send replies in a topic thread also show in the conversation; automatic topic posts stay in the thread', async () => {
  const f = fixture();
  try {
    await f.bridge.report('Retro rodando.', undefined, 'retro-0311');
    await f.bridge.report('Retro feita.', undefined, 'retro-0311');
    await f.bridge.post('CI verde', 'harness', 'pr:x#1');
    await f.bridge.post('mergeado', 'harness', 'pr:x#1');
    assert.deepEqual(sendsOf(f), [
      { text: 'Retro rodando.', threadTs: null },
      { text: 'Retro feita.', threadTs: '1.1', broadcast: true },
      { text: 'CI verde', threadTs: null, channel: 'harness' },
      { text: 'mergeado', threadTs: '1.1', channel: 'harness' },
    ]);
  } finally { f.close(); }
});

test('slack_send files go under the post, in its thread and channel', async () => {
  const f = fixture();
  try {
    await f.bridge.report('Prévias prontas', 'dentai', 'vitrine', ['C:/x/a.png', 'C:/x/b.png']);
    await f.bridge.report('Segunda', 'dentai', 'vitrine', ['C:/x/c.png']);
    const uploads = bodiesFor<{ path: string; threadTs: string; channel?: string }>('/v1/slack/upload')(f);
    assert.deepEqual(uploads, [
      { path: 'C:/x/a.png', threadTs: '1.1', channel: 'dentai' },
      { path: 'C:/x/b.png', threadTs: '1.1', channel: 'dentai' },
      { path: 'C:/x/c.png', threadTs: '1.1', channel: 'dentai' },
    ]);
  } finally { f.close(); }
});

test('a refused file reports that the message itself was sent', async () => {
  const f = fixture([], { request: async (_o: unknown, path: string) => { if (path === '/v1/slack/upload') throw new HttpError(502); return { parts: 1, ts: '1.1' }; } });
  try {
    await assert.rejects(f.bridge.report('Prévia', 'dentai', undefined, ['C:/x/.env']), /The message was sent, but the file C:\/x\/\.env was not.*files:write/);
  } finally { f.close(); }
});

test('slack_send without a channel goes to the channel of the work: its topic, else the repos the run touched; dm keeps the DM', async () => {
  const f = fixture();
  try {
    f.bridge.runStarted();
    assert.equal((await f.bridge.report('Link da Alex: https://x', undefined, 'dentai-tunnel-alex')).channel, 'dentai');
    f.bridge.toolStarted('bash', { command: 'cd C:/projetos/pi-optchat && git status' });
    f.bridge.toolStarted('edit', { path: 'C:/projetos/pi-optchat/src/a.ts' });
    assert.equal((await f.bridge.report('PR aberto')).channel, 'harness');
    assert.equal((await f.bridge.report('Preciso da sua decisão', 'dm')).channel, null);
    assert.equal((await f.bridge.report('Em #dentai', 'dentai')).channel, 'dentai');
    f.bridge.runStarted();
    assert.equal((await f.bridge.report('Sem projeto')).channel, null, 'a new run forgets the repos of the last one');
  } finally { f.close(); }
});

test('slack_send without a channel during a run started by his DM answers in that DM, whatever the repos', async () => {
  const f = fixture([{ seq: 1, ts: '1793000000.000100', thread: null, text: 'como ta a alex?', channel: 'D0OWNER' } as never]);
  try {
    await f.bridge.poll();
    f.bridge.runStarted();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolStarted('bash', { command: 'cd C:/projetos/dentai-mono && git status' });
    assert.equal((await f.bridge.report('Etapa 1 feita.')).channel, null);
  } finally { f.close(); }
});

test('a DM stays in the inbox while the chat cannot take it, and arrives once it can', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-'));
  const sent: string[] = [], requests: string[] = [];
  let accepting = false;
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { sent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    accepting: () => accepting,
    request: async (_owner, path) => { requests.push(path); return { messages: [{ seq: 1, ts: '1.0', thread: null, text: 'ainda aí?' }] }; },
  });
  try {
    assert.equal(await bridge.poll(), 0);
    assert.deepEqual(requests, [], 'the inbox is not even read while the chat drops what it is handed');
    assert.throws(() => readFileSync(join(dir, 'slack-cursor.json'), 'utf8'), 'no cursor was written');
    accepting = true;
    assert.equal(await bridge.poll(), 1);
    assert.deepEqual(sent, [`${SLACK_PREFIX}ainda aí?\n\n${budgetNote(100)}`]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'slack-cursor.json'), 'utf8')), { seq: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a poll pass that throws is retried and said once, not left as an unhandled rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-'));
  const warned: string[] = [], sent: string[] = [];
  let refuse = true;
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { if (refuse) throw new Error('chat is closing'); sent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    intervalMs: 5, warn: text => warned.push(text),
    request: async () => ({ messages: [{ seq: 1, ts: '1.0', thread: null, text: 'oi' }] }),
  });
  try {
    bridge.start();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(warned, ['Slack inbox pass failed; it retries: chat is closing'], 'the same failure is said once');
    refuse = false;
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(sent, [`${SLACK_PREFIX}oi\n\n${budgetNote(100)}`], 'the next pass delivers it');
  } finally { bridge.stop(); rmSync(dir, { recursive: true, force: true }); }
});


test('a DM gets 👀 when it reaches the chat and ✅ when the answer goes out; the App Home shows working, then free', async () => {
  const f = fixture([{ seq: 1, ts: '1793000000.000100', thread: null, text: 'faz o deploy', channel: 'D0OWNER' } as never]);
  try {
    await f.bridge.poll();
    f.bridge.runStarted();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    await settle();
    await f.bridge.runEnded(replies('Feito.'));
    await new Promise(done => setImmediate(done));
    const reacts = f.requests.filter(r => r.path === '/v1/slack/react').map(r => r.body);
    assert.deepEqual(reacts, [
      { channel: 'D0OWNER', ts: '1793000000.000100', name: 'eyes', remove: false },
      { channel: 'D0OWNER', ts: '1793000000.000100', name: 'eyes', remove: true },
      { channel: 'D0OWNER', ts: '1793000000.000100', name: 'white_check_mark', remove: false },
    ]);
    assert.ok(f.homes.some(home => /Trabalhando\*: faz o deploy/.test(home.jarvis) && home.working));
    assert.match(f.homes.at(-1)!.jarvis, /^🟢 \*Livre\*/);
  } finally { f.close(); }
});

test('progress posted with slack_send during a Slack-started run goes in the thread of his message; the answer closes it, broadcast', async () => {
  const f = fixture([{ seq: 1, ts: '1793000000.000100', thread: null, text: 'migra o banco', channel: 'D0OWNER' } as never]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    await f.bridge.report('Etapa 1 de 3 feita.', 'dm');
    await f.bridge.runEnded(replies('Migração concluída.'));
    const sends = f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body);
    assert.deepEqual(sends, [
      { text: 'Etapa 1 de 3 feita.', threadTs: '1793000000.000100', broadcast: true },
      { text: 'Migração concluída.', threadTs: '1793000000.000100', broadcast: true },
    ]);
  } finally { f.close(); }
});

test('files he sends are saved and pointed to; Slack links he pastes are read and quoted; failures are said, not hidden', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-'));
  const sent: string[] = [];
  const inbox = [{ seq: 1, ts: '1793000000.000100', thread: null, channel: 'D0OWNER', text: 've isso https://lennix.slack.com/archives/C0GERAL/p1793000000123456 e https://lennix.slack.com/archives/C0PRIV/p1793000000999999',
    files: [{ id: 'F1', name: 'audio.m4a', mimetype: 'audio/mp4', url: 'https://files.slack.com/a' }, { id: 'F2', name: 'tela.png', mimetype: 'image/png', url: 'https://files.slack.com/b' }] }];
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { sent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    request: async (_o, path, body: any) => {
      if (path.startsWith('/v1/slack/inbox')) return { messages: inbox };
      if (path === '/v1/slack/download') { if (body.fileId === 'F2') throw new Error('slack_file_forbidden'); return { path: `C:/x/${body.fileId === 'F1' ? 'audio.m4a' : body.fileId}` }; }
      if (path === '/v1/slack/fetch') { if (body.channel === 'C0PRIV') throw new Error('not_in_channel'); return { user: 'U0ALICE', text: 'o servidor caiu' }; }
      return { ok: true };
    },
  });
  try {
    await bridge.poll();
    const text = sent[0]!;
    assert.match(text, /audio\.m4a \[audio\/mp4\]: C:\/x\/audio\.m4a \(transcrição local falhou: /);
    assert.match(text, /tela\.png \[image\/png\]: não baixou \(slack_file_forbidden\)/);
    assert.match(text, /Mensagem linkada \(<@U0ALICE> em <#C0GERAL>\):\n> o servidor caiu/);
    assert.match(text, /<#C0PRIV>: não consegui ler \(not_in_channel/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a reply in a thread carries the message that opened it, so the answer keeps that subject; a failed read says why', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-'));
  const sent: string[] = [];
  const fetched: unknown[] = [];
  const inbox = [
    { seq: 1, ts: '1793000000.000200', thread: '1793000000.000100', channel: 'D0OWNER', text: 'ficou bom?' },
    { seq: 2, ts: '1793000000.000400', thread: '1793000000.000300', channel: 'D0OWNER', text: 'e esse?' },
    { seq: 3, ts: '1793000000.000500', thread: null, channel: 'D0OWNER', text: 'mensagem solta' },
  ];
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { sent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    request: async (_o, path, body: any) => {
      if (path.startsWith('/v1/slack/inbox')) return { messages: inbox };
      if (path === '/v1/slack/fetch') { fetched.push(body); if (body.ts === '1793000000.000300') throw new Error('message_not_found'); return { user: 'U0BOT', text: 'Atualizei o CV no Drive.\nSertrading no topo.' }; }
      return { ok: true };
    },
  });
  try {
    await bridge.poll();
    assert.deepEqual(fetched, [{ channel: 'D0OWNER', ts: '1793000000.000100', thread: '1793000000.000100' }, { channel: 'D0OWNER', ts: '1793000000.000300', thread: '1793000000.000300' }]);
    assert.match(sent[0]!, /^\[Slack\] ficou bom\?\n\nEm resposta à thread que começa com \(<@U0BOT>\); o assunto dele é este:\n> Atualizei o CV no Drive\.\n> Sertrading no topo\./);
    assert.match(sent[1]!, /Em resposta a uma thread; não consegui ler a mensagem que a abriu \(message_not_found\)/);
    assert.doesNotMatch(sent[2]!, /Em resposta/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a voice note he sends arrives transcribed; a failed transcription says why and keeps the file path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-'));
  const sent: string[] = [];
  const inbox = [{ seq: 1, ts: '1793000000.000100', thread: null, channel: 'D0OWNER', text: '',
    files: [{ id: 'F1', name: 'audio.m4a', mimetype: 'audio/mp4', url: 'https://files.slack.com/a' }, { id: 'F2', name: 'ruido.webm', mimetype: 'audio/webm', url: 'https://files.slack.com/b' }] }];
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { sent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    request: async (_o, path, body: any) => {
      if (path.startsWith('/v1/slack/inbox')) return { messages: inbox };
      if (path === '/v1/slack/download') return { path: `/tmp/x/${body.fileId === 'F1' ? 'audio.m4a' : 'ruido.webm'}` };
      return { ok: true };
    },
    transcribe: async path => { if (path.endsWith('.webm')) throw new Error('modelo ausente'); return ' faz o deploy da landing \n'; },
  });
  try {
    await bridge.poll();
    const text = sent[0]!;
    assert.match(text, /audio\.m4a \[audio\/mp4\]: \/tmp\/x\/audio\.m4a\n {2}Transcrição: "faz o deploy da landing"/);
    assert.match(text, /ruido\.webm \[audio\/webm\]: \/tmp\/x\/ruido\.webm \(transcrição local falhou: modelo ausente\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('App Home: a run typed in the terminal shows what was asked and since when, and a secret he pasted never reaches the screen or the disk', async () => {
  const f = fixture();
  try {
    f.bridge.setWaiting(() => [{ text: 'Rotacionar a chave do DentAI', ask: 'Só você tem acesso', since: 40_000 }]);
    f.bridge.runStarted();
    f.bridge.sawUserMessage('usa Authorization: Bearer tok_live_9876543210fedcbaABCDEF no deploy');
    await settle();
    const { jarvis, working, items } = f.homes.at(-1)!;
    assert.match(jarvis, /^🔵 \*Trabalhando\*: usa Authorization: Bearer \[segredo:bearer\]/);
    assert.match(jarvis, /<!date\^1000\^Começou \{ago\}\|Começou às \d\d:\d\d>/, 'the phone counts the age, so it never stands still');
    assert.equal(working, true);
    assert.deepEqual(items.map(item => item.title), ['Rotacionar a chave do DentAI']);
    f.bridge.toolStarted('read', { path: 'a.ts' });
    await f.bridge.runEnded(replies('Pronto.'));
    await settle();
    assert.match(f.homes.at(-1)!.jarvis, /^🟢 \*Livre\*\. <!date\^1000\^Terminou o último trabalho \{ago\}/);
    assert.equal(readDay(f.dir, 1_000_000).length, 1, 'a reload reads the day back');
    assert.doesNotMatch(readFileSync(join(f.dir, 'home-day.json'), 'utf8'), /deploy|tok_live|segredo/);
  } finally { f.close(); }
});

test('App Home: a run that a notice started shows as work too, and counts in the day', async () => {
  const f = fixture();
  try {
    f.bridge.runStarted();
    f.bridge.sawReportNotice('[gitwatch] o/r #57 MERGED');
    f.bridge.toolStarted('bash', { command: 'gh pr view 57' });
    await settle();
    assert.match(f.homes.at(-1)!.jarvis, /^🔵 \*Trabalhando\* em avisos que chegaram/);
    await f.bridge.runEnded(replies('Conferido.'));
    assert.equal(readDay(f.dir, 1_000_000).length, 1);
  } finally { f.close(); }
});

test('App Home: it goes out with the first inbox read, then every three minutes with nothing new, and at once when he taps Atualizar', async () => {
  const f = fixture([{ seq: 1, ts: '1.0', thread: null, text: 'atualizar', channel: 'home' }]);
  try {
    f.inbox.length = 0;
    await f.bridge.poll(); await settle();
    f.advance(60_000); await f.bridge.poll(); await settle();
    assert.equal(f.homes.length, 1);
    f.advance(120_000); await f.bridge.poll(); await settle();
    assert.equal(f.homes.length, 2);
    f.inbox.push({ seq: 1, ts: '1.0', thread: null, text: 'atualizar', channel: 'home' });
    assert.equal(await f.bridge.poll(), 0); await settle();
    assert.equal(f.homes.length, 3);
    assert.deepEqual([f.sent.length, f.requests.filter(r => r.path === '/v1/slack/send').length], [0, 0], 'no DM, and the chat never sees the tap');
  } finally { f.close(); }
});


const bodiesFor = <T,>(path: string) => (f: ReturnType<typeof fixture>) => f.requests.filter(r => r.path === path).map(r => r.body as T);

test('App Home buttons: Parar while working, Aprovar naming the waiting post, and its tap decides that call', async () => {
  const f = fixture([{ seq: 1, ts: '9.0', thread: '1.1', text: 'aprovar', channelName: null }]);
  let ran = 0;
  const last = async () => { await settle(); return f.homes.at(-1)!; };
  try {
    f.bridge.runStarted();
    f.bridge.sawUserMessage('faz o deploy');
    assert.deepEqual([(await last()).working, (await last()).items], [true, []]);
    await f.bridge.askApproval({ token: 't1', label: 'bash', summary: 'git push --force', expires: 1_000_000 + 600_000, decide: () => (ran++, true) });
    assert.deepEqual((await last()).items.map(({ title, approval }) => [title, approval]), [['Aprovar: git push --force', '1.1']], 'the Home offers Aprovar for the waiting post');
    assert.equal(await f.bridge.poll(), 0, 'a Home tap arrives as aprovar in the thread of that post');
    assert.equal(ran, 1);
    assert.deepEqual((await last()).items, [], 'decided: the button goes away');
    await f.bridge.runEnded(replies('ok'));
    assert.equal((await last()).working, false, 'free: no Parar');
  } finally { f.close(); }
});

test('parar from the DM or the Home stops the run in progress; idle says there was nothing', async () => {
  let running = true, stopped = 0;
  const f = fixture([{ seq: 1, ts: '1.0', thread: null, text: 'parar' }, { seq: 2, ts: '2.0', thread: null, text: 'parar' }],
    { abort: () => { if (!running) return false; running = false; stopped++; return true; } });
  try {
    await f.bridge.poll();
    assert.equal(stopped, 1);
    const replies$ = f.requests.filter(r => r.path === '/v1/slack/send').map(r => (r.body as { text: string }).text);
    assert.match(replies$[0]!, /Parei/);
    assert.match(replies$[1]!, /Nada rodando/);
    assert.equal(f.sent.length, 0, 'the agent never sees it');
  } finally { f.close(); }
});

test('Home request allows enough time for a bounded render and file upload', async () => {
  const bridge = await import('../src/slack-bridge.ts');
  assert.equal(bridge.slackRequestTimeout('/v1/slack/home'), 120_000);
  assert.equal(bridge.slackRequestTimeout('/v1/slack/send'), 20_000);
});

test('App Home: a service older than this view refuses it, and the warning says what to do, once', async () => {
  const warnings: string[] = [];
  const f = fixture([], { warn: (m: string) => warnings.push(m), request: async (_o: unknown, path: string) => {
    if (path === '/v1/slack/home') throw new HttpError(400);
    return { parts: 1, ts: '1.1', channel: 'D1' };
  } });
  try {
    f.bridge.runStarted();
    f.bridge.sawUserMessage('oi');
    await settle();
    f.bridge.sawUserMessage('[Slack] de novo');
    await settle();
    assert.equal(warnings.filter(w => /Restart it/.test(w)).length, 1);
  } finally { f.close(); }
});

test('App Home keeps the newest visible state when an older publication is delayed', async () => {
  const pending: { body: HomeBody; finish: (error?: Error) => void }[] = [], warnings: string[] = [];
  let visible: HomeBody | undefined;
  const f = fixture([], { warn: (m: string) => warnings.push(m), request: async (_owner: unknown, path: string, body: HomeBody) => {
    if (path !== '/v1/slack/home') return { parts: 1, ts: '1.1', channel: 'D1' };
    return new Promise((resolve, reject) => pending.push({ body, finish: error => { if (error) return reject(error); visible = body; resolve({}); } }));
  } });
  try {
    f.bridge.sawUserMessage('primeiro trabalho');
    await settle();
    await f.bridge.runEnded(replies('ok'));
    f.bridge.sawUserMessage('segundo trabalho');
    await settle();
    assert.equal(pending.length, 1, 'a later publication waits for the one in flight');
    pending[0]!.finish(new Error('Slack timeout'));
    await settle(); await settle();
    assert.equal(pending.length, 2, 'one more goes out after the first ends, even a failed one, however much changed meanwhile');
    pending[1]!.finish();
    await settle(); await settle();
    assert.equal(pending.length, 2);
    assert.match(visible!.jarvis, /segundo trabalho/);
    assert.equal(warnings.length, 1);
  } finally { f.close(); }
});

test('App Home: a publish that fails for another reason is said once, not swallowed', async () => {
  const warnings: string[] = [];
  const f = fixture([], { warn: (m: string) => warnings.push(m), request: async (_o: unknown, path: string) => {
    if (path === '/v1/slack/home') throw new HttpError(502);
    return { parts: 1, ts: '1.1', channel: 'D1' };
  } });
  try {
    f.bridge.runStarted();
    f.bridge.sawUserMessage('oi');
    f.bridge.sawUserMessage('[Slack] de novo');
    await new Promise(done => setTimeout(done, 10));
    assert.equal(warnings.filter(w => /App Home not published/.test(w)).length, 1);
  } finally { f.close(); }
});

test('App Home: a profile without the assistant publishes nothing and warns nothing', async () => {
  const warnings: string[] = [];
  const f = fixture([], { warn: (m: string) => warnings.push(m), request: async (_o: unknown, path: string) => {
    if (path === '/v1/slack/home') throw new Error('Assistant disabled. Add assistant.json to the active profile to enable it.');
    return { parts: 1, ts: '1.1', channel: 'D1' };
  } });
  try {
    f.bridge.runStarted();
    f.bridge.sawUserMessage('oi');
    await new Promise(done => setTimeout(done, 10));
    assert.deepEqual(warnings.filter(w => /App Home/.test(w)), []);
  } finally { f.close(); }
});

test('App Home: default request skips missionHome, waiting, and readWork when assistant.json is absent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-home-disabled-'));
  const marker = join(dir, 'mission-ran');
  const warnings: string[] = [];
  let itemsReads = 0, waitingReads = 0;
  try {
    writeFileSync(join(dir, 'mission.md'), `Goal: Test.\nHome: \`node -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')"\`\n`);
    const bridge = new SlackBridge({ sendUserMessage: (() => {}) as never }, () => ({ dir, name: 'p', bot: false }), {
      warn: m => warnings.push(m),
      items: () => { itemsReads++; return { prs: [], commitments: [] }; },
    });
    bridge.setWaiting(() => { waitingReads++; return []; });
    bridge.runStarted();
    bridge.sawUserMessage('oi');
    bridge.toolStarted('bash', { command: 'echo hi' });
    await bridge.runEnded(replies('feito'));
    bridge.modelSelected();
    await new Promise(done => setTimeout(done, 30));
    assert.equal(itemsReads, 0);
    assert.equal(waitingReads, 0);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(warnings, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('App Home: Assistant disabled latches per profile and resumes on profile switch or start()', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'slack-home-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'slack-home-b-'));
  const warnings: string[] = [], homes: HomeBody[] = [];
  let owner = { dir: dirA, name: 'a', bot: false };
  let disabled = true, homeCalls = 0, itemsReads = 0, waitingReads = 0;
  try {
    const bridge = new SlackBridge({ sendUserMessage: (() => {}) as never }, () => owner, {
      warn: m => warnings.push(m),
      schedule: () => {},
      items: () => { itemsReads++; return { prs: [], commitments: [] }; },
      request: async (_o, path, body) => {
        if (path === '/v1/slack/home') {
          homeCalls++;
          if (disabled) throw new Error('Assistant disabled. Add assistant.json to the active profile to enable it.');
          homes.push(body as HomeBody);
          return { ok: true };
        }
        return { messages: [] };
      },
    });
    bridge.setWaiting(() => { waitingReads++; return []; });

    bridge.sawUserMessage('primeiro turno');
    await settle(); await settle();
    assert.equal(homeCalls, 1);
    assert.equal(itemsReads, 1);
    assert.equal(waitingReads, 1);

    await bridge.runEnded(replies('ok'));
    bridge.sawUserMessage('segundo turno');
    bridge.modelSelected();
    await settle(); await settle();
    assert.equal(homeCalls, 1);
    assert.equal(itemsReads, 1);
    assert.equal(waitingReads, 1);
    assert.deepEqual(warnings, []);

    owner = { dir: dirB, name: 'b', bot: false };
    disabled = false;
    bridge.modelSelected();
    await settle(); await settle();
    assert.equal(homeCalls, 2);
    assert.equal(homes.length, 1);
    assert.deepEqual(warnings, []);

    owner = { dir: dirA, name: 'a', bot: false };
    disabled = true;
    bridge.modelSelected();
    await settle(); await settle();
    assert.equal(homeCalls, 3);

    disabled = false;
    bridge.start();
    bridge.stop();
    bridge.modelSelected();
    await settle(); await settle();
    assert.equal(homeCalls, 4);
    assert.equal(homes.length, 2);
    assert.deepEqual(warnings, []);
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});


function slowEnrichment(ms: number) {
  let inFlight = 0, peak = 0;
  const request = async (_o: unknown, path: string, body: any) => {
    if (path === '/v1/slack/react' || path === '/v1/slack/home') return { ok: true };
    if (path.startsWith('/v1/slack/inbox')) return { messages: [] };
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, ms));
    inFlight--;
    if (path === '/v1/slack/download') return { path: `C:/x/${String(body.fileId).toLowerCase()}.png` };
    return { user: 'U0ALICE', text: `texto de ${body.ts}` };
  };
  return { request, peak: () => peak };
}

test('the files and linked messages of one Slack message are read at the same time, and listed in the order sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-'));
  const sent: string[] = [];
  const slow = slowEnrichment(60);
  const files = ['a.png', 'b.png', 'c.png'].map((name, i) => ({ id: `F${i}`, name, mimetype: 'image/png', url: `https://files.slack.com/${name}` }));
  const inbox = [{ seq: 1, ts: '1793000000.000100', thread: null, channel: 'D0OWNER',
    text: 'veja https://lennix.slack.com/archives/C0GERAL/p1793000000123456 e https://lennix.slack.com/archives/C0GERAL/p1793000000999999', files }];
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { sent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    request: async (o, path, body: any) => path.startsWith('/v1/slack/inbox') ? { messages: inbox } : slow.request(o, path, body),
  });
  try {
    await bridge.poll();
    assert.equal(slow.peak(), 5, 'three downloads and two fetches were in flight together');
    const text = sent[0]!;
    assert.ok(text.indexOf('a.png') < text.indexOf('b.png') && text.indexOf('b.png') < text.indexOf('c.png'), 'attachments keep the order he sent');
    assert.ok(text.indexOf('Anexos') < text.indexOf('Mensagem linkada'), 'attachments come before the quotes, as before');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a message with many files reads them a few at a time, not all at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-'));
  const slow = slowEnrichment(40);
  const files = Array.from({ length: 9 }, (_, i) => ({ id: `F${i}`, name: `f${i}.png`, mimetype: 'image/png', url: `https://files.slack.com/f${i}` }));
  const inbox = [{ seq: 1, ts: '1793000000.000100', thread: null, channel: 'D0OWNER', text: 'nove prints', files }];
  const sent: string[] = [];
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { sent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    request: async (o, path, body: any) => path.startsWith('/v1/slack/inbox') ? { messages: inbox } : slow.request(o, path, body),
  });
  try {
    await bridge.poll();
    assert.equal(slow.peak(), 4, 'at most four downloads at once');
    for (let i = 0; i < 9; i++) assert.ok(sent[0]!.includes(`- f${i}.png [image/png]: C:/x/f${i}.png`), `file ${i} is listed`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('long poll: an assistant that refuses wait= gets plain polls at once, with no back-off', async () => {
  const inbox = [{ seq: 1, ts: '1.1', thread: null, text: 'oi' }];
  const seen: string[] = [];
  const f = fixture(inbox, { request: async (_owner: unknown, path: string) => {
    seen.push(path);
    if (path.includes('wait=')) throw new HttpError(400);
    return { messages: inbox.filter(m => m.seq > Number(new URLSearchParams(path.split('?')[1]).get('after'))) };
  } });
  try {
    assert.equal(await f.bridge.poll(), 0, 'the refused read delivers nothing');
    assert.equal(await f.bridge.poll(), 1, 'the next read is plain and is not held back by a back-off');
    assert.match(seen[0]!, /wait=\d+/);
    assert.doesNotMatch(seen[1]!, /wait=/);
  } finally { f.close(); }
});

test('long poll: a read the service held is followed at once; stop() ends the read in flight and nothing else', async () => {
  const reads: { path: string; signal?: AbortSignal }[] = [];
  const f = fixture([], {
    now: Date.now, intervalMs: 60_000, heldMs: 10,
    schedule: (run: () => void, ms: number) => { setTimeout(run, ms).unref(); },
    request: (_owner: unknown, path: string, _body: unknown, signal?: AbortSignal) => {
      reads.push({ path, signal });
      if (!path.includes('wait=')) return Promise.resolve({ messages: [] });
      return new Promise(resolve => setTimeout(() => resolve({ messages: [] }), 30));
    },
  });
  try {
    f.bridge.start();
    await new Promise(r => setTimeout(r, 200));
    const held = reads.filter(r => r.path.includes('wait=')).length;
    assert.ok(held >= 3, `held reads follow each other at once (${held} in 200 ms; the interval is 60 s)`);
    f.bridge.stop();
    assert.equal(reads.at(-1)!.signal?.aborted, true, 'stop() aborts the read in flight');
    const count = reads.length;
    await new Promise(r => setTimeout(r, 120));
    assert.equal(reads.length, count, 'nothing is read after stop()');
  } finally { f.close(); }
});

test('a message read just before stop() is not sent and stays in the inbox for the next Pi', async () => {
  const inbox = [{ seq: 1, ts: '1793000000.000100', thread: null, channel: 'D0OWNER', text: 'veja https://lennix.slack.com/archives/C0GERAL/p1793000000123456' }];
  const cancel = new AbortController();
  const f = fixture(inbox, { request: async (_owner: unknown, path: string) => {
    if (path.startsWith('/v1/slack/inbox')) return { messages: inbox.filter(m => m.seq > Number(new URLSearchParams(path.split('?')[1]).get('after'))) };
    if (path === '/v1/slack/react') return { ok: true };
    cancel.abort();
    return { user: 'U0ALICE', text: 'linkada' };
  } });
  try {
    assert.equal(await f.bridge.poll(cancel.signal), 0, 'the read cancelled while the message was being prepared delivers nothing');
    assert.equal(f.sent.length, 0);
    assert.equal(await f.bridge.poll(), 1, 'the next read delivers the same message');
    assert.match(f.sent[0]!.text, /veja https/);
  } finally { f.close(); }
});

test('App Home: a work reader that throws says so instead of showing nothing open', async () => {
  const f = fixture([], { items: () => { throw new Error('pr-watch unreadable'); } });
  try {
    f.bridge.setWaiting(() => { throw new Error('commitments unreadable'); });
    f.bridge.runStarted();
    f.bridge.sawUserMessage('arruma o CI');
    await f.bridge.runEnded(replies('CI verde.'));
    await settle();
    const { jarvis, items, details } = f.homes.at(-1)!;
    assert.match(jarvis, /Livre/);
    assert.match(items[0]!.title, /Não consegui ler o que espera você/);
    assert.match(details.join('\n'), /PRs abertas\*\nsem leitura/);
  } finally { f.close(); }
});

const sendsOf = bodiesFor<{ text: string; threadTs: string | null; channel?: string }>('/v1/slack/send');
const paragraphs = (n: number) => Array.from({ length: n }, (_, i) => `Parágrafo ${i + 1}: ${Array.from({ length: 30 }, () => 'palavra').join(' ')}.`).join('\n\n');

test('a final answer over the DM budget still goes out whole, in one message', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: null, text: 'resume o dia' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    const long = paragraphs(6);
    await f.bridge.runEnded(replies(long));
    const sends = sendsOf(f);
    assert.equal(sends.length, 1, 'one message, no thread reply');
    assert.equal(sends[0]!.text, long);
    assert.doesNotMatch(sends[0]!.text, /continua na thread/);
  } finally { f.close(); }
});

test('a final answer within the budget is one post, as before', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: null, text: 'status?' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    await f.bridge.runEnded(replies('Tudo verde.'));
    assert.deepEqual(sendsOf(f), [{ text: 'Tudo verde.', threadTs: null }]);
  } finally { f.close(); }
});

test('slack_send, topic posts and wake reports over the budget go out whole, in one message', async () => {
  const f = fixture([], { wordBudgets: { dentai: 60 } });
  try {
    const long = Array.from({ length: 150 }, (_, i) => `item${i}`).join(' ');
    await f.bridge.post(long, 'dentai');
    assert.deepEqual(sendsOf(f).map(s => [s.channel, s.text]), [['dentai', long]]);
    f.requests.length = 0;
    await f.bridge.post('primeiro post', 'harness', 'denta-1');
    f.requests.length = 0;
    await f.bridge.post(long, 'harness', 'denta-1');
    assert.deepEqual(sendsOf(f).map(s => [s.threadTs, s.text]), [['1.1', long]], 'a topic post stays in its topic thread, whole');
    f.requests.length = 0;
    f.bridge.sawUserMessage(WAKE);
    await f.bridge.runEnded(calling([['bash', { command: 'cd C:/projetos/Genexus18MCP && git commit -m fix && git push' }]], paragraphs(5)));
    const wake = sendsOf(f);
    assert.equal(wake.length, 1, JSON.stringify(wake.map(s => s.text.slice(0, 40))));
    assert.ok(wake[0]!.text.includes('Parágrafo 5:'));
  } finally { f.close(); }
});

test('a Slack message tells the model the reply budget of its own channel', async () => {
  const f = fixture([{ seq: 1, ts: '7.0', thread: null, text: 'oi do dentai', channelName: 'dentai' }, { seq: 2, ts: '8.0', thread: null, text: 'oi da DM' }], { wordBudgets: { dentai: 60 } });
  try {
    await f.bridge.poll();
    assert.match(f.sent[0]!.text, /até 60 palavras/);
    assert.match(f.sent[1]!.text, /até 100 palavras/);
  } finally { f.close(); }
});

test('clipWords: cuts at a word with an ellipsis, never mid-word', () => {
  assert.equal(clipWords('curto', 10), 'curto');
  assert.equal(clipWords('o vigia marcava como "loop" sem motivo', 24), 'o vigia marcava como\u2026');
  assert.equal(clipWords('x'.repeat(30), 10), `${'x'.repeat(9)}\u2026`);
});

test('a wake cut short by a provider error and resumed by the failover prompt is logged as one wake, from its first start', async () => {
  const f = fixture([], {}, ['wakes']);
  const sends = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body as { text: string; channel?: string });
  const edit = [['edit', { path: 'C:/projetos/pi-optchat/src/x.ts' }]] as [string, unknown][];
  try {
    f.bridge.sawUserMessage(WAKE);
    f.advance(60_000);
    await f.bridge.runEnded([]);
    f.advance(1_000);
    f.bridge.sawUserMessage('Provider failover activated: switched to anthropic/claude-sonnet-5-5 after openai/gpt-6.1 hit a quota or rate limit. Continue the interrupted task from where it stopped.');
    f.advance(120_000);
    await f.bridge.runEnded(calling(edit, 'Corrigi.'));
    assert.equal(sends().length, 1);
    assert.match(sends()[0]!.text, /^\*Wake\* \d\d:\d\d→\d\d:\d\d \(3 min, 0 passos\)\n\*Efeitos:\*\n• pi-optchat: edição de x\.ts não confirmada/, sends()[0]!.text);
    assert.equal(sends()[0]!.channel, 'wakes');

    f.bridge.sawUserMessage(WAKE);
    await f.bridge.runEnded([]);
    f.advance(45 * 60_000);
    f.bridge.sawUserMessage('Provider failover activated: switched to a/b after c/d hit a quota or rate limit. Continue the interrupted task.');
    await f.bridge.runEnded(calling(edit, 'ok'));
    assert.equal(sends().length, 1, 'a continuation long after is not that wake');
  } finally { f.close(); }
});

test('a background shell or gitwatch notice after a Slack conversation posts nothing back to Slack', async () => {
  const f = fixture();
  const texts = () => f.requests.filter(r => r.path === '/v1/slack/send').map(r => (r.body as { text: string }).text);
  try {
    f.bridge.sawUserMessage(`${SLACK_PREFIX}manda pro neon`);
    await f.bridge.runEnded(replies('Mandei, rodando.'));
    f.advance(10 * 60_000);
    f.bridge.sawUserMessage('[shell a6ebe02f] exit 0 after 11m45s');
    await f.bridge.runEnded(replies('O Neon terminou o item 1.'));
    f.bridge.sawUserMessage('[gitwatch] lennix1337/pi-optchat #56 checks failed');
    await f.bridge.runEnded(replies('O #56 ficou vermelho.'));
    assert.deepEqual(texts(), ['Mandei, rodando.']);
  } finally { f.close(); }
});

test('a shell end delivered as a report custom message posts nothing to the Slack conversation before it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-shell-'));
  const { pi, fire } = hookedPi();
  const texts: string[] = [];
  registerSlackBridge(pi, () => ({ dir, name: 'p' }), undefined, { everyAnswer: () => true, request: async (_o, path, body) => {
    if (path === '/v1/slack/send') texts.push((body as { text: string }).text); return { parts: 1, ts: '1.0' }; } });
  try {
    fire('message_end', { message: { role: 'user', content: [{ type: 'text', text: `${SLACK_PREFIX}faz um exe novo` }], timestamp: Date.now() } });
    fire('agent_start');
    await fire('agent_end', { messages: replies('Build rodando.') });
    fire('message_end', { message: { role: 'custom', customType: REPORT_TYPE, content: '[shell f90b6cdb] exit 0 after 4m10s\nCommand: build', display: true } });
    fire('agent_start');
    await fire('agent_end', { messages: replies('Build terminou, exe novo no lugar.') });
    assert.deepEqual(texts, ['Build rodando.']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an approval card shows the reason and target, and offers the session button with its exact scope only when the gate allows it', async () => {
  const f = fixture();
  try {
    const decisions: string[] = [];
    await f.bridge.askApproval({ token: '6'.repeat(24), summary: 'git push origin main', label: 'push', expires: 1_000_000 + 600_000, reason: 'publica commits no remoto', targets: ['C:/projetos/pi-optchat'],
      sessionAllow: 'git -C c:/projetos/pi-optchat push origin main', allowSession: () => (decisions.push('session'), true), decide: approve => (decisions.push(String(approve)), true) });
    const post = f.requests.find(r => r.path === '/v1/slack/send')?.body as { text: string; approval?: boolean; sessionAllow?: string };
    assert.match(post.text, /\*Motivo:\* publica commits no remoto\n\*Alvo:\* `C:\/projetos\/pi-optchat`/);
    assert.match(post.text, /Aprovar nesta sessão\* libera só `git -C c:\/projetos\/pi-optchat push origin main`.*deploy, produção, gastos/s);
    assert.equal(post.sessionAllow, 'git -C c:/projetos/pi-optchat push origin main');
    await settle();
    assert.deepEqual(f.homes.at(-1)!.items.map(i => [i.approval, i.sessionAllow]), [['1.1', 'git -C c:/projetos/pi-optchat push origin main']]);
    f.inbox.push({ seq: 1, ts: '2.0', thread: '1.1', text: 'aprovar sessão' });
    await f.bridge.poll();
    assert.deepEqual(decisions, ['session'], 'the session tap calls only the session allow, never a plain approve as well');
    assert.match(f.sent.at(-1)!.text, /liberou nesta sessão só `git -C c:\/projetos\/pi-optchat push origin main`/);
    assert.match((f.requests.find(r => r.path === '/v1/slack/update')?.body as { text: string }).text, /liberado nesta sessão/);

    await f.bridge.askApproval({ token: '7'.repeat(24), summary: 'deploy', label: 'deploy', expires: 1_000_000 + 600_000, reason: 'faz deploy em produção', decide: approve => (decisions.push(String(approve)), true) });
    const card = f.requests.filter(r => r.path === '/v1/slack/send').at(-1)!.body as { text: string; sessionAllow?: string };
    assert.equal(card.sessionAllow, undefined, 'a deploy card has no session button');
    assert.doesNotMatch(card.text, /nesta sessão/);
    await settle();
    assert.deepEqual(f.homes.at(-1)!.items.map(i => [i.approval, i.sessionAllow]), [['1.1', undefined]]);
    f.inbox.push({ seq: 2, ts: '3.0', thread: '1.1', text: 'aprovar sessão' });
    await f.bridge.poll();
    assert.deepEqual(decisions, ['session'], 'a typed "aprovar sessão" on a card without that scope approves nothing');
    assert.match(f.requests.at(-1)!.body ? (f.requests.at(-1)!.body as { text: string }).text : '', /não aceita liberação de sessão/);
    f.inbox.push({ seq: 3, ts: '4.0', thread: '1.1', text: 'negar' });
    await f.bridge.poll();
    assert.deepEqual(decisions, ['session', 'false'], 'the card is still pending and can be denied');
  } finally { f.close(); }
});

test('slack_send choices go to the service as buttons, in the topic thread too', async () => {
  const f = fixture();
  try {
    await f.bridge.report('Qual caminho?', 'dm', undefined, [], ['Opção A (recomendada)', 'Opção B', 'Parar']);
    assert.deepEqual((f.requests.find(r => r.path === '/v1/slack/send')!.body as { choices?: string[] }).choices, ['Opção A (recomendada)', 'Opção B', 'Parar']);
    await f.bridge.report('Outra?', 'dm', 'topico-1', [], ['Sim', 'Não']);
    assert.deepEqual((f.requests.filter(r => r.path === '/v1/slack/send').at(-1)!.body as { choices?: string[] }).choices, ['Sim', 'Não']);
    await f.bridge.report('Só aviso.', 'dm');
    assert.equal((f.requests.filter(r => r.path === '/v1/slack/send').at(-1)!.body as { choices?: string[] }).choices, undefined);
  } finally { f.close(); }
});

const posts = (f: ReturnType<typeof fixture>) => f.requests.filter(r => r.path === '/v1/slack/send').map(r => r.body);
const SHELL_A = 'fe3ca5df-5507-42ca-a2e1-0dcb7ac99251', SHELL_B = '0b7d2c11-5507-42ca-a2e1-0dcb7ac99251';
const envelope = (id: string, body: string) => `[${id}] ${body}\n\nFull chat: zoom("${id}")`;
const started = (id: string) => `Background shell ${id} started. Inspect with shell_status or /optchat shells.`;
const ended = (id: string) => `[shell ${id}] completed · exit 0 · ran 12.3s\nok`;

test('a turn woken by the end of a background job the Slack run started answers in that thread, once', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta o Neon' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    await f.bridge.runEnded(replies('Enviei ao Neon, mando o veredito quando voltar.'));
    assert.deepEqual(posts(f), [{ text: 'Enviei ao Neon, mando o veredito quando voltar.', threadTs: '4.0', broadcast: true }]);

    f.bridge.sawUserMessage(ended(SHELL_A));
    f.bridge.assistantSaid(replies('Veredito do Neon: aprovado.')[0]!);
    await f.bridge.runEnded(replies('Veredito do Neon: aprovado.'));
    assert.deepEqual(posts(f).slice(1), [{ text: 'Veredito do Neon: aprovado.', threadTs: '4.0', broadcast: true }], 'the verdict reaches the thread the task came from');
  } finally { f.close(); }
});

test('a background shell that the bash tool moved to the background also answers its Slack task', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'roda a suíte' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('bash', `Long command still running after 30 s (test suite): moved to background shell ${SHELL_A}. Its outcome arrives as a "[shell ${SHELL_A}]" message.`, { id: SHELL_A });
    await f.bridge.runEnded(replies('Rodando a suíte.'));
    f.bridge.sawUserMessage(ended(SHELL_A));
    await f.bridge.runEnded(replies('Suíte verde.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Suíte verde.', threadTs: '4.0', broadcast: true });
  } finally { f.close(); }
});

test('a job ending after another thread took over answers its own thread, and an unknown job answers nobody', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '9.0', thread: '8.0', text: 'consulta B' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    await f.bridge.runEnded(replies('A enviada.'));
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_B), { id: SHELL_B });
    await f.bridge.runEnded(replies('B enviada.'));

    f.bridge.sawUserMessage(ended(SHELL_B));
    await f.bridge.runEnded(replies('Resultado de B.'));
    f.bridge.sawUserMessage(ended(SHELL_A));
    await f.bridge.runEnded(replies('Resultado de A.'));
    assert.deepEqual(posts(f).slice(2), [{ text: 'Resultado de B.', threadTs: '8.0', broadcast: true }, { text: 'Resultado de A.', threadTs: '4.0', broadcast: true }], 'out of order, each result goes to the thread that started its job');

    f.bridge.sawUserMessage(ended('99999999-5507-42ca-a2e1-0dcb7ac99251'));
    await f.bridge.runEnded(replies('Shell de um wake.'));
    assert.equal(posts(f).length, 4, 'a shell no Slack run started posts nothing');
  } finally { f.close(); }
});

test('a subagent report answers the Slack task that spawned it, and a job older than two days no longer does', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('spawn', 'Started: 3b809131, 4c91a242. Models: 3b809131 on haiku, 4c91a242 on haiku. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('Delegado.'));
    f.bridge.reportedJobs(envelope('3b809131', 'done'), [{ text: envelope('3b809131', 'done'), runIds: ['3b809131'] }]);
    f.bridge.sawUserMessage(envelope('3b809131', 'done'));
    await f.bridge.runEnded(replies('Relatório recebido.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Relatório recebido.', threadTs: '4.0', broadcast: true });
    f.advance(49 * 60 * 60_000);
    f.bridge.reportedJobs(envelope('4c91a242', 'done'), [{ text: envelope('4c91a242', 'done'), runIds: ['4c91a242'] }]);
    f.bridge.sawUserMessage(envelope('4c91a242', 'done'));
    await f.bridge.runEnded(replies('Tarde demais.'));
    assert.equal(posts(f).length, 2);
  } finally { f.close(); }
});

test('a completion turn that the claim check re-asks posts only its last final reply', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta o Neon' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    await f.bridge.runEnded(replies('Enviei, aviso quando voltar.'));
    f.bridge.sawUserMessage(ended(SHELL_A));
    f.bridge.assistantSaid(replies('API 31/31 verde.')[0]!);
    f.bridge.sawUserMessage(claimRetryText(['31/31']));
    f.bridge.assistantSaid(replies('API: 27 de 31 passaram.')[0]!);
    await f.bridge.runEnded(replies('API: 27 de 31 passaram.'));
    assert.deepEqual(posts(f).slice(1), [{ text: 'API: 27 de 31 passaram.', threadTs: '4.0', broadcast: true }]);
  } finally { f.close(); }
});

test('re-reading a job start does not move the job to another thread', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '9.0', thread: '8.0', text: 'olha o shell da A' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    await f.bridge.runEnded(replies('A enviada.'));
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.toolEnded('read', `Notas: ${started(SHELL_A)}`);
    f.bridge.toolEnded('bash', `cat log: moved to background shell ${SHELL_A}.`);
    f.bridge.toolEnded('bash', `cat log: Background shell ${SHELL_A} started.`, { id: SHELL_B });
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    await f.bridge.runEnded(replies('Olhei.'));
    f.bridge.sawUserMessage(ended(SHELL_A));
    await f.bridge.runEnded(replies('Resultado de A.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Resultado de A.', threadTs: '4.0', broadcast: true });
  } finally { f.close(); }
});

test('a grouped report of subagents from two threads goes to the DM, not to one of the threads', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '9.0', thread: '8.0', text: 'consulta B' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('spawn', 'Started: 3b809131. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('A delegada.'));
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.toolEnded('spawn', 'Started: 4c91a242. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('B delegada.'));
    const group = `${envelope('3b809131', 'A feito')}\n\n${envelope('4c91a242', 'B feito')}`;
    f.bridge.reportedJobs(group, [{ text: group, runIds: ['3b809131', '4c91a242'] }]);
    f.bridge.sawUserMessage(group);
    await f.bridge.runEnded(replies('A e B prontos.'));
    assert.deepEqual(posts(f).at(-1), { text: 'A e B prontos.', threadTs: null });
  } finally { f.close(); }
});

test('a grouped report with an unlinked subagent goes to the DM, and two turns of one thread count as one task', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '6.0', thread: '4.0', text: 'e mais uma' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('spawn', 'Started: 3b809131. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('A delegada.'));
    const group = `${envelope('3b809131', 'A feito')}\n\n${envelope('aaaaaaaa', 'de fora')}`;
    f.bridge.reportedJobs(group, [{ text: group, runIds: ['3b809131', 'aaaaaaaa'] }]);
    f.bridge.sawUserMessage(group);
    await f.bridge.runEnded(replies('Dois relatórios.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Dois relatórios.', threadTs: null }, 'a report no Slack task owns keeps the group out of the thread');

    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.toolEnded('spawn', 'Started: 4c91a242. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('Segunda delegada.'));
    const both = `${envelope('3b809131', 'A feito')}\n\n${envelope('4c91a242', 'B feito')}`;
    f.bridge.reportedJobs(both, [{ text: both, runIds: ['3b809131', '4c91a242'] }]);
    f.bridge.sawUserMessage(both);
    await f.bridge.runEnded(replies('Os dois da thread.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Os dois da thread.', threadTs: '4.0', broadcast: true });
  } finally { f.close(); }
});

test('a message from a named subagent no Slack run started posts nothing', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('spawn', 'Started: 3b809131. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('A delegada.'));
    f.bridge.sawUserMessage('[neon-review] Message from subagent (still running): olha isto');
    await f.bridge.runEnded(replies('Aviso de outro.'));
    assert.deepEqual(posts(f).map(p => (p as { text: string }).text), ['A delegada.'], 'a named subagent no Slack run started posts nothing');
  } finally { f.close(); }
});

test('a report quoted inside a subagent report names no other worker', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('spawn', 'Started: 3b809131. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('A delegada.'));
    const quoted = envelope('3b809131', `relatório colado:\n${envelope('deadbeef', 'de outro job')}\n[feedface] linha de log`);
    f.bridge.reportedJobs(quoted, [{ text: quoted, runIds: ['3b809131'] }]);
    f.bridge.sawUserMessage(quoted);
    await f.bridge.runEnded(replies('A feito.'));
    assert.deepEqual(posts(f).at(-1), { text: 'A feito.', threadTs: '4.0', broadcast: true });
  } finally { f.close(); }
});

test('the real events carry a job from its Slack run to the thread when its end arrives as a report message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-job-'));
  const { pi, fire } = hookedPi();
  const sent: { text: string; threadTs?: string | null }[] = [];
  const inbox = [{ seq: 1, ts: '5.0', thread: '4.0', channel: 'D0TEST', text: 'consulta o Neon' }];
  const received: string[] = [];
  Object.assign(pi as object, { sendUserMessage: (text: string) => received.push(text) });
  const bridge = registerSlackBridge(pi, () => ({ dir, name: 'p' }), undefined, { request: async (_o, path, body) => {
    if (path.startsWith('/v1/slack/inbox')) return { messages: inbox.splice(0) };
    if (path === '/v1/slack/send') sent.push(body as { text: string; threadTs?: string | null });
    return { parts: 1, ts: '6.0' }; } });
  const user = (text: string) => fire('message_end', { message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() } });
  try {
    await bridge.poll();
    user(received[0]!);
    fire('agent_start');
    fire('tool_execution_start', { toolName: 'shell_start', args: { command: 'neon ask' } });
    fire('tool_execution_end', { toolName: 'shell_start', result: { content: [{ type: 'text', text: started(SHELL_A) }], details: { id: SHELL_A } } });
    await fire('agent_end', { messages: replies('Enviei ao Neon.') });
    fire('message_end', { message: { role: 'custom', customType: REPORT_TYPE, content: ended(SHELL_A), display: true, timestamp: Date.now() } });
    fire('agent_start');
    await fire('agent_end', { messages: replies('Veredito: aprovado.') });
    assert.deepEqual(sent.map(s => [s.text, s.threadTs]), [['Enviei ao Neon.', '4.0'], ['Veredito: aprovado.', '4.0']]);
  } finally { bridge.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test('two job ends from different threads in one turn answer in the DM, and the same thread keeps its thread', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '9.0', thread: '8.0', text: 'consulta B' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    f.bridge.toolEnded('shell_start', started('1c8e4d22-5507-42ca-a2e1-0dcb7ac99251'), { id: '1c8e4d22-5507-42ca-a2e1-0dcb7ac99251' });
    await f.bridge.runEnded(replies('A enviada.'));
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_B), { id: SHELL_B });
    await f.bridge.runEnded(replies('B enviada.'));

    f.bridge.sawReportNotice(ended(SHELL_A));
    f.bridge.sawReportNotice(ended('1c8e4d22-5507-42ca-a2e1-0dcb7ac99251'));
    await f.bridge.runEnded(replies('As duas de A.'));
    assert.deepEqual(posts(f).at(-1), { text: 'As duas de A.', threadTs: '4.0', broadcast: true });

    f.bridge.sawReportNotice(ended(SHELL_A));
    f.bridge.sawReportNotice(ended(SHELL_B));
    await f.bridge.runEnded(replies('De A e de B.'));
    assert.deepEqual(posts(f).at(-1), { text: 'De A e de B.', threadTs: null });
  } finally { f.close(); }
});

test('a worker report without producer metadata is never sent to a thread, and metadata outlives many newer reports', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('spawn', 'Started: 3b809131, 4c91a242. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('A delegada.'));
    const group = `${envelope('3b809131', 'A feito')}\n\n${envelope('4c91a242', 'B feito')}`;
    f.bridge.sawReportNotice(group);
    await f.bridge.runEnded(replies('Sem metadados.'));
    assert.deepEqual(posts(f).map(p => (p as { text: string }).text), ['A delegada.']);
    f.bridge.reportedJobs(group, [{ text: group, runIds: ['3b809131', '4c91a242'] }]);
    for (let i = 0; i < 120; i++) f.bridge.reportedJobs(`outro ${i}`, []);
    f.bridge.sawReportNotice(group);
    await f.bridge.runEnded(replies('Com metadados.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Com metadados.', threadTs: '4.0', broadcast: true });
  } finally { f.close(); }
});

test('a job end no Slack run started mixed with one it started sends the turn to the DM, in either order', async () => {
  const OTHER = '77777777-5507-42ca-a2e1-0dcb7ac99251';
  for (const order of [[SHELL_A, OTHER], [OTHER, SHELL_A]]) {
    const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }]);
    try {
      await f.bridge.poll();
      f.bridge.sawUserMessage(f.sent[0]!.text);
      f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
      await f.bridge.runEnded(replies('A enviada.'));
      for (const id of order) f.bridge.sawReportNotice(ended(id));
      await f.bridge.runEnded(replies('Os dois resultados.'));
      assert.deepEqual(posts(f).at(-1), { text: 'Os dois resultados.', threadTs: null }, order.join(' then '));
      f.bridge.sawReportNotice(ended(OTHER));
      await f.bridge.runEnded(replies('Só o de fora.'));
      assert.equal(posts(f).length, 2, 'the mix ends with the turn: a later foreign end alone posts nothing');
    } finally { f.close(); }
  }
});

test('a job end of thread A arriving while the run answers thread B sends the turn to the DM', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '9.0', thread: '8.0', text: 'consulta B' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    await f.bridge.runEnded(replies('A enviada.'));
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.sawReportNotice(ended(SHELL_A));
    await f.bridge.runEnded(replies('B e o resultado de A.'));
    assert.deepEqual(posts(f).at(-1), { text: 'B e o resultado de A.', threadTs: null });
  } finally { f.close(); }
});

test('a grouped report with a member that has no worker ID goes to the DM', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('spawn', 'Started: 3b809131. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('A delegada.'));
    const group = `${envelope('3b809131', 'A feito')}\n\n[quota] aviso`;
    f.bridge.reportedJobs(group, [{ text: envelope('3b809131', 'A feito'), runIds: ['3b809131'] }, { text: '[quota] aviso' }]);
    f.bridge.sawReportNotice(group);
    await f.bridge.runEnded(replies('Grupo misto.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Grupo misto.', threadTs: null });
  } finally { f.close(); }
});

test('a job a turn starts after its answer went to the DM still belongs to the task behind the turn', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '9.0', thread: '8.0', text: 'consulta B' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    await f.bridge.runEnded(replies('A enviada.'));
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.sawReportNotice(ended(SHELL_A));
    f.bridge.toolEnded('shell_start', started(SHELL_B), { id: SHELL_B });
    await f.bridge.runEnded(replies('B enviada, e A voltou.'));
    f.bridge.sawReportNotice(ended(SHELL_B));
    await f.bridge.runEnded(replies('Resultado de B.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Resultado de B.', threadTs: '8.0', broadcast: true });
  } finally { f.close(); }
});

test('a grouped report with jobs of threads A and B, when A is already answered, goes to the DM', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '9.0', thread: '8.0', text: 'consulta B' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('spawn', 'Started: 3b809131. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('A delegada.'));
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.toolEnded('spawn', 'Started: 4c91a242. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('B delegada.'));
    await f.bridge.poll();
    f.inbox.push({ seq: 3, ts: '12.0', thread: '4.0', text: 'e então?' });
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent.at(-1)!.text);
    const group = `${envelope('3b809131', 'A feito')}\n\n${envelope('4c91a242', 'B feito')}`;
    f.bridge.reportedJobs(group, [{ text: group, runIds: ['3b809131', '4c91a242'] }]);
    f.bridge.sawReportNotice(group);
    await f.bridge.runEnded(replies('A e B.'));
    assert.deepEqual(posts(f).at(-1), { text: 'A e B.', threadTs: null });
  } finally { f.close(); }
});

test('a terminal shell ending while the run answers a thread sends the turn to the DM, but the run\'s own subagent message does not', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.sawReportNotice('[neon-review] Message from subagent (still running): meio do caminho');
    f.bridge.sawUserMessage('Segue.');
    await f.bridge.runEnded(replies('Resposta A.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Resposta A.', threadTs: '4.0', broadcast: true });
    f.inbox.push({ seq: 2, ts: '9.0', thread: '4.0', text: 'e agora?' });
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent.at(-1)!.text);
    f.bridge.sawReportNotice(ended('77777777-5507-42ca-a2e1-0dcb7ac99251'));
    await f.bridge.runEnded(replies('Resposta com o shell alheio.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Resposta com o shell alheio.', threadTs: null });
  } finally { f.close(); }
});

test('after two separate job ends of different threads, a job the turn starts belongs to neither', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '9.0', thread: '8.0', text: 'consulta B' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    await f.bridge.runEnded(replies('A enviada.'));
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_B), { id: SHELL_B });
    await f.bridge.runEnded(replies('B enviada.'));
    const third = '3d3d3d3d-5507-42ca-a2e1-0dcb7ac99251';
    for (const order of [[SHELL_A, SHELL_B], [SHELL_B, SHELL_A]]) {
      for (const id of order) f.bridge.sawReportNotice(ended(id));
      const before = posts(f).length;
      f.bridge.toolEnded('shell_start', started(third), { id: third });
      await f.bridge.runEnded(replies('Juntei os dois.'));
      f.bridge.sawReportNotice(ended(third));
      await f.bridge.runEnded(replies('Resultado do terceiro.'));
      assert.equal((posts(f).at(-1) as { text: string }).text, 'Juntei os dois.', order.join(' then '));
      assert.equal(posts(f).length, before + 1, 'the third job answers nobody');
    }
  } finally { f.close(); }
});

test('the task behind a turn keeps its jobs through job ends of other tasks, in any order', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '9.0', thread: '8.0', text: 'consulta B' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_A), { id: SHELL_A });
    await f.bridge.runEnded(replies('A enviada.'));
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.toolEnded('shell_start', started(SHELL_B), { id: SHELL_B });
    await f.bridge.runEnded(replies('B enviada.'));

    const later = ['5a5a5a5a-5507-42ca-a2e1-0dcb7ac99251', '6b6b6b6b-5507-42ca-a2e1-0dcb7ac99251'];
    await f.bridge.poll();
    f.inbox.push({ seq: 3, ts: '12.0', thread: '8.0', text: 'B de novo' });
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent.at(-1)!.text);
    f.bridge.sawReportNotice(ended(SHELL_A));
    f.bridge.sawReportNotice(ended(SHELL_B));
    f.bridge.toolEnded('shell_start', started(later[0]!), { id: later[0]! });
    await f.bridge.runEnded(replies('B de novo, com A.'));
    f.bridge.sawReportNotice(ended(later[0]!));
    await f.bridge.runEnded(replies('Resultado do novo.'));
    assert.deepEqual(posts(f).slice(-2), [{ text: 'B de novo, com A.', threadTs: null }, { text: 'Resultado do novo.', threadTs: '8.0', broadcast: true }], 'a Slack run keeps its jobs');

    const fresh = later[1]!, count = posts(f).length;
    f.bridge.sawReportNotice(ended(SHELL_A));
    f.bridge.sawReportNotice(ended('77777777-5507-42ca-a2e1-0dcb7ac99251'));
    f.bridge.toolEnded('shell_start', started(fresh), { id: fresh });
    await f.bridge.runEnded(replies('Mistura.'));
    f.bridge.sawReportNotice(ended(fresh));
    await f.bridge.runEnded(replies('Nada a ver.'));
    assert.deepEqual(posts(f).slice(count).map(p => (p as { text: string }).text), ['Mistura.'], 'a turn woken by a mixed job end starts jobs that answer nobody');
  } finally { f.close(); }
});

test('a final subagent report without metadata, or a group opening with a notice, never answers a thread of its own', async () => {
  const f = fixture([{ seq: 1, ts: '5.0', thread: '4.0', text: 'consulta A' }, { seq: 2, ts: '9.0', thread: '8.0', text: 'consulta B' }]);
  try {
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[0]!.text);
    f.bridge.toolEnded('spawn', 'Started: 3b809131. Reports will arrive automatically.');
    await f.bridge.runEnded(replies('A delegada.'));
    await f.bridge.poll();
    f.bridge.sawUserMessage(f.sent[1]!.text);
    f.bridge.sawReportNotice(envelope('3b809131', 'A feito'));
    await f.bridge.runEnded(replies('B, com um relatório de A sem metadados.'));
    assert.deepEqual(posts(f).at(-1), { text: 'B, com um relatório de A sem metadados.', threadTs: null });

    const group = `[quota] pausa\n\n${envelope('3b809131', 'A feito')}`;
    f.bridge.reportedJobs(group, [{ text: '[quota] pausa' }, { text: envelope('3b809131', 'A feito'), runIds: ['3b809131'] }]);
    f.bridge.sawReportNotice(group);
    await f.bridge.runEnded(replies('Aviso e A.'));
    assert.deepEqual(posts(f).at(-1), { text: 'Aviso e A.', threadTs: null });
    const only = `[quota] pausa\n\n${envelope('3b809131', 'A de novo')}`;
    f.bridge.reportedJobs(only, [{ text: only, runIds: ['3b809131'] }]);
    f.bridge.sawReportNotice(only);
    await f.bridge.runEnded(replies('A de volta.'));
    assert.deepEqual(posts(f).at(-1), { text: 'A de volta.', threadTs: '4.0', broadcast: true }, 'a notice-first group is routed by the producer metadata');
  } finally { f.close(); }
});

test('the words of the Revisor go out once, in the thread of the job, and its PR goes on there', async () => {
  const f = fixture();
  try {
    const run = { id: 'ab12cd34', project: 'harness', kind: 'code', model: 'x/y', state: 'running' } as unknown as RunInfo;
    const pr = 'url: "https://github.com/acme/pi-optchat/pull/9"\n';
    const round = (review: string, n: number, rest = '') => `status: refused\n${rest}review: ${review}\nreview_model: x/y\nreview_round: ${n}\n${n > 1 ? 'review_previous: stopped\n' : ''}`;
    const blocked = `${round('block', 1)}review_findings: "[model_review:blocker] src/a.ts:3: apaga a fila quando o arquivo some no meio da leitura"\nrc: 2`;
    f.bridge.say(run, 'order', 'Corrige a fila.');
    f.bridge.reviewed(blocked, run, { own: true });
    f.bridge.reviewed(blocked.slice(0, -20), run, { own: true });
    f.bridge.reviewed(round('approve', 2, pr), run);
    f.bridge.reviewed(round('approve', 1), run);
    f.bridge.reviewed(blocked, undefined);
    await settle();
    await f.bridge.post('✅ CI verde', 'harness', 'pr:acme/pi-optchat#9');
    assert.deepEqual(posts(f).map(p => { const { text, threadTs, channel, persona } = p as Record<string, unknown>; return [persona, channel, threadTs, text]; }), [
      [undefined, 'harness', null, '*Forja* · código · y\nCorrige a fila.'],
      [{ name: 'Revisor' }, 'harness', '1.1', '*Bloqueado* (rodada 1 de 3)\n1. apaga a fila quando o arquivo some no meio da leitura (`src/a.ts:3`)'],
      [{ name: 'Revisor' }, 'harness', '1.1', '*Passou* (rodada 2 de 3)'],
      [undefined, 'harness', '1.1', '✅ CI verde'],
    ]);
  } finally { f.close(); }
});

test('stale DM and App Home approval button taps post an expired notice, refresh App Home, and never call sendUserMessage', async () => {
  const f = fixture();
  try {
    const decisions: boolean[] = [];
    await f.bridge.askApproval({ token: '9'.repeat(24), summary: 'git push origin main', label: 'push', expires: 1_000_000 + 60_000, decide: approve => (decisions.push(approve), true) });
    f.advance(60_000);
    f.timers[0]!.run();
    await f.bridge.idle();
    await settle();

    const homesBefore = f.homes.length;
    f.inbox.push(
      { seq: 1, ts: '2.0', thread: '1.1', channel: 'D1', text: 'aprovar', approvalAction: 'aprovar' },
      { seq: 2, ts: '2.1', thread: '1.1', channel: 'home', text: 'negar', approvalAction: 'negar' },
      { seq: 3, ts: '2.2', thread: '9.9', channel: 'home', text: 'aprovar sessão', approvalAction: 'aprovar sessão' },
    );
    assert.equal(await f.bridge.poll(), 0);
    await settle();
    assert.deepEqual(decisions, []);
    assert.equal(f.sent.length, 0, 'stale approval button taps never steer the agent');
    assert.equal(readSlackCursor(f.dir), 3, 'cursor advances past all stale approval taps');
    assert.ok(f.homes.length > homesBefore, 'App Home refreshes after stale approval taps');
    const notices = f.requests.filter(r => r.path === '/v1/slack/send' && typeof (r.body as { text?: string }).text === 'string' && /expirou ou foi decidida/.test((r.body as { text: string }).text));
    assert.deepEqual(notices.map(n => (n.body as { threadTs: string | null }).threadTs), ['1.1', '1.1', '9.9']);
  } finally { f.close(); }
});

test('a second rapid App Home approval tap after the first decided it posts an expired notice and never steers the agent', async () => {
  const f = fixture();
  try {
    const decisions: boolean[] = [];
    await f.bridge.askApproval({ token: '8'.repeat(24), summary: 'deploy', label: 'deploy', expires: 1_000_000 + 600_000, decide: approve => (decisions.push(approve), true) });
    f.inbox.push(
      { seq: 1, ts: '2.0', thread: '1.1', channel: 'home', text: 'aprovar', approvalAction: 'aprovar' },
      { seq: 2, ts: '2.1', thread: '1.1', channel: 'home', text: 'aprovar', approvalAction: 'aprovar' },
    );
    assert.equal(await f.bridge.poll(), 0);
    await settle();
    assert.deepEqual(decisions, [true], 'only the first tap decides the approval');
    assert.equal(f.sent.length, 1, 'only the approval decision note reaches sendUserMessage, never the second tap');
    assert.match(f.sent[0]!.text, /^\[Slack\] \(aprovação\) O operador aprovou no celular: deploy/);
    assert.equal(readSlackCursor(f.dir), 2);
    const expired = f.requests.filter(r => r.path === '/v1/slack/send' && /expirou ou foi decidida/.test(String((r.body as { text?: string }).text)));
    assert.deepEqual(expired.map(n => (n.body as { threadTs: string | null }).threadTs), ['1.1']);
  } finally { f.close(); }
});

test('threaded reply hydrates up to 20 recent replies with resolved authors and downloads root attachments once per thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-thread-'));
  const sent: string[] = [];
  const downloads: { fileId: string; channel?: string }[] = [];
  const rootFiles = [
    { id: 'F1', name: 'spec.png', mimetype: 'image/png', url: 'https://files.slack.com/files-pri/T1-F1/spec.png' },
    { id: 'F2', name: 'notes.pdf', mimetype: 'application/pdf', url: 'https://files.slack.com/files-pri/T1-F2/notes.pdf' },
  ];
  const threadMessages = [
    { ts: '1793000000.000100', user: 'U0ALICE', author: 'Alice Silva', text: 'Plano inicial do deploy', files: rootFiles },
    ...Array.from({ length: 24 }, (_, idx) => ({
      ts: `1793000000.${String(101 + idx).padStart(6, '0')}`,
      user: idx % 2 === 0 ? 'U0BOB' : 'U0ALICE',
      author: idx % 2 === 0 ? 'Bob' : 'Alice Silva',
      text: `reply-${idx + 1}`,
      files: [],
    })),
    { ts: '1793000000.000200', user: 'U0OWNER', author: 'Lucas', text: 'pode seguir com o plano?', files: [] },
  ];
  let inbox = [
    { seq: 1, ts: '1793000000.000200', thread: '1793000000.000100', channel: 'C0PROJ', channelName: 'proj', text: 'pode seguir com o plano?' },
  ];
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { sent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    request: async (_o, path, body: any) => {
      if (path.startsWith('/v1/slack/inbox')) { const batch = inbox; inbox = []; return { messages: batch }; }
      if (path === '/v1/slack/thread') return { messages: threadMessages, hasMore: false };
      if (path === '/v1/slack/download') { downloads.push(body); return { path: `/tmp/slack-files/${body.fileId === 'F1' ? 'spec.png' : 'notes.pdf'}` }; }
      return { ok: true };
    },
  });
  try {
    await bridge.poll();
    const first = sent[0]!;
    assert.match(first, /Em resposta à thread que começa com \(Alice Silva\); o assunto dele é este:\n> Plano inicial do deploy/);
    assert.match(first, /Anexos da mensagem inicial:\n- spec\.png \[image\/png\]: \/tmp\/slack-files\/spec\.png \(veja com read\)\n- notes\.pdf \[application\/pdf\]: \/tmp\/slack-files\/notes\.pdf/);
    assert.match(first, /Mensagens recentes da thread \(20\):/);
    assert.match(first, /- Bob: reply-5/);
    assert.match(first, /- Alice Silva: reply-24/);
    assert.doesNotMatch(first, /reply-4\b/, 'older replies beyond 20 are omitted');
    assert.doesNotMatch(first, /- Lucas: pode seguir com o plano\?/, 'triggering message is excluded from hydrated replies');
    assert.deepEqual(downloads, [{ fileId: 'F1', channel: 'C0PROJ' }, { fileId: 'F2', channel: 'C0PROJ' }]);

    inbox = [
      { seq: 2, ts: '1793000000.000201', thread: '1793000000.000100', channel: 'C0PROJ', channelName: 'proj', text: 'e os testes?' },
    ];
    await bridge.poll();
    assert.equal(downloads.length, 2, 'root attachments are not re-downloaded on subsequent turns in the same thread');
    assert.doesNotMatch(sent[1]!, /Anexos da mensagem inicial:/);
    assert.match(sent[1]!, /Mensagens recentes da thread \(20\):/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('registerSlackBridge exposes deferred read-only tools slack_read and slack_channels', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-tools-'));
  const registered = new Map<string, any>();
  const requests: { path: string; body: any }[] = [];
  const fakePi = {
    on: () => {},
    sendUserMessage: () => {},
    registerTool: (tool: any) => { registered.set(tool.name, tool); },
  } as never;
  registerSlackBridge(fakePi, () => ({ dir, name: 'p' }), () => {}, {
    request: async (_o, path, body) => {
      requests.push({ path, body });
      if (path === '/v1/slack/channels') {
        return { channels: [{ id: 'C0PROJ', name: 'proj', isPrivate: false, isIm: false, isMember: true, topic: 'Project updates' }] };
      }
      if (path === '/v1/slack/history') {
        return { messages: [{ ts: '1793000001.000000', user: 'U0ALICE', author: 'Alice', text: 'deploy ok', replyCount: 2, files: [] }], hasMore: true };
      }
      if (path === '/v1/slack/thread') {
        return { messages: [{ ts: '1793000001.000000', user: 'U0ALICE', author: 'Alice', text: 'root', files: [{ id: 'F1', name: 'log.txt', mimetype: 'text/plain', url: 'https://files.slack.com/a' }] }], hasMore: false };
      }
      return { ok: true };
    },
  });
  try {
    const readTool = registered.get('slack_read');
    const channelsTool = registered.get('slack_channels');
    assert.equal(readTool?.exposure, 'deferred');
    assert.equal(readTool?.defaultActive, false);
    assert.equal(channelsTool?.exposure, 'deferred');
    assert.equal(channelsTool?.defaultActive, false);

    const chOut = await channelsTool.execute('1', { limit: 10 });
    assert.match(chOut.content[0].text, /- #proj \(C0PROJ\) \[public, member\] — Project updates/);

    const histOut = await readTool.execute('2', { channel: 'C0PROJ', limit: 200, before: '1793000005.000000', after: '2026-01-01T00:00:00Z' });
    assert.match(histOut.content[0].text, /\[1793000001\.000000\] Alice: deploy ok \[2 replies\]/);
    assert.match(histOut.content[0].text, /hasMore=true; oldest=1793000001\.000000/);

    const threadOut = await readTool.execute('3', { channel: 'C0PROJ', thread_ts: '1793000001.000000', limit: 50 });
    assert.match(threadOut.content[0].text, /\[1793000001\.000000\] Alice: root \[files: log\.txt \(id=F1, text\/plain\)\]/);

    assert.deepEqual(requests, [
      { path: '/v1/slack/channels', body: { limit: 10 } },
      { path: '/v1/slack/history', body: { channel: 'C0PROJ', limit: 200, before: '1793000005.000000', after: '2026-01-01T00:00:00Z' } },
      { path: '/v1/slack/thread', body: { channel: 'C0PROJ', thread: '1793000001.000000', limit: 50 } },
    ]);

    await readTool.execute('4', { channel: '#proj' });
    assert.equal(requests.at(-1)?.body.channel, 'C0PROJ', 'a name reads the channel that slack_channels lists under it');
    await assert.rejects(readTool.execute('5', { channel: 'dm' }), /No readable Slack channel "dm"\. Readable: proj\./);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('slack_send returns channelId, ts, thread, and timestamps (including split posts) in text and details', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-send-meta-'));
  const registered = new Map<string, any>();
  let call = 0;
  const fakePi = {
    on: () => {},
    sendUserMessage: () => {},
    registerTool: (tool: any) => { registered.set(tool.name, tool); },
  } as never;
  const bridge = registerSlackBridge(fakePi, () => ({ dir, name: 'p' }), () => {}, {
    request: async (_o, path) => {
      if (path === '/v1/slack/send') {
        call++;
        if (call === 1) return { parts: 1, ts: '1793000001.000100', channel: 'C0DENTAI' };
        return { parts: 2, ts: '1793000002.000200', channel: 'D0OWNER', timestamps: ['1793000002.000100', '1793000002.000200'] };
      }
      return { ok: true };
    },
  });
  try {
    const sendTool = registered.get('slack_send');
    const first = await sendTool.execute('1', { text: 'Deploy ok', channel: 'dentai' });
    assert.match(first.content[0].text, /Sent to Slack #dentai \(channelId=C0DENTAI, ts=1793000001\.000100\)\./);
    assert.deepEqual(first.details, {
      channel: 'dentai',
      channelId: 'C0DENTAI',
      ts: '1793000001.000100',
      thread: '1793000001.000100',
      timestamps: ['1793000001.000100'],
    });

    const second = await sendTool.execute('2', { text: 'Long update', channel: 'dm' });
    assert.match(second.content[0].text, /channelId=D0OWNER, ts=1793000002\.000200, timestamps=1793000002\.000100,1793000002\.000200/);
    assert.deepEqual(second.details, {
      channel: null,
      channelId: 'D0OWNER',
      ts: '1793000002.000200',
      thread: '1793000002.000200',
      timestamps: ['1793000002.000100', '1793000002.000200'],
    });

    const posted = await bridge.post('Direct post', 'dentai');
    assert.equal(posted.channelId, 'D0OWNER');
    assert.deepEqual(posted.timestamps, ['1793000002.000100', '1793000002.000200']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('slack_action supports all eight operations, translates missing_scope on pins, and enforces slack.actions policy gates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-action-tool-'));
  const registered = new Map<string, any>();
  const requests: { path: string; body: any }[] = [];
  let failPinScope = false;
  let policy: Record<string, boolean> | undefined;
  const fakePi = {
    on: () => {},
    sendUserMessage: () => {},
    registerTool: (tool: any) => { registered.set(tool.name, tool); },
  } as never;
  registerSlackBridge(fakePi, () => ({ dir, name: 'p' }), () => {}, {
    actionsPolicy: () => policy,
    request: async (_o, path, body) => {
      requests.push({ path, body });
      if (failPinScope && (path === '/v1/slack/pin' || path === '/v1/slack/unpin' || path === '/v1/slack/pins')) {
        throw new HttpError(502, 'slack_missing_pin_scope');
      }
      if (path === '/v1/slack/reactions') {
        return { reactions: [{ name: 'white_check_mark', count: 2, users: ['U0OWNER', 'U0BOT'] }] };
      }
      if (path === '/v1/slack/pins') {
        return { pins: [{ ts: '1793000001.000100', channel: 'C0DENTAI', text: 'Release notes v1.2', user: 'U0BOT' }] };
      }
      return { ok: true };
    },
  });
  try {
    const actionTool = registered.get('slack_action');
    assert.equal(actionTool?.exposure, 'deferred');
    assert.equal(actionTool?.defaultActive, false);

    const edited = await actionTool.execute('1', { action: 'edit', channel: 'C0DENTAI', ts: '1793000001.000100', text: 'Updated' });
    assert.match(edited.content[0].text, /Edited message 1793000001\.000100 in C0DENTAI/);
    assert.deepEqual(edited.details, { ok: true, action: 'edit', channel: 'C0DENTAI', ts: '1793000001.000100' });

    const deleted = await actionTool.execute('2', { action: 'delete', channel: 'C0DENTAI', ts: '1793000001.000100' });
    assert.match(deleted.content[0].text, /Deleted message 1793000001\.000100 in C0DENTAI/);

    const reacted = await actionTool.execute('3', { action: 'react', channel: 'C0DENTAI', ts: '1793000001.000100', emoji: ':White_Check_Mark:' });
    assert.match(reacted.content[0].text, /Added :white_check_mark: reaction/);

    const unreacted = await actionTool.execute('4', { action: 'unreact', channel: 'C0DENTAI', ts: '1793000001.000100', emoji: 'white_check_mark' });
    assert.match(unreacted.content[0].text, /Removed :white_check_mark: reaction/);

    const reactions = await actionTool.execute('5', { action: 'reactions', channel: 'C0DENTAI', ts: '1793000001.000100' });
    assert.match(reactions.content[0].text, /:white_check_mark: \(2\): U0OWNER, U0BOT/);
    assert.equal(reactions.details.reactions.length, 1);

    const pinned = await actionTool.execute('6', { action: 'pin', channel: 'C0DENTAI', ts: '1793000001.000100' });
    assert.match(pinned.content[0].text, /Pinned message 1793000001\.000100 in C0DENTAI/);

    const unpinned = await actionTool.execute('7', { action: 'unpin', channel: 'C0DENTAI', ts: '1793000001.000100' });
    assert.match(unpinned.content[0].text, /Unpinned message 1793000001\.000100 in C0DENTAI/);

    const pins = await actionTool.execute('8', { action: 'list_pins', channel: 'C0DENTAI' });
    assert.match(pins.content[0].text, /\[1793000001\.000100\] <@U0BOT>: Release notes v1\.2/);
    assert.equal(pins.details.pins.length, 1);

    assert.deepEqual(requests, [
      { path: '/v1/slack/update', body: { channel: 'C0DENTAI', ts: '1793000001.000100', text: 'Updated' } },
      { path: '/v1/slack/delete', body: { channel: 'C0DENTAI', ts: '1793000001.000100' } },
      { path: '/v1/slack/react', body: { channel: 'C0DENTAI', ts: '1793000001.000100', name: 'white_check_mark', remove: false } },
      { path: '/v1/slack/react', body: { channel: 'C0DENTAI', ts: '1793000001.000100', name: 'white_check_mark', remove: true } },
      { path: '/v1/slack/reactions', body: { channel: 'C0DENTAI', ts: '1793000001.000100' } },
      { path: '/v1/slack/pin', body: { channel: 'C0DENTAI', ts: '1793000001.000100' } },
      { path: '/v1/slack/unpin', body: { channel: 'C0DENTAI', ts: '1793000001.000100' } },
      { path: '/v1/slack/pins', body: { channel: 'C0DENTAI' } },
    ]);

    failPinScope = true;
    for (const req of [
      { action: 'pin', channel: 'C0DENTAI', ts: '1793000001.000100' },
      { action: 'unpin', channel: 'C0DENTAI', ts: '1793000001.000100' },
      { action: 'list_pins', channel: 'C0DENTAI' },
    ]) {
      await assert.rejects(actionTool.execute('9', req), /pins:read.*pins:write/);
    }
    await actionTool.execute('10', { action: 'edit', channel: 'C0DENTAI', ts: '1793000001.000100', text: 'Still works' });
    failPinScope = false;

    policy = { pins: false, delete: false };
    await assert.rejects(actionTool.execute('11', { action: 'pin', channel: 'C0DENTAI', ts: '1793000001.000100' }), /disabled by configuration/);
    await assert.rejects(actionTool.execute('12', { action: 'list_pins', channel: 'C0DENTAI' }), /disabled by configuration/);
    await assert.rejects(actionTool.execute('13', { action: 'delete', channel: 'C0DENTAI', ts: '1793000001.000100' }), /disabled by configuration/);
    await actionTool.execute('14', { action: 'edit', channel: 'C0DENTAI', ts: '1793000001.000100', text: 'Allowed edit' });

    policy = { messages: false, edit: true };
    await assert.rejects(actionTool.execute('15', { action: 'delete', channel: 'C0DENTAI', ts: '1793000001.000100' }), /disabled by configuration/);
    await actionTool.execute('16', { action: 'edit', channel: 'C0DENTAI', ts: '1793000001.000100', text: 'Explicitly enabled' });

    saveConfig(dir, { ...defaults, slack: { actions: { pins: false, delete: false } } });
    assert.deepEqual(loadConfig(dir).slack?.actions, { pins: false, delete: false });
    saveConfig(dir, { ...defaults, slack: { actions: { nope: false } as never } });
    assert.throws(() => loadConfig(dir), /slack\.actions\.nope/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('slack_action supports member_info and emoji_list, caps emoji text output, maps missing emoji:read, and enforces policy gates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-member-emoji-'));
  const registered = new Map<string, any>();
  const requests: { path: string; body: any }[] = [];
  let failEmojiScope = false;
  let emojiResponse: unknown = {
    emojis: [
      { name: 'lgtm', alias: 'shipit' },
      { name: 'shipit' },
    ],
    total: 2,
    truncated: false,
  };
  let policy: Record<string, boolean> | undefined;
  const fakePi = {
    on: () => {},
    sendUserMessage: () => {},
    registerTool: (tool: any) => { registered.set(tool.name, tool); },
  } as never;
  registerSlackBridge(fakePi, () => ({ dir, name: 'p' }), () => {}, {
    actionsPolicy: () => policy,
    request: async (_o, path, body) => {
      requests.push({ path, body });
      if (path === '/v1/slack/member') {
        if ((body as { user?: string })?.user === 'U0MISSING') {
          throw new HttpError(404, 'slack_user_not_found');
        }
        return {
          member: {
            id: 'U0ALICE',
            name: 'alice',
            realName: 'Alice Smith',
            displayName: 'alice.s',
            title: 'Staff Engineer',
            statusText: 'Focusing',
            statusEmoji: ':coffee:',
            tz: 'America/Sao_Paulo',
            isBot: false,
            isAdmin: true,
            isOwner: false,
            deleted: false,
          },
        };
      }
      if (path === '/v1/slack/emojis') {
        if (failEmojiScope) throw new HttpError(502, 'slack_missing_emoji_scope');
        return emojiResponse;
      }
      return { ok: true };
    },
  });
  try {
    const actionTool = registered.get('slack_action');

    const member = await actionTool.execute('1', { action: 'member_info', user: 'U0ALICE' });
    assert.match(member.content[0].text, /Alice Smith \(@alice, U0ALICE\)/);
    assert.match(member.content[0].text, /Display name: alice\.s/);
    assert.match(member.content[0].text, /Title: Staff Engineer/);
    assert.match(member.content[0].text, /Status: :coffee: Focusing/);
    assert.match(member.content[0].text, /Timezone: America\/Sao_Paulo/);
    assert.match(member.content[0].text, /Flags: admin/);
    assert.equal(member.details.action, 'member_info');
    assert.equal(member.details.member.id, 'U0ALICE');

    const emojis = await actionTool.execute('2', { action: 'emoji_list' });
    assert.match(emojis.content[0].text, /- :lgtm: -> :shipit:/);
    assert.match(emojis.content[0].text, /- :shipit:/);
    assert.deepEqual(emojis.details, {
      ok: true,
      action: 'emoji_list',
      emojis: [
        { name: 'lgtm', alias: 'shipit' },
        { name: 'shipit' },
      ],
      total: 2,
      truncated: false,
    });

    const boundedEntries = Array.from({ length: 50 }, (_, i) => ({
      name: `emoji_${String(i + 1).padStart(2, '0')}`,
      ...(i === 1 ? { alias: 'emoji_01' } : {}),
    }));
    emojiResponse = { emojis: boundedEntries, total: 65, truncated: true };
    const capped = await actionTool.execute('3', { action: 'emoji_list' });
    assert.match(capped.content[0].text, /- :emoji_02: -> :emoji_01:/);
    assert.match(capped.content[0].text, /\.\.\. and 15 more custom emojis \(65 total; showing first 50\)\./);
    assert.equal(capped.details.emojis.length, 50);
    assert.equal(capped.details.total, 65);
    assert.equal(capped.details.truncated, true);

    const legacyMap: Record<string, string> = {};
    for (let i = 1; i <= 65; i++) {
      legacyMap[`legacy_${String(i).padStart(2, '0')}`] = i === 2
        ? 'alias:legacy_01'
        : `https://emoji.slack-edge.com/${i}.png`;
    }
    emojiResponse = { emojis: legacyMap };
    const legacy = await actionTool.execute('3b', { action: 'emoji_list' });
    assert.match(legacy.content[0].text, /- :legacy_02: -> :legacy_01:/);
    assert.match(legacy.content[0].text, /\.\.\. and 15 more custom emojis \(65 total; showing first 50\)\./);
    assert.equal(legacy.details.emojis.length, 50);
    assert.equal(legacy.details.total, 65);
    assert.equal(legacy.details.truncated, true);
    assert.equal(JSON.stringify(legacy.details).includes('https://'), false);

    assert.deepEqual(requests, [
      { path: '/v1/slack/member', body: { user: 'U0ALICE' } },
      { path: '/v1/slack/emojis', body: { limit: 50 } },
      { path: '/v1/slack/emojis', body: { limit: 50 } },
      { path: '/v1/slack/emojis', body: { limit: 50 } },
    ]);

    await assert.rejects(actionTool.execute('4', { action: 'member_info', user: 'bad' }), /valid Slack user ID/);
    await assert.rejects(actionTool.execute('5', { action: 'member_info', user: 'U0MISSING' }), /U0MISSING.*not found/);
    await assert.rejects(actionTool.execute('6', { action: 'list_pins' }), /valid Slack channel ID/);

    failEmojiScope = true;
    await assert.rejects(actionTool.execute('7', { action: 'emoji_list' }), /emoji:read/);
    failEmojiScope = false;

    policy = { members: false, emojis: false };
    await assert.rejects(actionTool.execute('8', { action: 'member_info', user: 'U0ALICE' }), /disabled by configuration/);
    await assert.rejects(actionTool.execute('9', { action: 'emoji_list' }), /disabled by configuration/);

    policy = { members: false, member_info: true, emojis: false, emoji_list: true };
    await actionTool.execute('10', { action: 'member_info', user: 'U0ALICE' });
    await actionTool.execute('11', { action: 'emoji_list' });

    saveConfig(dir, { ...defaults, slack: { actions: { members: false, emojis: false } } });
    assert.deepEqual(loadConfig(dir).slack?.actions, { members: false, emojis: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hydrated thread replies and quoted messages surface file IDs and MIME types', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-file-meta-'));
  const sent: string[] = [];
  let inbox = [
    {
      seq: 1,
      ts: '1793000000.000200',
      thread: '1793000000.000100',
      channel: 'C0PROJ',
      channelName: 'proj',
      text: 'olha isso https://workspace.slack.com/archives/C0OTHER/p1793000000000050',
    },
  ];
  const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { sent.push(text); }) as never }, () => ({ dir, name: 'p' }), {
    request: async (_o, path) => {
      if (path.startsWith('/v1/slack/inbox')) { const batch = inbox; inbox = []; return { messages: batch }; }
      if (path === '/v1/slack/thread') {
        return {
          messages: [
            { ts: '1793000000.000100', user: 'U0ALICE', author: 'Alice', text: 'abertura', files: [] },
            {
              ts: '1793000000.000150',
              user: 'U0BOB',
              author: 'Bob',
              text: 'segue o print e o audio',
              files: [
                { id: 'F0SCRN', name: 'erro.png', mimetype: 'image/png', url: 'https://files.slack.com/files-pri/T1-F0SCRN/erro.png' },
                { id: 'F0VOZ', name: 'nota.ogg', mimetype: 'audio/ogg', url: 'https://files.slack.com/files-pri/T1-F0VOZ/nota.ogg' },
              ],
            },
          ],
          hasMore: false,
        };
      }
      if (path === '/v1/slack/fetch') {
        return {
          user: 'U0CAROL',
          text: 'relatorio anexo',
          files: [{ id: 'F0PDF', name: 'report.pdf', mimetype: 'application/pdf', url: 'https://files.slack.com/files-pri/T1-F0PDF/report.pdf' }],
        };
      }
      return { ok: true };
    },
  });
  try {
    await bridge.poll();
    const prompt = sent[0]!;
    assert.match(prompt, /- Bob: segue o print e o audio \[anexos: erro\.png \(id=F0SCRN, image\/png\), nota\.ogg \(id=F0VOZ, audio\/ogg\)\]/);
    assert.match(prompt, /Mensagem linkada \(<@U0CAROL> em <#C0OTHER>\):\n> relatorio anexo\nAnexos: report\.pdf \(id=F0PDF, application\/pdf\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('slack_download is deferred read-only, saves attachments without base64, supports optional audio transcription, and maps errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-download-tool-'));
  const registered = new Map<string, any>();
  const requests: { path: string; body: any }[] = [];
  const transcribed: string[] = [];
  let failTranscribe = false;
  let failWith: Error | undefined;
  const fakePi = {
    on: () => {},
    sendUserMessage: () => {},
    registerTool: (tool: any) => { registered.set(tool.name, tool); },
  } as never;
  registerSlackBridge(fakePi, () => ({ dir, name: 'p' }), () => {}, {
    transcribe: async (audioPath) => {
      transcribed.push(audioPath);
      if (failTranscribe) throw new Error('whisper missing');
      return 'deploy aprovado';
    },
    request: async (_o, path, body: any) => {
      requests.push({ path, body });
      if (failWith) throw failWith;
      if (path === '/v1/slack/download') {
        if (body.fileId === 'F0IMG1') return { id: 'F0IMG1', name: 'screen.png', mimetype: 'image/png', path: '/tmp/slack-files/1-screen.png', bytes: 4096 };
        if (body.fileId === 'F0DOC1') return { id: 'F0DOC1', name: 'report.pdf', mimetype: 'application/pdf', path: '/tmp/slack-files/2-report.pdf', bytes: 2048 };
        if (body.fileId === 'F0AUD1') return { id: 'F0AUD1', name: 'voice.ogg', mimetype: 'audio/ogg', path: '/tmp/slack-files/3-voice.ogg', bytes: 1024 };
      }
      return { ok: true };
    },
  });
  try {
    const downloadTool = registered.get('slack_download');
    assert.equal(downloadTool?.exposure, 'deferred');
    assert.equal(downloadTool?.defaultActive, false);

    const img = await downloadTool.execute('1', { file_id: 'F0IMG1', channel: 'C0PROJ' });
    assert.equal(img.content.length, 1);
    assert.equal(img.content[0].type, 'text', 'never returns inline base64 image payloads');
    assert.match(img.content[0].text, /Downloaded screen\.png \(F0IMG1, image\/png, 4096 bytes\)/);
    assert.match(img.content[0].text, /Path: \/tmp\/slack-files\/1-screen\.png/);
    assert.match(img.content[0].text, /inspect this image with the read tool/);
    assert.deepEqual(img.details, { fileId: 'F0IMG1', name: 'screen.png', mimetype: 'image/png', path: '/tmp/slack-files/1-screen.png', bytes: 4096 });

    const doc = await downloadTool.execute('2', { file_id: 'F0DOC1' });
    assert.match(doc.content[0].text, /Downloaded report\.pdf \(F0DOC1, application\/pdf, 2048 bytes\)/);
    assert.doesNotMatch(doc.content[0].text, /inspect this image/);

    const aud = await downloadTool.execute('3', { file_id: 'F0AUD1' });
    assert.match(aud.content[0].text, /Transcript: "deploy aprovado"/);
    assert.equal(aud.details.transcript, 'deploy aprovado');
    assert.deepEqual(transcribed, ['/tmp/slack-files/3-voice.ogg']);

    const audNoTx = await downloadTool.execute('4', { file_id: 'F0AUD1', transcribe: false });
    assert.doesNotMatch(audNoTx.content[0].text, /Transcript:/);
    assert.equal(transcribed.length, 1, 'transcribe=false skips local transcription');

    failTranscribe = true;
    const audErrTx = await downloadTool.execute('5', { file_id: 'F0AUD1', transcribe: true });
    assert.match(audErrTx.content[0].text, /Audio note: local transcription failed: whisper missing/);
    failTranscribe = false;

    assert.deepEqual(requests.slice(0, 2), [
      { path: '/v1/slack/download', body: { fileId: 'F0IMG1', channel: 'C0PROJ' } },
      { path: '/v1/slack/download', body: { fileId: 'F0DOC1' } },
    ]);

    failWith = new HttpError(403, 'channel_not_visible');
    await assert.rejects(downloadTool.execute('6', { file_id: 'F0DENY' }), /Access denied: the operator cannot see/);

    failWith = new HttpError(403, 'slack_file_forbidden');
    await assert.rejects(downloadTool.execute('7', { file_id: 'F0PERM' }), /missing files:read permission/);

    failWith = new HttpError(404, 'slack_file_not_found');
    await assert.rejects(downloadTool.execute('8', { file_id: 'F0MISS' }), /not found or has been deleted/);

    failWith = new HttpError(413, 'file_too_large');
    await assert.rejects(downloadTool.execute('9', { file_id: 'F0HUGE' }), /exceeds the 50 MB download size limit/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('SlackBridge.poll delivers edits interactively, records opt-in passive lifecycle events silently via sendMessage(triggerTurn: false), honors slack.events policy, and skips reactions/approvals/commands', async t => {
  let decided = false;
  let undoCalled = false;
  let eventsPolicy: Record<string, boolean> | undefined;
  const inbox: Parameters<typeof fixture>[0] = [
    {
      seq: 1, ts: '1793000000.000100', thread: '1793000000.000050', channel: 'D0OWNER', text: 'aprovar',
      lifecycleEvent: { kind: 'message_changed', targetTs: '1793000000.000100', threadTs: '1793000000.000050', previousText: 'status', text: 'aprovar', user: 'U0OWNER' },
    },
    {
      seq: 2, ts: '1793000001.000200', thread: null, channel: 'C0DENTAI', channelName: 'dentai', text: '',
      lifecycleEvent: { kind: 'message_deleted', targetTs: '1793000000.000100', previousText: 'mensagem errada', user: 'U0OWNER' },
    },
    {
      seq: 3, ts: '1793000001.000300', thread: null, channel: 'C0DENTAI', channelName: 'dentai', text: '',
      lifecycleEvent: { kind: 'reaction_added', emoji: 'thumbsup', targetTs: '1793000000.000100', user: 'U0OWNER', itemUser: 'U0BOT' },
    },
    {
      seq: 4, ts: '1793000001.000400', thread: null, channel: 'C0DENTAI', channelName: 'dentai', text: '',
      lifecycleEvent: { kind: 'pin_added', targetTs: '1793000000.000100', user: 'U0OWNER', text: 'Checklist' },
    },
    {
      seq: 5, ts: '1793000001.000500', thread: null, channel: 'C0DENTAI', channelName: 'dentai', text: '',
      lifecycleEvent: { kind: 'channel_rename', name: 'dentai-v2' },
    },
  ];
  const f = fixture(inbox, {
    eventsPolicy: () => eventsPolicy,
    everyAnswer: () => true,
    memoryUndo: () => { undoCalled = true; return 'undone'; },
  });
  t.after(() => f.close());

  await f.bridge.askApproval({
    token: 'tok-1', summary: 'deploy', label: 'deploy', expires: Date.now() + 60_000,
    decide: () => { decided = true; return true; },
  });
  eventsPolicy = { deletes: true, reactions: true, membership: true, pins: false };

  const delivered = await f.bridge.poll();
  assert.equal(delivered, 4, 'pin_added is skipped by policy while the other 4 events deliver');
  assert.equal(readSlackCursor(f.dir), 5);
  assert.equal(decided, false, 'lifecycle edit with "aprovar" never decides a pending approval');
  assert.equal(undoCalled, false, 'lifecycle events never trigger memoryUndo');
  assert.deepEqual(f.requests.filter(r => r.path === '/v1/slack/react'), [], 'lifecycle events never post :eyes: reactions');

  assert.equal(f.sent.length, 1, 'only message_changed uses sendUserMessage');
  assert.deepEqual(f.sent[0]!.options, { deliverAs: 'steer' });
  assert.equal(kindOf(f.sent[0]!.text), 'slack');
  assert.match(f.sent[0]!.text, /Mensagem editada · ts 1793000000\.000100 · thread 1793000000\.000050/);
  assert.match(f.sent[0]!.text, /Antes: status/);
  assert.match(f.sent[0]!.text, /Agora: aprovar/);

  assert.equal(f.customMessages.length, 3, 'passive lifecycle events are delivered via sendMessage');
  for (const entry of f.customMessages) {
    assert.equal(entry.message.customType, SLACK_EVENT_TYPE);
    assert.equal(entry.message.display, true);
    assert.deepEqual(entry.options, { triggerTurn: false });
    assert.equal(kindOf(entry.message.content), 'machine', 'passive lifecycle events are classified as machine notices');
    assert.match(entry.message.content, /^\[OptChat Slack event\] /);
  }
  assert.match(f.customMessages[0]!.message.content, /message_deleted in #dentai/);
  assert.match(f.customMessages[0]!.message.content, /Previous text: mensagem errada/);
  assert.match(f.customMessages[1]!.message.content, /reaction_added in #dentai: <@U0OWNER> added :thumbsup: on message ts=1793000000\.000100/);
  assert.match(f.customMessages[2]!.message.content, /channel_rename in #dentai: channel was renamed to #dentai-v2/);

  const defaultPolicyBridge = fixture(inbox);
  t.after(() => defaultPolicyBridge.close());
  assert.equal(await defaultPolicyBridge.bridge.poll(), 1, 'with slack.events omitted, only message_changed is delivered');
  assert.equal(readSlackCursor(defaultPolicyBridge.dir), 5, 'skipped passive events still advance the Slack cursor');
  assert.equal(defaultPolicyBridge.sent.length, 1);
  assert.equal(defaultPolicyBridge.customMessages.length, 0);

  const activeInbox: Parameters<typeof fixture>[0] = [];
  const activeRunBridge = fixture(activeInbox, {
    eventsPolicy: () => ({ reactions: true }),
    idle: () => false,
  });
  t.after(() => activeRunBridge.close());
  await activeRunBridge.bridge.poll();
  await settle();
  activeRunBridge.bridge.runStarted();
  const homesBefore = activeRunBridge.homes.length;
  activeInbox.push(inbox[2]!);
  assert.equal(await activeRunBridge.bridge.poll(), 1);
  assert.equal(activeRunBridge.sent.length, 0, 'passive event during an active run never calls sendUserMessage/steer');
  assert.equal(activeRunBridge.customMessages.length, 1);
  assert.deepEqual(activeRunBridge.customMessages[0]!.options, { triggerTurn: false });
  assert.equal(readSlackCursor(activeRunBridge.dir), 3);
  await settle();
  assert.equal(activeRunBridge.homes.length, homesBefore, 'passive event during an active run does not trigger App Home refresh');

  const passiveDir = mkdtempSync(join(tmpdir(), 'slack-passive-home-'));
  t.after(() => rmSync(passiveDir, { recursive: true, force: true }));
  writeAreas(passiveDir);
  const homes: HomeBody[] = [];
  const hooked = hookedPi();
  registerSlackBridge(hooked.pi, () => ({ dir: passiveDir, name: 'p', bot: false }), undefined, {
    request: async (_owner, path, body) => {
      if (path === '/v1/slack/home') { homes.push(body as HomeBody); return { ok: true }; }
      return { messages: [] };
    },
  });
  hooked.fire('message_end', {
    message: { role: 'custom', customType: SLACK_EVENT_TYPE, content: f.customMessages[1]!.message.content, display: true, timestamp: Date.now() },
  });
  await settle();
  assert.equal(homes.length, 0, 'passive Slack event custom message leaves App Home idle');

  saveConfig(f.dir, { ...defaults, slack: { events: { pins: false, reaction_removed: false } } });
  assert.deepEqual(loadConfig(f.dir).slack?.events, { pins: false, reaction_removed: false });
  saveConfig(f.dir, { ...defaults, slack: { events: { nope: false } as never } });
  assert.throws(() => loadConfig(f.dir), /slack\.events\.nope/);
});

test('multi-page thread hydration uses 1 tail loopback request with identical prompt text, falls back on HTTP 400/404, and preserves readHistory paging', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-thread-tail-'));
  const rootTs = '1793000000.000100';
  const currentTs = '1793000000.000600';
  const root = { ts: rootTs, user: 'U0ALICE', author: 'Alice Silva', text: 'Plano do release v2', files: [] };
  const page1 = [
    root,
    ...Array.from({ length: 199 }, (_, i) => ({
      ts: `1793000000.${String(101 + i).padStart(6, '0')}`,
      user: 'U0P1',
      author: 'OldOne',
      text: `p1-${i + 1}`,
      files: [],
    })),
  ];
  const page2 = [
    root,
    ...Array.from({ length: 200 }, (_, i) => ({
      ts: `1793000000.${String(300 + i).padStart(6, '0')}`,
      user: 'U0P2',
      author: 'MidTwo',
      text: `p2-${i + 1}`,
      files: [],
    })),
  ];
  const page3 = [
    root,
    ...Array.from({ length: 15 }, (_, i) => ({
      ts: `1793000000.${String(500 + i).padStart(6, '0')}`,
      user: 'U0TAIL',
      author: 'Carol',
      text: `tail-${i + 1}`,
      files: [],
    })),
    { ts: currentTs, user: 'U0OWNER', author: 'Lucas', text: 'podemos publicar?', files: [] },
  ];
  const allReplies = [...page1.slice(1), ...page2.slice(1), ...page3.slice(1)];

  const runWithMode = async (mode: 'tail' | 'legacy-400' | 'legacy-404') => {
    const sent: string[] = [];
    const threadRequests: Record<string, unknown>[] = [];
    const fetchRequests: Record<string, unknown>[] = [];
    let inbox = [
      { seq: 1, ts: currentTs, thread: rootTs, channel: 'C0PROJ', channelName: 'proj', text: 'podemos publicar?' },
    ];
    const subDir = mkdtempSync(join(dir, `${mode}-`));
    const bridge = new SlackBridge({ sendUserMessage: ((text: string) => { sent.push(text); }) as never }, () => ({ dir: subDir, name: 'p' }), {
      request: async (_o, path, body: any) => {
        if (path.startsWith('/v1/slack/inbox')) { const batch = inbox; inbox = []; return { messages: batch }; }
        if (path === '/v1/slack/thread') {
          threadRequests.push(body);
          if (mode === 'legacy-404') throw new HttpError(404, 'Not found');
          if (mode === 'legacy-400' && body.tail) throw new HttpError(400, 'Bad request');
          if (body.tail === true) {
            const kept = allReplies.filter(m => m.ts !== body.excludeTs).slice(-(body.limit ?? 20));
            return { messages: [root, ...kept], hasMore: false };
          }
          if (!body.after) return { messages: page1, hasMore: true };
          if (body.after === page1.at(-1)!.ts) return { messages: page2, hasMore: true };
          return { messages: page3, hasMore: false };
        }
        if (path === '/v1/slack/fetch') {
          fetchRequests.push(body);
          return root;
        }
        return { ok: true };
      },
    });
    await bridge.poll();
    return { prompt: sent[0]!, threadRequests, fetchRequests, bridge };
  };

  try {
    const tailRun = await runWithMode('tail');
    const legacy400Run = await runWithMode('legacy-400');
    const legacy404Run = await runWithMode('legacy-404');

    assert.equal(tailRun.threadRequests.length, 1, 'tail mode issues exactly 1 /v1/slack/thread loopback request');
    assert.deepEqual(tailRun.threadRequests[0], {
      channel: 'C0PROJ',
      thread: rootTs,
      limit: 20,
      tail: true,
      excludeTs: currentTs,
    });
    assert.equal(legacy400Run.threadRequests.length, 4, 'legacy 400 fallback retries without tail and pages all 3 pages');
    assert.equal(tailRun.prompt, legacy400Run.prompt, 'tail hydration produces identical prompt text as legacy multi-page hydration');
    assert.match(tailRun.prompt, /Mensagens recentes da thread \(20\):/);
    assert.match(tailRun.prompt, /- MidTwo: p2-196/);
    assert.match(tailRun.prompt, /- Carol: tail-15/);
    assert.doesNotMatch(tailRun.prompt, /podemos publicar\?\n- Lucas:/);

    assert.equal(legacy404Run.fetchRequests.length, 1, 'HTTP 404 on /v1/slack/thread falls back to /v1/slack/fetch');
    assert.match(legacy404Run.prompt, /Plano do release v2/);

    const readRes = await tailRun.bridge.readHistory({ channel: 'C0PROJ', thread_ts: rootTs, limit: 50 });
    assert.equal(readRes.hasMore, true, 'readHistory keeps forward pagination and hasMore unchanged');
    assert.equal(readRes.messages.length, page1.length);
    assert.deepEqual(tailRun.threadRequests[1], { channel: 'C0PROJ', thread: rootTs, limit: 50 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bridge tool schemas and runtime paths share canonical slack-ids validators and 9-digit timestamp parity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-ids-'));
  const registered = new Map<string, any>();
  const requests: { path: string; body: any }[] = [];
  const undoCalls: unknown[] = [];
  const ts9 = '1793000000.123456789';
  const ts10 = '1793000000.1234567890';
  let inbox: any[] = [
    { seq: 1, ts: ts9, thread: null, channel: 'D0OWNER', text: '', undoTs: ts9 },
    { seq: 2, ts: ts9, thread: null, channel: 'D0OWNER', text: '', undoTs: ts10 },
  ];
  const fakePi = {
    on: () => {},
    sendUserMessage: () => {},
    registerTool: (tool: any) => { registered.set(tool.name, tool); },
  } as never;
  const bridge = registerSlackBridge(fakePi, () => ({ dir, name: 'p' }), () => {}, {
    memoryUndo: req => { undoCalls.push(req); return 'undone'; },
    request: async (_o, path, body) => {
      if (path.startsWith('/v1/slack/inbox')) { const batch = inbox; inbox = []; return { messages: batch }; }
      requests.push({ path, body });
      return { ok: true };
    },
  });
  try {
    const actionTool = registered.get('slack_action');
    const readTool = registered.get('slack_read');
    const downloadTool = registered.get('slack_download');

    assert.equal(actionTool.parameters.properties.channel.pattern, SLACK_CHANNEL_ID.source);
    assert.equal(actionTool.parameters.properties.ts.pattern, SLACK_TS.source);
    assert.equal(readTool.parameters.properties.thread_ts.pattern, SLACK_TS.source);
    assert.equal(downloadTool.parameters.properties.file_id.pattern, SLACK_FILE_ID.source);
    assert.equal(downloadTool.parameters.properties.channel.pattern, SLACK_CHANNEL_ID.source);

    const tsPattern = new RegExp(actionTool.parameters.properties.ts.pattern);
    assert.equal(tsPattern.test(ts9), true);
    assert.equal(tsPattern.test(ts10), false);

    const edited = await actionTool.execute('1', { action: 'edit', channel: 'C0DENTAI', ts: ts9, text: 'Nine digits' });
    assert.equal(edited.details.ts, ts9);
    assert.equal(requests.at(-1)?.body.ts, ts9);
    await assert.rejects(
      actionTool.execute('2', { action: 'edit', channel: 'C0DENTAI', ts: ts10, text: 'Ten digits' }),
      /requires a valid message ts/,
    );

    await bridge.poll();
    assert.equal(undoCalls.length, 1);
    assert.deepEqual(undoCalls[0], { action: 'undo', arg: '', slack: `slack:D0OWNER:${ts9}`, seq: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('SlackBridge queue mode switches per surface, isolates mid-run follow-ups from steering notes/quickReply/active card, and binds queued follow-up turns to their original channel and thread', async t => {
  let quickCalls = 0;
  const inbox: Parameters<typeof fixture>[0] = [];
  const f = fixture(inbox, {
    idle: () => false,
    quickReply: async () => { quickCalls++; return 'quick reply'; },
    taskThreadAfterMs: () => 0,
  });
  t.after(() => f.close());

  inbox.push({ seq: 1, ts: '1.0', thread: null, text: 'fila' });
  inbox.push({ seq: 2, ts: '2.0', thread: null, text: 'fila followup' });
  inbox.push({ seq: 3, ts: '3.0', thread: null, text: '/queue invalid' });
  await f.bridge.poll();
  assert.equal(f.sent.length, 0, 'queue commands never start a model turn');
  const bodyOf = (r: { body?: unknown }) => (r.body ?? {}) as Record<string, unknown>;
  const dmCmdReplies = f.requests.filter(r => r.path === '/v1/slack/send').map(r => String(bodyOf(r).text ?? ''));
  assert.match(dmCmdReplies[0]!, /DM do Slack.*steer/i);
  assert.match(dmCmdReplies[1]!, /DM do Slack.*\*followup\*/i);
  assert.match(dmCmdReplies[2]!, /inválido/i);

  inbox.push({ seq: 4, ts: '4.0', thread: null, channel: 'D0OWNER', text: 'primeira tarefa longa' });
  await f.bridge.poll();
  assert.equal(f.sent.length, 1);
  const turn1Prompt = f.sent[0]!.text;
  f.bridge.runStarted();
  f.bridge.sawUserMessage(turn1Prompt);
  await settle();
  const cardPostsBefore = f.requests.filter(r => r.path === '/v1/slack/update').length;

  inbox.push({ seq: 5, ts: '5.0', thread: null, channel: 'D0OWNER', text: 'segunda tarefa na fila' });
  await f.bridge.poll();
  assert.equal(f.sent.length, 2);
  const turn2 = f.sent[1]!;
  assert.deepEqual(turn2.options, { deliverAs: 'followUp' }, 'DM follow-up mode persists across turns');
  assert.doesNotMatch(turn2.text, /Arrived while you were working/, 'follow-up omits MID_RUN and QUICK_RUN');
  assert.equal(quickCalls, 0, 'follow-up skips quickAnswer');
  const cardUpdatesAfterQueue = f.requests.filter(r => r.path === '/v1/slack/update').slice(cardPostsBefore);
  assert.equal(cardUpdatesAfterQueue.some(u => String(bodyOf(u).text ?? '').includes('segunda tarefa na fila')), false, 'active card stays isolated from queued follow-up');
  const acks = f.requests.filter(r => r.path === '/v1/slack/send' && /enfileirada/i.test(String(bodyOf(r).text ?? '')));
  assert.equal(acks.length, 1, 'mid-run follow-up posts a brief confirmation');

  inbox.push({ seq: 6, ts: '6.0', thread: null, channel: 'D0OWNER', text: '/steer muda o foco agora!' });
  await f.bridge.poll();
  assert.equal(f.sent.length, 3);
  const steerOverride = f.sent[2]!;
  assert.deepEqual(steerOverride.options, { deliverAs: 'steer' }, '/steer overrides followup surface default');
  assert.match(steerOverride.text, /\[Slack\] muda o foco agora!/);
  assert.match(steerOverride.text, /Arrived while you were working/, 'steered mid-run message still gets steering instructions');
  assert.equal(quickCalls, 1, 'steered mid-run message still triggers quickAnswer');

  inbox.push({ seq: 7, ts: '7.0', thread: '7.001', channel: 'C0PROJ', channelName: 'dentai', text: '/followup verifica o PR #88 no canal!' });
  await f.bridge.poll();
  assert.equal(f.sent.length, 4);
  const channelFollowUp = f.sent[3]!;
  assert.deepEqual(channelFollowUp.options, { deliverAs: 'followUp' });
  assert.match(channelFollowUp.text, /\[Slack #dentai\] verifica o PR #88 no canal!/);
  assert.doesNotMatch(channelFollowUp.text, /Arrived while you were working/);
  assert.equal(quickCalls, 1, 'project-channel /followup skips quickAnswer');

  f.bridge.assistantSaid({ role: 'assistant', content: [{ type: 'text', text: 'Resposta da primeira tarefa.' }], stopReason: 'stop' } as unknown as AgentMessage);
  f.bridge.sawUserMessage(channelFollowUp.text);
  await settle();
  const sendsAfterTurn1 = f.requests.filter(r => r.path === '/v1/slack/send');
  assert.ok(sendsAfterTurn1.some(r => bodyOf(r).text === 'Resposta da primeira tarefa.' && !bodyOf(r).channel), 'first turn reply goes to DM');

  await f.bridge.runEnded([{ role: 'assistant', content: [{ type: 'text', text: 'PR #88 verificado.' }], stopReason: 'stop' } as unknown as AgentMessage]);
  const channelReply = f.requests.filter(r => r.path === '/v1/slack/send').find(r => bodyOf(r).text === 'PR #88 verificado.');
  assert.ok(channelReply, 'queued follow-up turn reply is posted');
  assert.equal(bodyOf(channelReply!).channel, 'dentai', 'follow-up answer routes back to originating project channel');
  assert.equal(bodyOf(channelReply!).threadTs, '7.001', 'follow-up answer routes back to originating thread');
});

test('SlackBridge respects profile queueConfig per-surface defaults independently for DM and project channels', async t => {
  const inbox: Parameters<typeof fixture>[0] = [];
  const f = fixture(inbox, {
    idle: () => false,
    queueConfig: () => ({ slackDm: 'followup', slackChannel: 'steer' }),
  });
  t.after(() => f.close());

  f.bridge.runStarted();
  inbox.push({ seq: 1, ts: '1.0', thread: null, channel: 'D0OWNER', text: 'dm mid-run' });
  inbox.push({ seq: 2, ts: '2.0', thread: null, channel: 'C0PROJ', channelName: 'dentai', text: 'channel mid-run' });
  inbox.push({ seq: 3, ts: '3.0', thread: null, channel: 'C0PROJ', channelName: 'dentai', text: '/queue followup' });
  inbox.push({ seq: 4, ts: '4.0', thread: null, channel: 'C0PROJ', channelName: 'dentai', text: 'channel after switch' });
  await f.bridge.poll();

  assert.equal(f.sent.length, 3);
  assert.deepEqual(f.sent[0]!.options, { deliverAs: 'followUp' }, 'DM uses slackDm=followup');
  assert.deepEqual(f.sent[1]!.options, { deliverAs: 'steer' }, 'channel uses slackChannel=steer');
  assert.deepEqual(f.sent[2]!.options, { deliverAs: 'followUp' }, 'channel switches to followup after /queue followup');
});

test('SlackBridge delivers unprefixed DM messages starting with delivery or side keywords verbatim while routing prefixed commands and /optchat slash invocations', async t => {
  const sideCalls: string[] = [];
  const inbox: Parameters<typeof fixture>[0] = [];
  const f = fixture(inbox, {
    idle: () => false,
    sideQuestion: async (question: string) => {
      sideCalls.push(question);
      return `side:${question}`;
    },
  });
  t.after(() => f.close());

  f.bridge.runStarted();
  inbox.push(
    { seq: 1, ts: '1.0', thread: null, channel: 'D0OWNER', text: 'Depois' },
    { seq: 2, ts: '2.0', thread: null, channel: 'D0OWNER', text: 'Depois revisa esse contrato' },
    { seq: 3, ts: '3.0', thread: null, channel: 'D0OWNER', text: 'Tell me if the build passed' },
    { seq: 4, ts: '4.0', thread: null, channel: 'D0OWNER', text: 'Btw update the README too' },
    { seq: 5, ts: '5.0', thread: null, channel: 'D0OWNER', text: 'Side note: check the logs' },
    { seq: 6, ts: '6.0', thread: null, channel: 'D0OWNER', text: '/depois roda os testes' },
    { seq: 7, ts: '7.0', thread: null, channel: 'D0OWNER', text: '!steer foca no bug #99' },
    { seq: 8, ts: '8.0', thread: null, channel: 'C999', sender: 'U123', slash: true, responseUrl: 'https://hooks.slack.com/resp/depois', text: 'depois enfileira via optchat' },
    { seq: 9, ts: '9.0', thread: null, channel: 'D0OWNER', text: '/btw which branch?' },
    { seq: 10, ts: '10.0', thread: null, channel: 'C999', sender: 'U123', slash: true, responseUrl: 'https://hooks.slack.com/resp/btw', text: 'btw status of main?' },
  );
  await f.bridge.poll();
  await settle();

  assert.equal(f.sent.length, 8);
  assert.match(f.sent[0]!.text, /\[Slack\] Depois\b/);
  assert.match(f.sent[1]!.text, /\[Slack\] Depois revisa esse contrato/);
  assert.match(f.sent[2]!.text, /\[Slack\] Tell me if the build passed/);
  assert.match(f.sent[3]!.text, /\[Slack\] Btw update the README too/);
  assert.match(f.sent[4]!.text, /\[Slack\] Side note: check the logs/);

  assert.deepEqual(f.sent[5]!.options, { deliverAs: 'followUp' });
  assert.match(f.sent[5]!.text, /\[Slack\] roda os testes/);
  assert.deepEqual(f.sent[6]!.options, { deliverAs: 'steer' });
  assert.match(f.sent[6]!.text, /\[Slack\] foca no bug #99/);
  assert.deepEqual(f.sent[7]!.options, { deliverAs: 'followUp' });
  assert.match(f.sent[7]!.text, /\[Slack\] enfileira via optchat/);

  assert.deepEqual(sideCalls, ['which branch?', 'status of main?']);
  const bodyOf = (r: { body?: unknown }) => (r.body ?? {}) as Record<string, unknown>;
  const dmReplies = f.requests.filter(r => r.path === '/v1/slack/send').map(r => String(bodyOf(r).text ?? ''));
  assert.equal(dmReplies.some(text => /Informe a mensagem/i.test(text)), false, 'standalone unprefixed Depois must not return a usage error');
});

test('quickAnswer resolving after runEnded posts nothing to Slack and sends no steer message', async t => {
  let resolveFirst!: (reply: string) => void;
  let resolveSecond!: (reply: string) => void;
  let calls = 0;
  const f = fixture(
    [{ seq: 1, ts: '1700000000.000100', thread: null, channel: 'D0OWNER', text: 'como está o build?' }],
    {
      quickReply: () => new Promise<string>(resolve => {
        calls++;
        if (calls === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      }),
    },
  );
  t.after(() => f.close());

  f.bridge.runStarted();
  assert.equal(await f.bridge.poll(), 1);
  assert.equal(calls, 1);

  await f.bridge.runEnded([]);
  resolveFirst('Resposta atrasada.');
  await settle();

  assert.deepEqual(f.requests.filter(r => r.path === '/v1/slack/send'), []);
  assert.deepEqual(f.customMessages, []);
  assert.equal(f.requests.some(r => r.path === '/v1/slack/react' && (r.body as { name?: string }).name === 'white_check_mark'), false);

  f.inbox.push({ seq: 2, ts: '1700000000.000200', thread: null, channel: 'D0OWNER', text: 'e o lint?' });
  f.bridge.runStarted();
  assert.equal(await f.bridge.poll(), 1);
  assert.equal(calls, 2);

  await f.bridge.runEnded([]);
  f.bridge.runStarted();
  resolveSecond('Resposta da geração antiga.');
  await settle();

  assert.deepEqual(f.requests.filter(r => r.path === '/v1/slack/send'), []);
  assert.deepEqual(f.customMessages, []);
});

test('quickAnswer rejecting or timing out after runEnded emits no warning and sends no triggerTurn steer message', async t => {
  let rejectQuick!: (error: unknown) => void;
  const warnings: string[] = [];
  const f = fixture(
    [{ seq: 1, ts: '1700000000.000100', thread: null, channel: 'D0OWNER', text: 'rodou o teste?' }],
    {
      warn: (text: string) => warnings.push(text),
      quickReply: () => new Promise<string>((_resolve, reject) => { rejectQuick = reject; }),
    },
  );
  t.after(() => f.close());

  f.bridge.runStarted();
  assert.equal(await f.bridge.poll(), 1);

  await f.bridge.runEnded([]);
  rejectQuick(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  await settle();

  assert.deepEqual(warnings, []);
  assert.deepEqual(f.customMessages, []);
  assert.deepEqual(f.requests.filter(r => r.path === '/v1/slack/send'), []);
});

test('runEnded and stop abort the AbortSignal passed to options.quickReply', async t => {
  const signals: (AbortSignal | undefined)[] = [];
  const f = fixture(
    [{ seq: 1, ts: '1700000000.000100', thread: null, channel: 'D0OWNER', text: 'primeira pergunta' }],
    {
      quickReply: (_message: string, _working: string, signal?: AbortSignal) => {
        signals.push(signal);
        return new Promise<string>(() => {});
      },
    },
  );
  t.after(() => f.close());

  f.bridge.runStarted();
  assert.equal(await f.bridge.poll(), 1);
  assert.equal(signals.length, 1);
  assert.ok(signals[0] instanceof AbortSignal);
  assert.equal(signals[0]!.aborted, false);

  await f.bridge.runEnded([]);
  assert.equal(signals[0]!.aborted, true);

  f.inbox.push({ seq: 2, ts: '1700000000.000200', thread: null, channel: 'D0OWNER', text: 'segunda pergunta' });
  f.bridge.runStarted();
  assert.equal(await f.bridge.poll(), 1);
  assert.equal(signals.length, 2);
  assert.ok(signals[1] instanceof AbortSignal);
  assert.equal(signals[1]!.aborted, false);

  f.bridge.stop();
  assert.equal(signals[1]!.aborted, true);
});

test('quickAnswer for a DM thread posts with broadcast true, records answer metrics, and transitions eyes to checkmark', async t => {
  const f = fixture(
    [{ seq: 1, ts: '1700000000.000200', thread: '1700000000.000100', channel: 'D0OWNER', channelName: null, text: 'qual o status?' }],
    {
      quickReply: async () => 'Estou rodando os testes agora.',
    },
  );
  t.after(() => f.close());

  f.bridge.runStarted();
  assert.equal(await f.bridge.poll(), 1);
  await settle();

  const sends = f.requests.filter(r => r.path === '/v1/slack/send');
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0]!.body, {
    text: 'Estou rodando os testes agora.',
    threadTs: '1700000000.000100',
    broadcast: true,
  });

  const reacts = f.requests.filter(r => r.path === '/v1/slack/react').map(r => r.body);
  assert.deepEqual(reacts, [
    { channel: 'D0OWNER', ts: '1700000000.000200', name: 'eyes', remove: false },
    { channel: 'D0OWNER', ts: '1700000000.000200', name: 'eyes', remove: true },
    { channel: 'D0OWNER', ts: '1700000000.000200', name: 'white_check_mark', remove: false },
  ]);

  const metrics = readFileSync(join(f.dir, SLACK_METRICS), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(metrics.some(entry => entry.kind === 'out' && entry.channel === null), true);
  assert.deepEqual(readUnansweredMessages(f.dir), []);

  assert.equal(f.customMessages.length, 1);
  assert.equal(f.customMessages[0]!.message.customType, SLACK_EVENT_TYPE);
  assert.equal(f.customMessages[0]!.options.deliverAs, 'steer');
  assert.equal(f.customMessages[0]!.options.triggerTurn, undefined);
});

test('quickAnswer failure on a project-channel or DM message injects a fallback notice naming the exact channel for slack_send', async t => {
  const warnings: string[] = [];
  const f = fixture(
    [
      { seq: 1, ts: '1700000000.000300', thread: '1700000000.000250', channel: 'C0PROJ', channelName: 'dentai', text: 'consegue checar o PR?' },
      { seq: 2, ts: '1700000000.000400', thread: null, channel: 'D0OWNER', channelName: null, text: 'e no DM?' },
    ],
    {
      warn: (text: string) => warnings.push(text),
      quickReply: async () => { throw new Error('provider timeout'); },
    },
  );
  t.after(() => f.close());

  f.bridge.runStarted();
  assert.equal(await f.bridge.poll(), 2);
  await settle();

  assert.equal(warnings.length, 2);
  assert.equal(f.customMessages.length, 2);
  assert.equal(f.customMessages[0]!.options.deliverAs, 'steer');
  assert.equal(f.customMessages[0]!.options.triggerTurn, true);
  assert.match(f.customMessages[0]!.message.content, /slack_send \(channel: "dentai"\) in thread 1700000000\.000250\./);
  assert.equal(f.customMessages[1]!.options.deliverAs, 'steer');
  assert.equal(f.customMessages[1]!.options.triggerTurn, true);
  assert.match(f.customMessages[1]!.message.content, /slack_send \(channel: "dm"\)\./);
});

test('slash delivery commands (/optchat depois and /optchat desviar) in DM act as tap origins with top-level posts, no broadcast, no reactions, and no loggedOrigins', async t => {
  const inbox: Parameters<typeof fixture>[0] = [];
  const f = fixture(inbox, {
    taskThreadAfterMs: () => 0,
    quickReply: async () => 'Ajustando o foco agora.',
  });
  t.after(() => f.close());

  const bodyOf = (r: { body?: unknown }) => (r.body ?? {}) as Record<string, unknown>;
  inbox.push({
    seq: 1,
    ts: '1700000000.000000',
    thread: null,
    channel: 'D0OWNER',
    channelName: null,
    slash: true,
    sender: 'U0OWNER',
    responseUrl: 'https://hooks.slack.com/commands/dm-1',
    text: 'depois verificar o PR #42',
  });
  assert.equal(await f.bridge.poll(), 1);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0]!.options, { deliverAs: 'followUp' });

  const ephemerals = f.requests.filter(r => r.path === '/v1/slack/ephemeral');
  assert.equal(ephemerals.length, 1);
  assert.equal(bodyOf(ephemerals[0]!).responseUrl, 'https://hooks.slack.com/commands/dm-1');

  const userMsg: AgentMessage = { role: 'user', content: f.sent[0]!.text, timestamp: Date.now() };
  f.bridge.runStarted();
  f.bridge.sawUserMessage(f.sent[0]!.text, userMsg);
  await settle();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.bridge.memoryKey(userMsg), undefined, 'slash origins never record a fake slack memory key');

  await f.bridge.report('Etapa 1 pronta.', 'dm');

  inbox.push({
    seq: 2,
    ts: '1700000000.000000',
    thread: null,
    channel: 'D0OWNER',
    channelName: null,
    slash: true,
    sender: 'U0OWNER',
    responseUrl: 'https://hooks.slack.com/commands/dm-2',
    text: 'desviar foca nos testes primeiro',
  });
  assert.equal(await f.bridge.poll(), 1);
  await settle();
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1]!.options, { deliverAs: 'steer' });
  const steerMsg: AgentMessage = { role: 'user', content: f.sent[1]!.text, timestamp: Date.now() };
  f.bridge.sawUserMessage(f.sent[1]!.text, steerMsg);
  assert.equal(f.bridge.memoryKey(steerMsg), undefined);

  await f.bridge.runEnded(replies('PR aberto: https://github.com/lennix1337/pi-optchat/pull/42'));
  f.advance(5_000);
  await f.bridge.merged([{ key: 'lennix1337/pi-optchat#42', url: 'https://github.com/lennix1337/pi-optchat/pull/42', title: 'Fix slash tap origins', at: 1_006_000 }]);

  const sends = f.requests.filter(r => r.path === '/v1/slack/send').map(bodyOf);
  assert.ok(sends.some(s => /Trabalhando nisso|Recebi/.test(String(s.text ?? ''))), 'live order card is posted');
  assert.ok(sends.some(s => s.text === 'Etapa 1 pronta.'), 'progress update is posted');
  assert.ok(sends.some(s => s.text === 'Ajustando o foco agora.'), 'quickAnswer for /optchat desviar is posted');
  assert.ok(sends.some(s => String(s.text ?? '').includes('pull/42')), 'final answer is posted');
  assert.ok(sends.some(s => String(s.text ?? '').includes('Entrou na versão principal')), 'PR merge notice is posted');
  for (const s of sends) {
    assert.equal(s.threadTs ?? null, null, `DM slash post must not target a fake thread_ts: ${JSON.stringify(s)}`);
    assert.equal(s.broadcast, undefined, `DM slash post must omit reply_broadcast: ${JSON.stringify(s)}`);
    assert.equal(s.channel, undefined, `DM slash post must stay in DM: ${JSON.stringify(s)}`);
  }
  assert.equal(f.requests.filter(r => r.path === '/v1/slack/react').length, 0, 'zero reaction calls for slash origins');
  assert.equal(f.requests.filter(r => r.path === '/v1/slack/ephemeral').length, 2, 'ephemeral confirmation preserved for both slash commands');
});

test('slash delivery commands (/optchat depois and /optchat desviar) in a project channel post cards, progress, replies, and merge notices at top level with no reactions', async t => {
  const inbox: Parameters<typeof fixture>[0] = [];
  const f = fixture(inbox, { taskThreadAfterMs: () => 0 });
  t.after(() => f.close());

  const bodyOf = (r: { body?: unknown }) => (r.body ?? {}) as Record<string, unknown>;
  inbox.push({
    seq: 1,
    ts: '1700000000.000000',
    thread: null,
    channel: 'C0PROJ',
    channelName: 'dentai',
    slash: true,
    sender: 'U0OWNER',
    responseUrl: 'https://hooks.slack.com/commands/ch-1',
    text: 'desviar rodar verificacao do PR #88',
  });
  assert.equal(await f.bridge.poll(), 1);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0]!.options, { deliverAs: 'steer' });

  const userMsg: AgentMessage = { role: 'user', content: f.sent[0]!.text, timestamp: Date.now() };
  f.bridge.runStarted();
  f.bridge.sawUserMessage(f.sent[0]!.text, userMsg);
  await settle();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.bridge.memoryKey(userMsg), undefined);

  await f.bridge.report('Checks em andamento.', 'dentai');
  await f.bridge.runEnded(replies('PR #88 pronto: https://github.com/lennix1337/pi-optchat/pull/88'));
  f.advance(5_000);
  await f.bridge.merged([{ key: 'lennix1337/pi-optchat#88', url: 'https://github.com/lennix1337/pi-optchat/pull/88', title: 'Channel slash fix', at: 1_006_000 }]);

  inbox.push({
    seq: 2,
    ts: '1700000001.000000',
    thread: null,
    channel: 'C0PROJ',
    channelName: 'dentai',
    slash: true,
    sender: 'U0OWNER',
    responseUrl: 'https://hooks.slack.com/commands/ch-2',
    text: 'depois checar deploy do dentai',
  });
  assert.equal(await f.bridge.poll(), 1);
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1]!.options, { deliverAs: 'followUp' });
  const followMsg: AgentMessage = { role: 'user', content: f.sent[1]!.text, timestamp: Date.now() };
  f.bridge.runStarted();
  f.bridge.sawUserMessage(f.sent[1]!.text, followMsg);
  await f.bridge.runEnded(replies('Deploy verificado.'));
  assert.equal(f.bridge.memoryKey(followMsg), undefined);

  const sends = f.requests.filter(r => r.path === '/v1/slack/send').map(bodyOf);
  assert.ok(sends.some(s => /Trabalhando nisso|Recebi/.test(String(s.text ?? '')) && s.channel === 'dentai'), 'channel order card is posted');
  assert.ok(sends.some(s => s.text === 'Checks em andamento.' && s.channel === 'dentai'), 'channel progress update is posted');
  assert.ok(sends.some(s => String(s.text ?? '').includes('pull/88') && s.channel === 'dentai'), 'channel final answer is posted');
  assert.ok(sends.some(s => String(s.text ?? '').includes('Entrou na versão principal') && s.channel === 'dentai'), 'channel merge notice is posted');
  assert.ok(sends.some(s => s.text === 'Deploy verificado.' && s.channel === 'dentai'), 'channel /optchat depois reply is posted');
  for (const s of sends) {
    assert.equal(s.channel, 'dentai', `channel slash post must target project channel: ${JSON.stringify(s)}`);
    assert.equal(s.threadTs ?? null, null, `channel slash post must not target a fake thread_ts: ${JSON.stringify(s)}`);
    assert.equal(s.broadcast, undefined, `channel slash post must omit reply_broadcast: ${JSON.stringify(s)}`);
  }
  assert.equal(f.requests.filter(r => r.path === '/v1/slack/react').length, 0, 'zero reaction calls for channel slash origins');
  assert.equal(f.requests.filter(r => r.path === '/v1/slack/ephemeral').length, 2, 'ephemeral confirmation preserved for channel slash commands');
});

test('two slash delivery commands sharing the same whole-second made_up_ts keep distinct cards in orders.cards', async t => {
  const inbox: Parameters<typeof fixture>[0] = [];
  let postCount = 0;
  const dir = mkdtempSync(join(tmpdir(), 'slack-bridge-slash-cards-'));
  writeAreas(dir);
  const owner = { dir, name: 'p', bot: false };
  const sent: { text: string; options: unknown }[] = [];
  const requests: { path: string; body?: unknown }[] = [];
  let now = 1_700_000_000_000;
  const bridge = new SlackBridge({
    sendUserMessage: ((text: string, options: unknown) => { sent.push({ text, options }); }) as never,
  }, () => owner, {
    now: () => now,
    taskThreadAfterMs: () => 0,
    request: async (_owner, path, body) => {
      if (path === '/v1/slack/home') return { ok: true };
      requests.push({ path, body });
      if (path.startsWith('/v1/slack/inbox')) {
        const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
        return { messages: inbox.filter(m => m.seq > after) };
      }
      if (path === '/v1/slack/send') {
        postCount++;
        return { parts: 1, ts: `1700000000.00000${postCount}`, channel: 'D0OWNER' };
      }
      return { ok: true };
    },
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  inbox.push({
    seq: 1,
    ts: '1700000000.000000',
    thread: null,
    channel: 'D0OWNER',
    channelName: null,
    slash: true,
    sender: 'U0OWNER',
    text: 'depois primeira ordem',
  });
  assert.equal(await bridge.poll(), 1);
  bridge.runStarted();
  bridge.sawUserMessage(sent[0]!.text);
  await new Promise(resolve => setTimeout(resolve, 10));
  bridge.toolStarted('shell_start', { label: 'build um' }, 'c1');
  bridge.toolEnded('shell_start', '', { id: '111111111111' }, 'c1');
  await bridge.runEnded(replies('Primeira em andamento.'));

  inbox.push({
    seq: 2,
    ts: '1700000000.000000',
    thread: null,
    channel: 'D0OWNER',
    channelName: null,
    slash: true,
    sender: 'U0OWNER',
    text: 'depois segunda ordem',
  });
  assert.equal(await bridge.poll(), 1);
  bridge.runStarted();
  bridge.sawUserMessage(sent[1]!.text);
  await new Promise(resolve => setTimeout(resolve, 10));
  bridge.toolStarted('shell_start', { label: 'build dois' }, 'c2');
  bridge.toolEnded('shell_start', '', { id: '222222222222' }, 'c2');
  await bridge.runEnded(replies('Segunda em andamento.'));

  const savedCards = readOrders(dir).cards;
  const keys = Object.keys(savedCards);
  assert.equal(keys.length, 2, `expected 2 distinct cards in orders.cards, got: ${JSON.stringify(keys)}`);
  const abouts = Object.values(savedCards).map(c => c.order.about).sort();
  assert.deepEqual(abouts, ['primeira ordem', 'segunda ordem']);
  for (const card of Object.values(savedCards)) {
    assert.equal(card.order.tap, true);
    assert.equal(card.order.id, undefined);
    assert.equal(card.order.threaded, undefined);
  }
  assert.equal(requests.filter(r => r.path === '/v1/slack/react').length, 0);
});

