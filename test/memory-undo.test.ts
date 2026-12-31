import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { appendExecLog } from '../src/exec-log.ts';
import { Memory, type Compressor, type Compression } from '../src/memory.ts';
import { registerMemoryUndo } from '../src/memory-undo.ts';
import { remoteCommand } from '../src/remote-commands.ts';
import { SlackBridge } from '../src/slack-bridge.ts';

function fixture(t: TestContext, compress: Compressor, budget = 128_000) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-undo-'));
  let memory = new Memory(dir, compress, undefined, budget);
  t.after(async () => { await memory.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, memory, reopen: async () => { await memory.close(); return memory = await Memory.open(dir, compress, undefined, budget); } };
}

const identity: Compressor = async ({ source }) => source;

function piUndo(current: () => Memory) {
  type Handler = (arg: string, ctx: { ui: { notify(text: string): void } }) => Promise<void>;
  const handlers = new Map<string, Handler>();
  registerMemoryUndo({ registerCommand: ((name: string, { handler }: { handler: Handler }) => handlers.set(name, handler)) as never }, current);
  return async (action: 'undo' | 'redo', arg = '') => {
    const notices: string[] = [];
    await handlers.get(action)!(arg, { ui: { notify: text => notices.push(text) } });
    assert.equal(notices.length, 1);
    return notices[0];
  };
}

