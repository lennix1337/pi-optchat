// external: A shell pipeline status is the status of its final command unless pipefail is set.
const PIPE_THEN_RC = /(\|\s*(?:tail|head|grep(?!(?:[^;\n|&]|&(?!&))*(?:\s-\w*q|\s--(?:quiet|silent)\b|(?<!2)>\s*\/dev\/null)))\b(?:[^;\n|&]|&(?!&))*(?:;|&&)\s*(?:echo|printf)\s+"?rc=)\$\?/gu;
const TEXT = /\\[^]|(?<!\S)#[^\n]*|'[^']*'|"(?:\\[^]|[^"\\])*"|(?<!<)<<-?\s*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n(?:[^]*?\n)?\s*\2(?=\n|$)/gu;
// external: PIPESTATUS exists only in bash, which is also the usual remote login shell; other shells abort on it.
const READ_BY_BASH = /\b(?:bash|ssh(?!.*\b(?:cat|tee)\s))\s[^\n;&|]*$/u;

function withoutText(command: string) {
  return command.replace(TEXT, (text, _quote, _end, at: number) => {
    if (READ_BY_BASH.test(command.slice(Math.max(0, at - 200), at))) return text;
    const from = text.startsWith('<<') ? text.indexOf('\n') : 0;
    return text.slice(0, from) + ' '.repeat(text.length - from);
  });
}

/** `cmd | tail; echo rc=$?` prints tail's status: the same command, reporting the status of `cmd`. A quiet grep keeps its
 * own status, which is the answer; quoted and heredoc text stays as written unless bash or an ssh login shell reads it. */
export function withPipeStatus(command: string): string {
  let code: string | undefined;
  return command.replace(PIPE_THEN_RC, (whole, head: string, at: number) => (code ??= withoutText(command))[at] === '|' ? `${head}\${PIPESTATUS[0]}` : whole);
}
