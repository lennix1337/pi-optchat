import { validHomeCard } from '../assistant/src/channels/home-card.ts';
import { runRadar } from './heartbeat.ts';
import type { HomeNumbers } from './home-dashboard.ts';
import { readMission, readMissionCommand } from './mission.ts';

const WHAT = 'Brief';

/** Reads the operator's `missionBrief` argv command from `config.json`, whose output goes to the operator as it is; undefined when the mission has none. */
export function missionBrief(dir: string, now: number): (() => Promise<string>) | undefined {
  const mission = readMission(dir, now);
  if (!mission) return undefined;
  const argv = readMissionCommand(dir, 'missionBrief');
  if (argv) {
    return async () => {
      const text = await runRadar(argv, { what: WHAT, timeoutMs: 15_000, maxChars: 1_500 });
      return text.startsWith(`${WHAT} unavailable: `) ? `Não consegui ler as vendas agora: ${text.slice(WHAT.length + 14)}` : text;
    };
  }
  if (mission.brief !== undefined) {
    return async () => 'Não consegui ler as vendas agora: mova o comando Brief de mission.md para config.json em "missionBrief": ["cmd", "arg", ...].';
  }
  return undefined;
}

const words = (value: unknown) => value === undefined || typeof value === 'string' && !!value.trim() && value.length <= 600;
/**
 * The operator's `missionHome` argv command from `config.json`, read for the App Home: undefined when there is none, `unread` when it failed or printed something
 * else, never old numbers. It outlives the mission's last day: his sales do not stop mattering then.
 */
export async function missionHome(dir: string): Promise<HomeNumbers | 'unread' | undefined> {
  const argv = readMissionCommand(dir, 'missionHome');
  if (!argv) return readMission(dir, 0)?.home !== undefined ? 'unread' : undefined;
  try {
    const { card, caption, down, up } = JSON.parse(await runRadar(argv, { what: 'Home', timeoutMs: 15_000, maxChars: 8_000 }));
    return validHomeCard(card) && words(caption) && words(up) && (down === undefined || Array.isArray(down) && down.length <= 10 && down.every(line => typeof line === 'string' && words(line)))
      ? { card, ...caption ? { caption } : {}, ...down ? { down } : {}, ...up ? { up } : {} } : 'unread';
  } catch { return 'unread'; }
}
