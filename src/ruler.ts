import { frictionOf, frictionTotal, noFriction, type Friction } from './corrections.ts';
import { isAutomatic, textOf, turnOwner, type SessionEvent } from './machine-turn-share.ts';
import { typedWords } from './operator-words.ts';
import { DAY_MS, dayOf, dayStart, intervalsOf, pointsBetween, toCall, weightedOf, type AccountEconomy, type Call } from './quota-economy.ts';
import type { QuotaRow } from './quota-history.ts';
import { deliveries, type WakeEvent } from './wake-yield.ts';

/** One Brasília day: points of the week by who spent them next to what the meter moved, his messages with the ones of friction, and the automatic turns with the ones that left something done. */
export interface Day extends Friction { conversa: number; automaticos: number; memoria: number; workers: number; medidor: number; mensagens: number; turnos: number; uteis: number }
export type RulerEvent = SessionEvent & WakeEvent & { id?: string; data?: { name?: string } };
const NO_RATES = new Map();

/**
 * Before and after, day by day, without a model. Conversation and automatic turns are read from the session files, because the
 * ledger lines written before 22/12/2026 do not say who opened the turn; memory and workers come from the ledger.
 */
export function createRuler({ profile, account, calls, history, from, now }: { profile: string; account?: AccountEconomy; calls: readonly Call[]; history: readonly QuotaRow[]; from: number; now: number }) {
  const days = new Map<string, Day>(), seen = new Set<string>(), on = (at: number) => Number.isFinite(at) ? days.get(dayOf(at)) : undefined;
  for (let at = dayStart(from); at <= now; at += DAY_MS) {
    const spent = account && pointsBetween(calls, account, at, at + DAY_MS);
    days.set(dayOf(at), { conversa: 0, automaticos: spent?.other ?? 0, memoria: spent?.compactor ?? 0, workers: spent?.subagent ?? 0, medidor: 0, mensagens: 0, ...noFriction(), turnos: 0, uteis: 0 });
  }
  if (account) for (const i of intervalsOf(history.filter(row => row.provider === account.provider), 'w7d')) { const day = on(i.to); if (day) day.medidor += i.points; }
  return {
    days,
    /** Adds one session file of the profile, whole and in order; an entry that a fork copied is counted once. */
    read(events: Iterable<RulerEvent>): void {
      const track = turnOwner(), delivered = deliveries();
      let ours = false, current: { turn: number; day?: Day; automatic: boolean; calls: number; useful: boolean } | undefined;
      const settle = () => { if (current?.day && current.automatic && current.calls) { current.day.turnos++; if (current.useful) current.day.uteis++; } };
      for (const event of events) {
        if (event.type === 'custom' && event.customType === 'optchat.profile') ours = event.data?.name === profile;
        if (!ours) continue;
        const { owner, turn } = track(event), automatic = isAutomatic(owner), useful = delivered(event), day = on(Date.parse(event.timestamp ?? '')), key = `${event.id}:${event.timestamp}`;
        if (turn !== current?.turn) { settle(); current = { turn, day, automatic, calls: 0, useful: false }; }
        current.automatic = automatic;
        if (useful) current.useful = true;
        if (event.type !== 'message' || !day || seen.has(key)) continue;
        seen.add(key);
        if (event.message?.role === 'assistant') {
          current.calls++;
          const call = account && toCall({ ...event.message, date: event.timestamp, role: 'main' }, NO_RATES);
          if (call && call.provider === account.provider) day[automatic ? 'automaticos' : 'conversa'] += weightedOf(call) / account.tokensPerPoint!;
        } else if (event.message?.role === 'user') {
          const words = typedWords(textOf(event.message.content as SessionEvent['content']));
          if (!words) continue;
          day.mensagens++;
          const cause = frictionOf(words);
          if (cause) day[cause]++;
        }
      }
      settle();
    },
  };
}

const COLUMNS = ['conversa', 'automáticos', 'memória', 'workers', 'soma', 'medidor', '| mensagens', 'cobrou', 'corrigiu', 'repetiu', 'atrito', 'pontos/msg', '| turnos autom.', 'úteis', '% úteis'];
const share = (n: number, of: number, margin: boolean) => of ? `${Math.round(100 * n / of)}%${margin ? ` ±${Math.round(196 * Math.sqrt(n / of * (1 - n / of) / of))}` : ''}` : '-';
function row(name: string, days: readonly Day[], pooled: boolean): string {
  const sum = (key: keyof Day) => days.reduce((n, d) => n + d[key], 0), points = (['conversa', 'automaticos', 'memoria', 'workers'] as const).map(key => sum(key) / days.length);
  const messages = sum('mensagens'), friction = days.reduce((n, d) => n + frictionTotal(d), 0);
  const cells = [...points, points.reduce((a, b) => a + b, 0), sum('medidor') / days.length].map(n => n.toFixed(1))
    .concat([messages, sum('cobrou'), sum('corrigiu'), sum('repetiu')].map(String), share(friction, messages, pooled), messages ? (sum('conversa') / messages).toFixed(3) : '-', String(sum('turnos')), String(sum('uteis')), share(sum('uteis'), sum('turnos'), pooled));
  return name.padEnd(12) + cells.map((cell, i) => cell.padStart(COLUMNS[i]!.length + 2)).join('');
}
/** The table: one row per day, then the full days pooled (today is still running), before and after `since` when given. Points are per day; the rest is the count of the period. */
export function rulerText(days: ReadonlyMap<string, Day>, today: string, since?: string): string {
  const full = [...days].filter(([day]) => day !== today), pooled = (name: string, of: typeof full) => of.length ? [row(`${name} (${of.length}d)`, of.map(([, d]) => d), true)] : [];
  return [' '.repeat(12) + COLUMNS.map(c => c.padStart(c.length + 2)).join(''), ...[...days].map(([day, d]) => row(day === today ? `${day}*` : day, [d], false)),
    ...since ? [...pooled('antes', full.filter(([day]) => day < since)), ...pooled('depois', full.filter(([day]) => day >= since))] : pooled('média', full),
    `* até agora, fora da média. Pontos: 1% da semana. Atrito: palavras digitadas por ele; ± é a margem de 95%.`].join('\n');
}
