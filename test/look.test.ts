import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { lastWords, LOOKS, pdfFact, registerLook, REJECTED, soundFact } from '../src/look.ts';
import { hookedPi, withTempDir } from './support.ts';

const RATE = 8000;
const tone = (seconds: number, level = 8000) => { const pcm = Buffer.alloc(Math.round(seconds * RATE) * 2); for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(level * Math.sin(i / 3)), i * 2); return pcm; };

test('sound still loud 0.2 s before the end is a fact; a pause at the end is not', () => {
  assert.match(soundFact(Buffer.concat([tone(3), tone(0.2, 0)])), /^o som ainda está alto 0,2 s antes do fim/);
  assert.equal(soundFact(Buffer.concat([tone(3), tone(0.5, 0)])), 'o som acaba com pausa, sem corte');
  assert.equal(soundFact(tone(2, 0)), 'sem som');
  assert.equal(soundFact(Buffer.alloc(0)), 'sem som');
});

const image = (id: number, width: number, extra = '') => `${id} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${width} ${extra}/Length 3 >>\nstream\nabc\nendstream\nendobj\n`;
const PDF = Buffer.concat([
  Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /Pages /Count 3 >>\nendobj\n2 0 obj\n<< /Type /Page /Parent 1 0 R >>\nendobj\n3 0 obj\n<</Type/Page/Parent 1 0 R>>\nendobj\n${image(4, 512, '/SMask 7 0 R ')}${image(5, 512)}${image(6, 1024)}${image(7, 300)}`),
  Buffer.from('8 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode >>\nstream\r\n'), deflateSync(Buffer.from('9 0 << /Type /Page /Parent 1 0 R >>')), Buffer.from('\nendstream\nendobj\n'),
]);

test('a PDF is counted from its bytes: pages (also packed ones), pictures without their masks, and the small ones', () => {
  assert.equal(pdfFact(PDF), 'PDF de 3 páginas (sem captura); 3 imagens, 2 delas com menos de 700 px de largura (a menor com 512), borradas se ocuparem a largura da página');
  assert.equal(pdfFact(Buffer.from('2 0 obj\n<< /Type /Page >>\nendobj\n')), 'PDF de 1 página (sem captura); nenhuma imagem');
});

test('his last words skip notices, what other agents wrote and hidden messages', () => {
  const said = (text: string, extra = {}) => ({ kind: 'user', text, ...extra }) as never;
  const root = [said('faz um banner'), said('[Slack] quero azul'), said('[gitwatch] CI verde'), said('do agente', { origin: 'agent' }), said('segredo'), said('[Slack #loja] agora o vídeo')];
  assert.deepEqual(lastWords(root, i => i === 4), ['faz um banner', 'quero azul', 'agora o vídeo']);
  assert.deepEqual(lastWords(root, () => false, 2), ['segredo', 'agora o vídeo']);
});

type Options = { answer?: string | (() => Promise<string>); run?: (command: string, args: string[]) => Promise<Buffer>; input?: string[]; found?: boolean; limitMs?: number };
/** `registerLook` on a fake model that answers `answer`, and an ffmpeg that sees a 12 s vertical video with no cut speech. */
function looker(dir: string, options: Options = {}) {
  const calls: { systemPrompt: string; content: { type: string; text?: string; mimeType?: string }[] }[] = [], answer = options.answer ?? 'OK';
  const { pi, fire } = hookedPi();
  const model = { provider: 'p', id: 'm', api: 'anthropic-messages', input: options.input ?? ['text', 'image'] };
  const modelRegistry = { find: () => options.found === false ? undefined : model, streamSimple: (_model: unknown, context: any) => {
    calls.push({ systemPrompt: context.systemPrompt, content: context.messages[0].content });
    return { result: async () => ({ role: 'assistant', content: [{ type: 'text', text: typeof answer === 'string' ? answer : await answer() }], stopReason: 'stop', usage: {}, timestamp: 0 }) };
  } };
  registerLook(pi, () => ({ dir, said: () => ['faz um vídeo da caneca'], choice: { provider: 'p', model: 'm', thinking: 'off' }, used: () => {} }), {
    run: options.run ?? (async (command, args) => command === 'ffprobe' ? Buffer.from(JSON.stringify({ streams: [{ codec_type: 'video', width: 1080, height: 1920 }, { codec_type: 'audio' }], format: { duration: '12.0' } }))
      : args.includes('s16le') ? Buffer.concat([tone(3), tone(0.5, 0)]) : Buffer.from('jpeg')), limitMs: options.limitMs });
  const file = (name: string, bytes: string | Buffer = name) => { const path = join(dir, name); writeFileSync(path, bytes); return path; };
  const send = (files?: string[], text = 'Vídeo pronto') => fire('tool_call', { type: 'tool_call', toolCallId: 's', toolName: 'slack_send', input: { text, ...(files ? { files } : {}) } }, { modelRegistry }) as Promise<{ block?: boolean; reason?: string } | undefined>;
  const result = (toolName: string, text: string, extra = {}) =>
    (fire('tool_result', { toolName, toolCallId: 'r', input: {}, isError: false, content: [{ type: 'text', text }], ...extra }) as { content: { text: string }[] } | undefined)?.content.at(-1)?.text;
  const looks = () => { try { return readFileSync(join(dir, LOOKS), 'utf8').trim().split('\n').map(line => JSON.parse(line)); } catch { return []; } };
  return { calls, fire, file, send, result, looks };
}

test('a defect refuses the send with what was seen; the same call then passes without another look', () => withTempDir('look-', async dir => {
  const h = looker(dir, { answer: '- caneca.mp4: vídeo feito de imagens paradas. Gere cenas com movimento.' });
  const path = h.file('caneca.mp4');
  const refused = await h.send([path]);
  assert.equal(refused?.block, true);
  assert.match(refused!.reason!, /^Não enviado: .*\n- caneca\.mp4: vídeo feito de imagens paradas\. Gere cenas com movimento\.\n.*repita a mesma chamada/s);
  assert.equal(await h.send([path]), undefined);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.looks().map(l => [l.types, l.looked?.length, l.refused, l.insisted]), [
    [['.mp4'], 1, '- caneca.mp4: vídeo feito de imagens paradas. Gere cenas com movimento.', undefined], [['.mp4'], undefined, undefined, true]]);
}));

test('a fixed file gets its own look, and a run is never refused a third time', () => withTempDir('look-', async dir => {
  const h = looker(dir, { answer: '- texto cortado na borda. Diminua o texto.' });
  h.fire('agent_start');
  assert.equal((await h.send([h.file('a.mp4', 'v1')]))?.block, true);
  assert.equal((await h.send([h.file('a.mp4', 'v2')]))?.block, true);
  assert.equal(await h.send([h.file('a.mp4', 'v3')]), undefined);
  h.fire('agent_start');
  assert.equal((await h.send([h.file('a.mp4', 'v4')]))?.block, true, 'the next run looks again');
}));

test('OK lets the send go and is remembered across restarts', () => withTempDir('look-', async dir => {
  const first = looker(dir), path = first.file('a.mp4');
  assert.equal(await first.send([path]), undefined);
  assert.equal(first.looks().length, 1);
  assert.equal(first.looks()[0].refused, undefined);
  const again = looker(dir, { answer: '- nunca devia olhar' });
  assert.equal(await again.send([path]), undefined);
  assert.equal(again.calls.length, 0);
  assert.equal(again.looks().length, 1);
}));

test('one look covers all the files of a send, with his words, the message, the facts and the end of the rejected list', () => withTempDir('look-', async dir => {
  writeFileSync(join(dir, REJECTED), `# Rejeitado\n\n${Array.from({ length: 25 }, (_, i) => `- defeito ${i + 1};`).join('\n')}\n`);
  const h = looker(dir);
  await h.send([h.file('a.mp4'), h.file('b.gif'), h.file('guia.pdf', PDF), h.file('notas.md')], 'Três peças da caneca');
  assert.equal(h.calls.length, 1);
  const { content } = h.calls[0], text = content.map(block => block.text ?? '').join('\n');
  assert.equal(content.filter(block => block.type === 'image').length, 2);
  for (const part of ['faz um vídeo da caneca', 'Três peças da caneca', 'a.mp4: vídeo 1080x1920, 12 s; o som acaba com pausa', 'b.gif: vídeo', 'guia.pdf: PDF de 3 páginas', '- defeito 6;', '- defeito 25;']) assert.ok(text.includes(part), part);
  assert.ok(!text.includes('defeito 5;') && !text.includes('notas.md') && !text.includes('# Rejeitado'));
}));

