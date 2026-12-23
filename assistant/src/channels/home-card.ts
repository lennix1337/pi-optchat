import { spawn } from 'node:child_process';
import { boundedText, object, oneOf, optionalFields } from '../contracts/validation.ts';

export type CardTone = 'good' | 'warn' | 'bad';
/**
 * The day in big numbers, drawn as one picture: Block Kit has no large text. The words, the numbers and what a colour
 * means come from the command the profile names; this file only checks and draws them.
 */
export type HomeCard = {
  title: string;
  figures: { value: string; label: string; tone?: CardTone }[];
  rows: { name: string; detail: string; value: string; note: string; tone?: CardTone }[];
  foot?: string;
};

const WORDS = boundedText(80), TONE = oneOf('good', 'warn', 'bad');
const listOf = (value: unknown, min: number, max: number, fields: string[]) => {
  if (!Array.isArray(value) || value.length < min || value.length > max) return false;
  for (const item of value) object(item, { ...Object.fromEntries(fields.map(field => [field, WORDS])), ...optionalFields(item, { tone: TONE }) });
  return true;
};
export function validHomeCard(value: unknown): value is HomeCard {
  try {
    object(value, { title: WORDS, figures: v => listOf(v, 1, 3, ['value', 'label']), rows: v => listOf(v, 0, 6, ['name', 'detail', 'value', 'note']), ...optionalFields(value, { foot: WORDS }) });
    return true;
  } catch { return false; }
}

/** The same facts in words: what a screen reader says, and what stands in for a picture that could not be drawn. */
export function cardText({ title, figures, rows, foot }: HomeCard): string {
  return [`${title}: ${figures.map(f => `${f.value} ${f.label}`).join(', ')}.`, ...rows.map(r => `${r.name}: ${r.detail}; ${r.value}, ${r.note}.`), ...foot ? [foot] : []].join('\n');
}

const WIDTH = 328;
const INK = '#f8fafc', DIM = '#a3b1c4', LINE = '#334155', PAPER = '#1b2430';
const TONES: Record<CardTone, string> = { good: '#4ade80', warn: '#fbbf24', bad: '#f87171' };
const words = (text: string, size: number, color: string, face = 'Lato') =>
  `<FONT FACE="${face}" POINT-SIZE="${size}" COLOR="${color}">${text.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</FONT>`;
const table = (rows: string, attributes = '') => `<TABLE BORDER="0" CELLBORDER="0" CELLSPACING="0" CELLPADDING="0" ${attributes}>${rows}</TABLE>`;
const gap = (height: number) => `<TR><TD COLSPAN="2" HEIGHT="${height}"></TD></TR>`;
const stacked = (side: 'LEFT' | 'RIGHT', top: string, bottom: string, width: number) =>
  `<TD ALIGN="${side}" WIDTH="${width}">${table(`<TR><TD ALIGN="${side}">${top}</TD></TR><TR><TD ALIGN="${side}">${bottom}</TD></TR>`)}</TD>`;

/** One dark card with its own background: Slack shows the same picture on its light and its dark theme. */
export function cardDot({ title, figures, rows, foot }: HomeCard): string {
  const room = (f: HomeCard['figures'][number]) => Math.max(2 * f.value.length, f.label.length) + 4, all = figures.reduce((sum, f) => sum + room(f), 0);
  const figure = (f: HomeCard['figures'][number]) => stacked('LEFT', words(f.value, 23, f.tone ? TONES[f.tone] : INK, 'Lato Black'), words(f.label, 12, DIM), Math.round(WIDTH * room(f) / all));
  const row = (r: HomeCard['rows'][number]) => `<TR>${stacked('LEFT', words(r.name, 15, INK, 'Lato Heavy'), words(r.detail, 12, DIM), 210)}${stacked('RIGHT', words(r.value, 15, r.tone ? TONES[r.tone] : DIM, 'Lato Heavy'), words(r.note, 12, DIM), WIDTH - 210)}</TR>`;
  const body = table([
    `<TR><TD COLSPAN="2" ALIGN="LEFT">${words(title, 13, DIM, 'Lato Semibold')}</TD></TR>`, gap(9),
    `<TR><TD COLSPAN="2" ALIGN="LEFT">${table(`<TR>${figures.map(figure).join('')}</TR>`, `WIDTH="${WIDTH}"`)}</TD></TR>`,
    ...rows.length ? [gap(11), `<TR><TD COLSPAN="2" HEIGHT="1" BGCOLOR="${LINE}"></TD></TR>`, gap(9), rows.map(row).join(gap(9))] : [],
    ...foot ? [gap(10), `<TR><TD COLSPAN="2" ALIGN="LEFT">${words(foot, 11, DIM)}</TD></TR>`] : [],
  ].join(''), `WIDTH="${WIDTH}"`);
  return `digraph card { graph [bgcolor="transparent", pad="0.02", margin=0, dpi=216]; node [shape=plain, margin=0]; card [label=<<TABLE STYLE="ROUNDED" BORDER="1" COLOR="${LINE}" BGCOLOR="${PAPER}" CELLBORDER="0" CELLSPACING="0" CELLPADDING="14"><TR><TD>${body}</TD></TR></TABLE>>]; }`;
}

export async function renderCard(card: HomeCard, binary = process.env.OPTCHAT_DOT_PATH || 'dot'): Promise<Buffer | undefined> {
  return new Promise(resolve => {
    let settled = false, size = 0;
    const chunks: Buffer[] = [];
    const finish = (result?: Buffer) => { if (!settled) { settled = true; resolve(result); } };
    const child = spawn(binary, ['-Tpng'], { stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(10_000) });
    child.on('error', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4_000_000) { child.kill(); finish(); } else chunks.push(chunk);
    });
    child.on('close', code => finish(code === 0 && size ? Buffer.concat(chunks) : undefined));
    child.stdin.end(cardDot(card));
  });
}
