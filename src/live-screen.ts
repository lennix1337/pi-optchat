import { join } from 'node:path';
import type { HomeCard } from '../assistant/src/channels/home-card.ts';
import type { JobTalk } from './runs.ts';
import { atomicWrite, readJsonOr } from './store.ts';

const FILE = 'agora.json';
const TALKS_KEPT = 40, STEPS_KEPT = 12;

export type LiveStep = { at: number; text: string };
/** One thing said in a job: `order` and `tell` are the main agent's words to `worker`, `note` and `report` the worker's. `about`: the job's task. */
export type LiveTalk = { at: number; job: string; kind: JobTalk; worker: string; icon?: string; about: string; text: string };
export type LiveAnswer = { at: number; about: string; text: string };
export type LiveAgent = { id: string; since: number; name: string; icon?: string; model: string; task: string; step?: string };
/** What Jarvis does now, as `agora.json` of the profile. The bridge writes it, the operator's panel (dotfiles, `payload/tools/projeto`) reads it. */
export type LiveScreen = {
  /** `asked`: when he sent `about`, which can be later than the start of the run. */
  run?: { since: number; about: string; origin: string; asked?: number; steps: readonly LiveStep[] };
  agents: readonly LiveAgent[];
  card?: HomeCard; caption?: string; down?: readonly string[];
};

/** The steps with a new one at the end, when it is another step. */
export const nextStep = (steps: readonly LiveStep[] | undefined, step: LiveStep): LiveStep[] =>
  steps?.at(-1)?.text === step.text ? [...steps] : [...steps ?? [], step].slice(-STEPS_KEPT);

/** Writes the file only when it says something new, and once a minute: its age tells the panel whether Jarvis is alive. */
export class LiveFile {
  private dir = '';
  private shown = '';
  private talks: LiveTalk[] = [];
  private answer: LiveAnswer | undefined;
  private open(dir: string): void {
    if (dir === this.dir) return;
    this.dir = dir; this.shown = '';
    const { talks = [], said } = readJsonOr<{ talks?: LiveTalk[]; said?: LiveAnswer }>(join(dir, FILE), {});
    this.talks = talks; this.answer = said;
  }
  said(dir: string, talk: LiveTalk): void { this.open(dir); this.talks = [...this.talks, talk].slice(-TALKS_KEPT); }
  answered(dir: string, answer: LiveAnswer): void { this.open(dir); this.answer = answer; }
  write(dir: string, now: number, state: LiveScreen): void {
    this.open(dir);
    const text = JSON.stringify({ ...state, said: this.answer, talks: this.talks }), key = `${Math.floor(now / 60_000)} ${text}`;
    if (key === this.shown) return;
    atomicWrite(join(dir, FILE), `{"at":${now},${text.slice(1)}`);
    this.shown = key;
  }
}
