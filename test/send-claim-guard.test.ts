import { test } from 'node:test';
import assert from 'node:assert/strict';
import { questionHold } from '../src/claim-check.ts';
import { sendClaimGuard } from '../src/send-claim-guard.ts';

const toolResult = (text: string) => ({ type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text }], timestamp: 0 } });

test('a DM claiming a deploy is live with no output showing it is refused once, then the same text goes', () => {
  const guard = sendClaimGuard();
  const branch = () => [toolResult('web rollout FAILED; ROLLED_BACK')] as never;
  const text = 'Deploy da landing no ar desde 16:07.';
  const refusal = guard.check('slack_send', { text }, branch) ?? '';
  assert.match(refusal, /^Não enviado: .*"no ar".*Faça agora a checagem/);
  assert.doesNotMatch(refusal, /ou escreva "não verificado"/);
  assert.equal(guard.check('slack_send', { text }, branch), undefined);
});

test('a claim the session output shows, a hedged one, and other tools pass', () => {
  const guard = sendClaimGuard();
  const branch = () => [toolResult('PR #11 MERGED bab615c5'), toolResult('HTTP/2 200')] as never;
  assert.equal(guard.check('slack_send', { text: 'PR #11 mesclado (bab615c5) e o site no ar.' }, branch), undefined);
  assert.equal(guard.check('whatsapp_send', { text: 'Ainda não está no ar.' }, () => [] as never), undefined);
  assert.equal(guard.check('bash', { command: 'echo no ar' }, () => [] as never), undefined);
});

test('a merge the output never showed is refused on WhatsApp too', () => {
  assert.match(sendClaimGuard().check('whatsapp_send', { text: 'O #23 foi mesclado.' }, () => [] as never) ?? '', /"#23 mesclado"/);
});

test('a DM asking for free work is refused once in the run, and never again with the same words', () => {
  const questions = questionHold(), guard = sendClaimGuard(questions), branch = () => [] as never;
  const text = 'A tela nova passou nos testes. Abro o PR da tela nova?';
  const refusal = guard.check('slack_send', { text, choices: ['Sim', 'Não'] }, branch) ?? '';
  assert.match(refusal, /^Não enviado: .*"Abro o PR da tela nova\?".*Faça agora e conte o que fez.*deploy em produção.*preço.*anúncio.*o que ele pediu para ver ou esperar antes.*Repetir o mesmo texto envia/);
  assert.equal(guard.check('slack_send', { text }, branch), undefined);
  assert.equal(guard.check('slack_send', { text: 'Posso abrir o PR da tela nova?' }, branch), undefined, 'other words, same run');
  assert.deepEqual(questions.fresh(text), [], 'the final answer of the run is not held for it either');
  questions.runEnded();
  assert.equal(guard.check('slack_send', { text }, branch), undefined, 'same words, later run');
});

test('a DM with no question, one about what is his, and WhatsApp are not held for asking', () => {
  const guard = sendClaimGuard(), branch = () => [] as never;
  for (const text of ['A tela nova passou nos testes.', 'Ligo as 4 campanhas?', 'Faço o deploy da #30?']) assert.equal(guard.check('slack_send', { text }, branch), undefined, text);
  assert.equal(guard.check('whatsapp_send', { text: 'Abro o PR da tela nova?' }, branch), undefined);
});

test('a DM with an unbacked claim and a free question gets both reasons in one refusal', () => {
  const guard = sendClaimGuard(), branch = () => [] as never, text = 'O site está no ar. Abro o PR da tela nova?';
  assert.match(guard.check('slack_send', { text }, branch) ?? '', /"no ar"[\s\S]*"Abro o PR da tela nova\?"/);
  assert.equal(guard.check('slack_send', { text }, branch), undefined);
});
