import { end, Sawtooth, start, type Memory, type Part } from './memory.ts';
import { fromMachine, kindOf } from './message-kind.ts';
import { latestOperatorMessage } from './operator-words.ts';
import { RELOAD_RESUME } from './self-reload.ts';

const OLDER = 8_000, NEWEST = 64, HIS = 128, STEP = 32;

/** A turn opened by a wake, a machine notice or a worker's report. A resumed reload may be carrying his order on, so it is not one. */
export const automaticTurn = (text: string, customType?: string) => customType !== RELOAD_RESUME && fromMachine(kindOf(text, customType));

/**
 * The view of an automatic turn that began after message `from`: one line for each message from the 64 to 95 before it on, or
 * from his last one on when that is up to 128 back, and all the older history merged down to 8 KB (about 35 KB in all instead of
 * up to 96). Every request of the turn reads the view again from the cache, and these turns start from a notice or a mission text
 * that needs little of it; `zoom` opens the rest. The older part only changes when he speaks or `from` passes a multiple of 32, so
 * in between the view grows at its end and the prompt cache keeps it. A summary that covers both sides of the cut gives way to its
 * halves down to the cut: after a cold merge one can cover thousands of messages. Over seven real days it held 92% of the PRs, paths and names
 * a notice's turn took from the full view and 86% of a wake's; the compactions' coarser view held 80% and 64%.
 */
export function briefView(memory: Memory, from = memory.root.length, count = memory.root.length) {
  const total = from - from % STEP, his = latestOperatorMessage(memory.root.slice(Math.max(0, total - HIS), from))?.i ?? from;
  const cut = Math.min(total - NEWEST, his - his % STEP);
  const older = new Sawtooth(OLDER, OLDER, (l, i) => !!memory.node({ l, i }), (l, i) => memory.node({ l, i })?.size, () => '');
  const keep = (part: Part) => {
    if (end(part) <= cut) older.push(part);
    else if (start(part) < cut) for (const i of [2 * part.i, 2 * part.i + 1]) keep({ l: part.l - 1, i });
  };
  memory.view.forEach(keep);
  older.fit(total, true);
  const at = older.parts.length ? end(older.parts.at(-1)!) : 0;
  return memory.render([...older.parts, ...Array.from({ length: count - at }, (_, k) => ({ l: 0, i: at + k }))]);
}

/** The full view as of message `count`: what came later (the run so far) is in the request word for word. */
export const viewUpTo = (memory: Memory, count: number) => memory.render(memory.view.filter(part => start(part) < count));
