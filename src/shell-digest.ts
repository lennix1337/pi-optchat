import { SHELL_HEAD } from './message-kind.ts';

/** Text that Slack shows as written, never as a mention, a link or an entity. */
export const slackSafe = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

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
