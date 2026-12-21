import { PanelState, PanelLifecycle, ResponseQueue, ChannelArchive, DeclinedSources, setupLabels, coordinatedWrite, coordinatedVerify, mutationHash, coordinatedReplay, coordinatedDiscard, coordinatedDiscardIfAbsent, channelMark, deepLinkTask, taskLink, originalAccess, actions, attention, labels, subjectLabel } from './state.js';
import { startArtifacts, stopArtifacts } from './artifacts/artifacts.js';
import { startVoice, stopVoice, cancelVoiceCapture } from './voice/voice-ui.js';
import { startBriefing, stopBriefing } from './briefing.js';
import { startInspection, stopInspection } from './inspection.js';
import { focusOnTransition } from './focus.js';
import { createTechnicalDetails, formatActor, formatCapability, formatRevision, formatSourceKind } from './format.js';
import { announceStatus } from './live-region.js';
import { bulkActionForTask, bulkBatch, nextCardIndex, resolveKeyAction, summarizeSelection } from './triage.js';

const $ = selector => document.querySelector(selector);
let state;
let csrf;
let filter = 'attention';
let selectedTask;
let lifecycle;
let timer;
let syncing = false;
let connectionState = 'connecting';
let announcedEvidenceTask;
let announcedEvidenceEmpty;
let mutationPending = false;
let verifying = false;
let verifiedAbsentRequestId = null;
let pendingReason = '';
let draining = false;
let archive;
let declined;
let activeView = 'tasks';
const initializedViews = new Set();
let setupGeneration = 0;
const queue = new ResponseQueue();
const selectedIds = new Set();
let searchQuery = '';
let searchResults = null;
let searchTimer;
let searchController;
let searchLoading = false;
let lastVisibleEligible = [];
let lastSelectionSummary = { eligible: [], archivable: [], dismissible: [], selectedCount: 0, allSelected: false, partiallySelected: false };

