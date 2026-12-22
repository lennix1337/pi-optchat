import { getShellConfig } from '@earendil-works/pi-coding-agent';
import { runRadar } from './heartbeat.ts';
import { readMission } from './mission.ts';

const WHAT = 'Brief';

/** Reads the mission's `Brief` command, whose output goes to the operator as it is; undefined when the mission has none. */
export function missionBrief(dir: string, now: number): (() => Promise<string>) | undefined {
  const command = readMission(dir, now)?.brief;
  return command === undefined ? undefined : async () => {
    const { shell, args } = getShellConfig();
    const text = await runRadar([shell, ...args, command], { what: WHAT, timeoutMs: 15_000, maxChars: 1_500 });
    return text.startsWith(`${WHAT} unavailable: `) ? `Não consegui ler as vendas agora: ${text.slice(WHAT.length + 14)}` : text;
  };
}
