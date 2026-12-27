import { HOME_CHANNEL } from './slack-relay.ts';
import { HOME_INSTRUCTION, plainText } from './home-view.ts';

// external: Slack limits plain_text_input values and modal private_metadata to 3,000 characters.
export const MODAL_INPUT_MAX = 3000;
export const DISCARD_REASON_MAX = 2000;
export const PRIVATE_METADATA_MAX = 3000;

export const DRAFT_EDIT_MODAL = 'optchat_modal_draft_edit';
export const DRAFT_DISCARD_MODAL = 'optchat_modal_draft_discard';
export const PLAN_ADJUST_MODAL = 'optchat_modal_plan_adjust';
export const HOME_INSTRUCTION_MODAL = 'optchat_modal_home_instruction';

export const DRAFT_BODY_BLOCK = 'draft_body_block';
export const DRAFT_BODY_ACTION = 'draft_body';
export const DISCARD_REASON_BLOCK = 'discard_reason_block';
export const DISCARD_REASON_ACTION = 'discard_reason';
export const PLAN_CHANGES_BLOCK = 'plan_changes_block';
export const PLAN_CHANGES_ACTION = 'plan_changes';
export const HOME_INSTRUCTION_BLOCK = 'home_instruction_block';
export const HOME_INSTRUCTION_ACTION = 'home_instruction';

export type ModalMetadata = {
  channel: string;
  ts: string;
  id: string;
  title?: string;
};

export type ParsedModalSubmission =
  | { ok: true; kind: 'draft_edit'; metadata: ModalMetadata; body: string; viewId?: string }
  | { ok: true; kind: 'draft_discard'; metadata: ModalMetadata; reason: string; viewId?: string }
  | { ok: true; kind: 'plan_adjust'; metadata: ModalMetadata & { title: string }; changes: string; viewId?: string }
  | { ok: true; kind: 'home_instruction'; metadata: ModalMetadata; instruction: string; viewId?: string }
  | { ok: false; errors: Record<string, string> }
  | { ok: false; invalid: true };

export type ParsedModalClose = {
  kind: 'draft_edit' | 'draft_discard' | 'plan_adjust' | 'home_instruction';
  metadata: ModalMetadata;
  viewId?: string;
};

const SLACK_CHANNEL = /^[CDG][A-Z0-9]{2,20}$/;
const SLACK_DM = /^D[A-Z0-9]{2,20}$/;
const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;
const PLAN_ID = /^[0-9a-f]{8}$/;
const PLAN_TITLE = /^[^\n\r]{1,80}$/;
const ITEM_ID = /^[\w:-]{1,128}$/;
const ALLOWED_METADATA_KEYS = new Set(['channel', 'ts', 'id', 'title']);

type ModalKind = ParsedModalClose['kind'];

type SingleInputModalSpec = {
  callbackId: string;
  metadata: ModalMetadata;
  title: string;
  submit: string;
  blockId: string;
  actionId: string;
  label: string;
  maxLength: number;
  initialValue?: string;
  placeholder?: string;
};

type ModalFieldSpec = {
  kind: ModalKind;
  blockId: string;
  actionId: string;
  maxLength: number;
  requiredMessage: string;
  trim: boolean;
};

const MODAL_FIELDS = new Map<string, ModalFieldSpec>([
  [DRAFT_EDIT_MODAL, {
    kind: 'draft_edit',
    blockId: DRAFT_BODY_BLOCK,
    actionId: DRAFT_BODY_ACTION,
    maxLength: MODAL_INPUT_MAX,
    requiredMessage: 'Informe o corpo do e-mail.',
    trim: false,
  }],
  [DRAFT_DISCARD_MODAL, {
    kind: 'draft_discard',
    blockId: DISCARD_REASON_BLOCK,
    actionId: DISCARD_REASON_ACTION,
    maxLength: DISCARD_REASON_MAX,
    requiredMessage: 'Informe o motivo do descarte.',
    trim: true,
  }],
  [PLAN_ADJUST_MODAL, {
    kind: 'plan_adjust',
    blockId: PLAN_CHANGES_BLOCK,
    actionId: PLAN_CHANGES_ACTION,
    maxLength: MODAL_INPUT_MAX,
    requiredMessage: 'Informe o que você quer mudar no plano.',
    trim: true,
  }],
  [HOME_INSTRUCTION_MODAL, {
    kind: 'home_instruction',
    blockId: HOME_INSTRUCTION_BLOCK,
    actionId: HOME_INSTRUCTION_ACTION,
    maxLength: MODAL_INPUT_MAX,
    requiredMessage: 'Informe a instrução.',
    trim: true,
  }],
]);

