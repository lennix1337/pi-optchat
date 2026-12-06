export function sleepsToWait(command: string): boolean {
  if (/\b(?:while|until|for)\b[^\n]*;\s*do\b[^\n]*\bsleep\s+\d/u.test(command)) return true;
  return [...command.matchAll(/(?:^|[;&|\n(]\s*)sleep\s+(\d+(?:\.\d+)?)([smhd]?)/gu)].some(m => Number(m[1]) * ({ m: 60, h: 3600, d: 86400 }[m[2]] ?? 1) >= 15);
}

export function withoutQuotedText(command: string): string {
  return command
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/gu, '')
    .replace(/"(?:[^"\\]|\\[\s\S])*"|'[^']*'/gu, '""');
}

const BARE_WAIT = /^[\s;&|()]*(?:(?:sleep\s+\S+|echo\b[^;&|\n]*|true|:)[\s;&|()]*)*$/u;

/** Refuses a bash call that only waits, or waits and then asks GitHub: the background shell or gitwatch notice is the result. */
export function sleepPollRefusal(command: string): string | undefined {
  if (process.env.OPTCHAT_SLEEP_POLL_GUARD === 'off') return undefined;
  const text = withoutQuotedText(command);
  if (!sleepsToWait(text) || !(BARE_WAIT.test(text) || /(?:^|[\s;&|(])gh\s/u.test(text))) return undefined;
  return 'Não executado: esperar com sleep e consultar de novo gasta turnos. O fim de um shell em background chega como mensagem "[shell …]" e o CI/PR chega pelo gitwatch: siga com outro trabalho ou encerre o turno.';
}
