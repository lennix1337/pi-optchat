const VOICE_ERROR_MESSAGES = {
  voice_busy: 'Já há uma ação de voz em andamento. Conclua ou cancele antes de tentar novamente. Nada foi enviado.',
  consent_requires_human_gesture: 'Clique diretamente no botão para iniciar a gravação. Nada foi enviado.',
  not_recording: 'Nenhuma gravação ativa para encerrar. Nada foi enviado.',
  stop_requires_human_gesture: 'Clique diretamente no botão para parar e transcrever. Nada foi enviado.',
  no_audio_to_retry: 'Não há áudio guardado para tentar transcrever novamente. Nada foi enviado.',
  retry_requires_human_gesture: 'Clique diretamente no botão para tentar transcrever novamente. Nada foi enviado.',
  not_reviewing: 'Não há transcrição aberta para revisar ou enviar. Nada foi enviado.',
  confirmation_requires_human_gesture: 'Clique diretamente no botão de envio para confirmar o texto. Nada foi enviado.',
  transcript_invalid: 'A transcrição precisa ter entre 1 e 200 caracteres antes do envio. Nada foi enviado.',
  confirmation_required: 'Revise e confirme o texto antes de enviar. Nada foi enviado.',
  voice_sending: 'O envio já está em andamento e não pode ser cancelado agora.',
  voice_audio_too_long: 'A gravação passou do limite de 30 segundos. Grave novamente em até 30 segundos; nada foi enviado.',
  voice_audio_empty: 'Nenhum áudio foi capturado na gravação. Tente gravar novamente; nada foi enviado.',
  capture_failed: 'A gravação falhou. O áudio foi descartado e nada foi enviado.',
  'panel busy': 'O painel está ocupado com outra ação. Aguarde concluir e tente enviar novamente; nada foi enviado.',
  'coordination unavailable': 'Este navegador não oferece coordenação segura entre abas. Use Edge ou Chromium neste computador; nada foi enviado.',
  'pending mutation': 'Há uma ação anterior aguardando confirmação. Atualize o histórico antes de enviar; nada foi enviado.',
  request_401: 'Sessão encerrada. Entre novamente antes de enviar por voz; nada foi enviado.',
  request_409: 'O estado da caixa mudou enquanto você enviava. Atualize a caixa e tente novamente; nada foi enviado.',
};

const VOICE_ERROR_FALLBACK = 'Não foi possível concluir a ação de voz. Tente novamente; nada foi enviado.';

export function formatVoiceError(error) {
  const code = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : '';
  if (Object.hasOwn(VOICE_ERROR_MESSAGES, code)) return VOICE_ERROR_MESSAGES[code];
  if (error?.status === 401) return VOICE_ERROR_MESSAGES.request_401;
  if (error?.status === 409) return VOICE_ERROR_MESSAGES.request_409;
  return VOICE_ERROR_FALLBACK;
}

export const capabilityLabels = {
  service: 'Serviço local',
  'agent-work': 'Execução com modelo',
  tasks: 'Tarefas locais',
  routines: 'Rotinas',
  memory: 'Memória local',
  secrets: 'Cofre de segredos',
  computer: 'Computador isolado',
  'email-briefing': 'Resumo de e-mail',
  calendar: 'Agenda',
  alerts: 'Alertas locais',
};

export function formatCapability(slug) {
  return typeof slug === 'string' && Object.hasOwn(capabilityLabels, slug)
    ? capabilityLabels[slug]
    : 'Outro recurso';
}

export const urgencyLabels = {
  urgent: 'Urgente',
  normal: 'Normal',
  low: 'Baixa',
};

export function formatUrgency(urgency) {
  return typeof urgency === 'string' && Object.hasOwn(urgencyLabels, urgency)
    ? urgencyLabels[urgency]
    : 'Normal';
}

