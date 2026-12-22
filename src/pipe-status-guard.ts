// external: A shell pipeline status is the status of its final command unless pipefail is set.
const PIPE_THEN_RC = /(\|\s*(?:tail|head|grep)\b(?:[^;\n|&]|&(?!&))*(?:;|&&)\s*(?:echo|printf)\s+"?rc=)\$\?/gu;

/** `cmd | tail; echo rc=$?` prints tail's status: the same command, reporting the status of `cmd`. */
export const withPipeStatus = (command: string): string => command.replace(PIPE_THEN_RC, '$1${PIPESTATUS[0]}');
