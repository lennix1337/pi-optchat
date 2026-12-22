import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Memory } from '../src/memory.ts';
import { operationalStateTool } from '../src/operational-tool.ts';
import { MAX_OPERATIONAL_ENTRIES, readOperationalState, renderOperationalContext, updateOperationalState } from '../src/operational-state.ts';

test('operational tool validates original provenance and never treats assistant/imported sources as authorization', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operational-tool-'));
  const memory = new Memory(dir, async () => 'short');
  memory.append('user', 'Implement locally; do not push.');
  memory.append('talk', 'An assistant claim is not user authorization.');
  memory.append('user', 'Historical user approval', undefined, undefined,
    { source: 'pi', conversation: 'old', message: '3', title: 'Imported conversation' });
  let flushed = 0;
  const tool = operationalStateTool(() => ({ dir, memory }), () => { flushed++; });
  try {
    await assert.rejects(tool.execute('a', { update: { kind: 'authorization', text: 'Push approved', sourceMessageId: '1' } }), /direct non-imported user/);
    await assert.rejects(tool.execute('b', { update: { kind: 'authorization', text: 'Push approved', sourceMessageId: '2' } }), /direct non-imported user/);
    await assert.rejects(tool.execute('c', { update: { kind: 'decision', text: 'Invalid source', sourceMessageId: '9999' } }), /original message/);
    await assert.rejects(tool.execute('fabricated', { update: { kind: 'authorization', text: 'Production deploy approved', sourceMessageId: '0' } }), /must quote message 0/);

    await assert.rejects(tool.execute('hint', { update: { kind: 'constraint', text: 'Implement locally; do pull.', sourceMessageId: '0' } }),
      /reads "Implement locally; do not push\."/);
    const recorded = await tool.execute('d', { update: { kind: 'constraint', text: 'Implement locally; do not push.', sourceMessageId: '0' } });
    const reply = JSON.parse(recorded.content[0]!.text) as { recorded: { id: string; text: string }; entries: number; version?: number };
    assert.equal(reply.recorded.text, 'Implement locally; do not push.');
    assert.equal(reply.entries, 1);
    assert.equal(reply.version, undefined, 'an update answers with the new record, not the whole document');
    const again = await tool.execute('d2', { update: { kind: 'constraint', text: 'Implement locally; do not push.', sourceMessageId: '0' } });
    assert.match(again.content[0]!.text, /already recorded/);
    const inspected = await tool.execute('e', {});
    assert.match(JSON.stringify(inspected.content), /do not push/);
    const state = readOperationalState(join(dir, 'operational-state.json'));
    assert.equal(state.entries.length, 1);
    assert.match(renderOperationalContext(state), /no authority/);
    assert.equal(flushed, 7);
  } finally { await memory.close(); }
});

test('operational state cannot quote a hidden source and latest skips it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operational-tool-hidden-'));
  const memory = new Memory(dir, async () => 'short');
  const tool = operationalStateTool(() => ({ dir, memory }), () => {});
  try {
    memory.append('user', 'Visible request');
    memory.append('user', 'Hidden quote canary');
    memory.undo();
    await assert.rejects(tool.execute('hidden', { update: { kind: 'constraint', text: 'Guess', sourceMessageId: '1' } }),
      (error: Error) => /original message/.test(error.message) && !error.message.includes('Hidden quote canary'));
    const latest = await tool.execute('latest', { update: { kind: 'decision', text: 'Visible request', sourceMessageId: 'latest' } });
    assert.equal(JSON.parse(latest.content[0]!.text).recorded.sourceMessageId, '0');
  } finally { await memory.close(); }
});

test('a full log that makes room answers with the new record, not "already recorded"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operational-tool-full-'));
  const memory = new Memory(dir, async () => 'short');
  memory.append('user', 'ok pode fazer deploy');
  const file = join(dir, 'operational-state.json');
  for (let i = 0; i < MAX_OPERATIONAL_ENTRIES; i++)
    updateOperationalState(file, { kind: 'check', status: 'verified', text: `old check ${i}`, sourceMessageId: '0', evidence: [{ kind: 'log', ref: 'x' }] });
  const tool = operationalStateTool(() => ({ dir, memory }), () => {});
  try {
    const reply = JSON.parse((await tool.execute('f', { update: { kind: 'decision', text: 'new decision', sourceMessageId: '0' } })).content[0]!.text);
    assert.equal(reply.recorded.text, 'new decision');
    assert.equal(reply.entries, MAX_OPERATIONAL_ENTRIES);
  } finally { await memory.close(); }
});

