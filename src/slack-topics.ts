import { join } from 'node:path';
import { atomicWrite, readJsonOr } from './store.ts';

const FILE = 'slack-threads.json';
const DAYS = 14, KEPT = 600;
/** The topics of a job's thread and of a PR's thread: `job:<run id>`, `pr:<owner/repo#n>`. */
export const JOB_TOPIC = 'job:', PR_TOPIC = 'pr:';
export type Topic = { channel: string | null; ts: string; at: number };
export const readTopics = (dir: string) => readJsonOr<Record<string, Topic>>(join(dir, FILE), {});
const fresh = ({ at }: Topic, now: number) => now - at < DAYS * 86_400_000;

/** The thread a topic is open in; undefined when it has none in this channel, or an old one. */
export function openTopic(dir: string, topic: string, channel: string | null, now: number): string | undefined {
  const known = readTopics(dir)[topic];
  return known && known.channel === channel && fresh(known, now) ? known.ts : undefined;
}
/** From now on the topic continues in this thread. */
export function keepTopic(dir: string, topic: string, channel: string | null, ts: string, now: number): void {
  const { [topic]: _old, ...others } = readTopics(dir);
  const kept = Object.entries({ ...others, [topic]: { channel, ts, at: now } }).filter(([, known]) => fresh(known, now)).slice(-KEPT);
  atomicWrite(join(dir, FILE), JSON.stringify(Object.fromEntries(kept)));
}
