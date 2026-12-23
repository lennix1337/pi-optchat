import { readFileSync, statSync } from 'node:fs';

/** Same default as `jarvis-pi-loop`, which opens a new Pi session instead of continuing one past this size. */
export const SESSION_ROTATE_MB = 48;

/** Quiet time after a run settles before Pi exits, so a message that arrives right behind it is served first. */
export const SESSION_ROTATE_DELAY_MS = 60_000;

/** Pi holds every entry of the session it continues in memory (128 MB of session held ~400 MB of heap), and the loop only checks the size when Pi starts. `merged`: packages with merged code this Pi has not loaded. */
export interface RotationInput { file?: string; parentCommand?: string; limitMb?: number; busy: boolean; merged?: string }

export const parentCommand = (pid = process.ppid): string | undefined => {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { return undefined; }
};

export const rotationLimitMb = (env: NodeJS.ProcessEnv = process.env): number => {
  const raw = env.JARVIS_SESSION_MAX_MB;
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : SESSION_ROTATE_MB;
};

/** The reason to exit Pi so the loop reopens it, on the merged code or on a new session; undefined while no loop would reopen it, neither is due, or work is running. */
export function rotationDue({ file, parentCommand: parent, limitMb = SESSION_ROTATE_MB, busy, merged }: RotationInput, size: (file: string) => number = f => statSync(f).size): string | undefined {
  if (busy || !parent?.includes('jarvis-pi-loop')) return undefined;
  if (merged) return `Merged code is not live yet (${merged}): restarting so the loop opens Pi on it`;
  if (!file || limitMb <= 0) return undefined;
  let bytes: number;
  try { bytes = size(file); } catch { return undefined; }
  return bytes > limitMb * 1048576 ? `Pi session is ${Math.round(bytes / 1048576)} MB (limit ${limitMb} MB): restarting so the loop opens a new one` : undefined;
}
