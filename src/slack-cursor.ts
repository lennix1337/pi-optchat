import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SLACK_CURSOR = 'slack-cursor.json';

/** An absent or invalid cursor means the consumer has no usable checkpoint. */
export function readSlackCursor(dir: string): number {
  try {
    const seq: unknown = JSON.parse(readFileSync(join(dir, SLACK_CURSOR), 'utf8'))?.seq;
    return typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : 0;
  } catch { return 0; }
}