const prompts = new Map();
const uncertain = () => Boolean(lifecycle?.marker);
let renderedKey;
const channelId = `panel-${crypto.randomUUID()}`;
const EVIDENCE_INTRO = 'Selecione “Ver fontes” em uma tarefa. Consultar não aprova nem resolve nada.';
const VIEW_HEADINGS = {
  tasks: '#page-heading',
  briefing: '#briefing-heading',
  artifacts: '#artifacts-heading',
  voice: '#voice-heading',
  setup: '#setup-heading',
};
const FILTER_LABELS = {
  attention: 'Precisa de você',
  active: 'Em andamento',
  all: 'Todas as tarefas',
  archive: 'Arquivo',
};
const narrowQuery = window.matchMedia?.('(max-width: 600px)');

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
const refreshAction = { label: 'Atualizar', onClick: () => { void sync(true); } };
const verifyAction = { label: 'Verificar', recovery: 'verify', onClick: () => { void verifyPending({ manual: true }); } };
function showMismatchNotice(marker, unverifiable = false, prefix = '') {
  const message = prefix + (unverifiable
    ? 'O serviço gravou uma ação com este identificador antes da atualização e não guarda como conferi-la. Não sei dizer se foi esta ação pendente. Confira a caixa e descarte o aviso.'
    : 'O serviço usou o identificador desta ação pendente para outra operação. A ação pendente NÃO foi aplicada. Verifique de novo ou descarte o aviso.');
  notice(message, [
    verifyAction,
    { label: 'Descartar aviso', recovery: 'dismiss', onClick: () => { void dismissMismatch(marker, unverifiable); } },
  ]);
}
function notice(message, actionOrActions) {
  const box = $('#notice');
  if (!message) {
    box.replaceChildren();
    return;
  }
  const nodes = [el('p', message, 'notice-message')];
  const list = (Array.isArray(actionOrActions) ? actionOrActions : [actionOrActions])
    .filter(item => item?.label && typeof item.onClick === 'function');
  if (list.length) {
    const group = el('div', undefined, 'notice-actions');
    for (const action of list) {
      const button = el('button', action.label, action.primary ? 'notice-action primary' : 'notice-action');
      button.type = 'button';
      if (action.recovery) button.dataset.recoveryAction = action.recovery;
      button.addEventListener('click', action.onClick);
      group.append(button);
    }
    nodes.push(group);
  }
  box.replaceChildren(...nodes);
}
function failureReason(error) {
  if (error?.status >= 500) return `erro interno do serviço (HTTP ${error.status})`;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'tempo esgotado aguardando resposta';
  return 'falha de conexão';
}
function showAbsentRecoveryNotice(marker) {
  const canReplay = Boolean(marker?.path && marker?.payload);
  const recoveryActions = [];
  if (canReplay) recoveryActions.push({ label: 'Tentar novamente', primary: true, recovery: 'retry', onClick: () => { void replayPending(marker); } });
  recoveryActions.push({ label: 'Descartar', recovery: 'discard', onClick: () => { void discardPending(marker); } });
  notice(
    canReplay
      ? 'A ação ainda não foi salva no serviço. Tentar novamente reutiliza a mesma identificação e não duplica a ação. Descartar pede ao serviço que cancele o envio original: o painel só libera os controles depois que o serviço confirmar o cancelamento ou informar que a ação já foi aplicada.'
      : 'A ação ainda não foi salva no serviço, mas o envio original pode terminar depois. Verifique de novo antes de descartar e refazer a ação, para não duplicá-la.',
    recoveryActions,
  );
}
function showUncertainNotice(reason = pendingReason) {
  if (verifiedAbsentRequestId && lifecycle?.marker?.requestId === verifiedAbsentRequestId) {
    showAbsentRecoveryNotice(lifecycle.marker);
    return;
  }
  const detail = reason ? ` (${reason})` : '';
  notice(`Resultado não confirmado${detail}. Verifique no serviço se a ação foi salva antes de tentar novamente.`, verifyAction);
}
class RequestError extends Error {
  constructor(status, body) { super(`request_${status}`); this.status = status; this.body = body; }
}
async function request(path, body, { signal } = {}) {
  const timeout = AbortSignal.timeout(path === '/web/api/voice/transcribe' ? 150_000 : 8000);
  const options = { credentials: 'same-origin', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers = { 'content-type': 'application/json', 'x-assistant-csrf': csrf ?? '' };
    options.body = JSON.stringify(body);
  }
  const res = await fetch(path, options);
  const value = await res.json();
  if (!res.ok) throw new RequestError(res.status, value);
  return value;
}
function syncFilterDrawer() {
  const drawer = $('#filter-drawer');
  if (drawer && narrowQuery) drawer.open = !narrowQuery.matches;
}
function updateFilterSummary(attentionCount = $('#attention-count')?.textContent ?? '0') {
  const summary = $('#filter-summary');
  if (!summary) return;
  const parts = [FILTER_LABELS[filter] ?? 'Tarefas'];
  if (filter === 'attention') parts[0] = `${parts[0]} (${attentionCount})`;
  const project = $('#project')?.value;
  const channel = $('#channel')?.value;
  if (project) parts.push(project);
  if (channel) parts.push(subjectLabel(channel));
  summary.textContent = `Filtros · ${parts.join(' · ')}`;
}
function applyView(view) {
  activeView = Object.hasOwn(VIEW_HEADINGS, view) ? view : 'tasks';
  document.querySelectorAll('#workspace-nav [data-view]').forEach(button => {
    if (button.dataset.view === activeView) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  document.querySelectorAll('[data-view-panel]').forEach(panel => {
    panel.hidden = panel.dataset.viewPanel !== activeView;
  });
}
function activateView(view, { focus = true } = {}) {
  if (activeView === 'voice' && view !== 'voice') cancelVoiceCapture();
  applyView(view);
  if (state && activeView === 'setup') {
    void showSetup();
    startInspection(request);
  } else if (state && activeView !== 'tasks' && !initializedViews.has(activeView)) {
    initializedViews.add(activeView);
    if (activeView === 'briefing') startBriefing(request);
    else if (activeView === 'artifacts') startArtifacts(request);
    else if (activeView === 'voice') {
      void startVoice(request, async ({ text }) => {
        if (uncertain() || mutationPending) throw new Error('panel busy');
        await mutate('/web/api/tasks', { title: text, channelId: 'Voz' });
      });
    }
  }
  if (focus) focusOnTransition({ target: $(VIEW_HEADINGS[activeView]), fallback: $('#page-heading') });
}
function signedOut() {
  clearTimeout(timer); clearTimeout(searchTimer); searchController?.abort(); searchController = undefined;
  state = undefined; csrf = undefined; prompts.clear(); selectedIds.clear();
  searchQuery = ''; searchResults = null; searchLoading = false; lastVisibleEligible = [];
  setupGeneration++; initializedViews.clear();
  filter = 'attention'; selectedTask = undefined; renderedKey = undefined;
  verifying = false; verifiedAbsentRequestId = null; pendingReason = '';
  connectionState = 'connecting'; announcedEvidenceTask = undefined; announcedEvidenceEmpty = undefined;
  stopArtifacts(); stopVoice(); stopBriefing(); stopInspection();
  applyView('tasks'); updateFilters();
  $('#workspace').hidden = true; $('#logout').hidden = true; $('#login').hidden = false;
  $('#task-list').replaceChildren(); $('#evidence-list').replaceChildren();
  $('#evidence-intro').textContent = EVIDENCE_INTRO;
  $('#more').hidden = true; $('#more-events').hidden = true;
  $('#project').replaceChildren(new Option('Todos os projetos', ''));
  $('#project').value = ''; $('#project').hidden = true; $('#project-field').hidden = true;
  $('#channel').replaceChildren(new Option('Todos os assuntos', ''));
  $('#channel').value = ''; $('#archive-channel').hidden = true;
  $('#attention-count').textContent = '0'; updateFilterSummary('0');
  $('#setup-list').replaceChildren(); $('#capability-list').replaceChildren(); $('#fleet-list').replaceChildren();
  $('#setup-status').textContent = ''; $('#fleet-status').textContent = '';
  $('#search').value = ''; $('#search-clear').hidden = true; $('#search-status').textContent = ''; $('#bulk-bar').hidden = true;
  focusOnTransition({ target: $('#login-heading') });
}
async function start(session) {
  csrf = session.csrf; state = new PanelState(session.profileId);
  lifecycle = new PanelLifecycle(session.profileId, localStorage);
  archive = new ChannelArchive(session.profileId, localStorage);
  declined = new DeclinedSources(session.profileId, localStorage);
  setupGeneration++; initializedViews.clear(); prompts.clear();
  filter = 'attention'; selectedTask = undefined; renderedKey = undefined;
  verifying = false; verifiedAbsentRequestId = null; pendingReason = '';
  connectionState = 'connecting'; announcedEvidenceTask = undefined; announcedEvidenceEmpty = undefined;
  applyView('tasks'); updateFilters(); syncFilterDrawer(); updateFilterSummary('0');
  $('#login').hidden = true; $('#workspace').hidden = false; $('#logout').hidden = false;
  $('#profile').textContent = `Perfil ${session.profileId} · serviço local`;
  selectedIds.clear();
  searchQuery = ''; searchResults = null; searchLoading = false; lastVisibleEligible = [];
  $('#search').value = ''; $('#search-clear').hidden = true; $('#search-status').textContent = ''; $('#bulk-bar').hidden = true;
  $('#create-form button').disabled = uncertain();
  if (uncertain()) showUncertainNotice();
  await sync(true);
  if (!openDeepLink()) focusOnTransition({ target: $('#page-heading') });
}
async function sync(manual = false) {
  if (!state || syncing) return;
  syncing = true; clearTimeout(timer);
  try {
    const page = await request('/web/api/tasks?limit=100');
    for (const task of page.tasks) state.upsert(task);
    state.seedChannels(page.channels);
    lifecycle.pollPage(page.nextCursor);
    await events();
    const verified = uncertain() ? await verifyPending({ manual: false }) : false;
    if (manual && !uncertain() && !verified) notice('');
    $('#create-form button').disabled = uncertain() || mutationPending;
    $('#connection').textContent = `Atualizado às ${new Date().toLocaleTimeString('pt-BR')} · evento ${state.after}`;
    const previousConnection = connectionState;
    connectionState = 'online';
    if (uncertain() && previousConnection === 'offline') showUncertainNotice();
    if (previousConnection === 'offline') announceStatus('Conexão restabelecida com o serviço local.', { politeness: 'polite' });
    else if (manual && previousConnection === 'online') announceStatus('Caixa atualizada.', { politeness: 'polite' });
    render();
    void drainQueue();
  } catch (error) {
    if (error.status === 401) { signedOut(); notice('Sessão encerrada. Entre novamente.'); }
    else {
      const previousConnection = connectionState;
      connectionState = 'offline';
      $('#connection').textContent = 'Sem conexão · estado pode estar desatualizado';
      notice('Não foi possível atualizar. Nenhuma ação será reenviada automaticamente.', refreshAction);
      if (previousConnection !== 'offline' || manual) announceStatus('Sem conexão · estado pode estar desatualizado', { politeness: 'assertive' });
    }
  } finally {
    syncing = false;
    $('#more').disabled = false;
    if (state) timer = setTimeout(() => sync(), 5000);
  }
}
async function events() {
  const entries = await request(`/web/api/events?after=${state.after}&limit=100`);
  state.apply(entries);
  $('#more-events').hidden = entries.length < 100;
  renderEvidence();
}
function projectOptions() {
  const field = $('#project-field');
  const select = $('#project');
  const selected = select.value;
  const projects = [...new Set(state.projects.values())].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const options = [new Option('Todos os projetos', ''), ...projects.map(name => new Option(name, name))];
  select.replaceChildren(...options);
  select.value = projects.includes(selected) ? selected : '';
  const empty = projects.length === 0;
  select.hidden = empty;
  if (field) field.hidden = empty;
}
function channelOptions() {
  const select = $('#channel'); const selected = select.value;
  const channels = [...new Set(state.channels.values())].sort();
  const archived = channels.filter(name => archive.has(name));
  const options = [new Option('Todos os assuntos', ''), ...channels.filter(name => !archive.has(name)).map(name => new Option(subjectLabel(name), name))];
  if (archived.length) {
    const group = document.createElement('optgroup'); group.label = 'Assuntos arquivados';
    group.append(...archived.map(name => new Option(subjectLabel(name), name))); options.push(group);
  }
  select.replaceChildren(...options);
  if (channels.includes(selected)) select.value = selected;
  const toggle = $('#archive-channel');
  toggle.hidden = !select.value;
  toggle.textContent = archive.has(select.value) ? 'Restaurar assunto' : 'Arquivar assunto';
}
function cardSignature(task, last) {
  const channel = state.channels.get(task.taskId) ?? '';
  const project = state.projects.get(task.taskId) ?? '';
  const promptKey = `${task.taskId}:${task.revision}`;
  const promptEntry = task.status === 'needs_input' ? (prompts.get(promptKey) ?? null) : null;
  const promptSignature = promptEntry
    ? [promptEntry.status, promptEntry.status === 'ready' ? (promptEntry.prompt?.options ?? null) : null]
    : null;
  const draft = task.status === 'needs_input' ? lifecycle.draft(task) : null;
  const queued = task.status === 'needs_input'
    ? queue.pending().filter(item => item.taskId === task.taskId).map(item => item.id)
    : [];
  return JSON.stringify([
    task.revision,
    task.inputRevision,
    task.status,
    task.title,
    task.verification,
    task.sourceEventId,
    channel,
    project,
    last?.sequence ?? 0,
    last?.observedAt ?? '',
    last?.source?.actorId ?? '',
    last?.evidence?.reference ?? '',
    uncertain(),
    mutationPending,
    selectedIds.has(task.taskId),
    promptSignature,
    draft ? [draft.revision, draft.inputRevision] : null,
    queued,
  ]);
}
function findByFocusKey(container, focusKey) {
  if (!container || !focusKey) return null;
  for (const node of container.querySelectorAll('[data-focus-key]')) {
    if (node.dataset.focusKey === focusKey) return node;
  }
  return null;
}
function updateBulkBar(summary) {
  lastSelectionSummary = summary;
  lastVisibleEligible = summary.eligible;
  const bar = $('#bulk-bar');
  bar.hidden = summary.eligible.length === 0;
  if (bar.hidden) return;
  const selectAll = $('#bulk-select-all');
  selectAll.checked = summary.allSelected;
  selectAll.indeterminate = summary.partiallySelected;
  selectAll.disabled = mutationPending;
  $('#bulk-count').textContent = summary.selectedCount
    ? `${summary.selectedCount} ${summary.selectedCount === 1 ? 'selecionada' : 'selecionadas'}`
    : `${summary.eligible.length} ${summary.eligible.length === 1 ? 'elegível' : 'elegíveis'}`;
  const archiveButton = $('#bulk-archive');
  archiveButton.hidden = summary.archivable.length === 0;
  archiveButton.textContent = `Arquivar (${summary.archivable.length})`;
  archiveButton.disabled = uncertain() || mutationPending;
  const dismissButton = $('#bulk-dismiss');
  dismissButton.hidden = summary.dismissible.length === 0;
  dismissButton.textContent = `Recusar (${summary.dismissible.length})`;
  dismissButton.disabled = uncertain() || mutationPending;
  const clearButton = $('#bulk-clear');
  clearButton.hidden = summary.selectedCount === 0;
  clearButton.disabled = mutationPending;
}
function render() {
  if (!state) return;
  const searchKey = searchQuery ? `${searchQuery}:${searchLoading}:${searchResults?.ids.join(',') ?? ''}:${searchResults?.nextCursor ?? ''}` : '';
  const key = `${state.revision}:${filter}:${$('#channel').value}:${$('#project').value}:${uncertain()}:${mutationPending}:${lifecycle.cursor}:${queue.pending().map(item => item.id).join()}:${[...archive.names].join()}:${[...selectedIds].sort().join()}:${searchKey}:${$('#setup').hidden}`;
  if (key === renderedKey) return;
  renderedKey = key;
  projectOptions();
  channelOptions();
  const tasks = [...state.tasks.values()];

  const latest = new Map();
  for (const entry of state.events) latest.set(entry.event.taskId, entry.event);
  const updated = task => latest.get(task.taskId)?.sequence ?? 0;
  const attentionCount = String(tasks.filter(attention).length);
  $('#attention-count').textContent = attentionCount;
  updateFilterSummary(attentionCount);
  const selected = $('#channel').value, project = $('#project').value;
  const sourceTasks = searchQuery
    ? (searchResults ? searchResults.ids.map(id => state.tasks.get(id)).filter(Boolean) : [])
    : tasks;
  const visible = sourceTasks.filter(task => {
    if (project && state.projects.get(task.taskId) !== project) return false;
    if (selected && state.channels.get(task.taskId) !== selected) return false;
    if (!searchQuery && !selected && archive.has(state.channels.get(task.taskId))) return false;
    if (searchQuery) return true;
    if (filter === 'attention') return attention(task);
    if (filter === 'active') return ['queued', 'working'].includes(task.status);
    if (filter === 'archive') return task.status === 'resolved';
    return task.status !== 'resolved';
  }).sort((a, b) => Number(attention(b)) - Number(attention(a)) || updated(b) - updated(a) || a.title.localeCompare(b.title, 'pt-BR'));
  const eligibleIds = new Set(visible.filter(task => bulkActionForTask(task) !== null).map(task => task.taskId));
  for (const id of [...selectedIds]) {
    if (!eligibleIds.has(id)) selectedIds.delete(id);
  }
  updateBulkBar(summarizeSelection(visible, selectedIds));
  const list = $('#task-list');
  const active = document.activeElement;
  const focusInsideList = Boolean(active && list.contains(active));
  const focusedCard = focusInsideList ? active.closest('.task') : null;
  const focusedTaskId = focusedCard?.dataset.taskId;
  const focusedKey = focusInsideList ? active.dataset?.focusKey : undefined;
  const selection = focusInsideList && active.tagName === 'TEXTAREA' ? [active.selectionStart, active.selectionEnd] : null;
  const visibleIds = new Set(visible.map(task => task.taskId));
  const existingCards = new Map();
  for (const child of [...list.children]) {
    if (child.classList.contains('task') && child.dataset.taskId && visibleIds.has(child.dataset.taskId)) {
      existingCards.set(child.dataset.taskId, child);
    } else {
      child.remove();
    }
  }
  for (let i = 0; i < visible.length; i++) {
    const task = visible[i];
    const last = latest.get(task.taskId);
    const sig = cardSignature(task, last);
    const existing = existingCards.get(task.taskId);
    const slot = list.children[i] ?? null;
    if (existing && existing.dataset.signature === sig) {
      if (slot !== existing) list.insertBefore(existing, slot);
    } else {
      const nextCard = card(task, last);
      nextCard.dataset.signature = sig;
      if (existing) {
        existing.replaceWith(nextCard);
        if (list.children[i] !== nextCard) list.insertBefore(nextCard, list.children[i] ?? null);
      } else {
        list.insertBefore(nextCard, slot);
      }
    }
  }
  if (!visible.length) {
    const empty = el('div', undefined, 'empty');
    if (searchQuery) {
      empty.append(
        el('h2', searchLoading ? 'Buscando tarefas…' : 'Nenhuma tarefa encontrada.'),
        el('p', searchLoading ? `Consultando o perfil por “${searchQuery}”.` : `Nenhuma tarefa corresponde a “${searchQuery}”. Pressione Esc ou limpe a busca para voltar.`),
      );
    } else {
      empty.append(el('h2', filter === 'attention' ? 'Nenhuma decisão esperando.' : 'Nenhuma tarefa nesta vista.'), el('p', 'O estado mostrado vem deste perfil. Você pode mudar a vista ou colocar uma tarefa na fila.'));
    }
    list.append(empty);
  }
  if (focusInsideList && !(active.isConnected && document.activeElement === active && !active.disabled)) {
    const replacementCard = focusedTaskId ? [...list.children].find(node => node.dataset?.taskId === focusedTaskId) : null;
    const replacementControl = findByFocusKey(replacementCard, focusedKey);
    focusOnTransition({ target: [replacementControl, replacementCard], fallback: list });
    if (replacementControl && document.activeElement === replacementControl && selection && typeof replacementControl.setSelectionRange === 'function') {
      replacementControl.setSelectionRange(selection[0], selection[1]);
    }
  }
  const hasMore = searchQuery ? Boolean(searchResults?.nextCursor) : Boolean(lifecycle.cursor);
  $('#more').hidden = !hasMore;
  $('#more').disabled = syncing || searchLoading;
}
function card(task, last) {
  const article = el('article', undefined, 'task'); article.dataset.taskId = task.taskId;
  const meta = el('div', undefined, 'task-meta');
  if (bulkActionForTask(task)) {
    const selectLabel = el('label', undefined, 'task-select');
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selectedIds.has(task.taskId);
    checkbox.disabled = mutationPending;
    checkbox.dataset.focusKey = 'select';
    checkbox.setAttribute('aria-label', `Selecionar tarefa: ${task.title}`);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedIds.add(task.taskId);
      else selectedIds.delete(task.taskId);
      renderedKey = undefined;
      render();
    });
    selectLabel.append(checkbox);
    meta.append(selectLabel);
  }
  const channel = state.channels.get(task.taskId);
  const subject = el('span', undefined, 'task-channel');
  if (channel) {
    const mark = channelMark(channel);
    const badge = el('span', mark.initial, 'channel-mark'); badge.setAttribute('aria-hidden', 'true'); badge.style.setProperty('--hue', String(mark.hue));
    subject.append(badge, subjectLabel(channel));
  } else subject.textContent = 'Canal não carregado';
  meta.append(el('span', labels[task.status], 'task-status'), subject);
  const project = state.projects.get(task.taskId);
  if (project) {
    const badge = el('span', project, 'task-project');
    badge.style.setProperty('--project-hue', String(channelMark(project).hue));
    meta.append(badge);
  }
  meta.append(el('span', formatRevision(task.revision)));
  if (last) meta.append(el('span', `atualizado ${new Date(last.observedAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}`));
  const heading = el('h3'); const link = el('a', task.title); link.href = taskLink(task.taskId); link.dataset.focusKey = 'title'; heading.append(link);
  article.tabIndex = -1;
  article.append(meta, heading);

  if (['assistant-client', 'draft-executor'].includes(last?.source.actorId) && last.evidence.reference !== '-') article.append(el('p', last.evidence.reference, 'task-note'));
  const verification = { verified: 'Verificado', not_verified: 'Resultado não verificado', blocked: 'Verificação bloqueada' };
  article.append(el('p', verification[task.verification], 'task-verification'));
  const details = el('details'); const summary = el('summary', 'Identidade da tarefa'); summary.dataset.focusKey = 'details'; details.append(summary, el('p', `${task.taskId} · origem ${task.sourceEventId}`)); article.append(details);
  if (task.status === 'needs_input') article.append(responseForm(task));
  if (task.status === 'ready_for_review') article.append(el('p', 'Aceitar muda o estado da tarefa; não autoriza um envio nem verifica um efeito externo.', 'hint'));
  const controls = el('div', undefined, 'task-actions');
  for (const [nextStatus, label] of actions[task.status] ?? []) {
    const button = el('button', label); button.disabled = uncertain() || mutationPending; button.dataset.focusKey = `action:${nextStatus}`;
    button.addEventListener('click', () => mutate(`/web/api/tasks/${encodeURIComponent(task.taskId)}/transition`, { expectedRevision: task.revision, nextStatus }));
    controls.append(button);
  }
  const evidence = el('button', 'Ver fontes'); evidence.dataset.focusKey = 'evidence';
  evidence.addEventListener('click', () => {
    selectedTask = task.taskId; renderEvidence();
    const evidenceHeading = $('#evidence-heading');
    evidenceHeading.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    focusOnTransition({ target: evidenceHeading, options: { preventScroll: true } });
  });
  controls.append(evidence); article.append(controls); return article;
}

