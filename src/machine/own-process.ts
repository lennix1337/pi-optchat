import { readFileSync } from 'node:fs';
import { statFields } from './linux-sampler.ts';

const statOf = (pid: number) => statFields(readFileSync(`/proc/${pid}/stat`, 'utf8'));
const onTerminal = (pid: number) => statOf(pid)[4] !== '0';

function parentOf(pid: number): number | undefined {
  try {
    const parent = Number(statOf(pid)[1]);
    return Number.isSafeInteger(parent) && parent >= 0 ? parent : undefined;
  } catch { return undefined; }
}

export function isDescendant(pid: number): boolean {
  for (let at: number | undefined = pid, hops = 0; at && at > 1 && hops < 64; at = parentOf(at), hops++) {
    if (at === process.pid) return pid !== process.pid;
  }
  return false;
}

/** Whether a process that outlived the command that started it carries the mark of this Pi and its profile. */
export function hasOwnMark(pid: number): boolean {
  const { OPTCHAT_PROFILE: profile, OPTCHAT_HOME: home, PI_SESSION_ID: inherited } = process.env;
  // external: Pi's bash tool gives every child PI_SESSION_ID and no terminal; a tmux it started passes the mark on to the windows a person opens there.
  if (!profile || inherited) return false;
  try {
    const env = new Set(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0'));
    return !onTerminal(pid) && env.has(`OPTCHAT_PROFILE=${profile}`) && (home === undefined || env.has(`OPTCHAT_HOME=${home}`)) && [...env].some(entry => /^PI_SESSION_ID=./.test(entry));
  } catch { return false; }
}

/** Whether Pi or one of its agents started this process, now or in an earlier command. */
export const isOwn = (pid: number) => pid !== process.pid && (isDescendant(pid) || hasOwnMark(pid));