test('a picture goes at its measured size, whatever its extension says', () => withTempDir('look-', async dir => {
  const h = looker(dir), png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await h.send([h.file('capa.jpg', png)]);
  assert.match(h.calls[0].content.map(block => block.text ?? '').join('\n'), /capa\.jpg: imagem 1x1/);
  assert.equal(h.calls[0].content.find(block => block.type === 'image')?.mimeType, 'image/png');
}));

test('nothing that goes wrong with the look stops a send', () => withTempDir('look-', async dir => {
  const alive = setInterval(() => {}, 1000);
  try {
    const missing = async () => { throw Object.assign(new Error('spawn ffprobe ENOENT'), { code: 'ENOENT' }); };
    const cases: [string, Options, string?][] = [
      ['no ffmpeg', { run: missing }], ['no file', {}, 'sumiu.mp4'], ['no model', { found: false }], ['a model that reads no pictures', { input: ['text'] }],
      ['a failed call', { answer: async () => { throw new Error('529'); } }], ['an empty answer', { answer: '' }], ['an answer that says neither', { answer: 'Parece bom.' }],
      ['a look that takes too long', { answer: () => new Promise(() => {}), limitMs: 30 }]];
    const errors: string[] = [];
    for (const [name, options, path] of cases) {
      const h = looker(dir, options);
      assert.equal(await h.send([path ? join(dir, path) : h.file(`${name}.mp4`)]), undefined, name);
      errors.push(h.looks().at(-1)?.error);
    }
    for (const [i, why] of [[0, /ENOENT/], [1, /ENOENT/], [4, /529/], [5, /\(empty\)/], [6, /Parece bom/], [7, /timeout/i]] as const) assert.match(errors[i] ?? '', why, cases[i][0]);
  } finally { clearInterval(alive); }
}));

