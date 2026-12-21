import { channelMark, subjectLabel } from './state.js';
import { createTechnicalDetails } from './format.js';
import { readAt } from './time.js';
import { announceStatus } from './live-region.js';
import { focusOnTransition } from './focus.js';

const $ = selector => document.querySelector(selector);

export const WEEKDAY_LABELS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

const STATE_LABELS = {
  active: 'Ativa',
  paused: 'Pausada',
  deleted: 'Excluída',
};

const PAUSE_REASON_LABELS = {
  not_activated: 'não ativada',
  operator: 'pausada pelo operador',
  consecutive_failures: 'falhas consecutivas',
  effect_uncertain: 'efeito incerto',
  needs_reactivation: 'precisa reativar',
  deleted: 'excluída',
};

const RUN_STATUS_LABELS = {
  claimed: 'Reservada',
  enqueued: 'Na fila',
  done: 'Concluída',
  failed: 'Falhou',
  skipped_overlap: 'Ignorada (sobreposição)',
  skipped_missed: 'Ignorada (atraso)',
  queue_full: 'Fila cheia',
  clock_skew: 'Ajuste de relógio',
};

const SERVER_ERROR_MESSAGES = {
  routine_exists: 'Já existe uma rotina com este identificador. Escolha outro identificador.',
  invalid_id: 'Identificador inválido. Use apenas letras, números, ponto, traço, sublinhado ou dois-pontos.',
  invalid_schedule: 'Agenda inválida. Confira o horário, os dias, o fuso horário ou o nome da fonte.',
  invalid_routine_task: 'Título ou assunto inválido. Use texto curto em uma única linha.',
  invalid_options: 'Opções de rotina inválidas.',
  invalid_input: 'Dados da rotina excedem o tamanho permitido.',
};

let request;
let unauthorizedHandler;
let generation = 0;
let handlersBound = false;
let currentRoutines = [];
let confirmState = null;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function defaultTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo'; }
  catch { return 'America/Sao_Paulo'; }
}

/** Formats a routine schedule object into readable Portuguese text. */
export function formatSchedule(schedule) {
  if (!schedule || typeof schedule !== 'object') return 'Agenda desconhecida';
  if (schedule.kind === 'daily') return `Diária às ${schedule.at}`;
  if (schedule.kind === 'weekly') {
    const days = Array.isArray(schedule.days)
      ? schedule.days.map(day => WEEKDAY_LABELS[day] ?? String(day)).join(', ')
      : '';
    return `Semanal (${days}) às ${schedule.at}`;
  }
  if (schedule.kind === 'interval') {
    const minutes = Number(schedule.minutes);
    if (Number.isInteger(minutes) && minutes >= 60 && minutes % 60 === 0) {
      const hours = minutes / 60;
      return `A cada ${hours} ${hours === 1 ? 'hora' : 'horas'}`;
    }
    return `A cada ${minutes} min`;
  }
  if (schedule.kind === 'event') return `Evento: ${schedule.source}`;
  return 'Agenda desconhecida';
}

/** Returns the display timezone label for a schedule. */
export function scheduleTimeZone(schedule) {
  if (!schedule || typeof schedule !== 'object') return '—';
  if (schedule.kind === 'daily' || schedule.kind === 'weekly') return schedule.timeZone || '—';
  if (schedule.kind === 'interval') return 'UTC';
  if (schedule.kind === 'event') return 'Sob demanda (evento)';
  return '—';
}

/** Maps a routine lifecycle state to its Portuguese label. */
export function formatRoutineState(state) {
  return Object.hasOwn(STATE_LABELS, state) ? STATE_LABELS[state] : String(state ?? '');
}

/** Maps a routine pause reason code to a readable Portuguese description. */
export function formatPauseReason(reason) {
  if (!reason) return '';
  return Object.hasOwn(PAUSE_REASON_LABELS, reason) ? PAUSE_REASON_LABELS[reason] : String(reason);
}

/** Maps a routine run status code to a readable Portuguese label. */
export function formatRunStatus(status) {
  return Object.hasOwn(RUN_STATUS_LABELS, status) ? RUN_STATUS_LABELS[status] : String(status ?? '');
}

