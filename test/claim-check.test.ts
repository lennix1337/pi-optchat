import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { abandonedCauses, branchEvidenceMessages, claimRetryText, evidenceText, freeActionQuestions, questionHold, uncheckedAdmissions, unbackedClaims, unbackedPromises, utcTimes } from '../src/claim-check.ts';
import { memoryShapedReply } from '../src/wake-noise.ts';

test('multiple hash claims normalize the evidence at most once', () => {
  const evidence = 'ABC1234 DEF5678 '.repeat(1000);
  const original = String.prototype.toLowerCase;
  let normalizations = 0;
  String.prototype.toLowerCase = function () {
    if (String(this) === evidence) normalizations++;
    return original.call(this);
  };
  try {
    assert.deepEqual(unbackedClaims('Commits abc1234 e def5678.', evidence), []);
    assert.equal(normalizations, 1);
  } finally { String.prototype.toLowerCase = original; }
});

test('a pass count no output showed is unbacked; the counts a test runner prints back it', () => {

  assert.deepEqual(unbackedClaims('Validado: API 31/31 e web 10/10.', ' Test Files  4 failed | 2 passed\n Tests  4 failed | 27 passed (31)\n Tests 10 passed (10)'), ['31/31']);
  assert.deepEqual(unbackedClaims('Os testes que citam o README passaram (105 de 105).', 'ℹ pass 105\nℹ fail 0'), []);
  assert.deepEqual(unbackedClaims('npm run verify: 164 de 164 testes.', 'ℹ tests 164\nℹ pass 164\nℹ fail 0'), []);
  assert.deepEqual(unbackedClaims('Checks 2/2 verdes.', 'checks passed 2/2, 0 failed'), []);
});

test('dates, versions and times are not pass counts', () => {
  assert.deepEqual(unbackedClaims('Os testes rodaram em 18/11 e a cota renova em 24/11 às 23:06; 05/10 foi o fork; versão 4.7.1 passou.', ''), []);
});

test('digits around "de" or "of" inside an ID are not a pass count', () => {

  const id = '43733b62-5de6-4f1a-9b2c-0d7de7261234';
  assert.deepEqual(unbackedClaims(`OK: [shell ${id}] failed · exit 3\nfail-out`, `Background shell ${id} started`), []);
  assert.deepEqual(unbackedClaims('Os testes passaram: 3de4 e 2of9 são nomes.', ''), []);
  assert.deepEqual(unbackedClaims('Testes: 5 de 6 passaram.', ''), ['5 de 6']);
});

test('a commit hash must appear in some output; plain words that look hex do not count', () => {
  assert.deepEqual(unbackedClaims('Mesclado como 1d3ae355, deploy de 8a77c8c0. A decade facade.', 'commit 1d3ae3558e849a16522d6dbc0cf885dbf0439b1c'), ['8a77c8c0']);
});

test('a merged PR needs an output saying it merged; "no ar" needs a health answer', () => {
  assert.deepEqual(unbackedClaims('O #190 foi mesclado e está no ar.', '#190 merged\nverify ok'), ['no ar']);
  assert.deepEqual(unbackedClaims('O #190 foi mesclado e está no ar.', 'PR #190 MERGED 0c9aebbf\napi 200 dentai.com.br 200'), []);
  assert.deepEqual(unbackedClaims('O #191 foi mesclado.', '#190 MERGED'), ['#191 mesclado']);
  assert.deepEqual(unbackedClaims('O deploy ainda não está no ar.', ''), []);
});

test('the evidence is what tools returned and what arrived, never the agent\'s own words', () => {
  const messages = [
    { role: 'user', content: '[gitwatch] #39 MERGED 748b6e87' },
    { role: 'assistant', content: [{ type: 'text', text: 'Tests 99/99' }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'ℹ pass 21\nℹ fail 0' }] },
  ] as unknown as AgentMessage[];
  const evidence = evidenceText(messages);
  assert.ok(evidence.includes('#39 MERGED') && evidence.includes('pass 21') && !evidence.includes('99/99'));
  assert.deepEqual(unbackedClaims('#39 mesclado (748b6e87), testes 21/21, depois 99/99.', evidence), ['99/99']);
});

test('a denied merge is no claim, and a merge word names only the PR next to it', () => {
  assert.deepEqual(unbackedClaims('O PR #152 ainda não foi mesclado: o CI falhou.', ''), []);
  assert.deepEqual(unbackedClaims('O PR #186 está aberto e não vai ser mergeado.', ''), []);
  assert.deepEqual(unbackedClaims('Abri o PR #157 para o navegador, testado à parte; o #155 já estava mesclado.', '#155 MERGED'), []);
});

