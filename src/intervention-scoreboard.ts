import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { frictionOf, frictionText, noFriction, type Friction } from './corrections.ts';
import { typedWords } from './operator-words.ts';
import { FROM_SLACK } from './message-kind.ts';

type Event = { type?: string; customType?: string; data?: { name?: string }; timestamp?: string; message?: { role?: string; content?: string | { type?: string; text?: string }[] } };
type Day = { date: string; interventions: number; mergedPRs: number; perPR: number | null };
export type InterventionScoreboard = { days: Day[]; week: { interventions: number; mergedPRs: number; perPR: number | null; friction: Friction }; coverage: { earliestSession: string | null; note: string } };
const date = (at: number) => new Date(at).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
const ratio = (interventions: number, merged: number) => merged ? Math.round(interventions / merged * 100) / 100 : null;

export function tallyScoreboard(sessions: readonly (readonly Event[])[], prs: readonly { mergedAt?: string }[], now: number, profile: string): InterventionScoreboard {
  const days: Day[] = Array.from({ length: 7 }, (_, i) => ({ date: date(now - (6 - i) * 86_400_000), interventions: 0, mergedPRs: 0, perPR: null }));
  const byDate = new Map(days.map(d => [d.date, d]));
  const friction = noFriction();
  let earliest = Infinity;
  for (const session of sessions) {
    if (!session.some(e => e.type === 'custom' && e.customType === 'optchat.profile' && e.data?.name === profile)) continue;
    for (const e of session) {
      if (e.type === 'session') { const at = Date.parse(e.timestamp ?? ''); if (Number.isFinite(at)) earliest = Math.min(earliest, at); }
      if (e.type !== 'message' || e.message?.role !== 'user') continue;
      const at = Date.parse(e.timestamp ?? '');
      if (!Number.isFinite(at) || at > now) continue;
      const d = byDate.get(date(at)); if (!d) continue;
      const content = e.message.content;
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(p => p.type === 'text').map(p => p.text ?? '').join('') : '';
      if (FROM_SLACK.exec(text)?.[1]) continue;
      const words = typedWords(text); if (!words) continue;
      d.interventions++;
      const cause = frictionOf(words); if (cause) friction[cause]++;
    }
  }
  for (const pr of prs) {
    const at = Date.parse(pr.mergedAt ?? '');
    if (!Number.isFinite(at) || at > now) continue;
    const d = byDate.get(date(at)); if (d) d.mergedPRs++;
  }
  for (const d of days) d.perPR = ratio(d.interventions, d.mergedPRs);
  const interventions = days.reduce((n, d) => n + d.interventions, 0), mergedPRs = days.reduce((n, d) => n + d.mergedPRs, 0);
  return { days, week: { interventions, mergedPRs, perPR: ratio(interventions, mergedPRs), friction }, coverage: { earliestSession: Number.isFinite(earliest) ? date(earliest) : null, note: 'Somente sessões locais disponíveis; histórico pode estar incompleto.' } };
}

const HEADER_PROBE_BYTES = 8192;
const isHeaderEvent = (event: Event) => event.type === 'session' || event.type === 'custom' && event.customType === 'optchat.profile';
const isRelevantEvent = (event: Event) => isHeaderEvent(event) || event.type === 'message' && event.message?.role === 'user';

function readFullSession(path: string): Event[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => line.trim())
    .map(line => JSON.parse(line) as Event)
    .filter(isRelevantEvent);
}

function readHeaderSession(path: string, size: number): Event[] {
  if (size === 0) return [];
  const length = Math.min(size, HEADER_PROBE_BYTES);
  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(path, 'r');
  let filled = 0;
  try {
    while (filled < length) {
      const bytesRead = readSync(fd, buf, filled, length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
  } finally {
    closeSync(fd);
  }
  const truncated = filled < size;
  let sliceEnd = filled;
  if (truncated) {
    const lastNl = buf.lastIndexOf(0x0a, filled - 1);
    if (lastNl === -1) return readFullSession(path);
    sliceEnd = lastNl;
  }
  const lines = buf.subarray(0, sliceEnd).toString('utf8').split('\n').filter(line => line.trim());
  if (truncated && lines.length === 0) return readFullSession(path);
  return lines.map(line => JSON.parse(line) as Event).filter(isHeaderEvent);
}

/** Malformed or unreadable logs fail the scan: partial data must never masquerade as a complete baseline. */
export function readSessions(root: string, sinceMs?: number): Event[][] {
  const sessions: Event[][] = [];
  const visit = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) visit(path);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        if (sinceMs !== undefined) {
          const info = statSync(path);
          if (info.mtimeMs < sinceMs) {
            sessions.push(readHeaderSession(path, info.size));
            continue;
          }
        }
        sessions.push(readFullSession(path));
      }
    }
  };
  visit(root); return sessions;
}
export function scoreboardLine(result: InterventionScoreboard): string {
  const today = result.days.at(-1)!;
  const yesterday = result.days.at(-2);
  const fmt = (d: { interventions: number; mergedPRs: number; perPR: number | null }) => `${d.interventions} intervenções / ${d.mergedPRs} PRs (${d.perPR === null ? 'sem PR' : `${d.perPR.toLocaleString('pt-BR')} por PR`})`;
  return `Intervenções: ${yesterday ? `ontem ${fmt(yesterday)}; ` : ''}hoje ${fmt(today)}; 7 dias ${fmt(result.week)} · atrito: ${frictionText(result.week.friction)}. Sessões locais${result.coverage.earliestSession ? ` desde ${result.coverage.earliestSession}` : ''}; histórico possivelmente incompleto.`;
}
