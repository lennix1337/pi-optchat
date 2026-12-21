import { PanelState, PanelLifecycle, ResponseQueue, ChannelArchive, DeclinedSources, setupLabels, coordinatedWrite, coordinatedReconcile, channelMark, deepLinkTask, taskLink, originalAccess, actions, attention, labels, subjectLabel } from './state.js';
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
function notice(message, action) {
  const box = $('#notice');
  if (!message) {
    box.replaceChildren();
    return;
  }
  const nodes = [el('p', message, 'notice-message')];
  if (action?.label && typeof action.onClick === 'function') {
    const button = el('button', action.label, 'notice-action');
    button.type = 'button';
    button.addEventListener('click', action.onClick);
    nodes.push(button);
  }
  box.replaceChildren(...nodes);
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
  connectionState = 'connecting'; announcedEvidenceTask = undefined; announcedEvidenceEmpty = undefined;
  applyView('tasks'); updateFilters(); syncFilterDrawer(); updateFilterSummary('0');
  $('#login').hidden = true; $('#workspace').hidden = false; $('#logout').hidden = false;
  $('#profile').textContent = `Perfil ${session.profileId} · serviço local`;
  selectedIds.clear();
  searchQuery = ''; searchResults = null; searchLoading = false; lastVisibleEligible = [];
  $('#search').value = ''; $('#search-clear').hidden = true; $('#search-status').textContent = ''; $('#bulk-bar').hidden = true;
  $('#create-form button').disabled = uncertain();
  if (uncertain()) notice('Resultado não confirmado. Atualize o histórico antes de repetir a ação.', refreshAction);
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
    const reconciled = await events();
    if (manual && !uncertain() && !reconciled) notice('');
    $('#create-form button').disabled = uncertain() || mutationPending;
    $('#connection').textContent = `Atualizado às ${new Date().toLocaleTimeString('pt-BR')} · evento ${state.after}`;
    const previousConnection = connectionState;
    connectionState = 'online';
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
  const reconciled = await coordinatedReconcile(lifecycle, navigator.locks, state.events);
  if (reconciled) {
    notice('A ação anterior foi encontrada no histórico. Confira o resultado antes de continuar.');
    $('#create-form button').disabled = mutationPending;
  }
  $('#more-events').hidden = entries.length < 100;
  renderEvidence();
  return reconciled;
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
    const marker = { requestId, action: match?.[2] ?? 'create', ...(match ? { taskId: decodeURIComponent(match[1]) } : {}) };
    const result = await coordinatedWrite(lifecycle, navigator.locks, marker, () => request(path, { requestId, channelId, ...input }), events);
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
      if (uncertain()) notice('Resultado não confirmado. Não repita o clique: use Atualizar para procurar a ação no histórico. As ações ficam bloqueadas até a confirmação.', refreshAction);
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
    const marker = { requestId, action: 'bulk-transition' };
    const result = await coordinatedWrite(lifecycle, navigator.locks, marker, () => request('/web/api/tasks/bulk-transition', { requestId, channelId, items }), events);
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
      if (uncertain()) notice('Resultado não confirmado. Não repita o clique: use Atualizar para procurar a ação no histórico. As ações ficam bloqueadas até a confirmação.', refreshAction);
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
    lifecycle.refreshMarker();
    $('#create-form button').disabled = uncertain() || mutationPending;
    if (uncertain()) notice('Outra aba tem uma ação sem resultado confirmado. Atualize o histórico antes de enviar outra ação.', refreshAction);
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
async function showSetup() {
  if (!state) return;
  const current = ++setupGeneration;
  $('#setup-status').textContent = 'Verificando localmente\u2026';
  $('#setup-list').replaceChildren();
  $('#capability-list').replaceChildren();
  void showFleet(current);
  let body;
  try { body = await request(`/web/api/setup?declined=${encodeURIComponent([...declined.names].join(','))}`); }
  catch (error) {
    if (current !== setupGeneration) return;
    if (error.status === 401) { signedOut(); notice('Sess\u00e3o encerrada. Entre novamente.'); return; }
    $('#setup-status').textContent = error.status === 404 ? 'Este servi\u00e7o n\u00e3o exp\u00f5e a configura\u00e7\u00e3o.' : 'N\u00e3o foi poss\u00edvel verificar agora. Nada foi marcado como pronto.'; return;
  }
  if (current !== setupGeneration) return;
  $('#setup-list').replaceChildren(...body.items.map(item => {
    const li = el('li', undefined, `setup-item setup-${item.status}`);
    li.append(el('strong', item.label), el('span', setupLabels[item.status], 'setup-status'), el('p', item.detail));
    if (item.status !== 'ready') li.append(el('p', `Como resolver: ${item.fix}`, 'hint'));
    if (optional.has(item.id) && item.status !== 'ready') {
      const skip = el('button', declined.has(item.id) ? 'Desfazer "Agora não"' : 'Agora não'); skip.type = 'button';
      skip.addEventListener('click', () => { if (declined.has(item.id)) declined.delete(item.id); else declined.add(item.id); void showSetup(); });
      li.append(skip);
    }
    return li;
  }));
  $('#capability-list').replaceChildren(...body.capabilities.map(cap => el('li', `${cap.available ? '\u2713' : '\u2014'} ${formatCapability(cap.capability)}: ${cap.reason}`)));
  const ready = body.items.filter(item => item.status === 'ready').length;
  $('#setup-status').textContent = body.items.length
    ? `Verifica\u00e7\u00e3o conclu\u00edda: ${ready} de ${body.items.length} prontos.`
    : 'Nenhum item de configura\u00e7\u00e3o encontrado.';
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
$('#setup-refresh').addEventListener('click', () => void showSetup());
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
