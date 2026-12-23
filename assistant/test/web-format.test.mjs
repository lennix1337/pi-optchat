import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  actorLabels,
  briefingReasonLabels,
  capabilityLabels,
  createTechnicalDetails,
  formatActor,
  formatArtifactOrigin,
  formatBriefingReason,
  formatCapability,
  formatNotificationCategory,
  formatNotificationReason,
  formatRevision,
  formatSourceKind,
  formatSourceName,
  formatUrgency,
  formatVoiceError,
  notificationCategoryLabels,
  sourceKindLabels,
  urgencyLabels,
} from '../web/src/format.js';

function fakeElement(tagName) {
  const node = {
    tagName: tagName.toUpperCase(),
    className: '',
    textContent: '',
    hidden: false,
    disabled: false,
    open: false,
    value: '',
    dataset: {},
    attributes: new Map(),
    children: [],
    listeners: new Map(),
    append(...items) {
      for (const item of items) this.children.push(typeof item === 'string' ? { tagName: '#TEXT', textContent: item, children: [] } : item);
    },
    replaceChildren(...items) { this.children = []; this.append(...items); },
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    getAttribute(name) { return this.attributes.get(name) ?? null; },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    querySelectorAll() { return []; },
    get childElementCount() { return this.children.length; },
  };
  return node;
}

function collectText(node, { skipDetails = false } = {}) {
  if (!node) return '';
  if (skipDetails && node.tagName === 'DETAILS') return '';
  const own = node.textContent ?? '';
  const childText = (node.children ?? []).map(child => collectText(child, { skipDetails })).join(' ');
  return `${own} ${childText}`.trim();
}

function findAll(node, predicate, out = []) {
  if (!node) return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, out);
  return out;
}

test('formatVoiceError maps every known voice error code without leaking raw English codes', () => {
  const knownCodes = [
    'voice_busy',
    'consent_requires_human_gesture',
    'not_recording',
    'stop_requires_human_gesture',
    'no_audio_to_retry',
    'retry_requires_human_gesture',
    'not_reviewing',
    'confirmation_requires_human_gesture',
    'transcript_invalid',
    'confirmation_required',
    'voice_sending',
    'voice_audio_too_long',
    'voice_audio_empty',
    'capture_failed',
    'panel busy',
    'coordination unavailable',
    'pending mutation',
    'request_401',
    'request_409',
  ];
  for (const code of knownCodes) {
    const message = formatVoiceError(new Error(code));
    assert.ok(message.length > 10, code);
    assert.equal(message.includes(code), false, `must not leak raw code ${code}: ${message}`);
    assert.equal(formatVoiceError(code), message);
  }
  assert.match(formatVoiceError({ message: 'unexpected', status: 401 }), /Sessão encerrada/);
  assert.match(formatVoiceError({ message: 'unexpected', status: 409 }), /estado da caixa mudou/);
  const fallback = formatVoiceError(new Error('raw_unknown_internal_error'));
  assert.equal(fallback.includes('raw_unknown_internal_error'), false);
  assert.match(fallback, /Nada foi enviado|nada foi enviado/i);
  assert.equal(formatVoiceError(null), fallback);
  assert.equal(formatVoiceError(undefined), fallback);
});

test('formatCapability maps all ten default setup slugs and falls back safely', () => {
  const defaultSlugs = ['service', 'agent-work', 'tasks', 'routines', 'memory', 'secrets', 'computer', 'email-briefing', 'calendar', 'alerts'];
  assert.deepEqual(Object.keys(capabilityLabels), defaultSlugs);
  for (const slug of defaultSlugs) {
    const label = formatCapability(slug);
    assert.ok(label.length > 0, slug);
    assert.notEqual(label, slug);
    assert.equal(label.includes(slug), false, `${slug} -> ${label}`);
  }
  assert.equal(formatCapability('email-briefing'), 'Resumo de e-mail');
  assert.equal(formatCapability('calendar'), 'Agenda');
  assert.equal(formatCapability('unknown-slug'), 'Outro recurso');
  assert.equal(formatCapability(null), 'Outro recurso');
});

