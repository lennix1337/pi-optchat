import { boundedText, object, optionalFields, positive } from '../contracts/validation.ts';
import { cardText, validHomeCard, type HomeCard } from './home-card.ts';
import { isSlackTs } from './slack-ids.ts';

/** App Home buttons, each queued as a word the session answers (approval buttons in the approval's thread). */
export type HomeAction = 'atualizar' | 'parar' | 'aprovar' | 'negar' | 'aprovar sessão';
export const HOME_ACTIONS: Readonly<Record<string, HomeAction>> = {
  optchat_home_refresh: 'atualizar',
  optchat_home_stop: 'parar',
  optchat_home_approve: 'aprovar',
  optchat_home_deny: 'negar',
  optchat_home_approve_session: 'aprovar sessão',
};
const HOME_APPROVAL_ACTION = /^(optchat_home_(?:approve|deny|approve_session))(?:_\d+)?$/;
/** Resolves an App Home button action_id, including per-row suffixed approval buttons. */
export function homeAction(actionId: unknown): HomeAction | undefined {
  if (typeof actionId !== 'string') return undefined;
  return HOME_ACTIONS[actionId] ?? HOME_ACTIONS[HOME_APPROVAL_ACTION.exec(actionId)?.[1] ?? ''];
}
/** An answer the operator taps under an item that waits on him: queued as his DM reply, the button's value. */
export const HOME_CHOICE = 'optchat_home_choice';
/** A button that only opens a link; Slack still reports the tap. */
export const HOME_OPEN = 'optchat_home_open';
/** A button that opens a modal to submit a free-text instruction from App Home. */
export const HOME_INSTRUCTION = 'optchat_home_instruction';
/** The Home's menus, each pick queued as the DM command that changes it (`modelo <provider/id>`, `thinking <level>`). */
export const HOME_SETTINGS: Readonly<Record<string, 'modelo' | 'thinking'>> = { optchat_home_model: 'modelo', optchat_home_thinking: 'thinking' };
export const SETTING_VALUE = /^[\w./:-]{1,80}$/;

export type HomeSettings = { model?: string; models: { value: string; label: string }[]; level?: string; levels?: readonly string[] };
/** One thing that waits on him: `title` is plain text, `text` what he needs to know to answer. */
export type HomeItem = { title: string; text?: string; choices?: string[]; url?: string; approval?: string; sessionAllow?: string };
/** The Home in the order he asks: is something down, did it sell, does something need him, what is Rika doing. Except for the titles, texts are Slack mrkdwn, already escaped. */
export type HomeBody = { down: string[]; card?: HomeCard; caption?: string; items: HomeItem[]; itemsTotal?: number; jarvis: string; done?: string; status: string; details: string[]; working: boolean; settings?: HomeSettings };

// external: Slack cuts a section at 3,000 characters and a button label at 75; a container takes 10 blocks.
const SECTION = 3000, LABEL = 75, ITEMS = 10;
const line = boundedText(SECTION), flag = (v: unknown) => typeof v === 'boolean';
const listOf = (max: number, rule: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.length <= max && v.every(rule);
const shaped = (schema: (v: unknown) => Parameters<typeof object>[1]) => (v: unknown) => { try { object(v, schema(v)); return true; } catch { return false; } };
const level = (v: unknown) => typeof v === 'string' && /^[a-z]{2,8}$/.test(v), setting = (v: unknown) => typeof v === 'string' && SETTING_VALUE.test(v);
const link = (v: unknown) => typeof v === 'string' && v.length <= SECTION && URL.canParse(v) && new URL(v).protocol === 'https:';
const item = shaped(v => ({ title: boundedText(160), ...optionalFields(v, { text: line, choices: listOf(4, boundedText(40)), url: link, approval: isSlackTs, sessionAllow: boundedText(150) }) }));
const settings = shaped(v => ({ models: listOf(100, shaped(() => ({ value: setting, label: boundedText(LABEL) }))), ...optionalFields(v, { model: setting, level, levels: listOf(7, level) }) }));
/** What the service accepts from the session. */
export const homeShape = (body: unknown) => {
  const itemsCount = body != null && typeof body === 'object' && Array.isArray((body as { items?: unknown }).items) ? (body as { items: unknown[] }).items.length : 0;
  return { down: listOf(20, line), items: listOf(ITEMS, item), jarvis: line, status: line, details: listOf(5, line), working: flag, ...optionalFields(body, { card: validHomeCard, caption: line, done: line, settings, itemsTotal: v => positive(v) && (v as number) >= itemsCount }) };
};

/** Text that Slack shows as written, never as a mention, a link or an entity. */
export const slackEscape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const BRASILIA_TIME = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
/**
 * `lead` and the age of a moment, which the phone itself writes ("lidos há 3 minutos"): as plain text it would stand still until the
 * next publication. external: Slack capitalizes `{ago}` when it opens the token ("lidos Há 3 minutos"), so the word before goes inside.
 */
export const slackAgo = (at: number, lead: string) => `<!date^${Math.floor(at / 1000)}^${lead} {ago}|${lead} às ${BRASILIA_TIME.format(at)}>`;

const DETAILS = 'PRs, tarefas marcadas e modelo';
export const plainText = (text: string) => ({ type: 'plain_text', text });
const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } }), header = (text: string) => ({ type: 'header', text: plainText(text) });
const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] });
const button = (action_id: string, label: string, extra: Record<string, unknown> = {}) => ({ type: 'button', action_id, value: action_id, text: plainText(label), ...extra });

