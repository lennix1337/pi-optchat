import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import type { AssistantMessage, ImageContent, TextContent } from '@earendil-works/pi-ai';
import { detectSupportedImageMimeTypeFromFile, resizeImage, type ExtensionAPI, type ExtensionContext, type ModelRegistry, type ToolCallEvent, type ToolCallEventResult } from '@earendil-works/pi-coding-agent';
import { resolveModel, type ModelChoice } from './compactor.ts';
import { operatorText } from './corrections.ts';
import type { Entry } from './memory.ts';
import { askText } from './one-line.ts';
import { typedWords } from './operator-words.ts';
import { appendRecent, readJsonl } from './store.ts';

/** Every look, in the profile: what was already seen (by content) and what each look cost and refused. */
export const LOOKS = 'looks.jsonl';
/** The kinds of defect he already sent back, one per line, in the profile. Jarvis adds to it; the last 20 go with each look. */
export const REJECTED = 'rejeitado.md';
const LIMIT_MS = 20_000, KEEP_MS = 90 * 86_400_000, REFUSALS = 2, MAX_BYTES = 64 * 1024 * 1024;
const MEDIA = /^\.(?:png|jpe?g|webp|gif|mp4|mov|webm|pdf)$/, VIDEO = /^\.(?:gif|mp4|mov|webm)$/;
const PUBLISHED = /Deployment complete!|Take a peek over at/;

type Look = { at: number; types: string[]; ms: number; looked?: string[]; refused?: string; insisted?: true; error?: string };
type Run = (command: string, args: string[], signal: AbortSignal) => Promise<Buffer>;
export interface LookOwner { dir: string; said(): string[]; choice: ModelChoice; used(message: AssistantMessage): void }

const SYSTEM = `You look at files seconds before they go to the person who ordered them, who opens them on a phone. You did not make them. Judge only the files, by what you can see and what the measured facts say; the message going with them only tells what they should be, never judge it.
A video arrives as a sheet of frames one second apart (more in a video over 40 s), left to right, top to bottom: a scene whose frames repeat the same picture in the same pose is a still image, not video. Black tiles at the end are padding. You cannot hear it: the measured fact about its sound is right. A sheet, or a picture marked as reduced, is smaller than what he sees: never report small print unreadable only here.
Would he send them back at first glance? If not, answer only: OK
If yes, answer up to 3 lines, most serious first: "- <file>: <what is wrong and where>. <fix>"
He sends back: something that is not what he asked for or that <already_rejected> lists; text or pictures cut, covered, blurred or unreadable; speech cut at the end; empty areas; a count that does not match the message; something visibly broken.
He does not send back, so never report: a flaw that lasts under a second, people or objects that change between scenes, wording, taste, ideas for improvement, how the capture was framed, or anything you are not sure of. When in doubt, OK.`;

const exec: Run = (command, args, signal) => new Promise((resolve, reject) =>
  execFile(command, args, { encoding: 'buffer', maxBuffer: MAX_BYTES, signal, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout)));

/** What the end of a sound says (s16le, mono, 8 kHz): cut speech is still near its average level 0.2 s before the end. */
export function soundFact(pcm: Buffer): string {
  const level = (from: number, to: number) => { let sum = 0; for (let i = from; i < to; i++) sum += pcm.readInt16LE(i * 2) ** 2; return Math.sqrt(sum / (to - from)); };
  const samples = pcm.length >> 1, average = samples < 3200 ? 0 : level(0, samples);
  if (average < 10) return 'sem som';
  return level(samples - 3200, samples - 1600) > average * 10 ** (-8 / 20) ? 'o som ainda está alto 0,2 s antes do fim: se for fala, saiu cortada' : 'o som acaba com pausa, sem corte';
}

/** Pages and pictures of a PDF counted from its bytes; packed objects are opened, masks are not pictures. */
export function pdfFact(bytes: Buffer): string {
  const raw = bytes.toString('latin1'), parts = [raw];
  for (let at = raw.indexOf('/ObjStm'); at >= 0; at = raw.indexOf('/ObjStm', at + 1)) {
    const start = raw.indexOf('stream', at) + 6, from = start + (raw[start] === '\r' ? 2 : 1);
    try { parts.push(inflateSync(bytes.subarray(from, raw.indexOf('endstream', from))).toString('latin1')); } catch { continue; }
  }
  const pages = parts.reduce((sum, part) => sum + (part.match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? 0), 0);
  const masks = new Set(Array.from(raw.matchAll(/\/S?Mask\s+(\d+)\s+\d+\s+R/g), match => match[1]));
  const widths = Array.from(raw.matchAll(/(\d+)\s+\d+\s+obj\s*(<<(?:(?!endobj)[^]){0,2000}?)\bstream\b/g))
    .filter(([, id, head]) => /\/Subtype\s*\/Image(?![A-Za-z])/.test(head) && !masks.has(id)).map(([, , head]) => Number(/\/Width\s+(\d+)\b(?!\s+\d+\s+R)/.exec(head)?.[1] ?? Infinity));
  const small = widths.filter(width => width < 700);
  return `PDF${pages ? ` de ${pages} página${pages > 1 ? 's' : ''}` : ''} (sem captura); ${widths.length || 'nenhuma'} image${widths.length > 1 ? 'ns' : 'm'}`
    + (small.length ? `, ${small.length} delas com menos de 700 px de largura (a menor com ${Math.min(...small)}), borradas se ocuparem a largura da página` : '');
}