function quickReplies(task) {
  const key = `${task.taskId}:${task.revision}`;
  if (!prompts.has(key)) {
    prompts.set(key, { status: 'loading' });
    void loadPrompt(task, key);
    return [];
  }
  const entry = prompts.get(key);
  if (entry.status === 'loading') return [];
  if (entry.status === 'error') {
    const fallback = el('div', undefined, 'prompt-error');
    fallback.setAttribute('role', 'status');
    const retry = el('button', 'Tentar novamente');
    retry.type = 'button';
    retry.dataset.focusKey = 'prompt-retry';
    retry.addEventListener('click', () => {
      prompts.set(key, { status: 'loading' });
      renderedKey = undefined;
      render();
      void loadPrompt(task, key);
    });
    fallback.append(el('p', 'Não foi possível carregar as respostas rápidas. Você ainda pode responder abaixo.', 'hint'), retry);
    return [fallback];
  }
  const prompt = entry.prompt;
  if (!prompt?.options?.length) return [];
  const group = el('div', undefined, 'quick-replies');
  group.setAttribute('role', 'group'); group.setAttribute('aria-label', `Respostas r\u00e1pidas ao pedido ${task.inputRevision}`);
  for (const [index, option] of prompt.options.entries()) {
    const button = el('button', option); button.type = 'button'; button.disabled = uncertain() || mutationPending; button.dataset.focusKey = `quick-reply:${index}`;
    button.addEventListener('click', () => mutate(`/web/api/tasks/${encodeURIComponent(task.taskId)}/respond`, { revision: task.revision, inputRevision: task.inputRevision, text: option }));
    group.append(button);
  }
  return [group];
}
async function loadPrompt(task, key) {
  const currentState = state;
  try {
    const value = await request(`/web/api/tasks/${encodeURIComponent(task.taskId)}/prompt`);
    if (state !== currentState) return;
    prompts.set(key, {
      status: 'ready',
      prompt: value.revision === task.revision && value.inputRevision === task.inputRevision ? value.prompt : null,
    });
  } catch {
    if (state !== currentState) return;
    prompts.set(key, { status: 'error' });
  }
  renderedKey = undefined;
  render();
}
function responseForm(task) {
  const form = el('form', undefined, 'response-form');
  const id = `response-${crypto.randomUUID()}`;
  const draft = lifecycle.draft(task);
  const label = el('label', `Sua resposta · pedido ${draft.inputRevision}`); label.htmlFor = id;
  const input = el('textarea'); input.id = id; input.required = true; input.maxLength = 4000; input.value = draft.text; input.dataset.focusKey = 'response-text';
  input.addEventListener('input', () => lifecycle.saveDraft(task, input.value));
  const stale = draft.revision !== task.revision || draft.inputRevision !== task.inputRevision;
  const button = el('button', mutationPending ? 'Enfileirar resposta' : 'Responder ao pedido atual', 'primary'); button.type = 'submit'; button.disabled = stale || uncertain(); button.dataset.focusKey = 'response-submit';
  form.append(...quickReplies(task), label, input);
  const queued = queue.pending().filter(item => item.taskId === task.taskId);
  if (queued.length) {
    const list = el('ol', undefined, 'queued');
    list.setAttribute('aria-label', 'Respostas na fila, na ordem em que você escreveu');
    for (const item of queued) {
      const entry = el('li', `Na fila: ${item.text}`);
      const remove = el('button', 'Tirar da fila'); remove.type = 'button'; remove.dataset.focusKey = `queued-remove:${item.id}`;
      remove.addEventListener('click', () => { queue.remove(item.id); renderedKey = undefined; render(); });
      entry.append(remove); list.append(entry);
    }
    form.append(list);
  }
  if (stale) {
    form.append(el('p', `Rascunho: pedido ${draft.inputRevision}, revisão da tarefa ${draft.revision}. Pedido atual: ${task.inputRevision}, revisão da tarefa ${task.revision}. Revise o pedido atual antes de vincular este texto a ele.`, 'hint'));
    const review = el('button', 'Revisar pedido atual'); review.type = 'button'; review.dataset.focusKey = 'rebase-draft';
    review.addEventListener('click', () => {
      const current = state.tasks.get(task.taskId);
      if (!current || current.revision !== task.revision || current.inputRevision !== task.inputRevision || current.status !== 'needs_input') {
        renderedKey = undefined; render(); return;
      }
      lifecycle.rebaseDraft(current);
      renderedKey = undefined; render();
    });
    form.append(review);
  }
  form.append(button);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (stale || !input.value.trim() || uncertain()) return;
    if (mutationPending || queue.pending().length) {
      queue.add({ taskId: task.taskId, text: input.value, revision: draft.revision, inputRevision: draft.inputRevision });
      lifecycle.clearDraft(task.taskId);
      notice('Resposta na fila. Ela será enviada depois que a ação atual for confirmada, na ordem em que você escreveu.');
      renderedKey = undefined; render(); return;
    }
    void mutate(`/web/api/tasks/${encodeURIComponent(task.taskId)}/respond`, { revision: draft.revision, inputRevision: draft.inputRevision, text: input.value });
  });
  return form;
}
async function drainQueue() {
  if (draining || uncertain() || mutationPending || !queue.pending().length) return;
  draining = true;
  try {
    const done = await queue.drain(item => mutate(`/web/api/tasks/${encodeURIComponent(item.taskId)}/respond`, { revision: item.revision, inputRevision: item.inputRevision, text: item.text }));
    if (!done && queue.pending().length) notice('A fila parou porque uma resposta não foi confirmada. As próximas continuam guardadas; revise antes de enviar.');
  } finally { draining = false; renderedKey = undefined; render(); }
}
async function mutate(path, input) {
  if (uncertain() || mutationPending) return false;
  let confirmed = false;
  mutationPending = true;
  document.querySelectorAll('.task-actions button, .response-form button, #create-form button, .bulk-actions button').forEach(button => { button.disabled = true; });
  try {
    const requestId = crypto.randomUUID();
    const match = /^\/web\/api\/tasks\/([^/]+)\/(transition|respond)$/.exec(path);
    const payload = { channelId, ...input };
    const marker = { requestId, action: match?.[2] ?? 'create', ...(match ? { taskId: decodeURIComponent(match[1]) } : {}), path, payload };
    const result = await coordinatedWrite(lifecycle, navigator.locks, marker, () => request(path, { requestId, ...payload }), events);
    state.upsert(result.task);
    if (marker.action === 'respond') lifecycle.clearDraft(marker.taskId);
    if (result.historyError) notice('Estado salvo, mas o histórico está indisponível. Atualize para consultá-lo.', refreshAction);
    else notice('Estado salvo. Nenhum efeito externo foi autorizado.');
    if (path === '/web/api/tasks') { $('#title').value = ''; filter = 'active'; updateFilters(); }
    confirmed = true;
  } catch (error) {
    if (error.status === 409) {
      if (error.body.task) state.upsert(error.body.task);
      notice('Esta decisão já mudou. Revise o estado atual antes de responder outra vez.');
    } else if (error.status === 401) { signedOut(); notice('Sessão encerrada. Entre novamente.'); }
    else if ([400, 403, 404].includes(error.status)) notice('Pedido recusado sem alterar a tarefa. Atualize a página para renovar a sessão e revise o pedido antes de tentar novamente.');
    else if (error.message === 'panel busy') notice('Outra aba está enviando uma ação. Confira o estado depois que ela terminar; nada foi enviado nesta aba.');
    else if (error.message === 'coordination unavailable') notice('Este navegador não oferece coordenação segura entre abas. Use Edge ou Chromium neste computador; nada foi enviado.');
    else {
      if (uncertain()) {
        verifiedAbsentRequestId = null;
        pendingReason = failureReason(error);
        showUncertainNotice(pendingReason);
      }
      else notice('Não foi possível guardar o marcador de segurança. Nenhuma ação foi enviada.');
    }
  } finally {
    mutationPending = false;
    $('#create-form button').disabled = uncertain();
    renderedKey = undefined;
    render();
    if (confirmed && !draining) void drainQueue();
  }
  return confirmed;
}
async function bulkMutate(targets, nextStatus) {
  if (!state || uncertain() || mutationPending || !targets.length) return false;
  let confirmed = false;
  mutationPending = true;
  document.querySelectorAll('.task-actions button, .response-form button, #create-form button, .bulk-actions button').forEach(button => { button.disabled = true; });
  try {
    const requestId = crypto.randomUUID();
    const { batch, remaining } = bulkBatch(targets);
    const items = batch.map(task => ({ taskId: task.taskId, expectedRevision: task.revision, nextStatus }));
    const path = '/web/api/tasks/bulk-transition';
    const payload = { channelId, items };
    const marker = { requestId, action: 'bulk-transition', path, payload };
    const result = await coordinatedWrite(lifecycle, navigator.locks, marker, () => request(path, { requestId, ...payload }), events);
    const updated = Array.isArray(result.task?.tasks) ? result.task.tasks : [];
    for (const task of updated) {
      state.upsert(task);
      selectedIds.delete(task.taskId);
    }
    const summary = nextStatus === 'resolved'
      ? `${updated.length} ${updated.length === 1 ? 'tarefa arquivada' : 'tarefas arquivadas'}.`
      : `${updated.length} ${updated.length === 1 ? 'sugestão recusada' : 'sugestões recusadas'}.`;
    const rest = remaining ? ` Restam ${remaining} selecionadas: repita a ação para processá-las.` : '';
    if (result.historyError) notice(`${summary}${rest} Histórico indisponível; atualize para consultá-lo.`, refreshAction);
    else notice(`${summary}${rest} Nenhum efeito externo foi autorizado.`);
    announceStatus(`${summary}${rest}`, { politeness: 'polite' });
    confirmed = true;
  } catch (error) {
    if (error.status === 409) {
      if (Array.isArray(error.body?.tasks)) {
        for (const task of error.body.tasks) state.upsert(task);
      }
      const message = 'Uma ou mais tarefas selecionadas mudaram. Nenhuma alteração foi aplicada; revise o estado atual.';
      notice(message);
      announceStatus(message, { politeness: 'assertive' });
    } else if (error.status === 401) { signedOut(); notice('Sessão encerrada. Entre novamente.'); }
    else if ([400, 403, 404].includes(error.status)) {
      const message = 'Ação em lote recusada sem alterar as tarefas. Atualize a página e revise a seleção.';
      notice(message);
      announceStatus(message, { politeness: 'assertive' });
    } else if (error.message === 'panel busy') notice('Outra aba está enviando uma ação. Confira o estado depois que ela terminar; nada foi enviado nesta aba.');
    else if (error.message === 'coordination unavailable') notice('Este navegador não oferece coordenação segura entre abas. Use Edge ou Chromium neste computador; nada foi enviado.');
    else {
      if (uncertain()) {
        verifiedAbsentRequestId = null;
        pendingReason = failureReason(error);
        showUncertainNotice(pendingReason);
      }
      else notice('Não foi possível guardar o marcador de segurança. Nenhuma ação foi enviada.');
    }
  } finally {
    mutationPending = false;
    $('#create-form button').disabled = uncertain();
    renderedKey = undefined;
    render();
    if (confirmed && !draining) void drainQueue();
  }
  return confirmed;
}
async function cancelRequest(marker) {
  const bodyHash = await mutationHash(marker);
  return request(`/web/api/requests/${encodeURIComponent(marker.requestId)}/cancel`, bodyHash ? { bodyHash } : {});
}
async function lookupRequest(marker) {
  const hash = await mutationHash(marker);
  return request(`/web/api/requests/${encodeURIComponent(marker.requestId)}${hash ? `?hash=${hash}` : ''}`);
}
async function verifyPending({ manual = false } = {}) {
  if (!state || !lifecycle || verifying || mutationPending || !uncertain()) return false;
  verifying = true;
  if (manual) document.querySelectorAll('#notice .notice-action').forEach(button => { button.disabled = true; });
  try {
    const result = await coordinatedVerify(lifecycle, navigator.locks, lookupRequest);
    if (result.status === 'committed') {
      verifiedAbsentRequestId = null; pendingReason = '';
      if (result.entry?.task) state.upsert(result.entry.task);
      if (result.entry?.event?.channelId && result.entry?.task?.taskId) state.seedChannels({ [result.entry.task.taskId]: result.entry.event.channelId });
      if (result.entry?.operation === 'respond' && result.entry?.task?.taskId) lifecycle.clearDraft(result.entry.task.taskId);
      try { await events(); } catch {}
      notice('A ação anterior foi confirmada no serviço. O estado foi atualizado.');
      $('#create-form button').disabled = uncertain() || mutationPending;
      renderedKey = undefined; render();
      if (!draining) void drainQueue();
      return true;
    }
    if (result.status === 'cancelled') {
      await coordinatedDiscard(lifecycle, navigator.locks, result.marker);
      verifiedAbsentRequestId = null; pendingReason = '';
      notice('O serviço registrou o cancelamento desta ação. Nada foi aplicado.');
      $('#create-form button').disabled = uncertain() || mutationPending;
      renderedKey = undefined; render();
      return !uncertain();
    }
    if (result.status === 'absent') {
      if (manual || verifiedAbsentRequestId === result.marker.requestId) {
        verifiedAbsentRequestId = result.marker.requestId;
        showAbsentRecoveryNotice(result.marker);
      }
      return false;
    }
    if (result.status === 'none' || result.status === 'stale') {
      if (!uncertain()) {
        verifiedAbsentRequestId = null; pendingReason = '';
        if (manual) notice('O bloqueio pendente já foi resolvido em outra aba.');
      }
      $('#create-form button').disabled = uncertain() || mutationPending;
      renderedKey = undefined; render();
      return !uncertain();
    }
    if (result.status === 'mismatch' || result.status === 'unverifiable') showMismatchNotice(result.marker, result.status === 'unverifiable');
    else if (manual) notice('Não foi possível confirmar no serviço. O marcador foi mantido. Verifique de novo.', verifyAction);
    return false;
  } catch (error) {
    if (error.status === 401) { signedOut(); notice('Sessão encerrada. Entre novamente.'); }
    else if (manual) {
      if (error.message === 'panel busy') notice('Outra aba está verificando ou enviando uma ação. Tente novamente em instantes.', verifyAction);
      else if (error.message === 'coordination unavailable') notice('Este navegador não oferece coordenação segura entre abas. Nada foi alterado.');
      else notice('Não foi possível verificar no serviço agora. Nenhuma ação foi reenviada automaticamente.', verifyAction);
    }
    return false;
  } finally {
    verifying = false;
  }
}
function markerChanged(shown, expected) {
  if (!shown || expected?.requestId === shown.requestId) return false;
  verifiedAbsentRequestId = null; pendingReason = '';
  notice('O marcador pendente mudou em outra aba. Confira o estado atual.', uncertain() ? verifyAction : undefined);
  $('#create-form button').disabled = uncertain() || mutationPending;
  renderedKey = undefined; render();
  return true;
}
async function replayPending(shown) {
  if (!state || !lifecycle || mutationPending || verifying) return false;
  lifecycle.refreshMarker();
  const expected = lifecycle.marker;
  if (markerChanged(shown, expected)) return false;
  if (!expected?.path || !expected?.payload) {
    $('#create-form button').disabled = uncertain() || mutationPending;
    renderedKey = undefined; render();
    return false;
  }
  let confirmed = false;
  mutationPending = true;
  document.querySelectorAll('.task-actions button, .response-form button, #create-form button, .bulk-actions button, #notice .notice-action').forEach(button => { button.disabled = true; });
  try {
    const result = await coordinatedReplay(lifecycle, navigator.locks, expected, marker => request(marker.path, { requestId: marker.requestId, ...marker.payload }), events, lookupRequest);
    verifiedAbsentRequestId = null; pendingReason = '';
    if (Array.isArray(result.task?.tasks)) {
      for (const task of result.task.tasks) {
        state.upsert(task);
        selectedIds.delete(task.taskId);
      }
    } else if (result.task) {
      state.upsert(result.task);
    }
    if (expected.action === 'respond' && expected.taskId) lifecycle.clearDraft(expected.taskId);
    if (result.historyError) notice('Estado salvo, mas o histórico está indisponível. Atualize para consultá-lo.', refreshAction);
    else notice('Estado salvo. Nenhum efeito externo foi autorizado.');
    if (expected.path === '/web/api/tasks') { $('#title').value = ''; filter = 'active'; updateFilters(); }
    confirmed = true;
  } catch (error) {
    if (error.status === 409 && error.body?.cancelled === true) {
      verifiedAbsentRequestId = null; pendingReason = '';
      notice('Esta ação foi cancelada antes de chegar ao serviço. Nada foi aplicado.');
    } else if (error.status === 409) {
      verifiedAbsentRequestId = null; pendingReason = '';
      if (Array.isArray(error.body?.tasks)) {
        for (const task of error.body.tasks) state.upsert(task);
      } else if (error.body?.task) {
        state.upsert(error.body.task);
      }
      try { await events(); } catch {}
      notice('A ação já havia sido salva ou a tarefa mudou. O estado foi atualizado.');
    } else if (error.status === 401) { signedOut(); notice('Sessão encerrada. Entre novamente.'); }
    else if (error.status === 403 && uncertain()) {
      verifiedAbsentRequestId = null; pendingReason = '';
      notice('O reenvio foi recusado e o envio original continua sem confirmação. Atualize a página para renovar a sessão e use Verificar.', verifyAction);
    } else if ([400, 403, 404].includes(error.status)) {
      verifiedAbsentRequestId = null; pendingReason = '';
      notice('Pedido recusado sem alterar a tarefa. Atualize a página para renovar a sessão e revise o pedido antes de tentar novamente.');
    } else if (error.message === 'panel busy') notice('Outra aba está enviando uma ação. Confira o estado depois que ela terminar; nada foi enviado nesta aba.', verifyAction);
    else if (error.message === 'coordination unavailable') notice('Este navegador não oferece coordenação segura entre abas. Nada foi enviado.');
    else if (error.message === 'marker changed') {
      verifiedAbsentRequestId = null; pendingReason = '';
      notice('O marcador pendente mudou em outra aba. Confira o estado atual.');
    } else {
      verifiedAbsentRequestId = null;
      pendingReason = failureReason(error);
      if (uncertain()) showUncertainNotice(pendingReason);
      else notice('Não foi possível reenviar a ação.');
    }
  } finally {
    mutationPending = false;
    $('#create-form button').disabled = uncertain();
    renderedKey = undefined;
    render();
    if (confirmed && !draining) void drainQueue();
  }
  return confirmed;
}
async function dismissMismatch(shown, unverifiable = false) {
  if (!state || !lifecycle || mutationPending || verifying) return false;
  try {
    const cleared = await coordinatedDiscard(lifecycle, navigator.locks, shown);
    if (!cleared) { notice('O marcador pendente mudou em outra aba. Confira o estado atual.'); return false; }
    verifiedAbsentRequestId = null; pendingReason = '';
    notice(unverifiable
      ? 'Aviso descartado. O painel não sabe se a ação foi aplicada: confira a caixa antes de repetir. O painel foi destravado.'
      : 'Aviso descartado. A ação pendente NÃO foi aplicada: o serviço usou o identificador dela para outra operação. O painel foi destravado.');
  } catch (error) {
    if (error.message === 'panel busy') showMismatchNotice(shown, unverifiable, 'Outra aba está usando o marcador pendente. Tente novamente em instantes. ');
    else notice('Este navegador não oferece coordenação segura entre abas. Nada foi alterado.');
    return false;
  }
  $('#create-form button').disabled = uncertain() || mutationPending;
  renderedKey = undefined; render();
  return true;
}
const unknownDiscardNotice = 'Resultado desconhecido: o serviço pode ter registrado o cancelamento. Use Verificar para saber o que aconteceu.';
async function discardPending(shown) {
  if (!state || !lifecycle || mutationPending || verifying) return false;
  lifecycle.refreshMarker();
  const expected = lifecycle.marker;
  if (markerChanged(shown, expected)) return false;
  if (!expected) {
    verifiedAbsentRequestId = null; pendingReason = '';
    $('#create-form button').disabled = uncertain() || mutationPending;
    renderedKey = undefined; render();
    return false;
  }
  try {
    const result = await coordinatedDiscardIfAbsent(lifecycle, navigator.locks, expected, cancelRequest);
    if (result.status === 'discarded') {
      verifiedAbsentRequestId = null; pendingReason = '';
      notice('Ação pendente descartada. O serviço recusará o envio original se ele chegar depois. O painel foi destravado.');
    } else if (result.status === 'committed') {
      verifiedAbsentRequestId = null; pendingReason = '';
      if (result.entry?.task) state.upsert(result.entry.task);
      if (result.entry?.event?.channelId && result.entry?.task?.taskId) state.seedChannels({ [result.entry.task.taskId]: result.entry.event.channelId });
      if (result.entry?.operation === 'respond' && result.entry?.task?.taskId) lifecycle.clearDraft(result.entry.task.taskId);
      try { await events(); } catch {}
      notice('A ação anterior foi confirmada no serviço. Nada foi descartado.');
    } else if (result.status === 'mismatch' || result.status === 'unverifiable') {
      showMismatchNotice(result.marker, result.status === 'unverifiable');
    } else if (result.status === 'absent' || result.status === 'unknown') {
      notice(unknownDiscardNotice, verifyAction);
    } else {
      notice('O marcador pendente mudou em outra aba. Confira o estado atual.');
    }
    $('#create-form button').disabled = uncertain() || mutationPending;
    renderedKey = undefined; render();
    return result.status === 'discarded';
  } catch (error) {
    if (error.status === 401) { signedOut(); notice('Sessão encerrada. Entre novamente.'); }
    else if (error.message === 'panel busy') notice('Outra aba está usando o marcador pendente. Tente novamente em instantes.');
    else if (error.message === 'coordination unavailable') notice('Este navegador não oferece coordenação segura entre abas. Nada foi alterado.');
    else notice(unknownDiscardNotice, verifyAction);
    return false;
  }
}
async function runSearch(queryText, cursor = null) {
  if (!state) return;
  const trimmed = queryText.trim();
  if (!trimmed) {
    clearSearch(false);
    return;
  }
  if (!cursor) {
    searchController?.abort();
    searchController = new AbortController();
  }
  const controller = searchController;
  searchQuery = trimmed;
  searchLoading = true;
  $('#search-clear').hidden = false;
  $('#search-status').textContent = cursor ? 'Carregando mais resultados…' : 'Buscando…';
  renderedKey = undefined;
  render();
  try {
    const params = new URLSearchParams({ limit: '100', q: trimmed });
    if (cursor) params.set('cursor', cursor);
    const page = await request(`/web/api/tasks?${params.toString()}`, undefined, { signal: controller?.signal });
    if (!state || searchQuery !== trimmed) return;
    for (const task of page.tasks) state.upsert(task);
    state.seedChannels(page.channels);
    const ids = cursor && searchResults?.query === trimmed ? [...searchResults.ids] : [];
    const seen = new Set(ids);
    for (const task of page.tasks) {
      if (!seen.has(task.taskId)) { ids.push(task.taskId); seen.add(task.taskId); }
    }
    searchResults = { query: trimmed, ids, nextCursor: page.nextCursor };
    searchLoading = false;
    const count = ids.length;
    const message = count
      ? `${count} ${count === 1 ? 'tarefa encontrada' : 'tarefas encontradas'}${page.nextCursor ? ' (há mais páginas)' : ''}.`
      : `Nenhuma tarefa encontrada para “${trimmed}”.`;
    $('#search-status').textContent = message;
    announceStatus(message, { politeness: 'polite' });
    renderedKey = undefined;
    render();
  } catch (error) {
    if (error.name === 'AbortError') return;
    searchLoading = false;
    if (error.status === 401) { signedOut(); notice('Sessão encerrada. Entre novamente.'); return; }
    $('#search-status').textContent = 'Não foi possível buscar agora.';
    renderedKey = undefined;
    render();
  }
}
function clearSearch(restoreFocus = false) {
  clearTimeout(searchTimer);
  searchController?.abort();
  searchController = undefined;
  const hadSearch = Boolean(searchQuery || $('#search').value);
  searchQuery = '';
  searchResults = null;
  searchLoading = false;
  $('#search').value = '';
  $('#search-clear').hidden = true;
  $('#search-status').textContent = '';
  renderedKey = undefined;
  render();
  if (hadSearch) announceStatus('Busca limpa. Vista ativa restaurada.', { politeness: 'polite' });
  if (restoreFocus) {
    focusOnTransition({ target: $('#task-list .task'), fallback: $('#page-heading') });
  }
}
function focusCardByDirection(direction) {
  const cards = [...$('#task-list').querySelectorAll('.task')];
  if (!cards.length) return;
  const activeCard = document.activeElement?.closest?.('.task') ?? null;
  const currentIndex = activeCard ? cards.indexOf(activeCard) : -1;
  const nextIndex = nextCardIndex(currentIndex, cards.length, direction);
  if (nextIndex < 0) return;
  const target = cards[nextIndex];
  target.scrollIntoView({ block: 'nearest', behavior: 'auto' });
  focusOnTransition({ target, options: { preventScroll: true } });
}
function openEvidenceForFocusedCard() {
  const activeCard = document.activeElement?.closest?.('.task') ?? $('#task-list .task');
  const taskId = activeCard?.dataset?.taskId;
  if (!taskId) return;
  selectedTask = taskId;
  renderEvidence();
  const evidenceHeading = $('#evidence-heading');
  evidenceHeading.scrollIntoView({ block: 'nearest', behavior: 'auto' });
  focusOnTransition({ target: evidenceHeading, options: { preventScroll: true } });
}
function renderEvidence() {
  if (!state || !selectedTask) return;
  const task = state.tasks.get(selectedTask);
  const title = task ? task.title : 'Tarefa selecionada';
  $('#evidence-intro').textContent = title;
  const entries = state.events.filter(entry => entry.event.taskId === selectedTask);
  const nodes = entries.map(entry => {
    const li = el('li'); const event = entry.event;
    const time = el('time', new Date(event.observedAt).toLocaleString('pt-BR')); time.dateTime = event.observedAt;
    li.append(
      el('p', `${labels[entry.task.status]} · evento ${event.sequence}`),
      time,
      el('p', `${formatActor(event.source.actorId)} · ${formatSourceKind(event.source.sourceKind)}`),
      el('p', subjectLabel(event.channelId)),
      createTechnicalDetails([
        { label: 'Ator', value: event.source.actorId, code: true },
        { label: 'Tipo de origem', value: event.source.sourceKind, code: true },
        { label: 'Canal', value: event.channelId, code: true },
        { label: 'Referência', value: event.evidence.reference, code: true },
      ]),
    );
    const access = originalAccess(event.evidence.reference);
    if (access.kind === 'chat') {
      const copy = el('button', 'Copiar comando do original');
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(access.command); notice('Comando copiado. Abra o original no terminal do OptChat; o painel não lê o chat.'); }
        catch { notice(`Copie e rode no terminal: ${access.command}`); }
      });
      li.append(copy);
    }
    return li;
  });
  const empty = entries.length === 0;
  if (empty) nodes.push(el('li', 'Ainda não há eventos carregados para esta tarefa. Atualize ou carregue mais eventos.'));
  $('#evidence-list').replaceChildren(...nodes);
  if (selectedTask !== announcedEvidenceTask || empty !== announcedEvidenceEmpty) {
    announcedEvidenceTask = selectedTask;
    announcedEvidenceEmpty = empty;
    announceStatus(empty
      ? `Fontes de ${title}: ainda não há eventos carregados para esta tarefa.`
      : `Fontes de ${title}: ${entries.length} ${entries.length === 1 ? 'evento carregado' : 'eventos carregados'}.`,
      { politeness: 'polite' });
  }
}
function updateFilters() {
  document.querySelectorAll('[data-filter]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.filter === filter)));
}
$('#filters').addEventListener('click', event => {
  const button = event.target.closest('[data-filter]'); if (!button) return;
  filter = button.dataset.filter; updateFilters();
  if (searchQuery) clearSearch(false);
  else render();
});
window.addEventListener('storage', event => {
  if (!state || (event.key !== null && event.key !== lifecycle.key)) return;
  try {
    const wasUncertain = uncertain();
    lifecycle.refreshMarker();
    if (!uncertain() || lifecycle.marker?.requestId !== verifiedAbsentRequestId) verifiedAbsentRequestId = null;
    if (!uncertain()) pendingReason = '';
    $('#create-form button').disabled = uncertain() || mutationPending;
    if (uncertain()) notice('Outra aba tem uma ação sem resultado confirmado. Verifique no serviço antes de enviar outra ação.', verifyAction);
    else if (wasUncertain) notice('O bloqueio pendente foi resolvido em outra aba. Os controles foram reativados.');
    renderedKey = undefined; render();
  } catch {
    signedOut(); notice('Não foi possível consultar o marcador de segurança. Entre novamente antes de continuar.');
  }
});
function openDeepLink() {
  const taskId = deepLinkTask(location.hash);
  if (!taskId || !state) return false;
  const task = state.tasks.get(taskId);
  if (!task) { notice('A tarefa do link não está carregada neste perfil. Carregue mais tarefas ou confira o link.'); return false; }
  activateView('tasks', { focus: false });
  const channel = state.channels.get(taskId);
  const project = state.projects.get(taskId);
  filter = 'all'; if (task.status === 'resolved') filter = 'archive';
  if ($('#project').value && $('#project').value !== project) $('#project').value = '';
  if ($('#channel').value && $('#channel').value !== channel) $('#channel').value = '';
  if (archive.has(channel)) $('#channel').value = channel;
  updateFilters(); renderedKey = undefined; render();
  selectedTask = taskId; renderEvidence();
  const node = [...$('#task-list').children].find(child => child.dataset.taskId === taskId);
  node?.scrollIntoView({ block: 'start', behavior: 'auto' });
  return focusOnTransition({ target: node, options: { preventScroll: true } });
}
window.addEventListener('hashchange', openDeepLink);
const optional = new Set(['model', 'isolation', 'google', 'notifications']);
const defaultTerminalCommands = {
  keys: 'node assistant/scripts/init.mjs --backup',
  isolation: 'docker pull node:22.23.4-alpine3.23',
  model: 'node assistant/scripts/init.mjs --backup',
  google: 'node assistant/scripts/google.mjs client --config <caminho-config> --client-file <client.json>',
};
const googleConsentErrorText = {
  google_client_missing: 'Cliente Desktop do Google ainda não foi importado no cofre. Execute o comando de terminal abaixo primeiro.',
  google_connect_busy: 'Já existe uma conexão Google aguardando consentimento no navegador.',
  setup_action_unavailable: 'Este serviço não habilitou a conexão Google pelo painel.',
};
function copyCommandBlock(command, label = 'Comando no terminal') {
  const box = el('div', undefined, 'setup-command');
  box.append(el('span', label, 'setup-command-label'));
  const row = el('div', undefined, 'setup-command-row');
  row.append(el('code', command, 'setup-command-code'));
  const copyBtn = el('button', 'Copiar comando', 'setup-copy');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(command);
      copyBtn.textContent = 'Copiado!';
      announceStatus('Comando copiado para a área de transferência.', { politeness: 'polite' });
      setTimeout(() => { copyBtn.textContent = 'Copiar comando'; }, 2000);
    } catch {
      copyBtn.textContent = 'Selecione e copie';
      setTimeout(() => { copyBtn.textContent = 'Copiar comando'; }, 2500);
    }
  });
  row.append(copyBtn);
  box.append(row);
  return box;
}
function renderSetupResponse(body, current) {
  if (current !== setupGeneration) return;
  const actionsMap = body.actions ?? {};
  $('#setup-list').replaceChildren(...body.items.map(item => {
    const info = actionsMap[item.id] ?? {};
    const li = el('li', undefined, `setup-item setup-${item.status}`);
    li.dataset.setupId = item.id;
    const header = el('div', undefined, 'setup-item-header');
    header.append(el('strong', item.label), el('span', setupLabels[item.status], 'setup-status'));
    li.append(header, el('p', item.detail));
    if (item.status !== 'ready') li.append(el('p', `Como resolver: ${item.fix}`, 'hint'));

    const controls = el('div', undefined, 'setup-actions');
    const feedback = el('div', undefined, 'setup-feedback');

    if (item.id === 'google' && item.status !== 'ready') {
      if (info.canConnect) {
        const connectBtn = el('button', 'Conectar Google', 'primary');
        connectBtn.type = 'button';
        connectBtn.dataset.setupAction = 'google-connect';
        const form = el('form', undefined, 'setup-inline-form');
        form.hidden = true;
        const nameId = 'setup-google-name';
        const emailId = 'setup-google-email';
        const nameLabel = el('label', 'Nome da conexão (ex.: pessoal, trabalho)');
        nameLabel.htmlFor = nameId;
        const nameInput = el('input');
        nameInput.id = nameId;
        nameInput.name = 'name';
        nameInput.value = 'pessoal';
        nameInput.required = true;
        nameInput.pattern = '^[a-z0-9][a-z0-9_-]{0,63}$';
        const emailLabel = el('label', 'E-mail da conta Google');
        emailLabel.htmlFor = emailId;
        const emailInput = el('input');
        emailInput.id = emailId;
        emailInput.name = 'email';
        emailInput.type = 'email';
        emailInput.placeholder = 'voce@exemplo.com';
        emailInput.required = true;
        const submitBtn = el('button', 'Iniciar consentimento somente leitura', 'primary');
        submitBtn.type = 'submit';
        form.append(nameLabel, nameInput, emailLabel, emailInput, submitBtn);

        connectBtn.addEventListener('click', () => {
          form.hidden = !form.hidden;
          if (!form.hidden) emailInput.focus();
        });
        form.addEventListener('submit', async event => {
          event.preventDefault();
          submitBtn.disabled = true;
          feedback.replaceChildren(el('p', 'Iniciando sessão OAuth somente leitura…', 'hint'));
          try {
            const consent = await request('/web/api/setup/google/connect', {
              name: nameInput.value.trim(),
              email: emailInput.value.trim(),
            });
            const consentBox = el('div', undefined, 'setup-consent-box');
            consentBox.append(el('p', `Abra o link abaixo para autorizar acesso somente leitura para ${consent.email} (${consent.connectionName}).`));
            const consentActions = el('div', undefined, 'setup-actions');
            if (typeof consent.consentUrl === 'string' && (consent.consentUrl.startsWith('https://') || consent.consentUrl.startsWith('http://127.0.0.1:'))) {
              const link = el('a', 'Abrir consentimento Google', 'button-link');
              link.href = consent.consentUrl;
              link.target = '_blank';
              link.rel = 'noopener noreferrer';
              consentActions.append(link);
            }
            const copyUrl = el('button', 'Copiar link');
            copyUrl.type = 'button';
            copyUrl.addEventListener('click', async () => {
              try {
                await navigator.clipboard.writeText(consent.consentUrl);
                copyUrl.textContent = 'Link copiado!';
                setTimeout(() => { copyUrl.textContent = 'Copiar link'; }, 2000);
              } catch {
                copyUrl.textContent = 'Falha ao copiar';
              }
            });
            const recheckBtn = el('button', 'Verificar novamente');
            recheckBtn.type = 'button';
            recheckBtn.addEventListener('click', () => void showSetup({ recheck: true }));
            consentActions.append(copyUrl, recheckBtn);
            consentBox.append(consentActions);
            feedback.replaceChildren(consentBox);
          } catch (error) {
            const code = error?.body?.error;
            feedback.replaceChildren(el('p', googleConsentErrorText[code] ?? 'Não foi possível iniciar o consentimento Google agora.', 'hint'));
            if (code === 'google_client_missing') {
              feedback.append(copyCommandBlock(info.terminalCommand ?? defaultTerminalCommands.google, 'Importar cliente Google no terminal'));
            }
          } finally {
            submitBtn.disabled = false;
          }
        });
        controls.append(connectBtn);
        feedback.append(form);
      } else {
        const cmd = info.terminalCommand ?? defaultTerminalCommands.google;
        feedback.append(copyCommandBlock(cmd, 'Importar cliente Google no terminal'));
      }
    }

    if (item.id === 'notifications') {
      if (info.canToggleLocal) {
        const enabled = info.local === true;
        const toggleBtn = el('button', enabled ? 'Desativar notificações locais' : 'Ativar notificações locais', enabled ? undefined : 'primary');
        toggleBtn.type = 'button';
        toggleBtn.dataset.setupAction = 'notifications-local';
        toggleBtn.addEventListener('click', async () => {
          toggleBtn.disabled = true;
          try {
            const updated = await request('/web/api/setup/notifications', { local: !enabled, declined: [...declined.names] });
            renderSetupResponse(updated, current);
            announceStatus(!enabled ? 'Notificações locais autorizadas.' : 'Notificações locais desativadas.', { politeness: 'polite' });
          } catch {
            feedback.replaceChildren(el('p', 'Não foi possível atualizar a permissão de notificações locais.', 'hint'));
            toggleBtn.disabled = false;
          }
        });
        controls.append(toggleBtn);
      }
      if (typeof window.Notification === 'function') {
        const perm = window.Notification.permission;
        if (perm === 'granted') {
          controls.append(el('span', 'Notificações do navegador: permitidas', 'hint'));
        } else if (perm === 'denied') {
          controls.append(el('span', 'Notificações do navegador: bloqueadas nas configurações do navegador', 'hint'));
        } else {
          const browserBtn = el('button', 'Ativar no navegador');
          browserBtn.type = 'button';
          browserBtn.dataset.setupAction = 'notifications-browser';
          browserBtn.addEventListener('click', async () => {
            browserBtn.disabled = true;
            try {
              const result = await window.Notification.requestPermission();
              const updated = await request('/web/api/setup/notifications', { browser: result === 'granted', declined: [...declined.names] });
              renderSetupResponse(updated, current);
            } catch {
              browserBtn.disabled = false;
            }
          });
          controls.append(browserBtn);
        }
      }
    }

    if (item.status !== 'ready' && item.id !== 'google') {
      const cmd = info.terminalCommand ?? defaultTerminalCommands[item.id];
      if (cmd) feedback.append(copyCommandBlock(cmd, 'Comando no terminal (requer autoridade local)'));
    }

    if (optional.has(item.id) && item.status !== 'ready') {
      const skip = el('button', declined.has(item.id) ? 'Desfazer "Agora não"' : 'Agora não');
      skip.type = 'button';
      skip.addEventListener('click', () => { if (declined.has(item.id)) declined.delete(item.id); else declined.add(item.id); void showSetup(); });
      controls.append(skip);
    }

    if (controls.childElementCount) li.append(controls);
    if (feedback.childElementCount) li.append(feedback);
    return li;
  }));
  $('#capability-list').replaceChildren(...body.capabilities.map(cap => el('li', `${cap.available ? '\u2713' : '\u2014'} ${formatCapability(cap.capability)}: ${cap.reason}`)));
  const ready = body.items.filter(item => item.status === 'ready').length;
  $('#setup-status').textContent = body.items.length
    ? `Verifica\u00e7\u00e3o conclu\u00edda: ${ready} de ${body.items.length} prontos.`
    : 'Nenhum item de configura\u00e7\u00e3o encontrado.';
}
async function showSetup({ recheck = false } = {}) {
  if (!state) return;
  const current = ++setupGeneration;
  $('#setup-status').textContent = 'Verificando localmente\u2026';
  $('#setup-list').replaceChildren();
  $('#capability-list').replaceChildren();
  void showFleet(current);
  let body;
  try {
    if (recheck) {
      try {
        body = await request('/web/api/setup/probe', { declined: [...declined.names] });
      } catch (error) {
        if (error?.status === 404) body = await request(`/web/api/setup?declined=${encodeURIComponent([...declined.names].join(','))}`);
        else throw error;
      }
    } else {
      body = await request(`/web/api/setup?declined=${encodeURIComponent([...declined.names].join(','))}`);
    }
  }
  catch (error) {
    if (current !== setupGeneration) return;
    if (error.status === 401) { signedOut(); notice('Sess\u00e3o encerrada. Entre novamente.'); return; }
    $('#setup-status').textContent = error.status === 404 ? 'Este servi\u00e7o n\u00e3o exp\u00f5e a configura\u00e7\u00e3o.' : 'N\u00e3o foi poss\u00edvel verificar agora. Nada foi marcado como pronto.'; return;
  }
  renderSetupResponse(body, current);
}
async function showFleet(current = setupGeneration) {
  if (!state) return;
  $('#fleet-status').textContent = 'Consultando bots\u2026';
  $('#fleet-list').replaceChildren();
  let fleet;
  try { fleet = await request('/web/api/fleet'); }
  catch (error) {
    if (current !== setupGeneration) return;
    $('#fleet-status').textContent = error.status === 404 ? 'Este servi\u00e7o n\u00e3o exp\u00f5e os bots.' : 'N\u00e3o foi poss\u00edvel ler os bots agora.'; return;
  }
  if (current !== setupGeneration) return;
  if (!fleet.bots.length) { $('#fleet-status').textContent = `S\u00f3 o coordenador (${fleet.coordinator}); nenhum bot configurado.`; return; }
  $('#fleet-list').replaceChildren(...fleet.bots.map(bot => {
    const botState = bot.running === true ? (bot.busy === true ? 'trabalhando' : 'ocioso, esperando mensagem') : bot.running === false ? (bot.unread ? 'parado, com mensagens na fila' : 'parado (sobe quando chega mensagem)') : 'estado desconhecido';
    return el('li', `${bot.name} (${bot.id}): ${botState}; canais ${bot.channels.join(', ')}`);
  }));
  $('#fleet-status').textContent = `${fleet.bots.length} ${fleet.bots.length === 1 ? 'bot carregado' : 'bots carregados'}.`;
}
$('#workspace-nav').addEventListener('click', event => {
  const button = event.target.closest('[data-view]'); if (!button) return;
  activateView(button.dataset.view);
});
$('#workspace-nav').addEventListener('keydown', event => {
  const buttons = [...document.querySelectorAll('#workspace-nav [data-view]')];
  const index = buttons.indexOf(event.target.closest('[data-view]'));
  if (index < 0) return;
  let next = -1;
  if (event.key === 'ArrowRight') next = (index + 1) % buttons.length;
  else if (event.key === 'ArrowLeft') next = (index - 1 + buttons.length) % buttons.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = buttons.length - 1;
  if (next >= 0) { event.preventDefault(); buttons[next].focus(); }
});
narrowQuery?.addEventListener?.('change', syncFilterDrawer);
$('#setup-refresh').addEventListener('click', () => void showSetup({ recheck: true }));
$('#archive-channel').addEventListener('click', () => {
  const name = $('#channel').value; if (!name) return;
  if (archive.has(name)) { archive.restore(name); notice(`Assunto ${name} restaurado na lista.`); }
  else { archive.archive(name); $('#channel').value = ''; notice(`Assunto ${name} arquivado nesta caixa. As tarefas e fontes continuam guardadas.`); }
  renderedKey = undefined; render();
});
$('#channel').addEventListener('change', () => { renderedKey = undefined; render(); });
$('#project').addEventListener('change', () => { renderedKey = undefined; render(); });
$('#refresh').addEventListener('click', () => sync(true));
$('#more').addEventListener('click', async () => {
  if (searchQuery && searchResults?.nextCursor) {
    void runSearch(searchQuery, searchResults.nextCursor);
    return;
  }
  try {
    const page = await request(`/web/api/tasks?limit=100&cursor=${encodeURIComponent(lifecycle.cursor)}`);
    page.tasks.forEach(task => state.upsert(task)); state.seedChannels(page.channels); lifecycle.nextPage(page.nextCursor); render();
  } catch { notice('Não foi possível carregar a próxima página. Use Atualizar.', refreshAction); }
});
$('#search').addEventListener('input', event => {
  const value = event.target.value;
  clearTimeout(searchTimer);
  if (!value.trim()) { clearSearch(false); return; }
  $('#search-clear').hidden = false;
  searchTimer = setTimeout(() => { void runSearch(value); }, 180);
});
$('#search').addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    clearTimeout(searchTimer);
    void runSearch($('#search').value);
  }
});
$('#search-clear').addEventListener('click', () => clearSearch(true));
$('#bulk-select-all').addEventListener('change', event => {
  if (event.target.checked) {
    for (const task of lastVisibleEligible) selectedIds.add(task.taskId);
  } else {
    for (const task of lastVisibleEligible) selectedIds.delete(task.taskId);
  }
  renderedKey = undefined;
  render();
});
$('#bulk-archive').addEventListener('click', () => { void bulkMutate(lastSelectionSummary.archivable, 'resolved'); });
$('#bulk-dismiss').addEventListener('click', () => { void bulkMutate(lastSelectionSummary.dismissible, 'cancelled'); });
$('#bulk-clear').addEventListener('click', () => {
  selectedIds.clear();
  renderedKey = undefined;
  render();
  announceStatus('Seleção limpa.', { politeness: 'polite' });
});
document.addEventListener('keydown', event => {
  if (!state || $('#workspace').hidden) return;
  const responseFormNode = event.target?.closest?.('.response-form') ?? null;
  const action = resolveKeyAction(event, {
    inResponseForm: Boolean(responseFormNode),
    previewOpen: !$('#artifact-preview').hidden,
    setupOpen: activeView !== 'tasks',
    searchActive: Boolean(searchQuery),
    inSearchInput: document.activeElement === $('#search'),
    hasSelection: selectedIds.size > 0,
  });
  if (!action) return;
  event.preventDefault();
  if (action.type === 'submit_response') {
    if (typeof responseFormNode?.requestSubmit === 'function') responseFormNode.requestSubmit();
    else responseFormNode?.dispatchEvent(new Event('submit', { cancelable: true }));
  } else if (action.type === 'close_preview') {
    $('#preview-close').click();
  } else if (action.type === 'close_setup') {
    activateView('tasks');
  } else if (action.type === 'clear_search') {
    clearSearch(true);
  } else if (action.type === 'clear_selection') {
    selectedIds.clear();
    renderedKey = undefined;
    render();
    announceStatus('Seleção limpa.', { politeness: 'polite' });
  } else if (action.type === 'focus_search') {
    if (activeView !== 'tasks') activateView('tasks', { focus: false });
    const input = $('#search');
    focusOnTransition({ target: input });
    if (typeof input.select === 'function') input.select();
  } else if (action.type === 'navigate') {
    focusCardByDirection(action.direction);
  } else if (action.type === 'open_evidence') {
    openEvidenceForFocusedCard();
  }
});
$('#more-events').addEventListener('click', async () => { try { await events(); render(); } catch { notice('Histórico indisponível. O cursor não avançou. Use Atualizar.', refreshAction); } });
$('#create-form').addEventListener('submit', event => {
  event.preventDefault(); const title = $('#title').value.trim(); const channel = $('#new-channel').value.trim();
  if (title && channel) void mutate('/web/api/tasks', { title, channelId: channel });
});
$('#login-form').addEventListener('submit', async event => {
  event.preventDefault(); const input = $('#token'); const value = input.value; input.value = '';
  const button = $('#login-form button'); button.disabled = true;
  try { await start(await request('/web/session', { token: value })); }
  catch { notice('Não foi possível entrar. Confira a chave e o serviço local. Muitas tentativas exigem aguardar um minuto.'); }
  finally { button.disabled = false; }
});
$('#logout').addEventListener('click', async () => {
  stopVoice();
  try { await request('/web/session/logout', {}); signedOut(); notice('Sessão encerrada neste navegador.'); }
  catch { notice('Saída não confirmada. Feche o navegador ou tente sair novamente; a sessão pode continuar ativa.'); }
});
$('#theme').addEventListener('change', event => {
  const value = event.target.value;
  if (value === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = value;
});
try { await start(await request('/web/session')); }
catch (error) { signedOut(); if (error.status !== 401) notice('Serviço local indisponível. Confira se ele foi iniciado por você.'); }