test('formatUrgency, formatBriefingReason, and formatSourceName map briefing fields and fall back safely', () => {
  assert.deepEqual(Object.keys(urgencyLabels), ['urgent', 'normal', 'low']);
  assert.equal(formatUrgency('urgent'), 'Urgente');
  assert.equal(formatUrgency('normal'), 'Normal');
  assert.equal(formatUrgency('low'), 'Baixa');
  assert.equal(formatUrgency('other'), 'Normal');

  for (const [key, expected] of Object.entries(briefingReasonLabels)) {
    assert.equal(formatBriefingReason(key), expected);
  }
  assert.equal(formatBriefingReason('unknown_internal_reason'), 'Item do resumo');
  assert.equal(formatBriefingReason('Motivo escrito pelo operador'), 'Motivo escrito pelo operador');
  assert.equal(formatBriefingReason(''), 'Item do resumo');

  assert.equal(formatSourceName('tasks'), 'Tarefas locais');
  assert.equal(formatSourceName('task:t1'), 'Tarefas locais');
  assert.equal(formatSourceName('personal:mail'), 'E-mail (pessoal)');
  assert.equal(formatSourceName('dentai:calendar'), 'Agenda (DentAI)');
  assert.equal(formatSourceName('gmail:fixture:m1'), 'E-mail');
  assert.equal(formatSourceName('gmail:dentai:m1'), 'E-mail (DentAI)');
  assert.equal(formatSourceName('calendar:personal:e1'), 'Agenda (pessoal)');
  assert.equal(formatSourceName('source:personal:mail'), 'E-mail (pessoal)');
  assert.equal(formatSourceName('google'), 'Google');
  assert.equal(formatSourceName('custom_unknown'), 'Fonte externa');
  assert.equal(formatSourceName(null), 'Fonte externa');
});

test('formatNotificationCategory, formatNotificationReason, formatSourceKind, formatActor, formatArtifactOrigin, and formatRevision', () => {
  for (const [key, expected] of Object.entries(notificationCategoryLabels)) {
    assert.equal(formatNotificationCategory(key), expected);
  }
  assert.equal(formatNotificationCategory('unknown_category'), 'Aviso do sistema');

  assert.equal(formatNotificationReason('no_consent'), 'sem consentimento do canal');
  assert.equal(formatNotificationReason('burst'), 'agrupado por limite de avisos');
  assert.equal(formatNotificationReason('dispatch_in_flight'), 'envio em andamento');
  assert.equal(formatNotificationReason('unknown_reason'), 'detalhe técnico disponível');
  assert.equal(formatNotificationReason('Texto livre'), 'Texto livre');
  assert.equal(formatNotificationReason(null), '');

  for (const [key, expected] of Object.entries(sourceKindLabels)) {
    assert.equal(formatSourceKind(key), expected);
  }
  assert.equal(formatSourceKind('unknown'), 'Origem registrada');

  for (const [key, expected] of Object.entries(actorLabels)) {
    assert.equal(formatActor(key), expected);
  }
  assert.equal(formatActor('routine:morning'), 'Rotina automática');
  assert.equal(formatActor('slack:acc:u1'), 'Slack');
  assert.equal(formatActor('teams:acc:u1'), 'Teams');
  assert.equal(formatActor('fixture-worker'), 'Ambiente de teste');
  assert.equal(formatActor('unknown-actor'), 'Origem automática');

  assert.equal(formatArtifactOrigin('operator'), 'Produzido pelo operador');
  assert.equal(formatArtifactOrigin('draft-executor'), 'Produzido pelo executor de rascunhos');
  assert.equal(formatArtifactOrigin('routine:weekly'), 'Produzido por rotina automática');
  assert.equal(formatArtifactOrigin('fixture:hand-authored'), 'Produzido em ambiente de teste');
  assert.equal(formatArtifactOrigin('custom-producer'), 'Produzido localmente');

  assert.equal(formatRevision(4), 'revisão 4');
  assert.equal(formatRevision('bad'), 'revisão desconhecida');
});

