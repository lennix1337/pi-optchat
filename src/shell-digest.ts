import { SHELL_HEAD } from './message-kind.ts';
const TAIL_LINES = 6, TAIL_CHARS = 600, TITLE_CHARS = 90;

const slackSafe = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const literal = (text: string) => slackSafe(text).replaceAll('`', '`\u200b');
const cut = (text: string, max: number) => [...text].length > max ? `${[...text].slice(0, max - 1).join('')}…` : text;

/** A shell end or alert notice, rewritten for a person on a phone: outcome, what it was, time, and the last few output lines. */
export function shellDigest(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const head = SHELL_HEAD.exec(lines[0] ?? '')?.[1] ?? '';
  const alert = head.startsWith('alert:');
  const outputAt = lines.findIndex(line => /^Last output.*:$/.test(line));
  const meta = outputAt < 0 ? lines : lines.slice(0, outputAt);
  const field = (name: string) => meta.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2).trim();
  const title = field('For') ?? field('Command');
  const endAt = outputAt < 0 ? -1 : lines.findLastIndex((line, i) => i > outputAt && line.startsWith('Full output: '));
  const output = alert ? lines.slice(1).filter(line => line.startsWith('> ')).map(line => line.replace(/^> \d+ \| /, ''))
    : outputAt < 0 ? [] : lines.slice(outputAt + 1, endAt < 0 ? undefined : endAt);
  let tail = output.filter(line => line.trim()).slice(-TAIL_LINES).join('\n');
  if ([...tail].length > TAIL_CHARS) tail = `…${[...tail].slice(-TAIL_CHARS).join('')}`;

  let lead: string;
  if (alert) lead = `🔔 *Alerta no shell:* ${literal(head.slice(6).trim())}`;
  else {
    const [state = '', ...rest] = head.split(' · ');
    const exit = rest.find(part => part.startsWith('exit '))?.slice(5);
    const ran = rest.find(part => part.startsWith('ran '))?.slice(4);
    const inner = field('Inner exit codes');
    const failed = state === 'failed' || (exit !== undefined && exit !== '0') || inner !== undefined;
    lead = state === 'stopped' ? '⏹️ *Shell parado*' : failed ? `❌ *Shell falhou*${exit && exit !== '0' ? ` (exit ${exit})` : ''}` : '✅ *Shell terminou*';
    if (ran) lead += ` em ${ran}`;
    if (inner) lead += `\nCódigos internos: ${inner.replace(/\s*\(.*\)$/, '')}`;
  }
  const what = title ? `\n${literal(cut(title.replace(/\s+/g, ' '), TITLE_CHARS))}` : '';
  return `${lead}${what}${tail ? `\n\`\`\`\n${literal(tail)}\n\`\`\`` : ''}`;
}
