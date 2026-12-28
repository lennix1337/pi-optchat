export interface ProbeRow { group: 'github' | 'control'; host: string; ok: boolean }
export interface Verdict { code: 'ok' | 'github-partial' | 'github-unreachable' | 'pc-offline' | 'no-data' | 'ssh-failed'; exit: number; line: string }
export interface ProbeRunResult { status: number | null; stdout: string; stderr: string; error?: Error }
export type ProbeRunner = (cmd: string, args: string[], opts: object) => ProbeRunResult | Promise<ProbeRunResult>;
export function parseProbe(out: string): ProbeRow[];
export function judge(rows: ProbeRow[]): Verdict;
export function probeGithub(host?: string, run?: ProbeRunner): Promise<Verdict>;