function validMetadata(value: unknown): value is ModalMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_METADATA_KEYS.has(key)) return false;
  }
  const { channel, ts, id, title } = obj;
  if (typeof channel !== 'string' || (channel !== HOME_CHANNEL && !SLACK_CHANNEL.test(channel))) return false;
  if (typeof ts !== 'string' || !SLACK_TS.test(ts)) return false;
  if (typeof id !== 'string' || !ITEM_ID.test(id)) return false;
  if (title !== undefined && (typeof title !== 'string' || !PLAN_TITLE.test(title) || !title.isWellFormed())) return false;
  return true;
}

/** Encodes bounded modal private_metadata containing only channel, post timestamp, item ID, and optional title. */
export function encodeModalMetadata(metadata: ModalMetadata): string {
  const clean: ModalMetadata = {
    channel: metadata.channel,
    ts: metadata.ts,
    id: metadata.id,
    ...(metadata.title !== undefined ? { title: metadata.title } : {}),
  };
  if (!validMetadata(clean)) throw new Error('invalid_modal_metadata');
  const encoded = JSON.stringify(clean);
  if (encoded.length > PRIVATE_METADATA_MAX) throw new Error('modal_metadata_too_long');
  return encoded;
}

/** Decodes and validates modal private_metadata, returning undefined for malformed or oversized payloads. */
export function decodeModalMetadata(raw: unknown): ModalMetadata | undefined {
  if (typeof raw !== 'string' || !raw.length || raw.length > PRIVATE_METADATA_MAX) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  return validMetadata(parsed) ? parsed : undefined;
}

function buildSingleInputModal(spec: SingleInputModalSpec): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: spec.callbackId,
    notify_on_close: true,
    private_metadata: encodeModalMetadata(spec.metadata),
    title: plainText(spec.title),
    submit: plainText(spec.submit),
    close: plainText('Cancelar'),
    blocks: [
      {
        type: 'input',
        block_id: spec.blockId,
        label: plainText(spec.label),
        element: {
          type: 'plain_text_input',
          action_id: spec.actionId,
          multiline: true,
          ...(spec.initialValue !== undefined ? { initial_value: spec.initialValue } : {}),
          ...(spec.placeholder !== undefined ? { placeholder: plainText(spec.placeholder) } : {}),
          max_length: spec.maxLength,
        },
      },
    ],
  };
}

/** Builds the Block Kit modal view for editing a pending Gmail draft body. */
export function buildDraftEditModal(input: { channel: string; ts: string; id: string; body: string }): Record<string, unknown> {
  if (!SLACK_DM.test(input.channel) || !input.body.isWellFormed() || input.body.length > MODAL_INPUT_MAX) throw new Error('invalid_draft_modal');
  return buildSingleInputModal({
    callbackId: DRAFT_EDIT_MODAL,
    metadata: { channel: input.channel, ts: input.ts, id: input.id },
    title: 'Editar rascunho',
    submit: 'Salvar',
    blockId: DRAFT_BODY_BLOCK,
    actionId: DRAFT_BODY_ACTION,
    label: 'Corpo do e-mail',
    initialValue: input.body,
    maxLength: MODAL_INPUT_MAX,
  });
}

/** Builds the Block Kit modal view for discarding a pending Gmail draft with a reason. */
export function buildDraftDiscardModal(input: { channel: string; ts: string; id: string }): Record<string, unknown> {
  if (!SLACK_DM.test(input.channel)) throw new Error('invalid_draft_modal');
  return buildSingleInputModal({
    callbackId: DRAFT_DISCARD_MODAL,
    metadata: { channel: input.channel, ts: input.ts, id: input.id },
    title: 'Descartar rascunho',
    submit: 'Descartar',
    blockId: DISCARD_REASON_BLOCK,
    actionId: DISCARD_REASON_ACTION,
    label: 'Motivo do descarte',
    placeholder: 'Explique por que este rascunho não deve ser enviado',
    maxLength: DISCARD_REASON_MAX,
  });
}

/** Builds the Block Kit modal view for requesting changes to a proposed plan card. */
export function buildPlanAdjustModal(input: { channel: string; ts: string; id: string; title: string }): Record<string, unknown> {
  if (!SLACK_DM.test(input.channel) || !PLAN_ID.test(input.id) || !PLAN_TITLE.test(input.title)) throw new Error('invalid_plan_modal');
  return buildSingleInputModal({
    callbackId: PLAN_ADJUST_MODAL,
    metadata: { channel: input.channel, ts: input.ts, id: input.id, title: input.title },
    title: 'Ajustar plano',
    submit: 'Enviar ajustes',
    blockId: PLAN_CHANGES_BLOCK,
    actionId: PLAN_CHANGES_ACTION,
    label: 'O que mudar no plano?',
    placeholder: 'Descreva os ajustes desejados antes de implementar',
    maxLength: MODAL_INPUT_MAX,
  });
}

