import { join } from 'node:path';
import { atomicWrite, readJsonOr } from './store.ts';

/**
 * Every run that did something today (Brasília), kept in `home-day.json` so a reload does not forget the morning. Never what
 * was asked: his words can hold a secret, and nothing reads them back.
 */
export interface DayRun { start: number; end: number; origin: string; steps: number }

const BRT = 3 * 3_600_000;
const FILE = 'home-day.json';
export const day = (at: number) => new Date(at - BRT).toISOString().slice(0, 10);

export function readDay(dir: string, now: number): DayRun[] {
  const runs = readJsonOr<unknown>(join(dir, FILE), []);
  return Array.isArray(runs) ? runs.filter((r): r is DayRun => !!r && typeof r === 'object' && typeof r.start === 'number' && typeof r.end === 'number' && day(r.end) === day(now))
    .map(({ start, end, origin, steps }) => ({ start, end, origin, steps })) : [];
}

export function recordRun(dir: string, run: DayRun): void {
  atomicWrite(join(dir, FILE), JSON.stringify([...readDay(dir, run.end), run].slice(-200)));
}
