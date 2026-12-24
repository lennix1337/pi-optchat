import { stripHeredocBodies } from './shell-heredoc.ts';

export function sleepsToWait(command: string): boolean {
  if (/\b(?:while|until|for)\b[^\n]*;\s*do\b[^\n]*\bsleep\s+\d/u.test(command)) return true;
  return [...command.matchAll(/(?:^|[;&|\n(]\s*)sleep\s+(\d+(?:\.\d+)?)([smhd]?)/gu)].some(m => Number(m[1]) * ({ m: 60, h: 3600, d: 86400 }[m[2]] ?? 1) >= 15);
}

export function withoutQuotedText(command: string): string {
  return stripHeredocBodies(command)
    .replace(/"(?:[^"\\]|\\[\s\S])*"|'[^']*'/gu, '""');
}

/** Refuses a bash call that waits and then asks GitHub, or loops until a process exits: the background shell or gitwatch notice is the result. */
export function sleepPollRefusal(command: string): string | undefined {
  if (process.env.OPTCHAT_SLEEP_POLL_GUARD === 'off') return undefined;
  const text = withoutQuotedText(command);
  const asksGitHub = /(?:^|[\s;&|(])gh\s/u.test(text);
  const waitsForProcess = /\b(?:while|until|for)\b(?:(?!\bdone\b)[^\n])*[\s;&|(!](?:pgrep|pidof|kill\s+-0)\b(?:(?!\bdone\b)[^\n])*\bsleep\b/u.test(text);
  if (!sleepsToWait(text) || !(asksGitHub || waitsForProcess)) return undefined;
  return 'Não executado: esperar com sleep e consultar de novo gasta turnos. O fim de um shell em background chega como mensagem "[shell …]" e o CI/PR chega pelo gitwatch: siga com outro trabalho ou encerre o turno.';
}
