import { brasiliaDayTime } from './pc-health.ts';
import { accounts, readQuotaState } from './quota-health.ts';
import { accountLines, authTag, authTypeOf, pointLines, resetText } from './quota-format.ts';
import { quotaWindows, type QuotaWindowRow } from './quota-history.ts';
import type { Economy } from './quota-economy.ts';
import { paceText, type PaceForecast } from './quota-pace.ts';
import { safeIdentifier } from './diagnostic-metadata.ts';
import { isCodexAccount, type CodexLogin, type CodexLogins } from './codex-home-login.ts';
import { asRecord } from './record.ts';

/**
 * Commands the operator sends from a remote channel (Slack today, any other channel later) and that the extension
 * answers itself, without a model turn: they cost nothing and answer even while the agent works. Each command returns
 * plain text with *bold* only, so every channel can show it as it is. Quota is the cached reading pi-multi-account
 * keeps; nothing here polls a provider. A model change selects the model through Pi, as `/model` does, so
 * pi-multi-account sees an ordinary user switch; one that changes the account waits for the operator's approval.
 */
export type ModelRef = { provider: string; id: string };
export interface CommandState {
  /** The selected model, `provider/id`; with pi-multi-account the provider is the account. */
  model(): string | undefined;
  /** What the agent is doing now, one line. */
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
  /** Settles pending memory summaries and refreshes the rendered memory view (without a model turn). */
  compact?(): Promise<string>;
}

/** A command's answer; `confirm` is an effect that runs only after the operator approves it. */
export type CommandResult = { text: string; choices?: readonly string[]; confirm?: { summary: string; apply: () => Promise<string> } };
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
 * The model `query` names: `provider/id` exactly, else an id or a unique part of one, first on the current account,
 * then on any account. Returns the match or why there is none.
 */
export function resolveModel(query: string, models: readonly ModelRef[], current: string | undefined): ModelRef | string {
  const q = query.trim().toLowerCase();
  const exact = models.find(m => refName(m).toLowerCase() === q);
  if (exact) return exact;
  const account = current?.split('/')[0];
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
    name: 'compactar', aliases: ['compact', 'resumir'], summary: 'compacta resumos pendentes da memória para liberar contexto',
    run: async state => ({ text: state.compact ? await state.compact() : 'Compactação remota indisponível nesta sessão.' }),
  },
  {
    name: 'login', aliases: ['relogin', 'auth'], summary: 'reconecta conta OAuth (ex: *login anthropic-account-2* ou *login claude 2*)',
    run: (state, arg) => state.login ? state.login(arg) : { text: 'Login remoto indisponível nesta sessão. Rode `/login` no terminal.' },
  },
  {
    name: 'comandos', aliases: ['ajuda', 'help'], summary: 'esta lista',
    run: state => ({ text: ['*Comandos* (mande só a palavra):', ...REMOTE_COMMANDS.filter(c => c.available?.(state) ?? true).map(c => `• *${c.name}*: ${c.summary}`)].join('\n') }),
  },
];


const TAKES_ARG = new Set(['modelo', 'thinking', 'recusas', 'login']);

const SALES_QUESTION = /^(?:jarvis[\s,:]+)?(?:como (?:que )?(?:esta[om]?|ta[om]?|estamos|andam?|foram) (?:de |a |o |as |os )?|(?:ja )?(?:(?:teve|saiu|rolou|caiu) )?(?:mais )?(?:alguma?|nova) |(?:ja )?(?:teve|saiu|rolou|caiu) |e (?:as|os) )(?:vendas?|compras?|anuncios?)(?: (?:hoje|agora|ate agora))?$/;
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[?!.\s]+$/, '').replace(/\s+/g, ' ').trim();

/**
 * The command a whole message names (`status`, `/cota`, `Jarvis modelo`, `modelo sonnet`, `login claude 2`), or undefined
 * for anything else. A question (`status?`) or a sentence stays a message to the agent, except a short one about sales
 * (`como estamos de vendas?`). `state` leaves out the commands this session cannot answer.
 */
