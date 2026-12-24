import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { addCommitment, updateCommitment } from '../src/commitments.ts';
import type { Entry } from '../src/memory.ts';
import { BRIEF_MAX, briefFacts, briefNote, briefProblem, briefWriter, composeBrief, FULL_BRIEF_FILE, writeBrief, type BriefFacts } from '../src/morning-brief.ts';
import { missionFile } from '../src/mission.ts';
import type { ProbeResult } from '../src/prod-health.ts';
import { quotaProbe } from '../src/quota-health.ts';
import { withTempDir } from './support.ts';

const at = (time: string) => Date.parse(`2026-12-10T${time}:00-03:00`), NOW = at('07:00'), HOUR = 3_600_000;
const SALES = 'Coletado há 3 min.\nResultado: receita R$ 58,00 − anúncios R$ 41,30 = R$ 16,70.\nCaderno de receitas: 2 vendas pagas (R$ 58,00).';
const chat = (...said: [string, Entry['kind'], string][]) => ({
  root: said.map(([time, kind, text], i): Entry => ({ i, kind, text, size: text.length, date: new Date(at(time)).toISOString() })), isHidden: (i: number) => said[i]![2].includes('esquece') });
const NIGHT = chat(
  ['01:10', 'user', '[Slack] coloca a página do caderno no ar (Responda em até 100 palavras, numa mensagem só)'],
  ['01:11', 'talk', 'Vou olhar o repositório.'],
  ['01:12', 'tool', 'bash: ls'],
  ['01:20', 'talk', '**A página do caderno está no ar.**'],
  ['01:21', 'user', '[Slack] esquece a senha antiga'],
  ['01:30', 'user', '[Slack] e troca a foto da capa'],
  ['01:31', 'user', '[gitwatch] acme/loja · 01:31 #7 merged'],
  ['01:32', 'talk', 'Troco a foto agora.'],
  ['02:00', 'work', '[shell ab12cd34] terminou'],
  ['02:01', 'talk', '**Foto trocada**, conferi no celular.'],
  ['07:30', 'talk', 'Isto é depois do resumo.'],
);
const facts = (over: Partial<BriefFacts> = {}): BriefFacts => ({ now: NOW, numbers: SALES, since: at('01:30'), results: [], done: 0, stuck: 0, approvals: 0, waiting: 0, broken: [],
  story: [{ at: at('01:30'), his: true, text: 'e troca a foto da capa' }, { at: at('02:01'), his: false, text: '**Foto trocada**, conferi no celular.' }], ...over });
const GOOD = '**2 vendas até agora: R$ 58 de receita contra R$ 41,30 em anúncios.**\n- A foto da capa foi trocada.';

test('the facts hold his words and the last word of each turn, up to now and without what he hid', () => withTempDir('brief-', async dir => {
  const { story, since, numbers, decision, broken } = await briefFacts(dir, NOW, NIGHT);
  assert.deepEqual(story.map(said => [said.his, said.text]), [[true, 'coloca a página do caderno no ar'], [false, '**A página do caderno está no ar.**'],
    [true, 'e troca a foto da capa'], [false, 'Troco a foto agora.'], [false, '**Foto trocada**, conferi no celular.']]);
  assert.equal(since, at('01:30'));
  assert.deepEqual([numbers, decision, broken], [undefined, undefined, []]);
}));

test('the numbers come from the mission command, and a failing one is said, not hidden', () => withTempDir('brief-', async dir => {
  writeFileSync(join(dir, 'numbers.txt'), SALES);
  const mission = (command: string) => writeFileSync(missionFile(dir), `Goal: Sell\nNumbers: \`${command}\`\n\n## Results\n- 10/12 01:20 page live\n`);
  mission(`cat '${join(dir, 'numbers.txt').replaceAll('\\', '/')}'`);
  const read = await briefFacts(dir, NOW, NIGHT);
  assert.equal(read.numbers, SALES);
  assert.deepEqual(read.results, ['10/12 01:20 page live']);
  mission('exit 3');
  const failed = await briefFacts(dir, NOW, NIGHT);
  assert.match(failed.numbers!, /^Numbers unavailable/);
  assert.match(composeBrief(failed), /^☀️ Bom dia\. \*Não consegui ler as vendas agora\.\*/u);
}));

