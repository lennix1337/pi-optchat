import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachmentGuard, promisesAttachment } from '../src/attachment-guard.ts';

const slack = (text: string, files?: string[]) => ({ name: 'slack_send', arguments: files ? { text, files } : { text } });

test('a Slack post that presents images with no files is refused once; the identical retry passes', () => {
  const guard = attachmentGuard();
  const call = slack('**Comparativo pronto com a `teste9.jpg`.** Ordem: original, antes e depois.');
  assert.match(guard.check(call) ?? '', /^Não enviado:.*files/);
  assert.equal(guard.check(call), undefined);
});

test('the same post with files, or text that only mentions an image, passes', () => {
  assert.equal(promisesAttachment(slack('Seguem as imagens do comparativo.', ['/tmp/a.jpg'])), false);
  assert.equal(promisesAttachment(slack('O comparativo com `teste9.jpg` ainda está bloqueado.')), false);
  assert.equal(promisesAttachment(slack('A PR segue aberta.')), false);
  assert.equal(promisesAttachment({ name: 'bash', arguments: { text: 'em anexo' } }), false);
});

test('attachment wording in Portuguese and English is caught', () => {
  for (const text of ['Seguem as imagens.', 'Print em anexo.', 'Anexei o PDF.', 'Screenshot attached.', 'Fotos abaixo.'])
    assert.equal(promisesAttachment(slack(text)), true, text);
});