test('createTechnicalDetails builds a collapsed disclosure and omits empty entries', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: fakeElement } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'document', original); else delete globalThis.document; });

  const details = createTechnicalDetails([
    { label: 'SHA-256', value: 'a'.repeat(64), code: true },
    { label: 'Vazio', value: '' },
    { label: 'Origem', value: 'fixture://x' },
  ]);
  assert.equal(details.tagName, 'DETAILS');
  assert.equal(details.open, false);
  assert.equal(details.children[0].tagName, 'SUMMARY');
  assert.equal(details.children[0].textContent, 'Detalhes técnicos');
  const dl = details.children[1];
  assert.equal(dl.tagName, 'DL');
  assert.equal(dl.children.length, 4);
  assert.equal(dl.children[1].children[0].tagName, 'CODE');
  assert.equal(dl.children[1].children[0].textContent, 'a'.repeat(64));
});

test('renderBriefing uses Portuguese labels in primary copy and keeps raw IDs/errors inside collapsed disclosures', async t => {
  const nodes = new Map();
  const querySelector = selector => {
    if (!nodes.has(selector)) nodes.set(selector, fakeElement('div'));
    return nodes.get(selector);
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: fakeElement, querySelector } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'document', original); else delete globalThis.document; });

  const { renderBriefing } = await import(`../web/src/briefing.js?test=${Date.now()}`);
  const root = fakeElement('div');
  renderBriefing(root, {
    kind: 'daily',
    localDate: '2026-10-29',
    timeZone: 'America/Sao_Paulo',
    createdAt: '2026-10-29T10:00:00Z',
    distractions: 2,
    sources: [{ sourceId: 'gmail:dentai', state: 'unavailable', error: 'token_revoked' }],
    items: [{
      itemId: 'i1',
      title: 'Responder cliente',
      urgency: 'urgent',
      reason: 'direct_question',
      uncertainty: 'high',
      sourceRef: 'gmail:dentai:msg-99',
      step: { kind: 'reply_draft', subject: 'Re: proposta', draftId: 'draft-xyz-789' },
    }],
    ruleEffects: [{ ruleId: 'rule-42', hidden: 1, reason: 'promoções' }],
  });

  const primary = collectText(root, { skipDetails: true });
  assert.match(primary, /E-mail \(DentAI\): indisponível/);
  assert.match(primary, /Urgente · Pergunta direta · incerteza alta/);
  assert.match(primary, /Rascunho local não enviado: Re: proposta/);
  assert.match(primary, /Regra de filtro ocultou 1 item · promoções/);
  for (const raw of ['gmail:dentai', 'token_revoked', 'direct_question', 'draft-xyz-789', 'rule-42', 'gmail:dentai:msg-99']) {
    assert.equal(primary.includes(raw), false, `primary text leaked ${raw}: ${primary}`);
  }

  const disclosures = findAll(root, n => n.tagName === 'DETAILS');
  assert.equal(disclosures.length, 3);
  for (const d of disclosures) assert.equal(d.open, false);
  const fullText = collectText(root, { skipDetails: false });
  for (const raw of ['gmail:dentai', 'token_revoked', 'direct_question', 'draft-xyz-789', 'rule-42', 'gmail:dentai:msg-99']) {
    assert.equal(fullText.includes(raw), true, `technical details must retain ${raw}`);
  }
});

test('voice-ui act() displays mapped Portuguese messages instead of raw English codes', async t => {
  const nodes = new Map();
  const querySelector = selector => {
    if (!nodes.has(selector)) nodes.set(selector, fakeElement('div'));
    return nodes.get(selector);
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: fakeElement, querySelector, activeElement: null } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'document', original); else delete globalThis.document; });

  const { startVoice, stopVoice } = await import(`../web/src/voice/voice-ui.js?format-test=${Date.now()}`);
  await startVoice(async () => ({ version: 1, state: 'available', languages: ['pt-BR'] }), async () => {});
  const onRecord = querySelector('#voice-record').listeners.get('click')[0];
  await onRecord({ isTrusted: false, type: 'click' });
  const status = querySelector('#voice-status').textContent;
  assert.equal(status.includes('consent_requires_human_gesture'), false, status);
  assert.match(status, /Clique diretamente no botão/);
  stopVoice();
});