test('a merge still to come is no claim, a past one is', () => {
  assert.deepEqual(unbackedClaims('Quando o #521 for mesclado, recarrego o Pi.', ''), []);
  assert.deepEqual(unbackedClaims('Recarrego quando a #520 for mesclada e o worker commitar.', ''), []);
  assert.deepEqual(unbackedClaims('Depois que o #522 estiver mesclado, sigo.', ''), []);
  assert.deepEqual(unbackedClaims('Reload once #523 is merged.', ''), []);
  assert.deepEqual(unbackedClaims('Quando chegou, o #521 já estava mesclado.', ''), ['#521 mesclado']);
});

test('a gitwatch notice injected between runs backs the merge it reports', () => {

  const entries = [
    { type: 'custom_message', content: '[gitwatch] lennix1337/dotfiles · 05:19\n#167 merged af268f09\n  #167 MERGED af268f09 · checks pass 4✓' },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'O #168 foi mesclado.' }] } },
  ];
  const evidence = evidenceText(branchEvidenceMessages(entries as never));
  assert.deepEqual(unbackedClaims('O #167 foi mesclado (af268f0).', evidence), []);
  assert.deepEqual(unbackedClaims('O #168 foi mesclado.', evidence), ['#168 mesclado']);
});

test('"não confirmei" in the reply is an admission the run must check before sending (operator 18/11)', () => {
  assert.deepEqual(uncheckedAdmissions('Feito o PR. Não confirmei que ele começou de fato. Resto ok.'), ['Não confirmei que ele começou de fato.']);
  assert.deepEqual(uncheckedAdmissions('I did not verify the deploy.'), ['I did not verify the deploy.']);

  assert.deepEqual(uncheckedAdmissions('Não verificado: CI. Verifiquei o merge no GitHub.'), []);
  assert.match(claimRetryText([], ['Não confirmei X.']), /Não confirmei X\.[\s\S]*read-only tool/);
  assert.match(claimRetryText([], ['Não confirmei X.']), /make the tool call for each one now/);
  assert.doesNotMatch(claimRetryText([], ['Não confirmei X.']), /say plainly which ones are not verified/);
  assert.doesNotMatch(claimRetryText(['#5 mesclado']), /say plainly which ones are not verified/);
  assert.match(claimRetryText(['#5 mesclado']), /Make the checking call now/);
  assert.doesNotMatch(claimRetryText([], ['Não confirmei X.']), /"not verified" is kept only/);

  assert.deepEqual(uncheckedAdmissions('Quando uma resposta diz "não confirmei" ou \u201cI did not verify\u201d, ela volta uma vez.'), []);
});

test('permission questions for free actions trigger a retry, except quoted text and production deploy', () => {
  assert.deepEqual(freeActionQuestions('Posso mergear a PR?'), ['Posso mergear a PR?']);
  assert.deepEqual(freeActionQuestions('Recarrego o Pi?'), ['Recarrego o Pi?']);
  assert.deepEqual(freeActionQuestions('Faço o deploy em produção?'), []);
  assert.deepEqual(freeActionQuestions('Ele perguntou “Posso mergear a PR?”'), []);
  assert.match(claimRetryText([], [], [], [], ['Posso mergear a PR?']), /do the action now[\s\S]*drop the question[\s\S]*production deploy/i);
});

test('every kind of free question is caught, and none that is his, open or a choice (22/12: 10 of 188 were)', () => {
  const questions = JSON.parse(readFileSync(new URL('./fixtures/questions.json', import.meta.url), 'utf8')) as { label: 'free' | 'his' | 'none'; text: string }[];
  for (const { label, text } of questions) assert.equal(freeActionQuestions(text).length, label === 'free' ? 1 : 0, `${label}: ${text}`);
});

test('a question with no subject of its own carries what came before it', () => {
  assert.deepEqual(freeActionQuestions('Tudo certo.\nA #12 passou nos testes.\n\nMesclo?'), ['Tudo certo. A #12 passou nos testes. Mesclo?']);
  assert.deepEqual(freeActionQuestions('A #12 passou nos testes. Mesclo a #12?'), ['Mesclo a #12?']);
});

