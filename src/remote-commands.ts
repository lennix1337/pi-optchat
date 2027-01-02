import { brasiliaDayTime } from './quota-hold.ts';
import { readQuotaState } from './quota-health.ts';
import { accountLines, authTag, pointLines } from './quota-format.ts';
import type { Economy } from './quota-economy.ts';
import { roomiestAccount } from './wake-route.ts';
import type { WakeNowResult } from './heartbeat.ts';
import { asRecord } from './record.ts';
import { accountGroup } from './account.ts';
import { isFamily, modelId } from './model-family.ts';
import type { RemoteSupervision } from './remote-supervision.ts';
import { QUEUE_MODES, parseQueueMode, type QueueMode } from './queue-mode.ts';
export type { RemoteSupervision } from './remote-supervision.ts';

/**
 * Commands the operator sends from a remote channel (Slack today, any other channel later) and that the extension
 * answers itself, without a model turn: they cost nothing and answer even while the agent works. Each command returns
 * plain text with *bold* only, so every channel can show it as it is. Quota is the cached reading pi-multi-account
 * keeps; nothing here polls a provider. A model change selects the model through Pi, as `/model` does, so
 * pi-multi-account sees an ordinary user switch; one that changes the account waits for the operator's approval.
 */
export type ModelRef = { provider: string; id: string };
/** Current heartbeat state and rolling 24-hour wake budget for remote chat commands and Slack App Home. */
export interface HeartbeatStatus {
  paused: boolean;
  minutes: number;
  cap: number;
  usedToday: number;
  used24h: number;
  remaining24h: number;
  nextWakeAt?: number;
  report?: string;
}
export type { WakeNowResult };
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
  /** Reads heartbeat pause state, 24-hour wake budget, next wake time, and today's report. */
  heartbeatStatus?(): HeartbeatStatus | undefined;
  /** Persists `heartbeatPaused` and updates the heartbeat timer and App Home. */
  setHeartbeatPaused?(paused: boolean): HeartbeatStatus | undefined;
  /** Triggers an immediate guarded wake when idle, enabled, and quota allows. */
  wakeNow?(): Promise<WakeNowResult>;
  wakeRefusals?(ts: string): string;
  /** What happened since the operator's last message, from the profile's records. */
  recap?(): string;
  /** The sales now, as the mission's `Brief` command prints them; absent when the mission has none. */
  sales?(): Promise<string>;
  /** Starts remote OAuth re-authentication for an account (without a model turn). */
  login?(arg: string): CommandResult | Promise<CommandResult>;
  /** Zero-cost remote supervision for background subagents and managed shells. */
  supervision?: RemoteSupervision;
  /** Hides recent or matching entries from memory (`undo`) or restores the last hidden batch (`redo`). */
  memoryUndo?(action: 'undo' | 'redo', arg: string): string;
  /** Active mid-run delivery mode (`steer` or `followup`) for the current surface. */
  queueMode?(): QueueMode;
  /** Updates the mid-run delivery mode for the current surface and returns the mode now in force. */
  setQueueMode?(mode: QueueMode): QueueMode;
  /** Human-readable name of the current surface (e.g. `DM do Slack`, `canais do Slack`, `WhatsApp`). */
  queueSurface?(): string;
  /** Delivers a one-off message with an explicit delivery mode (`followup` or `steer`). */
  deliverQueued?(mode: QueueMode, text: string): CommandResult | Promise<CommandResult>;
  /** Answers an ephemeral read-only side question (`/btw` or `/side`) without altering session history or steering active runs. */
  sideQuestion?(question: string): Promise<string>;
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

/** `resolveModel`, on the account with the most quota left unless the query names the account. */
export function chooseModel(query: string, models: readonly ModelRef[], current: string | undefined, quota: unknown, now: number): ModelRef | string {
  const found = resolveModel(query, models, current);
  return typeof found === 'string' || query.trim().toLowerCase().startsWith(`${found.provider.toLowerCase()}/`) ? found : roomiestAccount(found, models, quota, now);
}