/** Formats the routine's next scheduled run time for display. */
export function formatNextRun(routine) {
  if (!routine) return '—';
  if (routine.state !== 'active') return 'Pausada';
  if (routine.schedule?.kind === 'event') return 'Aguardando evento';
  if (!routine.nextRunAt) return '—';
  const tz = routine.schedule?.timeZone || defaultTimeZone();
  return readAt(routine.nextRunAt, tz);
}

/** Derives a safe routine identifier slug from a title string. */
export function slugifyRoutineId(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/** Validates structured form inputs and builds a normalized schedule payload. */
export function buildScheduleFromForm({ kind, at, timeZone, days, minutes, source, now = Date.now }) {
  const cleanAt = String(at ?? '').trim();
  const cleanTz = String(timeZone ?? '').trim();
  if (kind === 'daily' || kind === 'weekly') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(cleanAt)) {
      return { ok: false, error: 'Informe um horário válido no formato HH:MM.' };
    }
    if (!cleanTz) return { ok: false, error: 'Informe um fuso horário IANA (ex.: America/Sao_Paulo).' };
    try { new Intl.DateTimeFormat('en-US', { timeZone: cleanTz }); }
    catch { return { ok: false, error: 'Fuso horário IANA inválido (ex.: America/Sao_Paulo ou UTC).' }; }
    if (kind === 'daily') return { ok: true, schedule: { kind: 'daily', at: cleanAt, timeZone: cleanTz } };
    const selectedDays = [...new Set((Array.isArray(days) ? days : []).map(Number))]
      .filter(day => Number.isInteger(day) && day >= 0 && day <= 6)
      .sort((a, b) => a - b);
    if (!selectedDays.length) return { ok: false, error: 'Selecione pelo menos um dia da semana.' };
    return { ok: true, schedule: { kind: 'weekly', days: selectedDays, at: cleanAt, timeZone: cleanTz } };
  }
  if (kind === 'interval') {
    const parsed = Number(minutes);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 366 * 24 * 60) {
      return { ok: false, error: 'Informe um intervalo inteiro entre 1 e 527040 minutos.' };
    }
    const anchor = Math.max(0, Math.floor(now()));
    return { ok: true, schedule: { kind: 'interval', minutes: parsed, anchor } };
  }
  if (kind === 'event') {
    const cleanSource = String(source ?? '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(cleanSource)) {
      return { ok: false, error: 'Nome da fonte de evento inválido (use letras minúsculas, números, _ ou -).' };
    }
    return { ok: true, schedule: { kind: 'event', source: cleanSource } };
  }
  return { ok: false, error: 'Selecione um tipo de agenda válido.' };
}

function setStatus(message, announce = false) {
  const statusEl = $('#routines-status');
  if (statusEl) statusEl.textContent = message;
  if (announce && message) announceStatus(message, { politeness: 'polite' });
}

function setFormError(message) {
  const errorEl = $('#routine-form-error');
  if (errorEl) errorEl.textContent = message;
}

function updateSummaryStatus() {
  const activeCount = currentRoutines.filter(item => item.state === 'active').length;
  const pausedCount = currentRoutines.filter(item => item.state === 'paused').length;
  if (!currentRoutines.length) {
    setStatus('Nenhuma rotina cadastrada neste perfil.');
    return;
  }
  const totalLabel = currentRoutines.length === 1 ? '1 rotina' : `${currentRoutines.length} rotinas`;
  setStatus(`${totalLabel} (${activeCount} ${activeCount === 1 ? 'ativa' : 'ativas'}, ${pausedCount} ${pausedCount === 1 ? 'pausada' : 'pausadas'}).`);
}

function updateScheduleFields() {
  const kind = $('#routine-kind')?.value ?? 'daily';
  const showWall = kind === 'daily' || kind === 'weekly';
  const wallGroup = $('#routine-wall-fields');
  const weeklyGroup = $('#routine-weekly-fields');
  const intervalGroup = $('#routine-interval-fields');
  const eventGroup = $('#routine-event-fields');
  const missedGroup = $('#routine-missed-field');
  if (wallGroup) wallGroup.hidden = !showWall;
  if (weeklyGroup) weeklyGroup.hidden = kind !== 'weekly';
  if (intervalGroup) intervalGroup.hidden = kind !== 'interval';
  if (eventGroup) eventGroup.hidden = kind !== 'event';
  if (missedGroup) missedGroup.hidden = kind === 'event';
}