test('the retry orders the free work done and keeps the list of what stays his, with prices and ads', () => {
  const text = claimRetryText([], [], [], [], ['Mesclo a #12?']);
  assert.match(text, /Mesclo a #12\?[\s\S]*order is the approval for what it names[\s\S]*merges with green checks[\s\S]*next step of a task he already gave/);
  assert.match(text, /not ask again in other words/);
  assert.match(text, /stays his:[^.]*production deploy[^.]*spending[^.]*prices[^.]*ads[^.]*messages to other people[^.]*credential[^.]*force-push[^.]*cannot be recovered[^.]*processes[^.]*anything he asked to see, or told you to wait on, first/);
  assert.match(text, /about one of these, send it as it is/, 'a wrong hold must leave him the question');
});

test('a question is held once: one hold per run whatever the words, and never the same words again', () => {
  const hold = questionHold();
  assert.deepEqual(hold.fresh('A página está pronta.'), []);
  const first = hold.fresh('Publico a página nova?');
  assert.deepEqual(first, ['Publico a página nova?']);
  assert.deepEqual(hold.fresh('Publico a página nova?'), first, 'reading is not holding');
  hold.held(first);
  assert.deepEqual(hold.fresh('Posso publicar a página nova agora?'), [], 'other words in the same run');
  hold.runEnded();
  assert.deepEqual(hold.fresh('Publico a página nova?'), [], 'same words in a later run');
  assert.deepEqual(hold.fresh('Abro o PR do cadastro?'), ['Abro o PR do cadastro?']);
});

test('a reply written as a memory line goes back once to be rewritten for the operator, outside wakes too (25/11: 12 such replies)', () => {
  for (const reply of [
    '199529-199533 (25/11 18:16): user-side machine notice, not operator words: gitwatch pi-optchat #602 CLEAN',
    '199398-199399 (25/11 ~17:21): shell 71add037 FAILED lv_rc=123',
    '198939+1|talk: 25/11 15:56 BRT wake (heartbeat ordered a delivery).',
    '26/11-27/11 221829-221830 (Genexus18MCP #1183): gitwatch notice (automated, not user words) at 22:18.',
    'OptChat 223783 (Genexus18MCP): reported PR #1188 merged as b2409d47 by auto-merge.',
    '26/11-27/11 223752-755 (Genexus18MCP): PR #1188 merged as b2409d47 by auto-merge.',
    '26/11 202496-623 (pi-optchat): worker committed ad58cfb3.',
    'A PR #252 entrou, mas o push foi sem ordem (115264 UNRESOLVED).',
  ]) assert.equal(memoryShapedReply(reply), true, reply);
  assert.equal(memoryShapedReply('O PR #602 foi mesclado às 18:16.'), false);
  assert.equal(memoryShapedReply('OptChat agora reabre a conversa sozinho.'), false);
  assert.equal(memoryShapedReply('OptChat 123 foi reaberto com sucesso.'), false);
  assert.equal(memoryShapedReply('OptChat 123 (que estava fechado) foi reaberto com sucesso.'), false);
  assert.equal(memoryShapedReply('26/11-27/11 1500 pessoas participaram.'), false);
  assert.equal(memoryShapedReply('26/11-27/11 1500-2000 pessoas (estimativa) participaram.'), false);
  assert.equal(memoryShapedReply('26/11-27/11 1500-2000 (estimativa): total de participantes.'), false);
  assert.equal(memoryShapedReply('26/11-27/11 100000-101000 (estimativa): total de participantes.'), false);
  assert.equal(memoryShapedReply('A expressão "not the user\'s order" significa que o merge veio do gitwatch.'), false);
  assert.equal(memoryShapedReply('26/11-27/11 202496-5 (estimativa): total de participantes.'), false);
  assert.equal(memoryShapedReply('26/11-27/11 100995-005 (pi-optchat): PR aberta.'), true, 'an abbreviated end that rolls over the last digits is still a log header');
  assert.equal(memoryShapedReply('OptChat 2026 (versão nova): já está no ar.'), false);
  assert.equal(memoryShapedReply('26/11-27/11 10000-20000 (estimativa): total de participantes.'), false);
  assert.equal(memoryShapedReply('OptChat 12345 (já reaberto): você pode continuar a conversa.'), false);
  assert.match(claimRetryText([], [], [], [], [], [], true), /memory summary line[\s\S]*Portuguese/);
  assert.doesNotMatch(claimRetryText(['#5 mesclado']), /memory summary line/);
});

test('a reply that gives up on a cause goes back once to take one more step (operator 15/11)', () => {
  assert.deepEqual(abandonedCauses('Os stalls seguem; causa não encontrada. Fim.'), ['causa não encontrada.']);
  assert.equal(abandonedCauses('Stall cause not found.').length, 1);
  assert.deepEqual(abandonedCauses('A causa foi encontrada no carregamento.'), []);
  assert.deepEqual(abandonedCauses('O detector procura "causa não encontrada" no texto.'), []);
  assert.match(claimRetryText([], [], ['Causa não encontrada.']), /gives up on a cause[\s\S]*one more cheap step/);
});

test('a reply with a UTC clock time goes back once to be written in Brasília time (operator rule, UTC-3)', () => {
  assert.deepEqual(utcTimes('O deploy terminou às 12:43Z.'), ['O deploy terminou às 12:43Z.']);
  assert.equal(utcTimes('Rodou 09:30:15.123Z e depois parou.').length, 1);
  assert.deepEqual(utcTimes('O deploy terminou às 09:43.'), []);
  assert.deepEqual(utcTimes('O radar usa o formato "12:43Z" no título.'), []);
  assert.match(claimRetryText([], [], [], ['Às 12:43Z.']), /time in UTC[\s\S]*Brasília time/);
});

test('a reload claim needs the reload-resume notice; pending or negated reloads are no claim', () => {
  assert.deepEqual(unbackedClaims('Pi recarregado às 12:04.', 'Reload requested for the end of this run. Reload has not happened yet.'), ['reload feito']);
  assert.deepEqual(unbackedClaims('Reload done, probe verde.', ''), ['reload feito']);
  assert.deepEqual(unbackedClaims('O Pi foi reloaded.', '[optchat-reload-resume] Reload nativo concluído'), []);
  assert.deepEqual(unbackedClaims('Pi ainda não recarregado; o código precisa ser recarregado; reload requested.', ''), []);
});

test('a green loaded-code probe that names the load time backs a reload claim', () => {
  const evidence = '{"Código carregado no Pi":{"down":false,"detail":"Pi carregou às 22/11 22:59; o HEAD de todos os pacotes locais é anterior"}}';
  assert.deepEqual(unbackedClaims('Reload feito, probe verde.', evidence), []);
  assert.deepEqual(unbackedClaims('Reload feito, probe verde.', '{"Código carregado no Pi":{"down":true}}'), ['reload feito']);
});

test('"revisei o diff" with no diff in any output is unbacked; a diff or a stat backs it', () => {
  assert.deepEqual(unbackedClaims('Revisei o diff e publiquei.', 'tests 34 pass'), ['diff revisado']);
  assert.deepEqual(unbackedClaims('Diff revisado: sem achados.', ''), ['diff revisado']);
  assert.deepEqual(unbackedClaims('Revisei o diff.', 'diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b'), []);
  assert.deepEqual(unbackedClaims('Revisei o diff.', ' lib/fogao.mjs | 40 ++++\n 14 files changed, 900 insertions(+)'), []);
  assert.deepEqual(unbackedClaims('Ainda não revisei o diff.', ''), []);
});

test('a cited file:line is ok when seen in tool output and flagged when unseen', () => {
  assert.deepEqual(unbackedClaims('O bug está em src/x.ts:63.', 'src/x.ts:63: const ok = true;'), []);
  assert.deepEqual(unbackedClaims('Veja `src/x.ts:63` e `test/x.test.ts:12`.', 'src/x.ts:63: return false;'), ['test/x.test.ts:12']);
  assert.deepEqual(unbackedClaims('Falha em src/x.ts:63.', ''), ['src/x.ts:63']);
  assert.deepEqual(unbackedClaims('Falha em src/x.ts:63.', 'src/y.ts:63: other\nsrc/x.ts:62: nearby'), ['src/x.ts:63']);
  assert.deepEqual(unbackedClaims('Falha em src/x.ts:63.', 'src/x.ts:630: prefix collision\nother-src/x.ts:63: path collision'), ['src/x.ts:63']);
});

test('path:line check accepts standard tool formats and ignores URLs, ports, times and versions', () => {
  assert.deepEqual(unbackedClaims('Veja ./src/x.ts:63.', 'C:\\repo\\src\\x.ts:63: const v = 1;'), []);
  assert.deepEqual(unbackedClaims('Veja src/x.ts:63:12.', 'src/x.ts(63,12): error TS2304'), []);
  assert.deepEqual(unbackedClaims('Veja src/x.ts:63.', 'src/x.ts-63- const ctx = 1;'), []);
  assert.deepEqual(unbackedClaims('Veja src/x.ts:63.', 'src/x.ts:50-70'), []);
  assert.deepEqual(unbackedClaims('Veja src/x.ts:63.', '<b t="fn" l="63" p="src/x.ts" n="check">'), []);
  assert.deepEqual(unbackedClaims('Veja src/x.ts:63.', 'diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -60,6 +60,8 @@\n+line'), []);
  assert.deepEqual(unbackedClaims('Veja src/x.ts:63.', 'diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -10,4 +10,5 @@\n+line'), ['src/x.ts:63']);
  assert.deepEqual(unbackedClaims(
    'Subiu em http://localhost:3000 e https://example.com:8443/api (127.0.0.1:49374, api.example.com:443), imagem node:22.23.4, optchat-computer-browser:1, às 12:43, README.md: 12 itens, link https://github.com/org/repo/blob/main/src/x.ts:63.',
    '',
  ), []);
});

test('assistant-only file:line mentions do not back a path:line claim', () => {
  const messages = [
    { role: 'assistant', content: [{ type: 'text', text: 'Suspeito de src/x.ts:63.' }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'src/x.ts:10: import fs from "node:fs";' }] },
  ] as unknown as AgentMessage[];
  const evidence = evidenceText(messages);
  assert.deepEqual(unbackedClaims('Confirmado em src/x.ts:10 e src/x.ts:63.', evidence), ['src/x.ts:63']);
  assert.deepEqual(unbackedClaims('Veja src/x.ts:63.', '<other l="63"> texto p="src/x.ts" </other>'), ['src/x.ts:63']);
});