test('artifacts view hides producerId, provenance, and 64-char SHA-256 hash inside collapsed Detalhes técnicos', async t => {
  const nodes = new Map();
  const querySelector = selector => {
    if (!nodes.has(selector)) nodes.set(selector, fakeElement('div'));
    return nodes.get(selector);
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: fakeElement, querySelector, activeElement: null } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'document', original); else delete globalThis.document; });

  const hash = 'a1b2c3d4'.repeat(8);
  const { startArtifacts, stopArtifacts } = await import(`../web/src/artifacts/artifacts.js?format-test=${Date.now()}`);
  startArtifacts(async () => ({
    artifacts: [{
      artifactId: 'art-1',
      artifactVersion: 1,
      type: 'document',
      review: 'not_reviewed',
      fileName: 'relatorio.md',
      producerId: 'draft-executor',
      provenance: 'fixture://t12/relatorio.md',
      hash,
    }],
    more: false,
  }));
  await new Promise(resolve => setTimeout(resolve, 10));

  const list = querySelector('#artifact-list');
  const primary = collectText(list, { skipDetails: true });
  assert.match(primary, /relatorio\.md/);
  assert.match(primary, /Produzido pelo executor de rascunhos/);
  for (const raw of ['draft-executor', 'fixture://t12/relatorio.md', hash]) {
    assert.equal(primary.includes(raw), false, `primary artifact text leaked ${raw}`);
  }
  const disclosures = findAll(list, n => n.tagName === 'DETAILS');
  assert.equal(disclosures.length, 1);
  assert.equal(disclosures[0].open, false);
  assert.equal(disclosures[0].children[0].textContent, 'Detalhes técnicos');
  const full = collectText(list, { skipDetails: false });
  for (const raw of ['draft-executor', 'fixture://t12/relatorio.md', hash]) {
    assert.equal(full.includes(raw), true, `technical details must retain ${raw}`);
  }
  stopArtifacts();
});

test('inspection view hides CLI filenames, hashes, IDs, and raw notification refs inside collapsed disclosures', async t => {
  const nodes = new Map();
  const querySelector = selector => {
    if (!nodes.has(selector)) nodes.set(selector, fakeElement('div'));
    return nodes.get(selector);
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: fakeElement, querySelector, activeElement: null } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'document', original); else delete globalThis.document; });

  const { startInspection, stopInspection } = await import(`../web/src/inspection.js?format-test=${Date.now()}`);
  const candidateHash = 'c'.repeat(64);
  const datasetHash = 'd'.repeat(64);
  startInspection(async () => ({
    learning: {
      current: { text: 'Preferência atual', revision: 2 },
      proposals: [{
        id: 'prop-99',
        profileId: 'local-prof',
        version: 3,
        state: 'measured',
        candidate: 'Texto candidato',
        candidateHash,
        measurement: { baseline: { score: 2, total: 3 }, candidate: { score: 3, total: 3 }, datasetId: 'ds-synthetic-1', datasetHash },
      }],
    },
    restored: [{ status: 'queued', title: 'Tarefa restaurada', revision: 5, taskId: 'task-hold-77' }],
    notices: [{ state: 'suppressed', category: 'task_needs_input', ref: 'note-ref-55', reason: 'no_consent' }],
  }));
  await new Promise(resolve => setTimeout(resolve, 10));

  for (const [selector, leaked, retained] of [
    ['#learning-content', ['prop-99', 'local-prof', candidateHash, 'ds-synthetic-1', datasetHash], ['prop-99', 'local-prof', candidateHash, 'ds-synthetic-1', datasetHash]],
    ['#restored-content', ['executor.mjs', 'task-hold-77'], ['executor.mjs restored/reconcile', 'task-hold-77']],
    ['#delivery-content', ['task_needs_input', 'note-ref-55', 'no_consent'], ['task_needs_input', 'note-ref-55', 'no_consent']],
  ]) {
    const root = querySelector(selector);
    const primary = collectText(root, { skipDetails: true });
    for (const raw of leaked) assert.equal(primary.includes(raw), false, `${selector} primary leaked ${raw}`);
    const disclosures = findAll(root, n => n.tagName === 'DETAILS');
    assert.ok(disclosures.length >= 1, selector);
    for (const d of disclosures) assert.equal(d.open, false);
    const full = collectText(root, { skipDetails: false });
    for (const raw of retained) assert.equal(full.includes(raw), true, `${selector} details must retain ${raw}`);
  }
  assert.match(collectText(querySelector('#delivery-content'), { skipDetails: true }), /Tarefa aguardando sua resposta/);
  stopInspection();
});
