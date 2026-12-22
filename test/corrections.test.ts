import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CORRECTION_NOTICE, CORRECTIONS, frictionOf, frictionWeek, isCorrection, operatorText, recordFriction, registerCorrections } from '../src/corrections.ts';
import { hookedPi, plainToolResult, withTempDir } from './support.ts';

const DAY = 86_400_000;

test('correction cues match the operator chasing a mistake, not an ordinary request', () => {
  for (const t of ['já falei pra não pushar', 'Não era isso que eu pedi', 'você errou o caminho', 'tá errado esse horário', 'eu disse pra usar UTC-3',
    'para de reiniciar o serviço', 'não faz isso de novo', 'mergeou sem eu pedir', 'that\'s wrong', 'I told you not to', 'stop restarting it'])
    assert.ok(isCorrection(t), t);
  for (const t of ['faz o merge do 39', 'pode mergear', 'para deploy amanhã', 'o erro está no build', 'novo PR para o placar', 'e aí?', 'status?', 'separa de verdade os slots'])
    assert.ok(!isCorrection(t), t);
});

test('colloquial reprimands (deveria ter, era pra, pq parou) match; questions and plain requests do not', () => {
  for (const t of ['vc deveria ter continuado', 'isso n deveria ficar pendente', 'era pra fazer tudo no PR 126 mesmo', 'era pra todos os meus estarem ligados',
    'pq parou?', 'pq vc n fez nada', 'ficou green e vc n fez nada', 'se terminou pq tu ficou parado ai agora?', 'quem pediu pra rodar isso agora?',
    'eu não pedi isso', 'nao mandei vc fazer isso', 'nao quero desculpas', 'cara pq ta pedindo approve pra grep? ta de sacanagem ne'])
    assert.ok(isCorrection(t), t);
  for (const t of ['689 e 638 estao abertas ainda pq?', 'tinha que sumir dps de um tempo', 'pode fazer essas 4 melhorias, ta tudo aprovado', 'o PR deveria passar amanhã no CI',
    'faz o item 5 e investiga o pq do 6', 'pq o card do plane ficou assim?'])
    assert.ok(!isCorrection(t), t);
});

test('only the operator\'s own words count: TUI input and [Slack] messages, not wakes or reports', () => {
  assert.deepEqual(operatorText('já falei', 'interactive'), { text: 'já falei', origin: 'tui' });
  assert.deepEqual(operatorText('[Slack #dentai] não era isso', 'extension'), { text: 'não era isso', origin: 'slack' });
  assert.equal(operatorText('[gitwatch] já falei', 'extension'), undefined);
  assert.equal(operatorText('[Slackbot] não era isso', 'extension'), undefined);
  assert.deepEqual(operatorText('[Slack] pode mergear\n\nEm resposta à thread que começa com "já falei"', 'extension'), { text: 'pode mergear', origin: 'slack' }, 'the quoted thread is not his words');
});

test('friction has a cause: he chases, repeats himself or corrects; an order, an approval and a request to be told are none', () => {
  const cases = {
    cobrou: ['e aí?', 'terminou?', 'o deploy?', 'e o relatório da loja?', 'feito?', 'como estão os testes', 'a troca do banner da página de teste já foi finalizada?', 'mano cadê o link que você ia mandar'],
    repetiu: ['já falei pra usar o outro', 'eu tinha te pedido o azul', 'quebrou de novo o menu'],
    corrigiu: ['ainda tá errado', 'era pra ser azul', 'pq vc n testou antes', 'n foi enviado nada', 'o app travou', 'só isso', 'que merda de layout'],
    nada: ['pode mergear', 'faz o deploy', 'quando terminar me avisa', 'sim', 'coloca o botão azul no topo', 'quero um relatório das vendas de ontem'],
  };
  for (const [cause, texts] of Object.entries(cases)) for (const t of texts) assert.equal(frictionOf(t) ?? 'nada', cause, t);
});

test('friction is logged by cause without its text, and only a correction reminds the run, once, on its next tool result', () => withTempDir('corrections-', dir => {
  const { pi, fire } = hookedPi();
  let now = 1_000;
  registerCorrections(pi, () => ({ dir }), () => now);
  const result = () => plainToolResult(fire);

  fire('input', { text: 'faz o merge do 39', source: 'interactive' });
  assert.equal(result(), undefined, 'an ordinary request adds nothing');
  fire('input', { text: '[gitwatch] stop doing that', source: 'extension' });
  assert.equal(result(), undefined, 'a wake is not the operator');
  fire('input', { text: '[Slack] pode seguir\n\nEm resposta à thread que começa com "já falei"', source: 'extension' });
  assert.equal(result(), undefined, 'a quoted thread is not a correction');
  assert.deepEqual(frictionWeek(dir, 0), { cobrou: 0, corrigiu: 0, repetiu: 0 });

  fire('input', { text: '[Slack] já falei que o segredo 123 não vai pro log', source: 'extension' });
  assert.equal(result()?.content.at(-1)?.text, `\n${CORRECTION_NOTICE}`);
  assert.equal(result(), undefined, 'one reminder per correction');
  assert.ok(!readFileSync(join(dir, CORRECTIONS), 'utf8').includes('segredo'), 'the text is never stored');

  now = 2_000;
  fire('input', { text: '[Slack] terminou?', source: 'extension' });
  assert.equal(result(), undefined, 'a chase is counted, not turned into a rule');
  fire('input', { text: 'não era isso', source: 'interactive' });
  assert.deepEqual(frictionWeek(dir, 0), { cobrou: 1, corrigiu: 0, repetiu: 1, recordingSince: 1_000 }, 'the terminal is left out: the total it is compared with is of Slack messages');
  assert.deepEqual(frictionWeek(dir, 1_500), { cobrou: 1, corrigiu: 0, repetiu: 0, recordingSince: 1_000 });
}));

test('nothing ever logged is unmeasured; a quiet week after a record is a measured zero', () => withTempDir('corrections-', dir => {
  const none = { cobrou: 0, corrigiu: 0, repetiu: 0 };
  writeFileSync(join(dir, CORRECTIONS), `${JSON.stringify({ at: 1, origin: 'slack' })}\n`);
  assert.deepEqual(frictionWeek(dir, 0), none, 'the old rows have no cause: they counted corrections only');
  recordFriction(dir, 'slack', 'corrigiu', DAY);
  assert.deepEqual(frictionWeek(dir, 10 * DAY), { ...none, recordingSince: DAY });
}));

test('a correction belongs to the profile open when it arrived: none before it opens, none after it closes', () => withTempDir('corrections-', dir => {
  const { pi, fire } = hookedPi();
  let open = false;
  registerCorrections(pi, () => open ? { dir } : undefined);
  const result = () => plainToolResult(fire);
  fire('input', { text: 'já falei', source: 'interactive' });
  open = true;
  assert.equal(result(), undefined, 'said before the profile opened');
  assert.equal(frictionWeek(dir, 0).recordingSince, undefined);
  fire('input', { text: 'já falei', source: 'interactive' });
  open = false;
  assert.equal(result(), undefined, 'the profile closed before the reminder');
  open = true;
  assert.equal(result(), undefined, 'a closed profile dropped the pending reminder');
}));

test('correction notice reminds the agent to run npm run replay before shipping guard or rule changes', () => {
  assert.match(CORRECTION_NOTICE, /npm run replay/);
});