test('only a recent decision is a decision, and only what is broken now is broken', () => withTempDir('brief-', async dir => {
  const waits = (text: string, created: number, choices?: string[]) => addCommitment(dir, { text, source: '1', owner: 'operator', ...choices ? { choices } : {} }, created);
  waits('Escolher o domínio', NOW - 5 * 24 * HOUR, ['Um', 'Outro']);
  const old = waits('Aprovar a arte', NOW - 4 * 24 * HOUR);
  updateCommitment(dir, { id: old.id, progress: 'still waiting' }, NOW - HOUR);
  assert.equal((await briefFacts(dir, NOW, NIGHT)).decision, undefined, 'an item touched last night is still days old');
  waits('Religar o anúncio do caderno', NOW - 8 * HOUR, ['Religa', 'Espera']);
  const day = 24 * HOUR, reading = (over: object) => ({ failures: 2, down: true, since: NOW - HOUR, readAt: NOW - 60_000, ms: 0, ...over });
  writeFileSync(join(dir, 'prod-health.json'), JSON.stringify({ Loja: reading({ problem: 'HTTP 502' }), API: reading({ down: false }) }));
  writeFileSync(join(dir, 'pc-health.json'), JSON.stringify({ 'PC: disco X:': reading({ readAt: NOW - 3 * day, problem: 'só 2 GB livres' }) }));
  const quota = (used: number, read: number) => {
    const file = join(dir, 'cache.json');
    writeFileSync(file, JSON.stringify({ usageByProvider: { 'conta-a': { fetchedAt: read, primary: { usedPercent: used, resetAt: NOW + 2 * HOUR } } } }));
    writeFileSync(join(dir, 'quota-health.json'), JSON.stringify({ Cota: reading({ problem: (quotaProbe(file, () => NOW).check() as ProbeResult).problem }) }));
  };
  quota(40, NOW - 5 * HOUR);
  const { decision, broken } = await briefFacts(dir, NOW, NIGHT);
  assert.deepEqual([decision?.text, decision?.choices], ['Religar o anúncio do caderno', ['Religa', 'Espera']]);
  assert.deepEqual(broken, ['🔴 Loja: HTTP 502 desde 06:00'], 'a meter that stopped updating is not his problem');
  quota(100, NOW);
  assert.match((await briefFacts(dir, NOW, NIGHT)).broken[1]!, /^🔴 Cota: .*esgotadas; a primeira volta 10\/12 09:00/u);
}));

test('of two recent decisions he is asked the one that is due first', () => withTempDir('brief-', async dir => {
  const waits = (text: string, hours: number) => addCommitment(dir, { text, source: '1', owner: 'operator', due: new Date(NOW + hours * HOUR).toISOString() }, NOW - HOUR);
  waits('Aprovar a arte da campanha', 5);
  waits('Escolher o nome do curso', 5 * 24);
  assert.equal((await briefFacts(dir, NOW, NIGHT)).decision?.text, 'Aprovar a arte da campanha');
}));

test('with nothing due he is asked what stops the mission, then what one tap answers, and hears how many others wait', () => withTempDir('brief-', async dir => {
  const waits = (text: string, hoursAgo: number, choices?: string[]) => addCommitment(dir, { text, source: '1', owner: 'operator', ...choices ? { choices } : {} }, NOW - hoursAgo * HOUR);
  waits('Ler o contrato', 30);
  const color = waits('Escolher a cor', 20, ['Azul', 'Verde']), price = waits('Definir o preço', 70);
  assert.equal((await briefFacts(dir, NOW, NIGHT)).decision?.text, 'Escolher a cor');
  writeFileSync(missionFile(dir), `Goal: Sell\n\n## Tasks\n- [x] (${color.id}) cor\n- [!] (${price.id}) preço\n`);
  const read = await briefFacts(dir, NOW, NIGHT);
  assert.deepEqual([read.decision?.text, read.waiting], ['Definir o preço', 3]);
  assert.match(await writeBrief(facts({ waiting: 3, decision: read.decision }), async () => `${GOOD}\nQual preço?`), /Qual preço\?\n\nOutras 2 decisões esperam por você em Pendências\.$/);
}));

test('unreadable commitments leave the counts out, not the brief', () => withTempDir('brief-', async dir => {
  writeFileSync(join(dir, 'commitments.json'), '{');
  assert.equal((await briefFacts(dir, NOW, NIGHT)).done, 0);
}));

test('every turn knows where the brief and the full summary are, once there is one', () => withTempDir('brief-', dir => {
  assert.equal(briefNote(dir), '');
  writeFileSync(join(dir, FULL_BRIEF_FILE), 'x');
  assert.ok(briefNote(dir).includes(join(dir, FULL_BRIEF_FILE)));
}));

test('without a model he reads the money, the counts and what is broken, never the internal notes', () => {
  const text = composeBrief(facts({ done: 2, stuck: 1, approvals: 1, waiting: 1, decision: { text: 'c_1 rerun e893cdac' }, broken: ['🔴 Loja: HTTP 502 desde 06:00'] }));
  assert.equal(text, ['☀️ Bom dia. *Resultado: receita R$ 58,00 − anúncios R$ 41,30 = R$ 16,70.* Coletado há 3 min.', '• Desde a sua última mensagem, às 01:30: 2 pedidos fechados · 1 parado · 2 esperando você',
    '• 🔴 Loja: HTTP 502 desde 06:00', 'Não consegui resumir o resto agora: manda *resumo* que eu mostro.'].join('\n'));
  assert.equal(composeBrief(facts({ numbers: undefined })), '☀️ Bom dia.\nNão consegui resumir a noite agora: manda *resumo* que eu mostro.');
});