test('a look that cannot be recorded does not refuse, or it would refuse the same file again', () => withTempDir('look-', async dir => {
  const h = looker(dir, { answer: '- texto cortado.' }), path = h.file('a.mp4');
  mkdirSync(join(dir, LOOKS));
  assert.equal(await h.send([path]), undefined);
}));

test('a send without pictures, video or PDF costs no call', () => withTempDir('look-', async dir => {
  const h = looker(dir, { answer: '- não devia olhar' });
  assert.equal(await h.send(), undefined);
  assert.equal(await h.send([h.file('a.md'), h.file('b.csv')]), undefined);
  assert.equal(h.calls.length, 0);
}));

const DEPLOYED = 'Uploading...\n✨ Deployment complete! Take a peek over at https://exemplo.example.dev';

test('a page put on air asks once per run for prints of what he will see', () => withTempDir('look-', dir => {
  const h = looker(dir);
  h.fire('agent_start');
  assert.equal(h.result('codemode', DEPLOYED, { isError: true }), undefined);
  assert.equal(h.result('bash', DEPLOYED, { parentToolCallId: 'r' }), undefined);
  assert.equal(h.result('zoom', DEPLOYED), undefined, 'an old publish read from memory');
  assert.match(h.result('codemode', DEPLOYED) ?? '', /390 px/);
  assert.equal(h.result('bash', DEPLOYED), undefined);
}));

test('his first words after a delivery ask once for the kind of defect, if he rejected it', () => withTempDir('look-', dir => {
  const h = looker(dir), say = (text: string, source = 'extension') => h.fire('input', { text, source }), plain = () => h.result('read', 'x');
  say('[Slack] faz um vídeo'); assert.equal(plain(), undefined, 'nothing was delivered yet');
  h.result('slack_send', 'enviado', { input: { text: 'pronto', files: ['/tmp/a.mp4'] }, parentToolCallId: 'r' });
  say('[gitwatch] CI verde'); assert.equal(plain(), undefined);
  say('[Slack] cortou no final'); assert.ok(plain()?.includes(join(dir, REJECTED)));
  assert.equal(plain(), undefined);
  say('[Slack] e muda a cor'); assert.equal(plain(), undefined);
  h.result('codemode', DEPLOYED);
  say('boa', 'interactive'); h.fire('agent_settled');
  assert.equal(plain(), undefined, 'a reply that needed no tool leaves nothing for a later run');
}));
