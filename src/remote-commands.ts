import { brasiliaDayTime } from './quota-hold.ts';
import { readQuotaState } from './quota-health.ts';
import { accountLines, authTag, pointLines } from './quota-format.ts';
import type { Economy } from './quota-economy.ts';
import { asRecord } from './record.ts';
import { accountGroup } from './account.ts';
import { isFamily, modelId } from './model-family.ts';

/**
 * Commands the operator sends from a remote channel (Slack today, any other channel later) and that the extension
 * answers itself, without a model turn: they cost nothing and answer even while the agent works. Each command returns
 * plain text with *bold* only, so every channel can show it as it is. Quota is the cached reading pi-multi-account
 * keeps; nothing here polls a provider. A model change selects the model through Pi, as `/model` does, so
 * pi-multi-account sees an ordinary user switch; one that changes the account waits for the operator's approval.
 */
export type ModelRef = { provider: string; id: string };
/** Compact routine snapshot returned by `GET /v1/routines` and routine mutation endpoints. */
export type RoutineSummary = {
  id: string;
  state: 'active' | 'paused';
  schedule?: unknown;
  nextRunAt: number | null;
  pausedReason: string | null;
  failures: number;
  lastRun?: { slot: string; at: number; status: string; detail: string | null } | null;
};
/** One execution record returned by `GET /v1/routines/:id/history`. */
export type RoutineRunSummary = {
  routineId: string;
  slot: string;
  at: number;
  status: string;
  jobId: string | null;
  missed: number;
  detail: string | null;
};
/** Outcome of `POST /v1/routines/:id/run`. */
export type RoutineManualRunResult = {
  status: 'claimed' | 'duplicate' | 'skipped_overlap';
  slot: string;
  jobId: string | null;
  detail?: string | null;
};
/** Routine management operations backed by the assistant `/v1/routines` API. */
export interface RoutineCommands {
  list(): Promise<readonly RoutineSummary[]>;
  history(id: string, limit?: number): Promise<readonly RoutineRunSummary[] | undefined>;
  pause(id: string): Promise<RoutineSummary | undefined>;
  resume(id: string): Promise<RoutineSummary | undefined>;
  runNow(id: string, key?: string): Promise<RoutineManualRunResult | undefined>;
}
export interface CommandState {
  /** The selected model, `provider/id`; with pi-multi-account the provider is the account. */
  model(): string | undefined;
  /** What the agent is doing now, in a line or two. */
  activity(): string;
  /** pi-multi-account's shared state (`provider-failover-state.json`), or `{}`. */
  failover(): unknown;
  now(): number;
  /** Models with usable credentials, and selecting one (false when Pi refused it). */
  models(): readonly ModelRef[];
  select(model: ModelRef): Promise<boolean>;
  /** Stops the run in progress, as Esc does in the terminal; false when nothing was running. */
  abort?(): boolean;
  /** The quota economy (points by kind of turn, pace), when the profile keeps a quota history; read-only and cached by the caller. */
  economy?(): Economy | undefined;
  /** The thinking level and the levels the selected model accepts, as `/thinking` in the terminal. */
  thinking?(): { level: string; levels: readonly string[] } | undefined;
  /** Sets it through Pi and answers the level now in force. */
  setThinking?(level: string): string;
  proactivityPaused?(): boolean;
  wakeRefusals?(ts: string): string;
  /** What happened since the operator's last message, from the profile's records. */
  recap?(): string;
  /** The sales now, as the mission's `Brief` command prints them; absent when the mission has none. */
  sales?(): Promise<string>;
  /** Starts remote OAuth re-authentication for an account (without a model turn). */
  login?(arg: string): CommandResult | Promise<CommandResult>;
  /** Routine management backed by the assistant `/v1/routines` API. */
  routines?: RoutineCommands;
}