async function changeModel(state: CommandState, query: string): Promise<CommandResult> {
  const found = chooseModel(query, state.models(), state.model(), state.failover(), state.now());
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

async function runStopCommand(state: CommandState, arg: string): Promise<CommandResult> {
  if (!arg) {
    return {
      text: !state.abort
        ? 'Não consigo parar daqui nesta sessão.'
        : state.abort()
          ? '\u23f9 Parei o trabalho em andamento. Mande a próxima instrução quando quiser.'
          : 'Nada rodando agora; não havia o que parar.',
    };
  }
  if (!state.supervision) return { text: 'Parada direcionada de subagentes ou shells indisponível nesta sessão.' };
  const tokens = arg.trim().split(/\s+/);
  if (tokens.length === 1 && STOP_KINDS.has(tokens[0]!.toLowerCase())) {
    return { text: 'Informe o ID. Use *parar agente ID* ou *parar shell ID*.' };
  }
  if (tokens.length === 2) {
    const [kind, id] = tokens as [string, string];
    const normalized = kind.toLowerCase();
    if (normalized === 'agente' || normalized === 'agent' || normalized === 'subagente' || normalized === 'subagent') {
      return { text: await state.supervision.stopAgent(id) };
    }
    if (normalized === 'shell') {
      return { text: state.supervision.stopShell(id) };
    }
  }
  return { text: await state.supervision.stopTarget(tokens[0]!) };
}

async function runAgentsCommand(state: CommandState, arg: string): Promise<CommandResult> {
  const sup = state.supervision;
  if (!sup) return { text: 'Supervisão de subagentes indisponível nesta sessão.' };
  const tokens = arg ? arg.trim().split(/\s+/) : [];
  if (!tokens.length) return { text: sup.listAgents() };
  const sub = tokens[0]!.toLowerCase();
  if (sub === 'list' || sub === 'listar') return { text: sup.listAgents() };
  if (sub === 'info' || sub === 'ver') {
    const id = tokens[1];
    if (!id) return { text: 'Informe o ID do subagente. Ex: *agentes info ID* (mande *agentes* para listar).' };
    return { text: sup.agentInfo(id) };
  }
  if (sub === 'log' || sub === 'logs') {
    const id = tokens[1];
    if (!id) return { text: 'Informe o ID do subagente. Ex: *agentes log ID [limite] [tools]*.' };
    let limit: number | undefined;
    let tools = false;
    for (const extra of tokens.slice(2)) {
      if (/^\d{1,3}$/.test(extra)) limit = Number(extra);
      else if (extra.toLowerCase() === 'tools') tools = true;
    }
    return { text: sup.agentLog(id, { ...(limit !== undefined ? { limit } : {}), ...(tools ? { tools } : {}) }) };
  }
  if (sub === 'parar' || sub === 'pare' || sub === 'stop') {
    const id = tokens[1];
    if (!id) return { text: 'Informe o ID do subagente. Ex: *agentes parar ID* (mande *agentes* para listar).' };
    return { text: await sup.stopAgent(id) };
  }
  return { text: sup.agentInfo(tokens[0]!) };
}

function runShellsCommand(state: CommandState, arg: string): CommandResult {
  const sup = state.supervision;
  if (!sup) return { text: 'Supervisão de shells indisponível nesta sessão.' };
  const tokens = arg ? arg.trim().split(/\s+/) : [];
  if (!tokens.length) return { text: sup.listShells() };
  const sub = tokens[0]!.toLowerCase();
  if (sub === 'list' || sub === 'listar') return { text: sup.listShells() };
  if (sub === 'log' || sub === 'logs' || sub === 'poll' || sub === 'info' || sub === 'ver') {
    const id = tokens[1];
    if (!id) return { text: 'Informe o ID do shell. Ex: *shells log ID [linhas]* (mande *shells* para listar).' };
    const lines = tokens[2] && /^\d{1,3}$/.test(tokens[2]) ? Number(tokens[2]) : undefined;
    return { text: sup.shellLog(id, lines !== undefined ? { lines } : {}) };
  }
  if (sub === 'parar' || sub === 'pare' || sub === 'stop') {
    const id = tokens[1];
    if (!id) return { text: 'Informe o ID do shell. Ex: *shells parar ID* (mande *shells* para listar).' };
    return { text: sup.stopShell(id) };
  }
  return { text: sup.shellLog(tokens[0]!) };
}

function heartbeatLine(state: CommandState): string | undefined {
  const hb = state.heartbeatStatus?.();
  if (hb) {
    const mode = hb.paused ? 'pausado' : hb.minutes > 0 ? 'ativo' : 'desligado';
    const next = !hb.paused && hb.minutes > 0 && hb.nextWakeAt !== undefined ? ` · próximo ${brasiliaDayTime(hb.nextWakeAt)}` : '';
    return `*Heartbeat:* ${mode} · ${hb.remaining24h}/${hb.cap} wakes restantes em 24h${next}`;
  }
  if (state.proactivityPaused !== undefined) return `*Heartbeat:* ${state.proactivityPaused() ? 'pausado' : 'ativo'}`;
  return undefined;
}

function formatHeartbeatStatus(hb: HeartbeatStatus): string {
  const mode = hb.paused ? 'pausado' : hb.minutes > 0 ? `ativo (a cada ${hb.minutes} min)` : 'desligado';
  const todayLabel = hb.usedToday === 1 ? '1 wake hoje' : `${hb.usedToday} wakes hoje`;
  const lines = [
    `*Heartbeat:* ${mode}`,
    `Orçamento 24h: ${hb.remaining24h} de ${hb.cap} wakes restantes (${todayLabel}).`,
  ];
  if (!hb.paused && hb.minutes > 0 && hb.nextWakeAt !== undefined) {
    lines.push(`Próximo wake: ${brasiliaDayTime(hb.nextWakeAt)}.`);
  }
  const reportLines = hb.report ? hb.report.split('\n').slice(1).filter(line => line.trim()) : [];
  if (reportLines.length) lines.push(...reportLines);
  return lines.join('\n');
}

async function runHeartbeatCommand(state: CommandState, arg: string): Promise<CommandResult> {
  const sub = arg.trim().toLowerCase();
  if (!sub || sub === 'status' || sub === 'report') {
    const hb = state.heartbeatStatus?.();
    if (hb) return { text: formatHeartbeatStatus(hb) };
    if (state.proactivityPaused !== undefined) return { text: `*Heartbeat:* ${state.proactivityPaused() ? 'pausado' : 'ativo'}.` };
    return { text: 'Não consigo ler o heartbeat nesta sessão.' };
  }
  if (sub === 'pausar' || sub === 'pause' || sub === 'off' || sub === 'desligar') {
    if (!state.setHeartbeatPaused) return { text: 'Não consigo pausar o heartbeat nesta sessão.' };
    const hb = state.setHeartbeatPaused(true);
    if (!hb) return { text: 'Perfil indisponível para pausar o heartbeat.' };
    return { text: `⏸️ *Heartbeat pausado.* Wakes autônomos interrompidos até retomar. Orçamento 24h: ${hb.remaining24h} de ${hb.cap} wakes restantes.` };
  }
  if (sub === 'retomar' || sub === 'resume' || sub === 'on' || sub === 'ativar') {
    if (!state.setHeartbeatPaused) return { text: 'Não consigo retomar o heartbeat nesta sessão.' };
    const hb = state.setHeartbeatPaused(false);
    if (!hb) return { text: 'Perfil indisponível para retomar o heartbeat.' };
    const schedule = hb.nextWakeAt !== undefined
      ? ` Próximo wake: ${brasiliaDayTime(hb.nextWakeAt)}.`
      : hb.minutes <= 0 ? ' (intervalo desligado nas configurações).' : '';
    return { text: `▶️ *Heartbeat retomado.*${schedule} Orçamento 24h: ${hb.remaining24h} de ${hb.cap} wakes restantes.` };
  }
  if (sub === 'acordar' || sub === 'wake' || sub === 'now' || sub === 'agora') {
    if (!state.wakeNow) return { text: 'Não consigo acionar wake manual nesta sessão.' };
    const res = await state.wakeNow();
    if (!res.ok) return { text: res.text };
    return { text: `⚡ *Wake manual iniciado.* Orçamento 24h: ${res.remaining24h} de ${res.cap} wakes restantes.` };
  }
  return { text: `Opção "${arg}" não reconhecida. Use *heartbeat* [status|pausar|retomar|acordar].` };
}

function runQueueCommand(state: CommandState, arg: string): CommandResult {
  const valid = QUEUE_MODES.join(', ');
  const surface = state.queueSurface?.();
  const where = surface ? ` (${surface})` : '';
  const trimmed = arg.trim();
  if (!trimmed) {
    if (!state.queueMode) return { text: `Não consigo ler o modo da fila nesta sessão. Modos válidos: ${valid}.` };
    const current = state.queueMode();
    return { text: `*Fila${where}:* ${current} (modos válidos: ${valid}). Troque com *fila steer* ou *fila followup*.` };
  }
  const mode = parseQueueMode(trimmed);
  if (!mode) {
    return { text: `Modo "${trimmed}" inválido. Use *fila steer* ou *fila followup* (modos válidos: ${valid}).` };
  }
  if (!state.setQueueMode) return { text: 'Não consigo alterar o modo da fila nesta sessão.' };
  const applied = state.setQueueMode(mode);
  const detail = applied === 'followup'
    ? 'mensagens durante um turno entram na fila para o próximo turno'
    : 'mensagens durante um turno direcionam o turno atual';
  return { text: `*Fila${where}:* agora em *${applied}* (${detail}).` };
}

function runDeliveryOverrideCommand(state: CommandState, mode: QueueMode, arg: string): CommandResult | Promise<CommandResult> {
  const text = arg.trim();
  if (!text) {
    return mode === 'followup'
      ? { text: 'Informe a mensagem para enfileirar. Ex: *!depois <mensagem>* ou *!followup <mensagem>*.' }
      : { text: 'Informe a mensagem para direcionar o turno atual. Ex: *!desviar <mensagem>* ou *!steer <mensagem>*.' };
  }
  if (!state.deliverQueued) {
    return { text: mode === 'followup' ? 'Não consigo enfileirar mensagens nesta sessão.' : 'Não consigo direcionar mensagens nesta sessão.' };
  }
  return state.deliverQueued(mode, text);
}

export const REMOTE_COMMANDS: readonly RemoteCommand[] = [
  { name: 'recusas', aliases: [], summary: 'lista os assuntos recusados; *recusas ID* libera um', run: (state, arg) => ({ text: state.wakeRefusals?.(arg) ?? 'Não consigo ler as recusas nesta sessão.' }) },
  { name: 'resumo', aliases: ['recap', 'voltei'], summary: 'o que aconteceu desde sua última mensagem e o próximo passo', run: state => ({ text: state.recap?.() ?? 'Não consigo ler os registros nesta sessão.' }) },
  { name: 'status', aliases: ['estado'], summary: 'o que estou fazendo, modelo, conta e heartbeat atuais', run: state => ({ text: withSwitch(state, [state.activity(), modelLine(state), ...(heartbeatLine(state) ? [heartbeatLine(state)!] : [])]) }) },
  { name: 'heartbeat', aliases: ['proatividade', 'hb'], summary: 'status e orçamento 24h; *heartbeat pausar*, *retomar* ou *acordar*', run: (state, arg) => runHeartbeatCommand(state, arg) },
  {
    name: 'parar', aliases: ['pare', 'stop'], summary: 'interrompe o trabalho atual; *parar ID* para só um subagente ou shell',
    run: (state, arg) => runStopCommand(state, arg),
  },
  {
    name: 'agentes', aliases: ['agente', 'agents', 'agent', 'subagents', 'subagentes', 'workers', 'ajudantes'],
    summary: 'lista subagentes; *agentes info|log|parar ID* inspeciona ou para um',
    run: (state, arg) => runAgentsCommand(state, arg),
  },
  {
    name: 'shells', aliases: ['shell', 'jobs', 'poll'],
    summary: 'lista shells em segundo plano; *shells log|parar ID* vê a saída ou para um',
    run: (state, arg) => runShellsCommand(state, arg),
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
    name: 'undo', aliases: [], summary: 'oculta a última troca da memória; *undo N* ou *undo match <texto>*',
    available: state => !!state.memoryUndo,
    run: (state, arg) => ({ text: state.memoryUndo!('undo', arg) }),
  },
  {
    name: 'redo', aliases: [], summary: 'restaura o último lote ocultado da memória',
    available: state => !!state.memoryUndo,
    run: state => ({ text: state.memoryUndo!('redo', '') }),
  },
  {
    name: 'fila', aliases: ['queue'], summary: 'modo da fila (*steer* ou *followup*); *fila followup* troca',
    run: (state, arg) => runQueueCommand(state, arg),
  },
  {
    name: 'depois', aliases: ['followup', 'follow-up'], summary: 'enfileira uma mensagem para o próximo turno; *!depois <mensagem>*',
    run: (state, arg) => runDeliveryOverrideCommand(state, 'followup', arg),
  },
  {
    name: 'desviar', aliases: ['steer', 'tell'], summary: 'direciona o turno atual com uma mensagem; *!desviar <mensagem>*',
    run: (state, arg) => runDeliveryOverrideCommand(state, 'steer', arg),
  },
  {
    name: 'btw', aliases: ['side'], summary: 'pergunta paralela somente leitura sem entrar no histórico (*!btw <pergunta>* ou *!side <pergunta>*)',
    run: async (state, arg) => {
      const question = arg.trim();
      if (!question) return { text: 'Uso: *!btw <pergunta>* ou *!side <pergunta>* (somente leitura, sem interromper o trabalho atual nem entrar no histórico).' };
      if (!state.sideQuestion) return { text: 'Perguntas paralelas (/btw) indisponíveis nesta sessão.' };
      return { text: await state.sideQuestion(question) };
    },
  },
  {
    name: 'comandos', aliases: ['ajuda', 'help'], summary: 'esta lista',
    run: state => ({ text: ['*Comandos* (mande só a palavra):', ...REMOTE_COMMANDS.filter(c => c.available?.(state) ?? true).map(c => `• *${PREFIX_REQUIRED_COMMANDS.has(c.name) ? `!${c.name}` : c.name}*: ${c.summary}`)].join('\n') }),
  },
];


const TAKES_ARG = new Set(['modelo', 'thinking', 'recusas', 'login', 'heartbeat', 'undo', 'parar', 'agentes', 'shells', 'fila', 'depois', 'desviar', 'btw']);
const AGENT_SUBS = new Set(['list', 'listar', 'info', 'ver', 'log', 'logs', 'parar', 'pare', 'stop']);
const SHELL_SUBS = new Set(['list', 'listar', 'log', 'logs', 'poll', 'info', 'ver', 'parar', 'pare', 'stop']);
const STOP_KINDS = new Set(['agente', 'agent', 'subagente', 'subagent', 'shell']);

const isTargetId = (token: string) => token.length >= 4 && /^[a-f0-9]+(?:-[a-f0-9]+)*-?$/i.test(token);

function validCommandArg(name: string, tokens: readonly string[]): boolean {
  const subs = name === 'parar' ? STOP_KINDS : name === 'agentes' ? AGENT_SUBS : name === 'shells' ? SHELL_SUBS : undefined;
  if (!subs) return tokens.length === 1 || (name === 'login' && tokens.length === 2 && /^\d{1,2}$/.test(tokens[1]!));
  const sub = tokens[0]!.toLowerCase();
  if (tokens.length === 1) return subs.has(sub) || isTargetId(sub);
  if (!subs.has(sub) || !isTargetId(tokens[1]!) || sub === 'list' || sub === 'listar') return false;
  if (name === 'agentes') {
    if (sub === 'log' || sub === 'logs') {
      if (tokens.length > 4) return false;
      return tokens.slice(2).every(t => /^\d{1,3}$/.test(t) || t.toLowerCase() === 'tools');
    }
    return tokens.length === 2;
  }
  if (name === 'shells') {
    if (sub === 'log' || sub === 'logs' || sub === 'poll' || sub === 'info' || sub === 'ver') {
      return tokens.length === 2 || (tokens.length === 3 && /^\d{1,3}$/.test(tokens[2]!));
    }
  }
  return tokens.length === 2;
}

const PREFIX_REQUIRED_COMMANDS = new Set(['depois', 'desviar', 'btw']);
const SALES_QUESTION = /^(?:(?:rika|jarvis)[\s,:]+)?(?:como (?:que )?(?:esta[om]?|ta[om]?|estamos|andam?|foram) (?:de |a |o |as |os )?|(?:ja )?(?:(?:teve|saiu|rolou|caiu) )?(?:mais )?(?:alguma?|nova) |(?:ja )?(?:teve|saiu|rolou|caiu) |e (?:as|os) )(?:vendas?|compras?|anuncios?)(?: (?:hoje|agora|ate agora))?$/;
const UNDO_MATCH = /^\s*(?:(?:rika|jarvis)[\s,:]+)?[/!]?undo\s+(match(?:\s+[\s\S]+)?)\s*$/i;
const FREEFORM_DELIVERY = /^\s*(?:(?:rika|jarvis)[\s,:]+)?[/!](depois|followup|follow-up|desviar|steer|tell)(?:\s+([\s\S]*))?$/i;
const FREEFORM_DELIVERY_SLASH = /^\s*(?:(?:rika|jarvis)[\s,:]+)?[/!]?(depois|followup|follow-up|desviar|steer|tell)(?:\s+([\s\S]*))?$/i;
const SLASH_QUEUE = /^\s*(?:(?:rika|jarvis)[\s,:]+)?[/!](fila|queue)(?:\s+([\s\S]*))?$/i;
const SIDE_QUESTION = /^\s*(?:(?:rika|jarvis)[\s,:]+)?[/!](?:btw|side)(?:\s+([\s\S]+?))?\s*$/i;
const SIDE_QUESTION_SLASH = /^\s*(?:(?:rika|jarvis)[\s,:]+)?[/!]?(?:btw|side)(?:\s+([\s\S]+?))?\s*$/i;
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[?!.\s]+$/, '').replace(/\s+/g, ' ').trim();