test('undo N hides exactly N raw entries, and redo restores only the last batch after reopen', async t => {
  const f = fixture(t, identity);
  const m = f.memory;
  for (const text of ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']) m.append('talk', text);
  assert.deepEqual(m.undo(2), { from: 3, to: 5 });
  assert.match(m.render(), /Charlie/);
  assert.doesNotMatch(m.render(), /Delta|Echo/);
  assert.equal(m.root[4].text, 'Echo');
  assert.deepEqual(m.undo(2), { from: 1, to: 3 });
  const reopened = await f.reopen();
  reopened.append('talk', 'Foxtrot');
  assert.doesNotMatch(reopened.render(), /Bravo|Charlie|Delta|Echo/);
  assert.deepEqual(reopened.redo(), { from: 1, to: 3 });
  assert.match(reopened.render(), /Charlie/);
  assert.doesNotMatch(reopened.render(), /Delta|Echo/);
  assert.match(reopened.render(), /Foxtrot/);
  assert.deepEqual(reopened.redo(), { from: 3, to: 5 });
  assert.match(reopened.render(), /Echo/);
});

test('Pi /undo match merges adjacent literal matches and one /redo restores all ranges after reopening', async t => {
  const f = fixture(t, identity);
  let memory = f.memory;
  const command = piUndo(() => memory);
  for (const text of ['A.B older', 'Keep first gap', 'a.b first', 'A.B next', 'Keep regex near miss A0B', 'a.b last']) memory.append('talk', text);
  assert.match(await command('undo', 'match a.b'), /4 mensagens.*3 intervalos/);
  assert.doesNotMatch(memory.render(), /a\.b/i);
  assert.deepEqual(await memory.search('a.b'), []);
  assert.match(memory.render(), /Keep first gap[\s\S]*Keep regex near miss A0B/);
  memory = await f.reopen();
  assert.doesNotMatch(memory.render(), /a\.b/i);
  assert.match(await command('redo'), /restaurado/);
  assert.match(memory.render(), /A\.B older[\s\S]*a\.b first[\s\S]*A\.B next[\s\S]*a\.b last/);
  assert.equal(memory.redo(), undefined);
});

test('with hidden messages, a reopen keeps the newest messages line by line', async t => {
  const f = fixture(t, async ({ part }) => `line ${part.l}:${part.i} ${'abc '.repeat(100)}`, 20_000);
  for (let i = 0; i < 65; i++) f.memory.append('user', `message ${i} ${'text '.repeat(120)}`);
  await f.memory.settle(AbortSignal.timeout(5000), 'tree');
  f.memory.undo(1);
  const { view } = await f.reopen();
  assert.ok(view.filter(part => part.l === 0).length >= 8, JSON.stringify(view));
});

test('undo match reports no match without persisting', t => {
  const { memory, dir } = fixture(t, identity);
  memory.append('talk', 'Ação fica visível');
  const use = registerMemoryUndo({ registerCommand: () => {} }, () => memory);
  assert.match(use({ action: 'undo', arg: 'match distante', seq: 1 }), /Nenhuma mensagem visível/);
  assert.match(memory.render(), /Ação fica visível/);
  assert.equal(existsSync(join(dir, 'hidden.json')), false);
  assert.equal(memory.handledSlackCommand(1), false);
});

test('undo match refuses terms under three characters without throwing or persisting', async t => {
  const { memory, dir } = fixture(t, identity);
  memory.append('talk', 'Ação fica visível');
  const command = piUndo(() => memory);
  for (const term of ['', 'aç', '😀😃']) {
    assert.match(await command('undo', `match ${term}`), /pelo menos 3 caracteres/);
    assert.equal(memory.undoMatch(term, 2), undefined, 'invalid terms are a normal refusal, not an exception');
  }
  assert.match(memory.render(), /Ação fica visível/);
  assert.equal(existsSync(join(dir, 'hidden.json')), false);
  assert.equal(memory.handledSlackCommand(2), false);
});

test('undo match ignores case but preserves accents and the Unicode representation', t => {
  const { memory } = fixture(t, identity);
  const nfc = 'AÇÃO';
  const nfd = nfc.normalize('NFD');
  for (const text of [nfc, nfd, 'ACAO', 'A\u0301B']) memory.append('talk', text);
  assert.deepEqual(memory.undoMatch(nfc.toLowerCase()), [{ from: 0, to: 1 }]);
  assert.deepEqual(memory.undoMatch(nfd.toLowerCase()), [{ from: 1, to: 2 }]);
  assert.deepEqual(memory.undoMatch('a\u0301b'), [{ from: 3, to: 4 }], 'the combining mark counts toward the three-code-point minimum');
  assert.equal(memory.isHidden(2), false);
});

test('undo match ignores hidden matches and leaves older batches hidden on redo, even inside a tool group', async t => {
  const { memory } = fixture(t, identity);
  const use = registerMemoryUndo({ registerCommand: () => {} }, () => memory);
  memory.append('tool', 'Matched tool');
  memory.append('echo', 'Matched echo');
  memory.append('echo', 'Matched last echo');
  memory.undo(2);
  memory.append('talk', 'Keep this gap');
  assert.match(use({ action: 'undo', arg: 'match last echo' }), /Nenhuma mensagem visível/);
  assert.match(use({ action: 'undo', arg: 'match matched' }), /1 mensagem.*1 intervalo/);
  assert.equal(memory.isHidden(0), true);
  use({ action: 'redo', arg: '' });
  assert.deepEqual([0, 1, 2, 3].map(i => memory.isHidden(i)), [false, true, true, false]);
  assert.deepEqual(memory.redo(), { from: 1, to: 3 });
});

test('bot-channel Slack undo match uses the real handler, hides exchanges and tool groups, and names both effects', async t => {
  const { memory, dir } = fixture(t, identity);
  const use = registerMemoryUndo({ registerCommand: () => {} }, () => memory);
  memory.append('user', 'Earlier part of the same input', undefined, 'input-a');
  memory.append('user', 'Ação pedida', undefined, 'input-a');
  memory.append('user', 'Later part of the same input', undefined, 'input-a');
  memory.append('tool', 'Created a file', undefined, 'call-a');
  memory.append('echo', 'File written', undefined, 'call-a');
  memory.append('talk', 'Reply to the first input');
  memory.append('user', 'Unrelated input');
  memory.append('tool', 'Posted an update', undefined, 'call-b');
  memory.append('echo', 'AÇÃO registrada', undefined, 'call-b');
  memory.append('talk', 'Unrelated reply');
  for (const [call, label] of [['call-a', 'Arquivo criado'], ['call-b', 'Atualização enviada'], ['elsewhere', 'Efeito de outro turno']]) {
    appendExecLog(dir, { at: '2026-01-01T00:00:00Z', name: 'fixture', source: 'tool', class: 'ok', call, effects: [{ label, revert: 'Reverta manualmente.' }] });
  }
  const sends: string[] = [];
  const calls: string[] = [];
  const message = (seq: number, text: string) => ({ seq, ts: `100.${seq}`, thread: null, channel: 'CATLAS', channelName: 'atlas', text });
  let messages = [message(1, 'undo match ab')];
  const bridge = new SlackBridge({ sendUserMessage: (() => assert.fail('undo match must not start a model turn')) as never }, () => ({ dir, name: 'fake', bot: true }), {
    memoryUndo: command => { calls.push(command.arg); return use(command); },
    request: async (_owner, path, body) => {
      if (path.startsWith('/v1/slack/inbox')) return { messages };
      sends.push((body as { text: string }).text);
      return { parts: 1, ts: '110.1' };
    },
  });
  await bridge.poll();
  assert.deepEqual(calls.splice(0), ['match ab']);
  assert.equal(sends.length, 1);
  assert.match(sends.shift()!, /pelo menos 3 caracteres/);
  assert.equal(memory.handledSlackCommand(1), false);
  assert.equal(existsSync(join(dir, 'hidden.json')), false);
  messages = [message(2, 'Undo MATCH ação')];
  await bridge.poll();
  assert.deepEqual(calls.splice(0), ['MATCH ação']);
  assert.equal(sends.length, 1);
  assert.match(sends[0], /8 mensagens.*2 intervalos/);
  assert.match(sends[0], /já foi executado e não volta:[\s\S]*Arquivo criado[\s\S]*Atualização enviada/);
  assert.doesNotMatch(sends[0], /Efeito de outro turno/);
  assert.doesNotMatch(memory.render(), /açã[o]|part of the same input|Reply to the first input|Created a file|File written|Posted an update/i);
  assert.match(memory.render(), /Unrelated input[\s\S]*Unrelated reply/);
  messages = [message(3, 'redo')];
  await bridge.poll();
  assert.deepEqual(calls, ['']);
  assert.equal(sends.length, 2);
  assert.match(sends[1], /restaurado/);
  assert.match(memory.render(), /Ação pedida[\s\S]*Reply to the first input[\s\S]*AÇÃO registrada/);
  assert.equal(memory.redo(), undefined);
});

test('default undo and targeted undo select one exchange, not a newer exchange', async t => {
  const { memory: m } = fixture(t, identity);
  m.append('user', 'Alpha', undefined, undefined, undefined, 'slack:DFAKE:100.1');
  m.append('tool', 'alpha {}');
  m.append('echo', 'alpha: finished');
  m.append('talk', 'Reply to Alpha');
  m.append('user', 'Bravo');
  m.append('talk', 'Reply to Bravo');
  assert.deepEqual(m.undo(1, 'slack:DFAKE:100.1'), { from: 0, to: 4 });
  assert.equal(m.undo(1, 'slack:DFAKE:100.1'), undefined);
  assert.match(m.render(), /Reply to Bravo/);
  assert.doesNotMatch(m.render(), /Alpha|alpha/);
  assert.deepEqual(m.undo(), { from: 4, to: 6 });
  assert.doesNotMatch(m.render(), /Bravo/);
});

test('one exchange skips synthetic user notices when finding its operator input', async t => {
  const { memory: m } = fixture(t, identity);
  m.append('user', 'Operator request');
  m.append('talk', 'Operator reply');
  m.append('user', '[gitwatch] Synthetic notice');
  m.append('talk', 'Notice response');
  assert.deepEqual(m.undo(), { from: 0, to: 4 });
});

test('undo masks old cross-range and contextual summaries, zoom, search and future compactor inputs', async t => {
  const inputs: Compression[] = [];
  const secret = 'hidden-marker';
  const f = fixture(t, async input => {
    inputs.push(input);
    return `${input.source}${input.context.includes(secret) ? ` recalled:${secret}` : ''}`.slice(0, 660);
  }, 800);
  const m = f.memory;
  m.append('user', `${secret} ${'x'.repeat(640)}`, undefined, undefined, undefined, 'slack:DFAKE:100.1');
  await m.settle(undefined, 'tree');
  m.append('user', `visible ${'y'.repeat(640)}`);
  await m.settle(undefined, 'tree');
  assert.ok(inputs.some(i => JSON.stringify(i).includes(secret)));
  assert.ok((await m.search(secret)).length);
  inputs.length = 0;
  m.undo(1, 'slack:DFAKE:100.1');
  assert.doesNotMatch(m.render(), /hidden-marker/);
  assert.throws(() => m.zoom(0, 1), /ocult|hidden/i);
  assert.throws(() => m.zoom(0, 2), /ocult|hidden/i);
  assert.deepEqual(await m.search(secret), []);
  const reopened = await f.reopen();
  reopened.append('talk', `new ${'z'.repeat(640)}`);
  await reopened.settle(undefined, 'tree');
  assert.ok(inputs.some(i => i.source.includes('new')));
  assert.ok(inputs.every(i => !JSON.stringify(i).includes(secret)));
  assert.doesNotMatch(reopened.render(), /hidden-marker/);
});

test('undo match invalidates built summaries and persists clean summaries at and after the cutoff', async t => {
  const secret = 'match-secret';
  const inputs: Compression[] = [];
  const f = fixture(t, async input => {
    inputs.push(input);
    return input.source.slice(0, 80) + (input.context.includes(secret) ? ` recalled:${secret}` : '');
  }, 800);
  const m = f.memory;
  const append = (memory: Memory, text: string) => memory.append('talk', `${text} ${'x'.repeat(560)}`);
  for (const text of ['Keep earlier', `${secret} first`, 'Keep contextual', `${secret} second`]) {
    append(m, text);
    await m.settle(undefined, 'tree');
  }
  const overlapping = [{ l: 1, i: 0 }, { l: 1, i: 1 }];
  for (const part of overlapping) assert.match(m.node(part)?.text ?? '', /match-secret/);
  assert.match(m.node({ l: 0, i: 2 })?.text ?? '', /recalled:match-secret/);

  inputs.length = 0;
  assert.deepEqual(m.undoMatch(secret), [{ from: 1, to: 2 }, { from: 3, to: 4 }]);
  await m.settle(undefined, 'tree');
  for (const part of overlapping) assert.equal(m.node(part), undefined);
  assert.match(m.node({ l: 0, i: 2 })?.text ?? '', /Keep contextual/);
  assert.doesNotMatch(m.render(), /match-secret/);
  for (const text of ['Keep at cutoff', 'Keep beyond cutoff']) append(m, text);
  await m.settle(undefined, 'tree');
  assert.ok(inputs.some(input => input.part.l === 0 && input.part.i === 2 && input.source.includes('Keep contextual')));
  assert.ok(inputs.some(input => input.part.l === 0 && input.part.i === 4 && input.source.includes('Keep at cutoff')));
  assert.ok(inputs.some(input => input.part.l === 0 && input.part.i === 5 && input.source.includes('Keep beyond cutoff')));
  assert.ok(inputs.every(input => !JSON.stringify(input).includes(secret)), 'rebuilt and new compactor inputs must not contain hidden text');

  inputs.length = 0;
  const reopened = await f.reopen();
  await reopened.settle(undefined, 'tree');
  assert.ok(!inputs.some(input => input.part.l === 0 && [4, 5].includes(input.part.i)), 'clean summaries at and after cutoff must not be rebuilt');
  assert.match(reopened.node({ l: 1, i: 2 })?.text ?? '', /Keep at cutoff[\s\S]*Keep beyond cutoff/);
  assert.match(reopened.render(), /Keep contextual[\s\S]*Keep beyond cutoff/);
  assert.doesNotMatch(reopened.render(), /match-secret/);
  assert.ok(inputs.every(input => !JSON.stringify(input).includes(secret)), 'reopen must not feed stale summaries to the compactor');
});

test('isHidden respects both edges of adjacent, merged and disjoint hidden ranges', t => {
  const { memory } = fixture(t, identity);
  for (const text of ['keep zero', 'matched one', 'matched two', 'bridge three', 'keep four', 'matched five', 'matched six', 'keep seven']) memory.append('talk', text);
  assert.deepEqual(memory.undoMatch('matched'), [{ from: 1, to: 3 }, { from: 5, to: 7 }]);
  assert.equal(memory.isHidden(3, 5), false);
  assert.deepEqual(memory.undoMatch('bridge'), [{ from: 3, to: 4 }]);
  assert.deepEqual(memory.root.map(({ i }) => memory.isHidden(i)), [false, true, true, true, false, true, true, false]);
  assert.equal(memory.isHidden(0, 1), false);
  assert.equal(memory.isHidden(0, 2), true);
  assert.equal(memory.isHidden(4, 5), false);
  assert.equal(memory.isHidden(4, 6), true);
  assert.equal(memory.isHidden(7, 8), false);
  memory.redo();
  assert.equal(memory.isHidden(3, 5), false);
  assert.equal(memory.isHidden(5, 7), true);
});

test('reopen normalizes unsorted, overlapping numeric and match batches without changing redo order', async t => {
  const f = fixture(t, identity);
  for (let i = 0; i < 10; i++) f.memory.append('talk', `Entry ${i}`);
  await f.memory.close();
  const numeric = { from: 3, to: 7 };
  const match = [{ from: 8, to: 9 }, { from: 1, to: 4 }, { from: 4, to: 5 }];
  writeFileSync(join(f.dir, 'hidden.json'), JSON.stringify({ batches: [numeric, match], slackSeq: 0, at: 10 }));
  const m = await f.reopen();
  const visible = () => m.root.filter(({ i }) => !m.isHidden(i)).map(({ i }) => i);
  assert.deepEqual(visible(), [0, 7, 9]);
  assert.deepEqual((await m.search('Entry')).map(({ i }) => i), [9, 7, 0]);
  assert.deepEqual(m.redo(), match);
  assert.deepEqual(visible(), [0, 1, 2, 7, 8, 9]);
  assert.deepEqual(m.redo(), numeric);
  assert.equal(m.hasHidden, false);
});

test('summaries built for messages appended after undo persist to tree across reopen', async t => {
  const calls: number[] = [];
  const f = fixture(t, async input => {
    if (input.part.l === 0) calls.push(input.part.i);
    return input.source.slice(0, 660);
  }, 800);
  const m = f.memory;
  m.append('user', `hidden ${'a'.repeat(640)}`, undefined, undefined, undefined, 'slack:DFAKE:200.1');
  await m.settle(undefined, 'tree');
  m.append('user', `prior ${'b'.repeat(640)}`);
  await m.settle(undefined, 'tree');
  m.undo(1, 'slack:DFAKE:200.1');
  m.append('talk', `after-one ${'c'.repeat(640)}`);
  m.append('talk', `after-two ${'d'.repeat(640)}`);
  await m.settle(undefined, 'tree');
  calls.length = 0;
  const reopened = await f.reopen();
  await reopened.settle(undefined, 'tree');
  assert.ok(!calls.includes(2) && !calls.includes(3), 'post-undo leaves were persisted and not rebuilt');
  assert.doesNotMatch(reopened.render(), /hidden/);
  assert.match(reopened.render(), /after-one|after-two/);
});

test('terminal, Slack plain-text/reaction, and /optchat slash replies use channel-valid command syntax', async t => {
  const { memory, dir } = fixture(t, identity);
  for (const [text, key] of [
    ['Primeira ação', 'slack:DFAKE:100.1'],
    ['Segunda mensagem', 'slack:DFAKE:100.2'],
    ['Terceira ação especial', 'slack:DFAKE:100.3'],
    ['Quarta mensagem', 'slack:DFAKE:100.4'],
  ] as const) {
    memory.append('user', text, undefined, undefined, undefined, key);
    memory.append('talk', `Resposta: ${text}`);
  }
  const handlers = new Map<string, (arg: string, ctx: { ui: { notify(text: string): void } }) => Promise<void>>();
  const use = registerMemoryUndo({ registerCommand: ((name: string, { handler }: { handler: (arg: string, ctx: { ui: { notify(text: string): void } }) => Promise<void> }) => handlers.set(name, handler)) as never }, () => memory);
  const runTerminal = async (action: 'undo' | 'redo', arg = '') => {
    const notices: string[] = [];
    await handlers.get(action)!(arg, { ui: { notify: text => notices.push(text) } });
    return notices[0]!;
  };

  assert.match(await runTerminal('undo', 'abc'), /Use \/undo \[N\], com um número inteiro positivo\./);
  assert.match(await runTerminal('undo', '0'), /Use \/undo \[N\], com um número inteiro positivo\./);
  assert.match(await runTerminal('undo', 'match ab'), /Use \/undo match <texto>, com pelo menos 3 caracteres\./);
  assert.match(await runTerminal('redo', 'extra'), /Use \/redo sem argumentos\./);
  assert.match(await runTerminal('undo'), /Use \/redo para restaurar\./);
  assert.match(await runTerminal('redo'), /Último lote restaurado/);

  const posts: Array<{ path: string; body: any }> = [];
  let inbox: object[] = [
    { seq: 1, ts: '200.1', thread: null, channel: 'DFAKE', text: 'undo abc' },
    { seq: 2, ts: '200.2', thread: null, channel: 'DFAKE', text: 'undo match ab' },
    { seq: 3, ts: '200.3', thread: null, channel: 'DFAKE', text: 'undo' },
    { seq: 4, ts: '200.4', thread: null, channel: 'DFAKE', text: 'redo' },
    { seq: 5, ts: '200.5', thread: null, channel: 'DFAKE', text: '', undoTs: '100.1' },
    { seq: 6, ts: '200.6', thread: null, channel: 'DFAKE', text: 'redo' },
  ];
  const bridge = new SlackBridge({ sendUserMessage: (() => assert.fail('undo/redo must not start a model turn')) as never }, () => ({ dir, name: 'fake' }), {
    memoryUndo: use,
    request: async (_owner, path, body) => {
      if (path.startsWith('/v1/slack/inbox')) { const batch = inbox; inbox = []; return { messages: batch }; }
      if (path === '/v1/slack/home') return {};
      posts.push({ path, body });
      return { parts: 1, ts: '210.1' };
    },
  });

  await bridge.poll();
  const dmReplies = posts.filter(p => p.path === '/v1/slack/send').map(p => p.body.text as string);
  assert.equal(dmReplies.length, 6);
  assert.match(dmReplies[0], /Use undo \[N\], com um número inteiro positivo\./);
  assert.doesNotMatch(dmReplies[0], /\/undo/);
  assert.match(dmReplies[1], /Use undo match <texto>, com pelo menos 3 caracteres\./);
  assert.doesNotMatch(dmReplies[1], /\/undo/);
  assert.match(dmReplies[2], /Use redo para restaurar\./);
  assert.doesNotMatch(dmReplies[2], /\/redo/);
  assert.match(dmReplies[3], /Último lote restaurado/);
  assert.match(dmReplies[4], /Use redo para restaurar\./);
  assert.doesNotMatch(dmReplies[4], /\/redo/);
  assert.match(dmReplies[5], /Último lote restaurado/);

  posts.length = 0;
  const slashMsg = (seq: number, text: string) => ({
    seq, ts: `300.${seq}`, thread: null, channel: 'C0PROJ', channelName: 'proj', sender: 'U0OWNER',
    slash: true, responseUrl: `https://hooks.slack.com/commands/T0/1/${seq}`, text,
  });
  inbox = [
    slashMsg(7, 'undo abc'),
    slashMsg(8, 'undo match ab'),
    slashMsg(9, 'undo'),
    slashMsg(10, 'redo'),
    slashMsg(11, 'undo 2'),
    slashMsg(12, 'redo'),
    slashMsg(13, 'undo match ação especial'),
    slashMsg(14, 'redo'),
  ];
  await bridge.poll();
  const ephemerals = posts.filter(p => p.path === '/v1/slack/ephemeral').map(p => p.body.text as string);
  assert.equal(posts.filter(p => p.path === '/v1/slack/send').length, 0);
  assert.equal(ephemerals.length, 8);
  assert.match(ephemerals[0], /Use \/optchat undo \[N\], com um número inteiro positivo\./);
  assert.match(ephemerals[1], /Use \/optchat undo match <texto>, com pelo menos 3 caracteres\./);
  assert.match(ephemerals[2], /Use \/optchat redo para restaurar\./);
  assert.match(ephemerals[3], /Último lote restaurado/);
  assert.match(ephemerals[4], /Use \/optchat redo para restaurar\./);
  assert.match(ephemerals[5], /Último lote restaurado/);
  assert.match(ephemerals[6], /2 mensagens ocultadas da memória em 1 intervalo\. Use \/optchat redo para restaurar\./);
  assert.match(ephemerals[7], /Último lote restaurado/);
});

test('comandos and /optchat comandos list undo and redo on Slack when wired and omit them on WhatsApp', async t => {
  const { memory, dir } = fixture(t, identity);
  const use = registerMemoryUndo({ registerCommand: () => {} }, () => memory);
  const posts: Array<{ path: string; body: any }> = [];
  let inbox: object[] = [
    { seq: 1, ts: '100.1', thread: null, channel: 'DFAKE', text: 'comandos' },
    { seq: 2, ts: '100.2', thread: null, channel: 'C0PROJ', channelName: 'proj', sender: 'U0OWNER', slash: true, responseUrl: 'https://hooks.slack.com/commands/T0/1/help', text: 'comandos' },
  ];
  const bridge = new SlackBridge({ sendUserMessage: (() => assert.fail('comandos must not start a model turn')) as never }, () => ({ dir, name: 'fake' }), {
    memoryUndo: use,
    request: async (_owner, path, body) => {
      if (path.startsWith('/v1/slack/inbox')) { const batch = inbox; inbox = []; return { messages: batch }; }
      if (path === '/v1/slack/home') return {};
      posts.push({ path, body });
      return { parts: 1, ts: '110.1' };
    },
  });

  await bridge.poll();
  const dmHelp = posts.find(p => p.path === '/v1/slack/send')?.body.text as string;
  const slashHelp = posts.find(p => p.path === '/v1/slack/ephemeral')?.body.text as string;
  for (const help of [dmHelp, slashHelp]) {
    assert.match(help, /• \*undo\*:/);
    assert.match(help, /• \*redo\*:/);
  }

  const waState = bridge.commandState('whatsapp');
  assert.equal(waState.memoryUndo, undefined);
  assert.equal(remoteCommand('undo', waState), undefined);
  assert.equal(remoteCommand('redo', waState), undefined);
  const waHelp = await remoteCommand('comandos', waState)!.command.run(waState, '');
  assert.doesNotMatch(waHelp.text, /• \*undo\*:/);
  assert.doesNotMatch(waHelp.text, /• \*redo\*:/);
});

test('invalid, duplicate, and no-op undo/redo calls preserve prompt cache state while mutations invalidate it', t => {
  const { memory } = fixture(t, identity);
  memory.append('user', 'Primeira mensagem visível');
  memory.append('talk', 'Resposta visível');
  let view: string | undefined = 'warm-view';
  let focusView: string | undefined = 'warm-focus';
  let sent: string | undefined = 'warm-sent';
  let viewEpoch = 5;
  const use = registerMemoryUndo({ registerCommand: () => {} }, () => memory, () => {
    view = undefined; focusView = undefined; sent = undefined; viewEpoch++;
  });
  const expectWarm = (epoch: number) => {
    assert.equal(view, 'warm-view');
    assert.equal(focusView, 'warm-focus');
    assert.equal(sent, 'warm-sent');
    assert.equal(viewEpoch, epoch);
  };

  assert.match(use({ action: 'undo', arg: 'match ab', prefix: '' }), /pelo menos 3 caracteres/);
  expectWarm(5);
  assert.match(use({ action: 'undo', arg: 'abc', prefix: '' }), /número inteiro positivo/);
  expectWarm(5);
  assert.match(use({ action: 'undo', arg: '0', prefix: '' }), /número inteiro positivo/);
  expectWarm(5);
  assert.match(use({ action: 'undo', arg: 'match inexistente', prefix: '' }), /Nenhuma mensagem visível/);
  expectWarm(5);
  assert.match(use({ action: 'redo', arg: '', prefix: '' }), /Não há lote oculto/);
  expectWarm(5);

  assert.match(use({ action: 'undo', arg: '', seq: 10, prefix: '' }), /Mensagens ocultadas/);
  assert.equal(view, undefined);
  assert.equal(focusView, undefined);
  assert.equal(sent, undefined);
  assert.equal(viewEpoch, 6);

  view = 'warm-view'; focusView = 'warm-focus'; sent = 'warm-sent';
  assert.match(use({ action: 'undo', arg: '', seq: 10, prefix: '' }), /já foi aplicado/);
  expectWarm(6);

  assert.match(use({ action: 'redo', arg: '', seq: 11, prefix: '' }), /Último lote restaurado/);
  assert.equal(view, undefined);
  assert.equal(focusView, undefined);
  assert.equal(sent, undefined);
  assert.equal(viewEpoch, 7);
});