function closeConfirmDialog(restoreFocus = true) {
  const dialog = $('#routine-confirm-dialog');
  const opener = confirmState?.opener;
  confirmState = null;
  if (dialog?.open) dialog.close();
  if (restoreFocus && opener) focusOnTransition({ target: opener, fallback: $('#routines-heading') });
}

function openConfirmDialog({ title, body, warning, confirmLabel, danger = false, opener, onConfirm }) {
  const dialog = $('#routine-confirm-dialog');
  if (!dialog) { void onConfirm(); return; }
  $('#routine-dialog-title').textContent = title;
  $('#routine-dialog-body').textContent = body;
  const warningEl = $('#routine-dialog-warning');
  warningEl.textContent = warning ?? '';
  warningEl.hidden = !warning;
  const confirmBtn = $('#routine-dialog-confirm');
  confirmBtn.textContent = confirmLabel;
  confirmBtn.className = danger ? 'danger' : 'primary';
  confirmBtn.disabled = false;
  confirmState = { opener, onConfirm };
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  focusOnTransition({ target: confirmBtn });
}

function handleError(error, fallback) {
  if (error?.status === 401) {
    unauthorizedHandler?.();
    return;
  }
  const code = error?.body?.error;
  const message = typeof code === 'string' && Object.hasOwn(SERVER_ERROR_MESSAGES, code)
    ? SERVER_ERROR_MESSAGES[code]
    : fallback;
  setStatus(message, true);
}

function renderRunItem(run, timeZone) {
  const li = el('li', undefined, 'routine-run-item');
  const header = el('div', undefined, 'routine-run-header');
  header.append(
    el('span', formatRunStatus(run.status), `routine-run-status routine-run-${run.status}`),
    el('time', readAt(run.at, timeZone)),
  );
  const slotLine = el('p', undefined, 'routine-run-slot');
  slotLine.append(el('span', 'Slot: ', 'muted'), el('code', run.slot));
  li.append(header, slotLine);
  if (run.missed > 0) {
    li.append(el('p', `${run.missed} ${run.missed === 1 ? 'horário perdido consolidado' : 'horários perdidos consolidados'}.`, 'hint'));
  }
  if (run.detail) {
    li.append(el('p', `Detalhe: ${run.detail}`, run.status === 'failed' ? 'routine-error' : 'hint'));
  }
  return li;
}

async function loadHistory(routine, details, body) {
  if (!request || details.dataset.historyState === 'loading') return;
  const current = generation;
  details.dataset.historyState = 'loading';
  body.replaceChildren(el('p', 'Carregando histórico…', 'hint'));
  try {
    const data = await request(`/web/api/routines/${encodeURIComponent(routine.id)}/history?limit=50`);
    if (current !== generation) return;
    const tz = routine.schedule?.timeZone || defaultTimeZone();
    const toolbar = el('div', undefined, 'routine-history-bar');
    const countText = data.runs.length
      ? `${data.runs.length} ${data.runs.length === 1 ? 'execução recente' : 'execuções recentes'}`
      : 'Nenhuma execução registrada para esta rotina.';
    const reload = el('button', 'Atualizar histórico');
    reload.type = 'button';
    reload.addEventListener('click', () => { void loadHistory(routine, details, body); });
    toolbar.append(el('span', countText, 'hint'), reload);
    if (!data.runs.length) {
      body.replaceChildren(toolbar);
    } else {
      const list = el('ol', undefined, 'routine-history-list');
      list.append(...data.runs.map(run => renderRunItem(run, tz)));
      body.replaceChildren(toolbar, list);
    }
    details.dataset.historyState = 'loaded';
  } catch (error) {
    if (current !== generation) return;
    if (error?.status === 401) { unauthorizedHandler?.(); return; }
    details.dataset.historyState = 'error';
    const box = el('div', undefined, 'artifact-versions-error');
    box.setAttribute('role', 'status');
    const retry = el('button', 'Tentar novamente');
    retry.type = 'button';
    retry.addEventListener('click', () => { void loadHistory(routine, details, body); });
    box.append(el('p', 'Não foi possível carregar o histórico.', 'hint'), retry);
    body.replaceChildren(box);
  }
}

