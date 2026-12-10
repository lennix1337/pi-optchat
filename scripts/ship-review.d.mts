export interface ReviewFinding { code?: string; severity: 'blocker' | 'major' | 'minor'; file?: string; line?: number | null; text: string; fix?: string }
export function reviewBody(body: string | null | undefined, result: { verdict: string; findings: ReviewFinding[]; reason?: string }): string;
export function previousFindings(body: string | null | undefined): string[];
export function promptFor(input: { title?: string; body?: string; head?: string; ciGreen?: boolean; trimmed?: object; history?: unknown; commitMessage?: string; commitMessages?: unknown[]; localCheck?: number; previousRound?: string[] }): string;