/** A command's answer; `confirm` is an effect that runs only after the operator approves it. */
export type CommandResult = { text: string; choices?: readonly string[]; commands?: readonly string[]; dmOnly?: boolean; confirm?: { summary: string; apply: () => Promise<string> } };
export interface RemoteCommand { name: string; aliases: readonly string[]; summary: string; available?(state: CommandState): boolean; run(state: CommandState, arg: string): CommandResult | Promise<CommandResult> }

const refName = (m: ModelRef) => `${m.provider}/${m.id}`;

const quotaLines = (state: CommandState): string[] => accountLines(asRecord(state.failover()), state.now(), state.economy?.());

function lastSwitch(state: CommandState): string | undefined {
  const list = asRecord(state.failover()).lastSwitches;
  const last = Array.isArray(list) ? asRecord(list[0]) : {};
  if (typeof last.to !== 'string' || typeof last.at !== 'number') return undefined;
  return `última troca: ${last.to} (${brasiliaDayTime(last.at)})`;
}

const thinkingNote = (state: CommandState) => { const level = state.thinking?.()?.level; return level ? ` \u00b7 thinking ${level}` : ''; };
const modelLine = (state: CommandState) => `*Modelo:* ${state.model() ?? 'nenhum selecionado'}${thinkingNote(state)}`;
const withSwitch = (state: CommandState, lines: string[]) => [...lines, ...(lastSwitch(state) ? [lastSwitch(state)!] : [])].join('\n');
const MAX_LISTED = 40;

/**
 * The model `query` names: `provider/id` exactly; a family name (`sonnet`, `provider/sonnet`) as its newest version; else an
 * id or a unique part of one, first on the current account, then on any account. Returns the match or why there is none.
 */
export function resolveModel(query: string, models: readonly ModelRef[], current: string | undefined): ModelRef | string {
  const q = query.trim().toLowerCase();
  const exact = models.find(m => refName(m).toLowerCase() === q);
  if (exact) return exact;
  const account = current?.split('/')[0];
  const [, asked, family = ''] = /^(?:([^/]+)\/)?([a-z]+)$/.exec(q) ?? [];
  if (isFamily(family)) {
    const numbered = (provider: string) => Number(accountGroup(provider) !== provider);
    const providers = asked ? [asked] : [account ?? '', ...models.map(m => m.provider).sort((a, b) => numbered(a) - numbered(b))];
    for (const provider of providers) {
      const id = modelId(models, provider, family);
      const found = models.find(m => m.provider === provider && m.id === id);
      if (found) return found;
    }
  }
  for (const pool of [models.filter(m => m.provider === account), models]) {
    const id = pool.filter(m => m.id.toLowerCase() === q);
    if (id.length === 1) return id[0]!;
    const part = pool.filter(m => m.id.toLowerCase().includes(q));
    if (part.length === 1) return part[0]!;
    if (part.length > 1 && pool !== models) return `"${query}" serve para vários modelos desta conta: ${part.slice(0, 8).map(m => m.id).join(', ')}. Seja mais específico.`;
    if (part.length > 1) return `"${query}" serve para vários modelos: ${part.slice(0, 8).map(refName).join(', ')}. Use conta/modelo.`;
  }
  return `Nenhum modelo disponível com "${query}". Mande *modelos* para ver a lista.`;
}

async function changeModel(state: CommandState, query: string): Promise<CommandResult> {
  const found = resolveModel(query, state.models(), state.model());
  if (typeof found === 'string') return { text: found };
  const name = refName(found), current = state.model();
  if (name === current) return { text: `Já estou em ${name}.` };
  const apply = async () => await state.select(found) ? `Modelo trocado para *${name}*.` : `O Pi recusou ${name} (sem credencial válida?). Continuo em ${state.model() ?? 'nenhum'}.`;

  if (current?.split('/')[0] !== found.provider) {
    return { text: `Trocar para *${name}* muda a conta (de ${current?.split('/')[0] ?? 'nenhuma'} para ${found.provider}).`, confirm: { summary: `trocar o modelo para ${name} (troca de conta)`, apply } };
  }
  return { text: await apply() };
}

