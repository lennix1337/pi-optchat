export interface ReviewFinding { code?: string; severity: 'blocker' | 'major' | 'minor'; file?: string; line?: number | null; text: string; fix?: string }
export function reviewBody(body: string | null | undefined, result: { verdict: string; findings: ReviewFinding[]; reason?: string; round?: number; answers?: string[] }): string;
export function previousFindings(body: string | null | undefined): string[];
export function promptFor(input: { title?: string; body?: string; head?: string; ciGreen?: boolean; trimmed?: object; history?: unknown; commitMessage?: string; commitMessages?: unknown[]; localCheck?: number; previousRound?: string[]; answers?: string[] }): string;
export function reviewRounds(body: string | null | undefined): number;
export function keepReview(body: string | null | undefined, previous: string | null | undefined): string;
export function capRounds<T extends { verdict: string; findings: ReviewFinding[] }>(result: T, round: number): T & { round: number };
export function reviewChange(change: { diff?: string; paths?: { file: string; deleted: boolean }[]; body?: string; dryRun?: boolean; skipReason?: string; allowRules?: boolean; tree?: string; env?: NodeJS.ProcessEnv }): Promise<{ verdict: string; findings: ReviewFinding[]; model?: string }>;