function replaceRoutineInPlace(updated) {
  const index = currentRoutines.findIndex(item => item.id === updated.id);
  if (index >= 0) currentRoutines[index] = updated;
  else currentRoutines.push(updated);
  const existing = $('#routine-list')?.querySelector(`[data-routine-id="${CSS.escape(updated.id)}"]`);
  const wasHistoryOpen = Boolean(existing?.querySelector('.routine-history')?.open);
  const replacement = renderCard(updated);
  if (existing) existing.replaceWith(replacement);
  else renderList();
  if (wasHistoryOpen) {
    const details = replacement.querySelector('.routine-history');
    if (details) details.open = true;
  }
  updateSummaryStatus();
}

function renderCard(routine) {
  const article = el('article', undefined, 'routine-card');
  article.dataset.routineId = routine.id;
  const title = routine.input?.title || routine.id;
  const channel = routine.input?.channelId || '';
  const tz = routine.schedule?.timeZone || defaultTimeZone();

  const meta = el('div', undefined, 'task-meta');
  const stateChip = el('span', formatRoutineState(routine.state), `routine-state routine-state-${routine.state}`);
  meta.append(stateChip);
  if (routine.state === 'paused' && routine.pausedReason) {
    meta.append(el('span', formatPauseReason(routine.pausedReason), 'routine-pause-reason'));
  }
  if (channel) {
    const subject = el('span', undefined, 'task-channel');
    const mark = channelMark(channel);
    const badge = el('span', mark.initial, 'channel-mark');
    badge.setAttribute('aria-hidden', 'true');
    badge.style.setProperty('--hue', String(mark.hue));
    subject.append(badge, subjectLabel(channel));
    meta.append(subject);
  }
  if (routine.executorChannel) {
    meta.append(el('span', 'Usa executor de rascunhos', 'routine-executor-badge'));
  }

  const heading = el('h3', title);

  const info = el('dl', undefined, 'routine-meta-grid');
  const latestText = routine.latestRun
    ? `${formatRunStatus(routine.latestRun.status)} · ${readAt(routine.latestRun.at, tz)}${routine.latestRun.detail ? ` (${routine.latestRun.detail})` : ''}`
    : 'Nenhuma execução registrada';
  const fields = [
    ['Agenda', formatSchedule(routine.schedule)],
    ['Fuso horário', scheduleTimeZone(routine.schedule)],
    ['Próxima execução', formatNextRun(routine)],
    ['Última execução', latestText],
  ];
  for (const [label, value] of fields) {
    info.append(el('dt', label), el('dd', value));
  }

  const controls = el('div', undefined, 'task-actions');
  const setBusy = busy => controls.querySelectorAll('button').forEach(btn => { btn.disabled = busy; });

  if (routine.state === 'active') {
    const pauseBtn = el('button', 'Pausar');
    pauseBtn.type = 'button';
    pauseBtn.addEventListener('click', async () => {
      const current = generation;
      setBusy(true);
      try {
        const res = await request(`/web/api/routines/${encodeURIComponent(routine.id)}/pause`, {});
        if (current !== generation) return;
        replaceRoutineInPlace(res.routine);
        announceStatus(`Rotina ${title} pausada.`, { politeness: 'polite' });
      } catch (error) {
        if (current === generation) { setBusy(false); handleError(error, 'Não foi possível pausar a rotina.'); }
      }
    });
    controls.append(pauseBtn);
  } else {
    const resumeBtn = el('button', 'Retomar', 'primary');
    resumeBtn.type = 'button';
    const doResume = async () => {
      const current = generation;
      setBusy(true);
      try {
        const res = await request(`/web/api/routines/${encodeURIComponent(routine.id)}/resume`, {});
        if (current !== generation) return;
        replaceRoutineInPlace(res.routine);
        announceStatus(`Rotina ${title} retomada.`, { politeness: 'polite' });
      } catch (error) {
        if (current === generation) { setBusy(false); handleError(error, 'Não foi possível retomar a rotina.'); }
      }
    };
    resumeBtn.addEventListener('click', () => {
      if (routine.executorChannel) {
        openConfirmDialog({
          title: `Retomar rotina “${title}”?`,
          body: `Esta rotina cria tarefas no assunto “${subjectLabel(channel)}”, que está habilitado no executor de rascunhos.`,
          warning: 'Atenção: execuções ativas nesta rotina podem disparar o uso de modelo do executor de rascunhos e consumir cota ou custo.',
          confirmLabel: 'Retomar rotina',
          opener: resumeBtn,
          onConfirm: doResume,
        });
      } else {
        void doResume();
      }
    });
    controls.append(resumeBtn);
  }

  const runNowBtn = el('button', 'Executar agora');
  runNowBtn.type = 'button';
  runNowBtn.addEventListener('click', async () => {
    const current = generation;
    setBusy(true);
    try {
      const requestId = crypto.randomUUID();
      const res = await request(`/web/api/routines/${encodeURIComponent(routine.id)}/run`, { requestId });
      if (current !== generation) return;
      replaceRoutineInPlace(res.routine);
      const message = res.duplicate
        ? `Execução manual já registrada para ${title}.`
        : `Execução manual enfileirada para ${title}.`;
      setStatus(message, true);
    } catch (error) {
      if (current === generation) { setBusy(false); handleError(error, 'Não foi possível executar a rotina agora.'); }
    }
  });
  controls.append(runNowBtn);

  const deleteBtn = el('button', 'Excluir');
  deleteBtn.type = 'button';
  deleteBtn.addEventListener('click', () => {
    openConfirmDialog({
      title: `Excluir rotina “${title}”?`,
      body: 'A rotina será removida da lista ativa e não agendará novas execuções.',
      warning: 'O histórico de execuções anteriores continuará preservado no banco para auditoria.',
      confirmLabel: 'Excluir rotina',
      danger: true,
      opener: deleteBtn,
      onConfirm: async () => {
        const current = generation;
        setBusy(true);
        try {
          await request(`/web/api/routines/${encodeURIComponent(routine.id)}/delete`, {});
          if (current !== generation) return;
          currentRoutines = currentRoutines.filter(item => item.id !== routine.id);
          renderList();
          updateSummaryStatus();
          announceStatus(`Rotina ${title} excluída. Histórico preservado.`, { politeness: 'polite' });
        } catch (error) {
          if (current === generation) { setBusy(false); handleError(error, 'Não foi possível excluir a rotina.'); }
        }
      },
    });
  });
  controls.append(deleteBtn);

  const history = el('details', undefined, 'routine-history');
  history.dataset.historyState = 'idle';
  const historyBody = el('div', undefined, 'routine-history-body');
  history.append(el('summary', 'Histórico de execuções'), historyBody);
  history.addEventListener('toggle', () => {
    if (history.open && (history.dataset.historyState === 'idle' || history.dataset.historyState === 'error')) {
      void loadHistory(routine, history, historyBody);
    }
  });

  const technical = createTechnicalDetails([
    { label: 'ID', value: routine.id, code: true },
    { label: 'Ativada por', value: routine.activatedBy ?? '—', code: Boolean(routine.activatedBy) },
    { label: 'Política de atrasos', value: routine.missed, code: true },
    { label: 'Falhas consecutivas', value: `${routine.failures} / ${routine.maxFailures}` },
  ]);

  article.append(meta, heading, info, controls, history, technical);
  return article;
}