function changeThinking(state: CommandState, arg: string): CommandResult {
  const current = state.thinking?.();
  if (!current || !state.setThinking) return { text: 'Não consigo ler o nível de thinking nesta sessão.' };
  const accepted = current.levels.join(', ');
  if (!arg) return { text: `*Thinking:* ${current.level} (este modelo aceita: ${accepted}). Troque com *thinking high*.` };
  const level = arg.toLowerCase();
  if (!current.levels.includes(level)) return { text: `"${arg}" não serve para este modelo; ele aceita: ${accepted}.` };
  return { text: `Thinking agora em *${state.setThinking(level)}*.` };
}

const ROUTINE_ACTIONS = new Set(['historico', 'history', 'pausar', 'pause', 'retomar', 'resume', 'rodar', 'run']);

function formatRoutineLine(r: RoutineSummary): string {
  const status = r.state === 'active'
    ? `ativa${r.nextRunAt ? ` · próxima ${brasiliaDayTime(r.nextRunAt)}` : ''}`
    : `pausada${r.pausedReason ? ` (${r.pausedReason})` : ''}`;
  const last = r.lastRun ? ` · última: ${r.lastRun.status} (${brasiliaDayTime(r.lastRun.at)})` : '';
  return `• *${r.id}* · ${status}${last}`;
}

async function runRoutinesCommand(state: CommandState, arg: string): Promise<CommandResult> {
  if (!state.routines) return { text: 'Rotinas indisponíveis nesta sessão.' };
  const trimmed = arg.trim();
  if (!trimmed) {
    const list = await state.routines.list();
    if (!list.length) return { text: 'Nenhuma rotina configurada.' };
    const lines = list.slice(0, MAX_LISTED).map(formatRoutineLine);
    const more = list.length > MAX_LISTED ? [`e mais ${list.length - MAX_LISTED}`] : [];
    return { text: [`*Rotinas* (${list.length}):`, ...lines, ...more, 'Use *rotinas historico|pausar|retomar|rodar ID*.'].join('\n') };
  }
  const parts = trimmed.split(/\s+/);
  const sub = plain(parts[0] ?? '');
  const id = parts[1] ?? '';
  if (!id) return { text: `Informe o ID da rotina. Ex: *rotinas ${sub || 'pausar'} <id>*.` };
  if (sub === 'historico' || sub === 'history') {
    const runs = await state.routines.history(id, 10);
    if (!runs) return { text: `Rotina *${id}* não encontrada.` };
    if (!runs.length) return { text: `Sem execuções registradas para *${id}*.` };
    const lines = runs.map(run => `• ${brasiliaDayTime(run.at)} · *${run.status}* (${run.slot})${run.detail ? ` · ${run.detail}` : ''}`);
    return { text: [`*Histórico de ${id}*:`, ...lines].join('\n') };
  }
  if (sub === 'pausar' || sub === 'pause') {
    const updated = await state.routines.pause(id);
    return { text: updated ? `⏸️ Rotina *${updated.id}* pausada.` : `Rotina *${id}* não encontrada.` };
  }
  if (sub === 'retomar' || sub === 'resume') {
    const updated = await state.routines.resume(id);
    if (!updated) return { text: `Rotina *${id}* não encontrada.` };
    return { text: `▶️ Rotina *${updated.id}* retomada.${updated.nextRunAt ? ` Próxima execução: ${brasiliaDayTime(updated.nextRunAt)}.` : ''}` };
  }
  if (sub === 'rodar' || sub === 'run') {
    const run = await state.routines.runNow(id);
    if (!run) return { text: `Rotina *${id}* não encontrada.` };
    if (run.status === 'skipped_overlap') return { text: `⚠️ Rotina *${id}* já tem uma execução em andamento; execução manual ignorada.` };
    if (run.status === 'duplicate') return { text: `ℹ️ Execução manual da rotina *${id}* já estava registrada.` };
    return { text: `▶️ Execução manual da rotina *${id}* na fila (agenda regular inalterada).` };
  }
  return { text: 'Uso: *rotinas*, *rotinas historico <id>*, *rotinas pausar <id>*, *rotinas retomar <id>* ou *rotinas rodar <id>*.' };
}