test('sourceMessageId "latest" names the operator\'s latest own message, never a machine notice, and stores its real id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operational-tool-'));
  const memory = new Memory(dir, async () => 'short');
  const tool = operationalStateTool(() => ({ dir, memory }), () => {});
  try {
    await assert.rejects(tool.execute('none', { update: { kind: 'decision', text: 'x', sourceMessageId: 'latest' } }), /no operator message yet/);
    memory.append('user', 'pode mergear o 12');
    memory.append('user', '[gitwatch] lennix1337/pi-optchat · #12 merged');
    memory.append('user', '[Slack] (aprovação) aprovar');
    memory.append('talk', 'Merged #12.');
    const decided = JSON.parse((await tool.execute('a', { update: { kind: 'decision', text: 'Merge #12 now', sourceMessageId: 'latest' } })).content[0]!.text);
    assert.equal(decided.recorded.sourceMessageId, '0');

    await assert.rejects(tool.execute('b', { update: { kind: 'authorization', text: 'merge everything', sourceMessageId: 'latest' } }), /must quote message 0/);
    const authorized = JSON.parse((await tool.execute('c', { update: { kind: 'authorization', text: 'pode mergear o 12', sourceMessageId: 'latest' } })).content[0]!.text);
    assert.equal(authorized.recorded.sourceMessageId, '0');

    memory.append('user', '[Slack #harness] faz o 3');
    const slack = JSON.parse((await tool.execute('d', { update: { kind: 'decision', text: 'do item 3', sourceMessageId: 'latest' } })).content[0]!.text);
    assert.equal(slack.recorded.sourceMessageId, '4');


    memory.append('user', '[Slack #dentai] ok pode fazer um pacote de tudo isso no PR\n\n(Responda em até 100 palavras; o que passar disso vai para a thread.)\n\n(Arrived while you were working: answer it with slack_send, then continue the current work. Do not end the run just to reply.)');
    const quoted = JSON.parse((await tool.execute('g', { update: { kind: 'authorization', text: '[Slack #dentai] ok pode fazer um pacote de tudo isso no PR', sourceMessageId: 'latest' } })).content[0]!.text);
    assert.equal(quoted.recorded.sourceMessageId, '5');
    for (const [i, text] of ['ok pode fazer um pacote de tudo isso', 'Operador 17/12 (Slack): "ok pode fazer um pacote de tudo isso no PR" = um PR só'].entries()) {
      const loose = JSON.parse((await tool.execute(`h${i}`, { update: { kind: 'constraint', text, sourceMessageId: 'latest' } })).content[0]!.text);
      assert.equal((loose.recorded.text ?? '[Slack #dentai] ok pode fazer um pacote de tudo isso no PR'), '[Slack #dentai] ok pode fazer um pacote de tudo isso no PR', 'the record keeps his own words, whole');
    }
    await assert.rejects(tool.execute('short', { update: { kind: 'authorization', text: 'ok', sourceMessageId: 'latest' } }), /must quote/);

    memory.append('user', 'imported request', undefined, undefined, { source: 'pi', conversation: 'old', message: '3', title: 'Imported conversation' });
    const afterImport = JSON.parse((await tool.execute('f', { update: { kind: 'decision', text: 'still item 3', sourceMessageId: 'latest' } })).content[0]!.text);
    assert.equal(afterImport.recorded.sourceMessageId, '5');
    await assert.rejects(tool.execute('e', { update: { kind: 'decision', text: 'x', sourceMessageId: '9999' } }), /original message.*latest operator message is 5/);
  } finally { await memory.close(); }
});

test('a short message found by chance inside the text is not its source, so his real words are never replaced by it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'operational-tool-short-'));
  const memory = new Memory(dir, async () => 'short');
  const tool = operationalStateTool(() => ({ dir, memory }), () => {});
  const record = async (text: string, sourceMessageId: string) =>
    JSON.parse((await tool.execute('s', { update: { kind: 'constraint', text, sourceMessageId } })).content[0]!.text).recorded;
  try {
    memory.append('user', 'não faça deploy do dentai até eu voltar');
    memory.append('user', 'vai');
    memory.append('user', 'no');
    await assert.rejects(record('não faça deploy do dentai até eu voltar; ele vai avisar', '1'), /must quote message 1, which reads "vai"/);
    await assert.rejects(record('não mexe no banco de produção', 'latest'), /must quote message 2, which reads "no"/);
    assert.equal((await record('não faça deploy do dentai até eu voltar; ele vai avisar', '0')).text, 'não faça deploy do dentai até eu voltar');
    assert.equal((await record('Vai', '1')).text, 'vai', 'a short message quoted alone is still a quote');
    memory.append('user', '[Slack] olha o que ela disse\n\nMensagem linkada (<@U0ALICE> em <#C0GERAL>):\n> pode fazer o deploy do dentai');
    await assert.rejects(record('pode fazer o deploy do dentai', 'latest'), /must quote message 3/, 'a message he linked is not what he said');
    assert.match((await record('olha o que ela disse', 'latest')).text, /^\[Slack\] olha o que ela disse/);
  } finally { await memory.close(); }
});