/** His own last messages, oldest first, without notices, other agents' words or what he hid. */
export function lastWords(root: readonly Entry[], hidden: (i: number) => boolean, count = 3): string[] {
  const said: string[] = [];
  for (let i = root.length - 1; i >= 0 && said.length < count; i--) {
    const words = root[i]?.kind === 'user' && !root[i].origin && !hidden(i) ? typedWords(root[i].text) : undefined;
    if (words) said.unshift(words);
  }
  return said;
}

const inputOf = (event: { input?: object }) => (event.input ?? {}) as { files?: unknown; text?: unknown };
/** The files of a `slack_send` that he will see rather than read. */
const mediaOf = (event: { toolName: string; input?: object }): string[] => {
  const files = event.toolName === 'slack_send' ? inputOf(event).files : undefined;
  return Array.isArray(files) ? files.filter((file): file is string => typeof file === 'string' && MEDIA.test(extname(file).toLowerCase())) : [];
};
const picture = (data: string, mimeType: string): ImageContent => ({ type: 'image', data, mimeType });

/** What can be seen and measured of one file; undefined when neither can. */
async function measure(path: string, bytes: Buffer, run: Run, signal: AbortSignal): Promise<{ fact: string; image?: ImageContent } | undefined> {
  const type = extname(path).toLowerCase();
  if (type === '.pdf') return { fact: pdfFact(bytes) };
  if (!VIDEO.test(type)) {
    const mime = await detectSupportedImageMimeTypeFromFile(path), kept = mime && await resizeImage(bytes, mime);
    return kept ? { fact: `imagem ${kept.originalWidth}x${kept.originalHeight}${kept.wasResized ? `, reduzida aqui para ${kept.width}x${kept.height}` : ''}`, image: picture(kept.data, kept.mimeType) } : undefined;
  }
  const probe = JSON.parse(String(await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', path], signal))) as { streams: { codec_type?: string; width?: number; height?: number }[]; format?: { duration?: string } };
  const size = probe.streams.find(stream => stream.width), seconds = Number(probe.format?.duration) || 0;
  // external: skipping B-frames, which no other frame needs, cuts the time of a sheet about in half.
  const ffmpeg = (before: string[], ...args: string[]) => run('ffmpeg', ['-nostdin', '-v', 'error', ...before, '-i', path, ...args, '-'], signal);
  const [sheet, sound] = await Promise.all([
    ffmpeg(['-skip_frame', 'bidir'], '-an', '-vf', `fps=${Math.min(1, 40 / (seconds || 1)).toFixed(4)},scale=180:-2,tile=8x5,format=yuvj420p`, '-frames:v', '1', '-q:v', '4', '-f', 'mjpeg'),
    probe.streams.some(stream => stream.codec_type === 'audio') ? ffmpeg([], '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le').then(soundFact) : 'sem som',
  ]);
  return { fact: `vídeo ${size?.width}x${size?.height}, ${Math.round(seconds)} s; ${sound}`, image: picture(sheet.toString('base64'), 'image/jpeg') };
}

/** One call over all the new files of a send; the defects he would send back, none for OK. */
async function look(files: { path: string; bytes: Buffer }[], text: string, owner: LookOwner, registry: ModelRegistry, run: Run, signal: AbortSignal): Promise<string[]> {
  const seen = (await Promise.all(files.map(async file => ({ name: basename(file.path), ...await measure(file.path, file.bytes, run, signal) })))).filter(file => file.fact);
  if (!seen.length) throw new Error('nothing to look at');
  let rejected = '';
  try { rejected = readFileSync(join(owner.dir, REJECTED), 'utf8').split('\n').filter(line => line.trim() && !line.startsWith('#')).slice(-20).join('\n'); } catch { rejected = ''; }
  const content: (TextContent | ImageContent)[] = [...seen.flatMap(({ name, image }) => image ? [{ type: 'text' as const, text: `${name}:` }, image] : []), { type: 'text', text: [
    `<his_last_messages>\n${owner.said().join('\n').slice(-800)}\n</his_last_messages>`, `<message_going_with_the_files>\n${text.slice(0, 1500)}\n</message_going_with_the_files>`,
    `<measured>\n${seen.map(({ name, fact }) => `${name}: ${fact}`).join('\n')}\n</measured>`, ...(rejected ? [`<already_rejected>\n${rejected}\n</already_rejected>`] : [])].join('\n') }];
  const reply = (await askText(registry, owner.choice, { systemPrompt: SYSTEM, content, maxTokens: 2000, what: 'look', cacheRetention: 'none' }, owner.used, signal)).text;
  const defects = reply.split('\n').filter(line => /^[-•*]\s*\S/.test(line)).slice(0, 3);
  if (!defects.length && !/^OK\b/i.test(reply)) throw new Error(`no clear answer: ${reply.slice(0, 80) || '(empty)'}`);
  return defects;
}

/**
 * Nothing he will open leaves unseen: the pictures, videos and PDFs of a `slack_send` get one look by the compactor's model, with
 * measured facts and what he already rejected. A defect refuses the send once per content and twice per run at most; anything
 * that goes wrong with the look lets it go. A page put on air asks for its prints, which then pass by the same look.
 */
export function registerLook(pi: Pick<ExtensionAPI, 'on'>, owner: () => LookOwner | undefined, { run = exec, limitMs = LIMIT_MS }: { run?: Run; limitMs?: number } = {}) {
  let refusals = 0, asked = false, delivered = false, answered = false;
  pi.on('agent_start', () => { refusals = 0; asked = false; });
  pi.on('agent_settled', () => { answered = false; });
  const check = async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
    const own = owner(), paths = mediaOf(event);
    if (!own || !paths.length || refusals >= REFUSALS || !resolveModel(ctx.modelRegistry, own.choice)?.model.input.includes('image')) return;
    const started = Date.now(), types = paths.map(path => extname(path).toLowerCase());
    const note = (entry: Partial<Look>) => appendRecent<Look>(join(own.dir, LOOKS), { at: started, types, ms: Date.now() - started, ...entry }, 512 * 1024, KEEP_MS);
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(limitMs), ...ctx.signal ? [ctx.signal] : []]);
      const files = await Promise.all(paths.map(async path => { const bytes = await readFile(path); return { path, bytes, sha: createHash('sha256').update(bytes).digest('hex').slice(0, 16) }; }));
      const past = readJsonl<Look>(join(own.dir, LOOKS), entry => Array.isArray(entry.looked)), known = new Set(past.flatMap(entry => entry.looked!));
      const fresh = files.filter(file => !known.has(file.sha));
      if (!fresh.length) {
        if (past.some(entry => entry.refused && entry.looked!.every(sha => files.some(file => file.sha === sha)))) note({ insisted: true });
        return;
      }
      signal.throwIfAborted();
      const defects = await Promise.race([look(fresh, String(inputOf(event).text ?? ''), own, ctx.modelRegistry, run, signal),
        new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
      note({ looked: fresh.map(file => file.sha), ...(defects.length ? { refused: defects[0].slice(0, 200) } : {}) });
      if (!defects.length) return;
      refusals++;
      return { block: true, reason: `Não enviado: olhei o arquivo como ele vai ver e achei:\n${defects.join('\n')}\nConserte e mande de novo. Se está certo assim, repita a mesma chamada: ela passa.` };
    } catch (error) {
      note({ error: (error instanceof Error ? error.message : String(error)).slice(0, 200) });
    }
  };
  // external: Pi blocks a tool whose tool_call handler throws.
  pi.on('tool_call', (event, ctx) => check(event, ctx).catch(error => { console.error('OptChat could not look at the files; the send goes on:', error); }));
  pi.on('input', event => { if (delivered && operatorText(event.text, event.source)) { delivered = false; answered = true; } });
  pi.on('tool_result', event => {
    const own = owner();
    if (!own || event.isError) return;
    const published = (event.toolName === 'bash' || event.toolName === 'codemode') && event.content.some(part => part.type === 'text' && PUBLISHED.test(part.text));
    if (published || mediaOf(event).length) delivered = true;
    if (event.parentToolCallId) return;
    const lines: string[] = [];
    if (answered) lines.push(`[OptChat look] Se ele rejeitou o que você acabou de entregar, acrescente em ${join(own.dir, REJECTED)} uma linha com o tipo de defeito, sem o caso.`);
    if (published && !asked) lines.push('[OptChat look] Página no ar. Se a mudança aparece na tela, abra a 390 px até o fim do caminho (pagamento incluso) e mande em `files` um print por tela: passam pelo olhar antes de chegar nele.');
    answered = false; asked ||= published;
    return lines.length ? { content: [...event.content, { type: 'text' as const, text: `\n${lines.join('\n')}` }] } : undefined;
  });
}
