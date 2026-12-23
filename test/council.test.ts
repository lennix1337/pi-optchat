import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agyAnswer, askAdvisor, councilReport, holdCouncil, offersModel, pickAdvisor, type Answer } from '../src/council.ts';

const now = Date.parse('2026-11-19T03:00:00Z');
const later = now + 86_400_000;
const state = (usage: Record<string, number>, cooldowns: Record<string, number> = {}) => ({
  usageByProvider: Object.fromEntries(Object.entries(usage).map(([id, used]) => [id, { primary: { usedPercent: used, resetAt: later } }])),
  exhaustedUntilByProvider: cooldowns,
});

test('the advisor is the least used Codex account, never Claude itself', () => {
  const pick = pickAdvisor(state({ 'anthropic-account-2': 2, 'openai-codex': 30, 'openai-codex-account-2': 5 }), now);
  assert.deepEqual(pick, { account: 'openai-codex-account-2', model: 'openai-codex-account-2/gpt-6.2-sol', used: 5 });
});

test('only an account whose models.json lists the advisor model advises', () => {
  const offers = offersModel(JSON.stringify({ providers: { 'openai-codex-account-2': { models: [{ id: 'gpt-6.2-sol' }] }, 'openai-codex': { models: [{ id: 'gpt-6.1-terra' }] } } }));
  assert.equal(pickAdvisor(state({ 'openai-codex': 0, 'openai-codex-account-2': 40 }), now, offers)?.account, 'openai-codex-account-2');
  assert.equal(pickAdvisor(state({ 'openai-codex': 0 }), now, offers), undefined);
  assert.equal(pickAdvisor(state({ 'openai-codex': 0 }), now, offersModel('not json')), undefined);
});

test('a blocked or exhausted account never advises; none left means no council', () => {
  assert.equal(pickAdvisor(state({ 'openai-codex': 100 }), now), undefined);
  assert.equal(pickAdvisor(state({ 'openai-codex': 1 }, { 'openai-codex': later }), now), undefined);
  assert.equal(pickAdvisor(state({ 'anthropic-account-2': 0 }), now), undefined);
  assert.equal(pickAdvisor({}, now), undefined);
});

test('the advisor run closes stdin, so a print run that reads it does not hang until the timeout', async () => {

  const fake = ['-e', "process.stdin.resume(); process.stdin.on('end', () => console.log('escolho o 2'))"];
  const answer = await askAdvisor(fake, { command: process.execPath, timeoutMs: 5_000 });
  assert.deepEqual(answer, { text: 'escolho o 2' });
});

test('an advisor that times out says so, without echoing the prompt back', async () => {
  const answer = await askAdvisor(['-e', 'setTimeout(() => {}, 10_000)', 'PROMPT LONGO'], { command: process.execPath, timeoutMs: 300 });
  assert.match(answer.error ?? '', /sem resposta em 0\.3 s/);
  assert.doesNotMatch(answer.error ?? '', /PROMPT LONGO/);
});

test('the agy advisor answer is the text agy-worker printed, without pc-task and agy-worker framing', () => {
  const out = 'started PiTask-agy-council at 2026-11-19T12:43:00Z\nFetching available models...\nagy-worker: conversation 52a0 (continue with --resume 52a0)\nFico com o 2.\nObjeção: custo.\n\n\n(agy model: gemini-4-neon-high; quota left: 100%)\n\nrc=0 after 0.5 min; full log C:\\x\\out.log\n';
  assert.equal(agyAnswer(out), 'Fico com o 2.\nObjeção: custo.');
  assert.equal(agyAnswer('started PiTask-x\nagy-worker: model not offered\nrc=2 after 0.1 min'), undefined);
});

const council = async (bento: Answer[], iris: Answer[]) => {
  const asked: string[] = [], said: string[] = [];
  const member = (name: string, answers: Answer[]) => ({ name, charter: `Você é ${name}.`, ask: async (prompt: string) => { asked.push(prompt); return answers.shift() ?? { error: 'pergunta a mais' }; } });
  const votes = await holdCouncil([member('Bento', bento), member('Íris', iris)], 'A) um\nB) outro', (name, text) => { said.push(`${name}: ${text}`); });
  return { asked, said, votes };
};

test('votes that differ get one answer each and every turn is said once; equal votes or a silent counsellor end it there', async () => {
  const split = await council([{ text: 'Voto: A. Mais barato.' }, { text: '**Voto: B.** Mudo.' }], [{ text: 'Voto: B. Ela entende.' }, { text: 'Voto: B. Mantenho.' }]);
  assert.deepEqual(split.said, ['Bento: Voto: A. Mais barato.', 'Íris: Voto: B. Ela entende.', 'Bento: **Voto: B.** Mudo.', 'Íris: Voto: B. Mantenho.']);
  assert.deepEqual(split.votes.map(({ letter }) => letter), ['B', 'B']);
  assert.ok(split.asked.slice(0, 2).every(prompt => !/Mais barato|Ela entende/.test(prompt)), 'the first votes do not see each other');
  assert.ok(split.asked[2]!.includes('Ela entende') && split.asked[3]!.includes('Mais barato'));

  assert.equal((await council([{ text: 'Voto: A.' }], [{ text: 'Voto: A.' }])).asked.length, 2);

  const alone = await council([{ text: 'Voto: A. Cadê o número?' }], [{ error: 'sem resposta em 120 s' }]);
  assert.deepEqual(alone.said, ['Bento: Voto: A. Cadê o número?']);
  assert.equal(councilReport(alone.votes, 'council.mjs --vote <letra>').split('\n').slice(0, 2).join('\n'), 'Bento: Voto: A. Cadê o número?\nÍris não respondeu: sem resposta em 120 s');
});