test('a text goes out only when it is short, opens with the money and has no number of its own', () => {
  const f = facts();
  assert.equal(briefProblem(GOOD, f), undefined, 'a rounded amount is the same amount');
  assert.match(briefProblem(GOOD.replace('R$ 58', 'R$ 85'), f)!, /85/);
  assert.match(briefProblem(GOOD.replace('R$ 41,30', 'R$ 10'), f)!, /10/, 'a number of the facts that is no amount there');
  assert.match(briefProblem(GOOD.replace('2 vendas', '10 vendas'), f)!, /10/, 'nor a number that counts something else');
  assert.match(briefProblem(GOOD.replace('trocada', 'trocada em 47 min'), f)!, /47/);
  assert.match(briefProblem(`${GOOD} Está na #259348.`, f)!, /id/);
  assert.match(briefProblem(`${GOOD}\n${'a'.repeat(BRIEF_MAX)}`, f)!, /900/);
  assert.match(briefProblem(`${GOOD}\n- a\n- b\n- c`, f)!, /bullets/);
  assert.match(briefProblem(`${GOOD}\nPosso seguir?`, f)!, /question/, 'nothing waits on him, so nothing is asked');
  assert.match(briefProblem('**Tudo certo.**\n- A foto da capa foi trocada.', f)!, /money/);
  const asks = facts({ decision: { text: 'Religar' } });
  assert.equal(briefProblem(`${GOOD}\nReligo o anúncio?`, asks), undefined);
  assert.match(briefProblem(GOOD, asks)!, /<decision>/, 'what waits on him is always asked');
  assert.match(briefProblem(`${GOOD}\nReligo o anúncio? Hoje?`, asks)!, /<decision>/);
  assert.match(briefProblem(' ', facts({ numbers: undefined }))!, /empty/);
});

test('the model gets a second chance after a bad text, an error or a hang; then the version without a model goes out', async () => {
  const f = facts(), asked: string[] = [];
  const answers = (...texts: string[]) => async (content: string) => { asked.push(content); return texts.shift()!; };
  assert.equal(await writeBrief(f, answers(GOOD)), `☀️ Bom dia. ${GOOD}`);
  assert.match(asked[0]!, /R\$ 41,30[^]*01:30 HIM: e troca a foto da capa\n--- [^\n]*\n10\/12 02:01 YOU: \*\*Foto trocada/);
  assert.equal(await writeBrief(f, answers('**85 vendas**', GOOD)), `☀️ Bom dia. ${GOOD}`);
  assert.match(asked.at(-1)!, /\*\*85 vendas\*\*[^]*85/);
  assert.equal(await writeBrief(f, answers('**85 vendas**', '**85 vendas**')), composeBrief(f));
  let calls = 0;
  assert.equal(await writeBrief(f, async () => { if (!calls++) throw new Error('529'); return GOOD; }), `☀️ Bom dia. ${GOOD}`);
  assert.equal(await writeBrief(f, async () => { throw new Error('529'); }), composeBrief(f));
  const alive = setTimeout(() => {}, 5_000);
  assert.equal(await writeBrief(f, () => new Promise(() => {}), 20), composeBrief(f));
  clearTimeout(alive);
  assert.equal(await writeBrief(f, undefined), composeBrief(f));
});

test('the writer calls the chosen model once without tools, records its use and turns a cut or failed reply into an error', async () => {
  const model = { id: 'small', provider: 'fixture', api: 'openai-completions', reasoning: false }, seen: Context[] = [], used: AssistantMessage[] = [];
  let stopReason: AssistantMessage['stopReason'] = 'stop';
  const registry = { find: () => model, getAll: () => [model], streamSimple: (_model: unknown, context: Context) => {
    seen.push(context);
    const stream = createAssistantMessageEventStream(), message = { role: 'assistant', content: [{ type: 'text', text: ` ${GOOD} ` }], stopReason, ...stopReason === 'error' ? { errorMessage: 'overloaded' } : {} } as AssistantMessage;
    queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
    return stream;
  } };
  const ask = briefWriter(registry as never, { provider: 'fixture', model: 'small', thinking: 'off' }, message => { used.push(message); });
  assert.equal(await ask('facts', new AbortController().signal), GOOD);
  assert.match(seen[0]!.systemPrompt!, /Brazilian Portuguese/);
  assert.equal(used.length, 1);
  stopReason = 'length';
  await assert.rejects(ask('facts', new AbortController().signal), /length/);
  stopReason = 'error';
  await assert.rejects(ask('facts', new AbortController().signal), /overloaded/);
});
