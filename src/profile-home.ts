import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { profileId } from './bot-config.ts';

/** Path helpers with no heavy imports: the assistant service loads them in Node's strip-only TypeScript mode. */
export const dataHome = () => resolve(process.env.OPTCHAT_HOME ?? join(homedir(), '.optchat'));
export function profilePath(name: string) {
  if (!profileId(name)) throw new Error('Profile names: 1–64 lowercase letters, digits, hyphens, or underscores.');
  return join(dataHome(), 'profiles', name);
}