/** Builds the Block Kit modal view for submitting a custom instruction from App Home. */
export function buildHomeInstructionModal(input: { ts: string }): Record<string, unknown> {
  return buildSingleInputModal({
    callbackId: HOME_INSTRUCTION_MODAL,
    metadata: { channel: HOME_CHANNEL, ts: input.ts, id: HOME_INSTRUCTION },
    title: 'Nova instrução',
    submit: 'Enviar',
    blockId: HOME_INSTRUCTION_BLOCK,
    actionId: HOME_INSTRUCTION_ACTION,
    label: 'Instrução para o Jarvis',
    placeholder: 'Digite o que você quer pedir ao Jarvis',
    maxLength: MODAL_INPUT_MAX,
  });
}

/** Builds the synchronous Slack modal validation error ack payload. */
export function modalValidationAck(errors: Record<string, string>): Record<string, unknown> {
  return { response_action: 'errors', errors };
}

function readInput(view: Record<string, any>, blockId: string, actionId: string): unknown {
  return view.state?.values?.[blockId]?.[actionId]?.value;
}

function validateText(value: unknown, blockId: string, maxLength: number, requiredMessage: string): { value: string } | { errors: Record<string, string> } {
  if (typeof value !== 'string' || !value.trim()) return { errors: { [blockId]: requiredMessage } };
  if (!value.isWellFormed()) return { errors: { [blockId]: 'Texto inválido.' } };
  if (value.length > maxLength) return { errors: { [blockId]: `Máximo de ${maxLength} caracteres.` } };
  return { value };
}

function viewIdOf(view: Record<string, any>): string | undefined {
  return typeof view.id === 'string' && /^V[A-Z0-9]{2,32}$/.test(view.id) ? view.id : undefined;
}

function metadataMatchesKind(callbackId: string, metadata: ModalMetadata): boolean {
  if (callbackId === DRAFT_EDIT_MODAL || callbackId === DRAFT_DISCARD_MODAL) return SLACK_DM.test(metadata.channel) && metadata.title === undefined;
  if (callbackId === PLAN_ADJUST_MODAL) return SLACK_DM.test(metadata.channel) && PLAN_ID.test(metadata.id) && typeof metadata.title === 'string' && PLAN_TITLE.test(metadata.title);
  if (callbackId === HOME_INSTRUCTION_MODAL) return metadata.channel === HOME_CHANNEL && metadata.id === HOME_INSTRUCTION && metadata.title === undefined;
  return false;
}

function decodeModalView(view: unknown): { view: Record<string, any>; spec: ModalFieldSpec; metadata: ModalMetadata; viewId?: string } | undefined {
  if (!view || typeof view !== 'object') return undefined;
  const v = view as Record<string, any>;
  const callbackId = typeof v.callback_id === 'string' ? v.callback_id : '';
  const spec = MODAL_FIELDS.get(callbackId);
  const metadata = decodeModalMetadata(v.private_metadata);
  if (!spec || !metadata || !metadataMatchesKind(callbackId, metadata)) return undefined;
  const viewId = viewIdOf(v);
  return { view: v, spec, metadata, ...(viewId ? { viewId } : {}) };
}

/** Extracts and validates a built-in modal submission payload. */
export function parseModalSubmission(view: unknown): ParsedModalSubmission {
  const decoded = decodeModalView(view);
  if (!decoded) return { ok: false, invalid: true };
  const { spec, metadata, viewId } = decoded;
  const field = validateText(readInput(decoded.view, spec.blockId, spec.actionId), spec.blockId, spec.maxLength, spec.requiredMessage);
  if ('errors' in field) return { ok: false, errors: field.errors };
  const value = spec.trim ? field.value.trim() : field.value;
  const base = viewId ? { viewId } : {};
  switch (spec.kind) {
    case 'draft_edit':
      return { ok: true, kind: 'draft_edit', metadata, body: value, ...base };
    case 'draft_discard':
      return { ok: true, kind: 'draft_discard', metadata, reason: value, ...base };
    case 'plan_adjust':
      return { ok: true, kind: 'plan_adjust', metadata: metadata as ModalMetadata & { title: string }, changes: value, ...base };
    case 'home_instruction':
      return { ok: true, kind: 'home_instruction', metadata, instruction: value, ...base };
  }
}

/** Validates a built-in modal close payload (`view_closed`). */
export function parseModalClose(view: unknown): ParsedModalClose | undefined {
  const decoded = decodeModalView(view);
  if (!decoded) return undefined;
  return { kind: decoded.spec.kind, metadata: decoded.metadata, ...(decoded.viewId ? { viewId: decoded.viewId } : {}) };
}