function renderList() {
  const list = $('#routine-list');
  if (!list) return;
  if (!currentRoutines.length) {
    const empty = el('div', undefined, 'empty');
    empty.append(
      el('h3', 'Nenhuma rotina cadastrada.'),
      el('p', 'Use “Nova rotina” acima para criar uma rotina diária, semanal, por intervalo ou por evento. Novas rotinas começam pausadas.'),
    );
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...currentRoutines.map(renderCard));
}

async function load() {
  if (!request) return;
  const current = generation;
  const refreshBtn = $('#routines-refresh');
  if (refreshBtn) refreshBtn.disabled = true;
  setStatus('Carregando rotinas…');
  try {
    const data = await request('/web/api/routines');
    if (current !== generation) return;
    if (!data.enabled) {
      currentRoutines = [];
      $('#routines-disabled').hidden = false;
      $('#routines-content').hidden = true;
      $('#routine-list').replaceChildren();
      setStatus('Rotinas desativadas na configuração deste serviço.');
      return;
    }
    $('#routines-disabled').hidden = true;
    $('#routines-content').hidden = false;
    currentRoutines = Array.isArray(data.routines) ? data.routines : [];
    renderList();
    updateSummaryStatus();
  } catch (error) {
    if (current !== generation) return;
    handleError(error, 'Não foi possível carregar as rotinas.');
  } finally {
    if (current === generation && refreshBtn) refreshBtn.disabled = false;
  }
}