/**
 * The command a whole message names (`status`, `/cota`, `Rika modelo`, `modelo sonnet`, `login claude 2`,
 * `agentes log abc123 15 tools`, `shells parar 9f8e7d`, `parar abc123`, `fila followup`, `/depois <msg>`, `/desviar <msg>`, `/btw <question>`),
 * or undefined for anything else. A question (`status?`) or a sentence stays a message to the agent, except a short one about sales
 * (`como estamos de vendas?`). `state` leaves out the commands this session cannot answer. Pass `{ slash: true }` for explicit `/optchat`
 * slash invocations so prefixless delivery and side commands keep working.
 */
export function remoteCommand(text: string, state?: CommandState, options?: { slash?: boolean }): { command: RemoteCommand; arg: string } | undefined {
  const trimmed = text.trim();
  const slash = options?.slash === true;
  const undoMatch = UNDO_MATCH.exec(trimmed);
  const freeform = undoMatch ? null : (slash ? FREEFORM_DELIVERY_SLASH : FREEFORM_DELIVERY).exec(trimmed);
  const slashQueue = undoMatch || freeform ? null : SLASH_QUEUE.exec(trimmed);
  const sideMatch = undoMatch || freeform || slashQueue ? null : (slash ? SIDE_QUESTION_SLASH : SIDE_QUESTION).exec(trimmed);
  const salesQuestion = !sideMatch && !undoMatch && !freeform && !slashQueue && SALES_QUESTION.test(plain(text));
  const match = undoMatch || freeform || slashQueue || sideMatch || salesQuestion ? null : /^\s*(?:(?:rika|jarvis)[\s,:]+)?[/!]?([a-zçãú-]+)(?:\s+([\w./:-]{1,80}(?:\s+[\w./:-]{1,80}){0,3}))?\s*$/i.exec(text);
  const word = undoMatch ? 'undo' : freeform ? freeform[1]!.toLowerCase() : slashQueue ? slashQueue[1]!.toLowerCase() : sideMatch ? 'btw' : salesQuestion ? 'vendas' : match?.[1]?.toLowerCase();
  const arg = undoMatch ? undoMatch[1]! : freeform ? (freeform[2] ?? '').trim() : slashQueue ? (slashQueue[2] ?? '').trim() : sideMatch ? (sideMatch[1] ?? '').trim() : match?.[2] ?? '';
  const command = word ? REMOTE_COMMANDS.find(c => c.name === word || c.aliases.includes(word)) : undefined;
  if (!command || command.available && !(state && command.available(state)) || (arg && !TAKES_ARG.has(command.name))) return undefined;
  if (match && PREFIX_REQUIRED_COMMANDS.has(command.name)) return undefined;
  if (arg && !undoMatch && !freeform && !slashQueue && !sideMatch) {
    const tokens = arg.split(/\s+/);
    if (!validCommandArg(command.name, tokens)) return undefined;
  }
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