function itemBlocks({ title, text, choices = [], url, approval, sessionAllow }: HomeItem, at: number, offline = false): unknown[] {
  const session = !offline && approval && sessionAllow ? [button(`optchat_home_approve_session_${at}`, 'Aprovar nesta sessão', {
    value: approval,
    confirm: { title: plainText('Liberar nesta sessão?'), text: plainText(`Libera só: ${sessionAllow}. Vale até a sessão reiniciar; qualquer outra chamada continua pedindo aprovação.`.slice(0, 300)), confirm: plainText('Liberar'), deny: plainText('Cancelar') },
  })] : [];
  const buttons = [
    ...!offline && approval ? [button(`optchat_home_approve_${at}`, 'Aprovar', { style: 'primary', value: approval }), ...session, button(`optchat_home_deny_${at}`, 'Negar', { style: 'danger', value: approval })] : [],
    ...url ? [button(`${HOME_OPEN}_${at}`, 'Abrir', { url })] : [],
    ...!offline ? choices.map((choice, i) => button(`${HOME_CHOICE}_${at}_${i}`, choice, { value: `Sobre "${title}": ${choice}` })) : [],
  ];
  return [section([`*${slackEscape(title)}*`, ...text ? [text] : []].join('\n')), ...buttons.length ? [{ type: 'actions', elements: buttons }] : []];
}

function settingBlocks({ models, model, levels = [], level }: HomeSettings): unknown[] {
  const option = (o: { value: string; label: string }) => ({ text: plainText(o.label), value: o.value });
  const select = (action_id: string, placeholder: string, options: HomeSettings['models'], current: string | undefined) => {
    const initial = options.find(o => o.value === current);
    return { type: 'static_select', action_id, placeholder: plainText(placeholder), options: options.map(option), ...initial ? { initial_option: option(initial) } : {} };
  };
  return models.length ? [{ type: 'actions', elements: [select('optchat_home_model', 'Modelo / conta', models, model), ...levels.length ? [select('optchat_home_thinking', 'Thinking', levels.map(l => ({ value: l, label: `Thinking ${l}` })), level)] : []] }] : [];
}

const STOP = button('optchat_home_stop', 'Parar', { style: 'danger', confirm: { title: plainText('Parar o trabalho?'), text: plainText('Interrompe o que estou fazendo agora, como Esc no terminal.'), confirm: plainText('Parar'), deny: plainText('Continuar') } });

/**
 * `image` is the uploaded card; without it the card goes out in words. `flat` lays the details open, for a client that refuses
 * the container block. `silentSince`: the session stopped reading its inbox then, so what it said about itself is old.
 */
export function homeBlocks(body: HomeBody, { image, flat, silentSince }: { image?: string | undefined; flat?: boolean; silentSince?: number } = {}): unknown[] {
  const offline = Boolean(silentSince);
  const { card, items } = body, total = Math.max(body.itemsTotal ?? items.length, items.length), down = [...silentSince ? [`🔴 *Rika parou de responder*, ${slackAgo(silentSince, 'último sinal')}`] : [], ...body.down];
  const details = [...body.details.map(section), ...!offline && body.settings ? settingBlocks(body.settings) : []];
  return [
    ...down.length ? [section(down.join('\n').slice(0, SECTION))] : [],
    ...card ? [image ? { type: 'image', slack_file: { id: image }, alt_text: cardText(card) } : section(slackEscape(cardText(card)))] : [],
    ...body.caption ? [context(body.caption)] : [],
    header(total ? `Precisa de você (${total})` : 'Precisa de você'), ...items.length ? items.flatMap((item, at) => itemBlocks(item, at, offline)) : [section('Nada esperando você.')],
    ...total > items.length ? [context(`e mais ${total - items.length}`)] : [],
    header('Rika'), section(silentSince ? '🔴 *Sem sinal*. O resto desta tela é de antes disso.' : body.jarvis), ...body.done ? [section(body.done)] : [],
    context(body.status),
    ...!details.length ? [] : flat ? [header(DETAILS), ...details] : [{ type: 'container', title: plainText(DETAILS), is_collapsible: true, default_collapsed: true, width: 'full', child_blocks: details }],
    { type: 'actions', elements: [button('optchat_home_refresh', 'Atualizar'), ...!silentSince ? [button(HOME_INSTRUCTION, 'Nova instrução')] : [], ...body.working && !silentSince ? [STOP] : []] },
  ];
}
