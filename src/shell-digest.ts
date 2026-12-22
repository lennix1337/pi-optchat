import { SHELL_HEAD } from './message-kind.ts';
const TAIL_LINES = 6, TAIL_CHARS = 600, TITLE_CHARS = 90;

/** Text that Slack shows as written, never as a mention, a link or an entity. */
export const slackSafe = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const literal = (text: string) => slackSafe(text).replaceAll('`', '`\u200b');
const cut = (text: string, max: number) => [...text].length > max ? `${[...text].slice(0, max - 1).join('')}…` : text;

/** What a shell notice says: its outcome, what it was for (`label`), how long it ran and its last output lines. */
export interface ShellOutcome { alert?: string; state: 'ok' | 'failed' | 'stopped'; exit?: string; ran?: string; inner?: string; label?: string; command?: string; output: string[] }

/** Reads a shell end or alert notice (`shellReport`, `alertReport`). */
export function shellOutcome(text: string): ShellOutcome {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const head = SHELL_HEAD.exec(lines[0] ?? '')?.[1] ?? '';
  if (head.startsWith('alert:')) return { alert: head.slice(6).trim(), state: 'ok', output: lines.slice(1).filter(line => line.startsWith('> ')).map(line => line.replace(/^> \d+ \| /, '')) };
  const outputAt = lines.findIndex(line => /^Last output.*:$/.test(line));
  const meta = outputAt < 0 ? lines : lines.slice(0, outputAt);
  const field = (name: string) => meta.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2).trim();
  const endAt = outputAt < 0 ? -1 : lines.findLastIndex((line, i) => i > outputAt && line.startsWith('Full output: '));
  const [state = '', ...rest] = head.split(' · ');
  const exit = rest.find(part => part.startsWith('exit '))?.slice(5), inner = field('Inner exit codes');
  return { state: state === 'stopped' ? 'stopped' : state === 'failed' || (exit !== undefined && exit !== '0') || inner !== undefined ? 'failed' : 'ok',
    exit, ran: rest.find(part => part.startsWith('ran '))?.slice(4), inner: inner?.replace(/\s*\(.*\)$/, ''), label: field('For'), command: field('Command'),
    output: outputAt < 0 ? [] : lines.slice(outputAt + 1, endAt < 0 ? undefined : endAt) };
}

/** A shell end or alert notice, rewritten for a person on a phone: outcome, what it was, time, and the last few output lines. */
export function shellDigest(text: string): string {
  const { alert, state, exit, ran, inner, label, command, output } = shellOutcome(text), title = label ?? command;
  let tail = output.filter(line => line.trim()).slice(-TAIL_LINES).join('\n');
  if ([...tail].length > TAIL_CHARS) tail = `…${[...tail].slice(-TAIL_CHARS).join('')}`;

  let lead: string;
  if (alert !== undefined) lead = `🔔 *Alerta no shell:* ${literal(alert)}`;
  else {
    lead = state === 'stopped' ? '⏹️ *Shell parado*' : state === 'failed' ? `❌ *Shell falhou*${exit && exit !== '0' ? ` (exit ${exit})` : ''}` : '✅ *Shell terminou*';
    if (ran) lead += ` em ${ran}`;
    if (inner) lead += `\nCódigos internos: ${inner}`;
  }
  const what = title ? `\n${literal(cut(title.replace(/\s+/g, ' '), TITLE_CHARS))}` : '';
  return `${lead}${what}${tail ? `\n\`\`\`\n${literal(tail)}\n\`\`\`` : ''}`;
}
