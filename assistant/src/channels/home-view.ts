import type { HomeCard } from './home-card.ts';

export type HomeSettings = { model?: string; models: { value: string; label: string }[]; level?: string; levels?: readonly string[] };
/** Optional heartbeat control state rendered as interactive Pause/Resume and Wake now buttons when online. */
export type HomeHeartbeat = { paused: boolean; canWake?: boolean };
/** One thing that waits on him: `title` is plain text, `text` what he needs to know to answer. */
export type HomeItem = { title: string; text?: string; choices?: string[]; url?: string; approval?: string; sessionAllow?: string };
/** One active subagent or managed background shell shown on App Home with a targeted Stop control. */
export type HomeActiveWorker = { id: string; kind: 'agent' | 'shell'; label: string; started: number; repo?: string; step?: string };
/** A button at the top that opens one of his own pages. */
export type HomeLink = { label: string; url: string };
/** The Home in the order he asks: is something down, did it sell, does something need him, what is Rika doing. Except for the titles, texts are Slack mrkdwn, already escaped. The service checks and draws it (`assistant/blood/home.blood`). */
export type HomeBody = { down: string[]; card?: HomeCard; caption?: string; links?: readonly HomeLink[]; items: HomeItem[]; itemsTotal?: number; jarvis: string; workers?: HomeActiveWorker[]; workersTotal?: number; done?: string; status: string; details: string[]; working: boolean; settings?: HomeSettings; heartbeat?: HomeHeartbeat };

/** Text that Slack shows as written, never as a mention, a link or an entity. */
export const slackEscape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const BRASILIA_TIME = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
/**
 * `lead` and the age of a moment, which the phone itself writes ("lidos há 3 minutos"): as plain text it would stand still until the
 * next publication. external: Slack capitalizes `{ago}` when it opens the token ("lidos Há 3 minutos"), so the word before goes inside.
 */
export const slackAgo = (at: number, lead: string) => `<!date^${Math.floor(at / 1000)}^${lead} {ago}|${lead} às ${BRASILIA_TIME.format(at)}>`;
