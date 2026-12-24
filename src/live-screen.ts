import { readFile as readFileAsync } from 'node:fs/promises';
import { join } from 'node:path';
import type { HomeCard } from '../assistant/src/channels/home-card.ts';
import type { JobTalk } from './runs.ts';
import { atomicWriteEphemeral } from './store.ts';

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

export interface LiveFileOptions {
  onError?: (error: unknown) => void;
  writeFile?: (file: string, text: string) => Promise<void>;
  readFile?: (file: string) => Promise<string>;
}

/** The steps with a new one at the end, when it is another step. */
export const nextStep = (steps: readonly LiveStep[] | undefined, step: LiveStep): LiveStep[] =>
  steps?.at(-1)?.text === step.text ? [...steps] : [...steps ?? [], step].slice(-STEPS_KEPT);

type PendingWrite = { dir: string; generation: number; now: number; state: LiveScreen; text?: string; key?: string };

/** Writes the file only when it says something new, and once a minute: its age tells the panel whether Jarvis is alive. */
export class LiveFile {
  private dir = '';
  private generation = 0;
  private shown = '';
  private talks: LiveTalk[] = [];
  private answer: LiveAnswer | undefined;
  private pendingTalks: LiveTalk[] = [];
  private answerSet = false;
  private loaded = false;
  private loading: Promise<void> | undefined;
  private writing = false;
  private pending: PendingWrite | undefined;
  private activeFlush: Promise<void> | undefined;
  private readonly onError?: (error: unknown) => void;
  private readonly writeFn: (file: string, text: string) => Promise<void>;
  private readonly readFn: (file: string) => Promise<string>;

  constructor(options: LiveFileOptions = {}) {
    this.onError = options.onError;
    this.writeFn = options.writeFile ?? atomicWriteEphemeral;
    this.readFn = options.readFile ?? (file => readFileAsync(file, 'utf8'));
  }

  private open(dir: string): void {
    if (dir === this.dir) return;
    const gen = ++this.generation;
    this.dir = dir;
    this.shown = '';
    this.talks = [];
    this.answer = undefined;
    this.pendingTalks = [];
    this.answerSet = false;
    this.loaded = false;
    this.pending = undefined;
    let load!: Promise<void>;
    load = (async () => {
      try {
        const raw = await this.readFn(join(dir, FILE));
        if (gen !== this.generation) return;
        const parsed = JSON.parse(raw) as { talks?: LiveTalk[]; said?: LiveAnswer };
        const savedTalks = Array.isArray(parsed.talks) ? parsed.talks : [];
        this.talks = [...savedTalks, ...this.pendingTalks].slice(-TALKS_KEPT);
        this.pendingTalks = [];
        if (!this.answerSet) this.answer = parsed.said;
      } catch {
        if (gen !== this.generation) return;
        this.talks = [...this.pendingTalks].slice(-TALKS_KEPT);
        this.pendingTalks = [];
      } finally {
        if (this.loading === load) this.loading = undefined;
        if (gen === this.generation) {
          this.loaded = true;
          this.drain();
        }
      }
    })();
    this.loading = load;
  }

  said(dir: string, talk: LiveTalk): void {
    this.open(dir);
    if (this.loaded) this.talks = [...this.talks, talk].slice(-TALKS_KEPT);
    else this.pendingTalks = [...this.pendingTalks, talk].slice(-TALKS_KEPT);
  }

  answered(dir: string, answer: LiveAnswer): void {
    this.open(dir);
    this.answer = answer;
    this.answerSet = true;
  }

  write(dir: string, now: number, state: LiveScreen): void {
    this.open(dir);
    if (!this.loaded || this.writing) {
      this.pending = { dir, generation: this.generation, now, state };
      return;
    }
    const text = JSON.stringify({ ...state, said: this.answer, talks: this.talks });
    const key = `${Math.floor(now / 60_000)} ${text}`;
    if (key === this.shown) return;
    this.pending = { dir, generation: this.generation, now, state, text, key };
    this.drain();
  }

  stop(): void {
    this.generation++;
    this.dir = '';
    this.shown = '';
    this.talks = [];
    this.answer = undefined;
    this.pendingTalks = [];
    this.answerSet = false;
    this.loaded = false;
    this.pending = undefined;
  }

  async whenIdle(): Promise<void> {
    while (this.loading || this.activeFlush) {
      await (this.loading ?? this.activeFlush);
    }
  }

  private drain(): void {
    if (this.writing || !this.loaded || !this.pending) return;
    this.writing = true;
    let run!: Promise<void>;
    run = (async () => {
      try {
        while (this.loaded && this.pending) {
          const job = this.pending;
          this.pending = undefined;
          if (job.generation !== this.generation || job.dir !== this.dir) continue;
          const text = job.text ?? JSON.stringify({ ...job.state, said: this.answer, talks: this.talks });
          const key = job.key ?? `${Math.floor(job.now / 60_000)} ${text}`;
          if (key === this.shown) continue;
          try {
            await this.writeFn(join(job.dir, FILE), `{"at":${job.now},${text.slice(1)}`);
            if (job.generation === this.generation && job.dir === this.dir) this.shown = key;
          } catch (error) {
            if (job.generation === this.generation && job.dir === this.dir) this.onError?.(error);
          }
        }
      } finally {
        this.writing = false;
        if (this.activeFlush === run) this.activeFlush = undefined;
        if (this.loaded && this.pending) this.drain();
      }
    })();
    this.activeFlush = run;
  }
}