async function handleCreateSubmit(event) {
  event.preventDefault();
  if (!request) return;
  setFormError('');
  const title = $('#routine-title').value.trim();
  const channelId = $('#routine-channel').value.trim();
  const rawId = $('#routine-id').value.trim();
  const id = rawId || slugifyRoutineId(title);
  if (!title) { setFormError('Informe um título para a rotina.'); return; }
  if (!channelId) { setFormError('Informe um assunto/canal para a rotina.'); return; }
  if (!id || !/^[A-Za-z0-9._:-]{1,120}$/.test(id)) {
    setFormError('Informe um identificador válido (letras, números, ., _, :, -).');
    return;
  }
  const kind = $('#routine-kind').value;
  const days = [...document.querySelectorAll('#routine-weekly-fields input[type="checkbox"]:checked')].map(box => Number(box.value));
  const built = buildScheduleFromForm({
    kind,
    at: $('#routine-at').value,
    timeZone: $('#routine-timezone').value,
    days,
    minutes: $('#routine-minutes').value,
    source: $('#routine-source').value,
  });
  if (!built.ok) { setFormError(built.error); return; }
  const payload = { id, title, channelId, schedule: built.schedule };
  if (kind !== 'event') payload.missed = $('#routine-missed').value;

  const submitBtn = $('#routine-create-submit');
  const current = generation;
  submitBtn.disabled = true;
  try {
    await request('/web/api/routines', payload);
    if (current !== generation) return;
    $('#routine-create-form').reset();
    $('#routine-channel').value = 'Pessoal';
    $('#routine-at').value = '09:00';
    $('#routine-timezone').value = defaultTimeZone();
    $('#routine-minutes').value = '60';
    updateScheduleFields();
    const drawer = $('#routine-create-drawer');
    if (drawer) drawer.open = false;
    await load();
    announceStatus(`Rotina “${title}” criada em estado pausado. Revise e clique em Retomar para ativar.`, { politeness: 'polite' });
  } catch (error) {
    if (current !== generation) return;
    if (error?.status === 401) { unauthorizedHandler?.(); return; }
    const code = error?.body?.error;
    setFormError(typeof code === 'string' && Object.hasOwn(SERVER_ERROR_MESSAGES, code)
      ? SERVER_ERROR_MESSAGES[code]
      : 'Não foi possível criar a rotina. Confira os campos e tente novamente.');
  } finally {
    if (current === generation) submitBtn.disabled = false;
  }
}

function bindStaticHandlers() {
  if (handlersBound) return;
  handlersBound = true;
  $('#routines-refresh')?.addEventListener('click', () => { void load(); });
  $('#routine-kind')?.addEventListener('change', updateScheduleFields);
  $('#routine-create-form')?.addEventListener('submit', event => { void handleCreateSubmit(event); });
  $('#routine-dialog-cancel')?.addEventListener('click', () => closeConfirmDialog(true));
  $('#routine-dialog-confirm')?.addEventListener('click', async () => {
    const pending = confirmState;
    if (!pending) return;
    const confirmBtn = $('#routine-dialog-confirm');
    confirmBtn.disabled = true;
    closeConfirmDialog(false);
    await pending.onConfirm();
    if (pending.opener?.isConnected) focusOnTransition({ target: pending.opener, fallback: $('#routines-heading') });
    else focusOnTransition({ target: $('#routines-heading') });
  });
  $('#routine-confirm-dialog')?.addEventListener('cancel', event => {
    event.preventDefault();
    closeConfirmDialog(true);
  });
}

/** Starts the Routines view with the panel's authenticated request transport. */
export function startRoutines(transport, { onUnauthorized } = {}) {
  bindStaticHandlers();
  request = transport;
  unauthorizedHandler = onUnauthorized;
  generation++;
  const tzInput = $('#routine-timezone');
  if (tzInput && !tzInput.value) tzInput.value = defaultTimeZone();
  updateScheduleFields();
  void load();
}

/** Stops the Routines view and clears transient DOM state on logout. */
export function stopRoutines() {
  generation++;
  request = undefined;
  unauthorizedHandler = undefined;
  currentRoutines = [];
  closeConfirmDialog(false);
  $('#routine-list')?.replaceChildren();
  setStatus('');
  setFormError('');
  const disabled = $('#routines-disabled');
  const content = $('#routines-content');
  if (disabled) disabled.hidden = true;
  if (content) content.hidden = true;
}