export const briefingReasonLabels = {
  suspected_injection: 'Possível tentativa de instrução suspeita',
  executable_attachment: 'Anexo executável',
  promotional: 'Mensagem promocional',
  urgent_terms: 'Termos de urgência',
  trusted_sender: 'Remetente confiável',
  no_signal: 'Sem sinal específico',
  direct_question: 'Pergunta direta',
  awaiting_reply: 'Aguardando resposta',
  awaiting_reply_unverified: 'Aguardando resposta (remetente não verificado)',
  source_unavailable: 'Fonte indisponível',
  changed_since_last_briefing: 'Atualizado desde o último resumo',
  recurring_event: 'Evento recorrente',
  event: 'Evento na agenda',
  conflict: 'Conflito na agenda',
  bill_overdue: 'Conta vencida',
  bill_due_soon: 'Conta vence em breve',
  bill_upcoming: 'Conta próxima do vencimento',
  suggested: 'Sugestão',
  queued: 'Na fila',
  working: 'Em andamento',
  needs_input: 'Precisa de você',
  ready_for_review: 'Revisar resultado',
  succeeded: 'Concluída',
  failed: 'Falhou',
  cancelled: 'Cancelada',
  resolved: 'Arquivada',
};

const RAW_CODE_PATTERN = /^[a-z0-9]+(?:[_:-][a-z0-9]+)*$/;

export function formatBriefingReason(reason) {
  if (typeof reason !== 'string' || !reason.trim()) return 'Item do resumo';
  if (Object.hasOwn(briefingReasonLabels, reason)) return briefingReasonLabels[reason];
  return RAW_CODE_PATTERN.test(reason.trim()) ? 'Item do resumo' : reason.trim();
}

const KNOWN_CONNECTIONS = {
  personal: 'pessoal',
  pessoal: 'pessoal',
  dentai: 'DentAI',
  work: 'trabalho',
  trabalho: 'trabalho',
};

function connectionSuffix(connectionId) {
  if (!connectionId) return '';
  const key = connectionId.toLowerCase();
  return Object.hasOwn(KNOWN_CONNECTIONS, key) ? ` (${KNOWN_CONNECTIONS[key]})` : '';
}

export function formatSourceName(sourceId) {
  if (typeof sourceId !== 'string' || !sourceId.trim()) return 'Fonte externa';
  const raw = sourceId.trim();
  const lower = raw.toLowerCase();
  if (lower === 'tasks' || lower.startsWith('task:')) return 'Tarefas locais';
  if (lower === 'google') return 'Google';
  if (lower === 'mail' || lower === 'gmail') return 'E-mail';
  if (lower === 'calendar') return 'Agenda';
  if (lower.startsWith('source:')) return formatSourceName(raw.slice('source:'.length));
  if (lower.startsWith('gmail:')) {
    const [, conn] = raw.split(':');
    return `E-mail${connectionSuffix(conn)}`;
  }
  if (lower.startsWith('calendar:')) {
    const [, conn] = raw.split(':');
    return `Agenda${connectionSuffix(conn)}`;
  }
  if (lower.endsWith(':mail')) {
    const conn = raw.slice(0, -':mail'.length);
    return `E-mail${connectionSuffix(conn)}`;
  }
  if (lower.endsWith(':calendar')) {
    const conn = raw.slice(0, -':calendar'.length);
    return `Agenda${connectionSuffix(conn)}`;
  }
  return 'Fonte externa';
}

export const notificationCategoryLabels = {
  task_suggested: 'Nova sugestão de tarefa',
  task_needs_input: 'Tarefa aguardando sua resposta',
  task_ready_for_review: 'Tarefa pronta para revisão',
  task_finished: 'Tarefa concluída',
  task_failed: 'Falha em tarefa',
  briefing_ready: 'Resumo do dia pronto',
  meeting_prep_ready: 'Preparo de reunião disponível',
  weekly_review_ready: 'Revisão semanal pronta',
  weekly_review_degraded: 'Revisão semanal parcial',
  approval_pending: 'Ação aguardando revisão',
  effect_uncertain: 'Ação precisa de conferência',
  tasks_burst: 'Várias tarefas atualizadas',
  routine_paused: 'Rotina pausada',
  signal_attention: 'Sinal monitorado precisa de atenção',
  signal_cleared: 'Sinal monitorado normalizado',
};

