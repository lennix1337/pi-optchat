export interface SmokeLaunch { args: string[]; cwd: string; env: NodeJS.ProcessEnv }
export interface SmokeResult { ok: boolean; ms: number; title?: string | null; banner?: string; reason?: string; stderr?: string }
export function smokeBot(launch: SmokeLaunch, options?: { waitMs?: number; spawnChild?: unknown }): Promise<SmokeResult>;