test('a final reply that promises later work needs a commitment, a background job or a watch behind it (operator 25/11: no false promises)', () => {
  assert.deepEqual(unbackedPromises('PR aberto. Amanhã reviso o resto e te aviso.', ''), ['Amanhã reviso o resto e te aviso.']);
  assert.deepEqual(unbackedPromises('Vou medir a CPU depois do merge.', ''), ['Vou medir a CPU depois do merge.']);
  assert.equal(unbackedPromises("I'll check it tomorrow.", '').length, 1);
  assert.equal(unbackedPromises('Amanhã começo pelo radar.', '').length, 1);
  assert.equal(unbackedPromises('Amanhã verificarei o deploy.', '').length, 1);
  assert.deepEqual(unbackedPromises('A vovó chegou; o devoto rezou.', ''), []);
  assert.deepEqual(unbackedPromises('Vou medir a CPU depois do merge.', 'Added c_ab12cd [optchat · open] medir CPU'), []);
  assert.deepEqual(unbackedPromises('Te aviso quando o CI terminar.', '[gitwatch] now following lennix1337/x #3: you are woken when CI finishes'), []);
  assert.deepEqual(unbackedPromises('Te aviso quando terminar.', 'Background shell 5c02 started.'), []);
  assert.deepEqual(unbackedPromises('Quando ele terminar, eu reviso e te mando o print.', 'Started: a1b2 on openai-codex/gpt-6.2-sol. Reports will arrive automatically.'), []);
  assert.equal(unbackedPromises('Se cair de novo, vou investigar o teste.', '').length, 1, 'a conditional promise with nothing watching the condition is still unkept');
  assert.deepEqual(unbackedPromises('Se cair de novo, vou investigar o teste.', '[gitwatch] now following lennix1337/x #3: you are woken when CI finishes'), []);
  assert.equal(unbackedPromises('Te aviso quando o CI terminar. Amanhã reviso o Grafana.', '[gitwatch] now following lennix1337/x #3: you are woken').length, 2, 'one backing does not cover two promises');
  assert.deepEqual(unbackedPromises('Não vou mexer no Grafana.', ''), []);
  assert.deepEqual(unbackedPromises('O guard pega frases como "vou fazer depois".', ''), []);
  assert.deepEqual(unbackedPromises('Corrigi o teste e mesclei.', ''), []);
  assert.match(claimRetryText([], [], [], [], [], ['Vou medir depois.']), /promises later work[\s\S]*commitments/);
  const nowText = claimRetryText([], [], [], [], [], ['Vou medir depois.']);
  assert.match(nowText, /no deadline is for now, never a commitment/, 'operator 15/12: a request without a deadline is done now, not parked as a commitment');
  assert.match(nowText, /waits on an outside event.*or the operator asked for later/, 'outside waits and requested later work still get a commitment or background job');
});