export function formatNotificationCategory(category) {
  return typeof category === 'string' && Object.hasOwn(notificationCategoryLabels, category)
    ? notificationCategoryLabels[category]
    : 'Aviso do sistema';
}

const NOTIFICATION_REASON_LABELS = {
  no_consent: 'sem consentimento do canal',
  burst: 'agrupado por limite de avisos',
  dispatch_in_flight: 'envio em andamento',
  quiet_hours: 'horário de silêncio',
  transport_failed: 'falha no transporte local',
};

export function formatNotificationReason(reason) {
  if (typeof reason !== 'string' || !reason.trim()) return '';
  if (Object.hasOwn(NOTIFICATION_REASON_LABELS, reason)) return NOTIFICATION_REASON_LABELS[reason];
  return RAW_CODE_PATTERN.test(reason.trim()) ? 'detalhe técnico disponível' : reason.trim();
}

export const sourceKindLabels = {
  'trusted-local-human': 'Operador local',
  external: 'Canal externo',
  worker: 'Serviço automático',
  model: 'Modelo',
};

export function formatSourceKind(sourceKind) {
  return typeof sourceKind === 'string' && Object.hasOwn(sourceKindLabels, sourceKind)
    ? sourceKindLabels[sourceKind]
    : 'Origem registrada';
}

export const actorLabels = {
  operator: 'Operador',
  'web-operator': 'Painel web',
  'assistant-client': 'Assistente',
  'draft-executor': 'Executor de rascunhos',
  'tool-executor': 'Executor de ferramentas',
};

export function formatActor(actorId) {
  if (typeof actorId !== 'string' || !actorId.trim()) return 'Origem automática';
  const raw = actorId.trim();
  if (Object.hasOwn(actorLabels, raw)) return actorLabels[raw];
  if (raw.startsWith('routine:')) return 'Rotina automática';
  if (raw.startsWith('slack:')) return 'Slack';
  if (raw.startsWith('teams:')) return 'Teams';
  if (raw.startsWith('fixture:') || raw.includes('fixture')) return 'Ambiente de teste';
  return 'Origem automática';
}

export function formatArtifactOrigin(producerId) {
  if (typeof producerId !== 'string' || !producerId.trim()) return 'Produzido localmente';
  const raw = producerId.trim();
  if (raw === 'operator') return 'Produzido pelo operador';
  if (raw === 'web-operator') return 'Produzido pelo painel web';
  if (raw === 'assistant-client') return 'Produzido pelo assistente';
  if (raw === 'draft-executor') return 'Produzido pelo executor de rascunhos';
  if (raw === 'tool-executor') return 'Produzido pelo executor de ferramentas';
  if (raw.startsWith('routine:')) return 'Produzido por rotina automática';
  if (raw.startsWith('fixture:')) return 'Produzido em ambiente de teste';
  return 'Produzido localmente';
}

export function formatRevision(revision) {
  const n = Number(revision);
  return Number.isFinite(n) ? `revisão ${n}` : 'revisão desconhecida';
}

/** Builds a collapsed `<details>` element for technical provenance fields. */
export function createTechnicalDetails(entries, { summary = 'Detalhes técnicos' } = {}) {
  const details = document.createElement('details');
  details.className = 'technical-details';
  const heading = document.createElement('summary');
  heading.textContent = summary;
  details.append(heading);
  const list = document.createElement('dl');
  for (const entry of entries) {
    if (!entry || entry.value === undefined || entry.value === null || entry.value === '') continue;
    const dt = document.createElement('dt');
    dt.textContent = entry.label;
    const dd = document.createElement('dd');
    if (entry.code) {
      const code = document.createElement('code');
      code.textContent = String(entry.value);
      dd.append(code);
    } else {
      dd.textContent = String(entry.value);
    }
    list.append(dt, dd);
  }
  details.append(list);
  return details;
}
