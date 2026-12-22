import { end, Sawtooth, start, type Memory } from './memory.ts';
import { fromMachine, kindOf } from './message-kind.ts';
import { RELOAD_RESUME } from './self-reload.ts';

const OLDER = 8_000, NEWEST = 64, STEP = 32;

/** A turn opened by a wake, a machine notice or a worker's report. A resumed reload may be carrying his order on, so it is not one. */
export const automaticTurn = (text: string, customType?: string) => customType !== RELOAD_RESUME && fromMachine(kindOf(text, customType));

/**
 * The view of an automatic turn that began after message `from`: all the history, but what is older than the 64 to 95 messages
 * before it merged down to 8 KB (about 30 KB in all instead of up to 96). Every request of the turn reads the view again from the
 * cache, and these turns start from a notice or a mission text that needs little of it; `zoom` opens the rest. The older part only
 * changes when `from` passes a multiple of 32, so between two of them the view grows at its end and the prompt cache keeps it, and
 * the turn's own steps always keep a line each. Over seven real days it held 91% of the PRs, paths and names a notice's turn took
 * from the full view and 84% of a wake's; the compactions' coarser view held 80% and 64%.
 */
export function briefView(memory: Memory, from = memory.root.length) {
  const total = from - from % STEP, old = memory.view.filter(part => end(part) <= total - NEWEST);
  const older = new Sawtooth(OLDER, OLDER, (l, i) => !!memory.node({ l, i }), (l, i) => memory.node({ l, i })?.size, () => '');
  for (const part of old) older.push(part);
  older.fit(total, true);
  return memory.render([...older.parts, ...memory.view.slice(old.length)]);
}

/** The full view as of message `count`: what came later (the run so far) is in the request word for word. */
export const viewUpTo = (memory: Memory, count: number) => memory.render(memory.view.filter(part => start(part) < count));
