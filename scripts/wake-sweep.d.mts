import type { Commitment } from '../src/commitments.ts';

interface SweepPR {
  number: number;
  repository: { nameWithOwner: string };
  state: string;
  updatedAt: string;
  body?: string | null;
  mergeStateStatus?: string | null;
}

export function sweep(input: { prs: readonly SweepPR[]; commitments: readonly Commitment[]; now: number }): string[];
export function collectWakeSweep(commitments: readonly Commitment[], now: number,
  run?: (args: string[], signal: AbortSignal) => Promise<unknown>, cancel?: AbortSignal): Promise<{ lines: string[]; warnings: string[] }>;
export const BUDGET_MS: number;