export const REMOTE_COMMANDS: readonly RemoteCommand[] = [
  { name: 'recusas', aliases: [], summary: 'lista os assuntos recusados; *recusas ID* libera um', run: (state, arg) => ({ text: state.wakeRefusals?.(arg) ?? 'Não consigo ler as recusas nesta sessão.' }) },
  { name: 'resumo', aliases: ['recap', 'voltei'], summary: 'o que aconteceu desde sua última mensagem e o próximo passo', run: state => ({ text: state.recap?.() ?? 'Não consigo ler os registros nesta sessão.' }) },
  { name: 'status', aliases: ['estado'], summary: 'o que estou fazendo, modelo e conta atuais', run: state => ({ text: withSwitch(state, [state.activity(), modelLine(state)]) }) },
  {
    name: 'parar', aliases: ['pare', 'stop'], summary: 'interrompe o trabalho em andamento (como Esc no terminal)',
    run: state => ({ text: !state.abort ? 'Não consigo parar daqui nesta sessão.' : state.abort() ? '\u23f9 Parei o trabalho em andamento. Mande a próxima instrução quando quiser.' : 'Nada rodando agora; não havia o que parar.' }),
  },
  { name: 'vendas', aliases: ['anuncios', 'anúncios'], summary: 'vendas e anúncios agora', available: state => !!state.sales, run: async state => ({ text: await state.sales!() }) },
  { name: 'cota', aliases: ['cotas', 'quota'], summary: 'cota de cada conta (leitura em cache)', run: state => ({ text: ['*Cota* (leitura em cache):', ...pointLines(state.economy?.() ?? {}), ...quotaLines(state)].join('\n') }) },
  {
    name: 'modelo', aliases: ['model'], summary: 'modelo em uso; *modelo sonnet* troca (outra conta pede aprovação)',
    run: (state, arg) => arg ? changeModel(state, arg) : { text: withSwitch(state, [modelLine(state)]) },
  },
  { name: 'thinking', aliases: ['pensamento', 'pensar'], summary: 'nível de thinking; *thinking high* troca', run: (state, arg) => changeThinking(state, arg) },
  {
    name: 'modelos', aliases: ['models'], summary: 'modelos disponíveis por conta',
    run: state => {
      const all = state.models();
      if (!all.length) return { text: 'Nenhum modelo com credencial disponível.' };
      const by = new Map<string, string[]>();
      for (const m of all) by.set(m.provider, [...by.get(m.provider) ?? [], m.id]);
      const failover = state.failover();
      const recordedAuth = asRecord(asRecord(failover).authTypeByProvider);
      const lines = [...by].map(([provider, ids]) => {
        const raw = recordedAuth[provider];
        const tag = raw === 'oauth' || raw === 'api_key' ? authTag(raw) : '';
        return `• *${provider}*${tag}: ${ids.join(', ')}`;
      });
      return { text: ['*Modelos disponíveis*:', ...lines.slice(0, MAX_LISTED)].join('\n') };
    },
  },
  {
    name: 'login', aliases: ['relogin', 'auth'], summary: 'reconecta conta OAuth (ex: *login anthropic-account-2* ou *login claude 2*)',
    run: (state, arg) => state.login ? state.login(arg) : { text: 'Login remoto indisponível nesta sessão. Rode `/login` no terminal.' },
  },
  {
    name: 'rotinas', aliases: ['rotina', 'routines'], summary: 'lista rotinas; *rotinas historico|pausar|retomar|rodar ID*',
    run: (state, arg) => runRoutinesCommand(state, arg),
  },
  {
    name: 'comandos', aliases: ['ajuda', 'help'], summary: 'esta lista',
    run: state => ({ text: ['*Comandos* (mande só a palavra):', ...REMOTE_COMMANDS.filter(c => c.available?.(state) ?? true).map(c => `• *${c.name}*: ${c.summary}`)].join('\n') }),
  },
];