export function remoteCommand(text: string, state?: CommandState): { command: RemoteCommand; arg: string } | undefined {
  const match = /^\s*(?:jarvis[\s,:]+)?[/!]?([a-zçãú]+)(?:\s+([\w./:-]{1,80}(?:\s+\d{1,2})?))?\s*$/i.exec(text);
  const word = SALES_QUESTION.test(plain(text)) ? 'vendas' : match?.[1]?.toLowerCase(), arg = match?.[2] ?? '';
  const command = word ? REMOTE_COMMANDS.find(c => c.name === word || c.aliases.includes(word)) : undefined;
  if (!command || command.available && !(state && command.available(state)) || (arg && !TAKES_ARG.has(command.name))) return undefined;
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





function loginText(login: CodexLogin | undefined, now: number, rejected: boolean): string {
  if (!login) return '⚠️ login ausente — refazer';
  if (login.type === 'api_key') return `${rejected ? '⚠️ chave recusada — atualizar · ' : ''}api_key · sem vencimento informado`;
  const expired = login.expires <= now;
  const warning = expired ? '⚠️ login vencido — refazer · ' : rejected ? '⚠️ login recusado — refazer · ' : '';
  return `${warning}oauth · ${login.maskedEmail ?? 'e-mail indisponível'} · ${expired ? 'venceu' : 'vence'} ${brasiliaDayTime(login.expires)} BRT`;
}

function knownCodexAccounts(state: CommandState, failover: Record<string, unknown>, logins?: CodexLogins): Set<string> {
  if (!logins) return new Set();
  const ids = [...logins.keys(), ...state.models().map(m => m.provider), state.model()?.split('/')[0] ?? ''];
  for (const key of ['usageByProvider', 'exhaustedUntilByProvider', 'authTypeByProvider', 'invalidatedByProvider']) ids.push(...Object.keys(asRecord(failover[key])));
  return new Set(ids.filter(id => safeIdentifier(id) && isCodexAccount(id)));
}

function codexQuotaLine(id: string, login: CodexLogin | undefined, now: number, rejected: boolean, entry: ReturnType<typeof accounts>[number] | undefined, meter: (id: string) => string): string {
  const quota = entry?.blockedUntil ? `: *esgotada* até ${brasiliaDayTime(entry.blockedUntil)}`
    : entry && !rejected ? ` ${meter(id)}` : login?.type === 'api_key' && !rejected ? ': sem limite de cota' : ': sem leitura de cota';
  return `• ${account(id).label} · ${loginText(login, now, rejected)}${quota}`;
}

function homeQuota(state: CommandState, logins?: CodexLogins): string[] {
  const failover = asRecord(state.failover()), usage = asRecord(failover.usageByProvider), now = state.now();
  const recordedAuth = asRecord(failover.authTypeByProvider);
  const tagOf = (id: string) => {
    const raw = recordedAuth[id];
    return raw === 'oauth' || raw === 'api_key' ? authTag(raw) : '';
  };
  const invalidated = asRecord(failover.invalidatedByProvider);
  const invalid = new Set(Object.keys(invalidated).filter(id => safeIdentifier(id) && invalidated[id] && typeof invalidated[id] === 'object'));
  const metered = accounts(failover, now);
  const economy = metered.length ? state.economy?.() : undefined;
  const meter = (id: string) => homeWindows(usage[id], now, economy?.accounts.find(e => e.provider === id)?.pace);
  const codexIds = knownCodexAccounts(state, failover, logins);
  const codexAccountRows = [...codexIds].sort().map(id => codexQuotaLine(id, logins?.get(id), now, invalid.has(id), metered.find(a => a.id === id), meter));
  const invalidIds = [...invalid].filter(id => !codexIds.has(id)).sort();
  const all = metered.filter(a => !invalid.has(a.id) && !codexIds.has(a.id));
  const apiOnlyIds = Object.keys(recordedAuth).filter(id => safeIdentifier(id) && recordedAuth[id] === 'api_key' && !invalid.has(id) && !codexIds.has(id) && !all.some(a => a.id === id)).sort();
  const families = new Map<string, typeof all>();
  for (const a of all) families.set(account(a.id).family, [...families.get(account(a.id).family) ?? [], a]);
  const lines = [...families].flatMap(([family, list]) => list.every(a => a.blockedUntil)
    ? [`• ${family} *esgotado* até ${brasiliaDayTime(Math.min(...list.map(a => a.blockedUntil!)))}`]
    : list.map(a => a.blockedUntil ? `• ${account(a.id).label}${tagOf(a.id)}: *esgotada* até ${brasiliaDayTime(a.blockedUntil)}` : `• ${account(a.id).label}${tagOf(a.id)} ${meter(a.id)}`));
  for (const id of apiOnlyIds) {
    lines.push(`• ${account(id).label} [API key]: sem limite de cota`);
  }
  for (const id of invalidIds) {
    const kind = authTypeOf(id, failover);
    lines.push(kind === 'api_key'
      ? `• ${account(id).label} [API key]: 🔐 *chave recusada* — atualize com \`/login\` no terminal`
      : `• ${account(id).label}${tagOf(id)}: 🔐 *login OAuth expirado* — mande *login ${id}*`);
  }
  return codexAccountRows.length || lines.length ? [...codexAccountRows, ...lines] : ['• sem leitura de cota ainda'];
}


const STALE_READING_MS = 3_600_000;





function homeWindows(usage: unknown, now: number, pace?: PaceForecast): string {
  const { w5h, w7d } = quotaWindows(usage), fetchedAt = asRecord(usage).fetchedAt;
  const live = (w?: QuotaWindowRow) => w && w.resetAt > now ? w : undefined;
  const text = (name: string, w?: QuotaWindowRow) => w ? live(w) ? `${name} ${Math.round(w.used)}% (renova ${resetText(w.resetAt, now, name === '7d')}${name === '7d' && pace ? ` \u00b7 ${paceText(pace)}` : ''})` : `${name} 0% (renovou)` : undefined;
  const fullest = Math.max(live(w5h)?.used ?? 0, live(w7d)?.used ?? 0);
  const old = typeof fetchedAt === 'number' && now - fetchedAt > STALE_READING_MS ? ` \u00b7 _leitura de ${brasiliaDayTime(fetchedAt)}_` : '';
  return `${usageBar(fullest)} ${[text('5h', w5h), text('7d', w7d)].filter(Boolean).join(' \u00b7 ')}${old}`;
}

/** Ten cells of use, so the phone compares accounts at a glance (`▰▰▰▱▱▱▱▱▱▱`). */
export function usageBar(used: number): string {
  const full = Math.max(0, Math.min(10, Math.round(used / 10)));
  return `\`${'\u25b0'.repeat(full)}${'\u25b1'.repeat(10 - full)}\``;
}

/**
 * The status block of the App Home: model, account and quota under what the agent is doing. With the Home's model menus
 * the model line only repeated what the menu right below shows (17/11), so it goes out only without them.
 */
export function homeStatus(state: CommandState, menus = false, logins?: CodexLogins): string {
  return [...state.proactivityPaused?.() ? ['⏸️ Proatividade pausada'] : [], ...menus ? [] : [`*Modelo:* ${modelName(state.model())}${thinkingNote(state)}`], '\ud83d\udd0b *Cota* (cache):', ...homeQuota(state, logins), '_Mande *comandos* na DM para ver o que posso responder na hora._'].join('\n');
}

export function failoverReader(file: string): () => unknown { return () => readQuotaState(file); }