const TAKES_ARG = new Set(['modelo', 'thinking', 'recusas', 'login', 'rotinas']);

const SALES_QUESTION = /^(?:(?:rika|jarvis)[\s,:]+)?(?:como (?:que )?(?:esta[om]?|ta[om]?|estamos|andam?|foram) (?:de |a |o |as |os )?|(?:ja )?(?:(?:teve|saiu|rolou|caiu) )?(?:mais )?(?:alguma?|nova) |(?:ja )?(?:teve|saiu|rolou|caiu) |e (?:as|os) )(?:vendas?|compras?|anuncios?)(?: (?:hoje|agora|ate agora))?$/;
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[?!.\s]+$/, '').replace(/\s+/g, ' ').trim();

/**
 * The command a whole message names (`status`, `/cota`, `Rika modelo`, `modelo sonnet`, `login claude 2`, `rotinas rodar id`), or undefined
 * for anything else. A question (`status?`) or a sentence stays a message to the agent, except a short one about sales
 * (`como estamos de vendas?`). `state` leaves out the commands this session cannot answer.
 */
export function remoteCommand(text: string, state?: CommandState): { command: RemoteCommand; arg: string } | undefined {
  const match = /^\s*(?:(?:rika|jarvis)[\s,:]+)?[/!]?([a-zçãú]+)(?:\s+([\w./:çãáéíóúâêô-]{1,80}(?:\s+[\w.:-]{1,120})?))?\s*$/i.exec(text);
  const word = SALES_QUESTION.test(plain(text)) ? 'vendas' : match?.[1]?.toLowerCase(), arg = match?.[2] ?? '';
  const command = word ? REMOTE_COMMANDS.find(c => c.name === word || c.aliases.includes(word)) : undefined;
  if (!command || command.available && !(state && command.available(state)) || (arg && !TAKES_ARG.has(command.name))) return undefined;
  if (command.name === 'rotinas') {
    if (arg) {
      const [sub] = arg.split(/\s+/);
      if (!ROUTINE_ACTIONS.has(plain(sub ?? ''))) return undefined;
    }
    return { command, arg };
  }
  if (arg && !/^[\w./:-]{1,80}(?:\s+\d{1,2})?$/i.test(arg)) return undefined;
  if (/\s/.test(arg) && command.name !== 'login') return undefined;
  return { command, arg };
}

const FAMILY: Record<string, string> = { anthropic: 'Claude', 'openai-codex': 'Codex', openai: 'OpenAI', google: 'Gemini' };

function account(provider: string): { family: string; label: string } {
  const match = /^(.*?)-account-(\d+)$/.exec(provider), base = match?.[1] ?? provider;
  const family = FAMILY[base] ?? base;
  return { family, label: `${family} conta ${match?.[2] ?? '1'}` };
}

/** `anthropic-account-2/claude-opus-5-5` as "Opus 5.5 \u00b7 conta 2"; another family keeps its name on the account. */
export function modelName(ref: string | undefined): string {
  if (!ref) return 'nenhum selecionado';
  const slash = ref.indexOf('/'), provider = slash < 0 ? '' : ref.slice(0, slash), id = ref.slice(slash + 1);
  const claude = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id);
  const name = claude ? `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}.${claude[3]}` : id;
  if (!provider) return name;
  const { family, label } = account(provider);
  return `${name} \u00b7 ${claude && family === 'Claude' ? label.replace(/^Claude /, '') : label}`;
}

export function failoverReader(file: string): () => unknown { return () => readQuotaState(file); }
