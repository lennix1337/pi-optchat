import { VoiceDraft, voiceMessages } from './voice.js';
import { browserMedia, localVoiceProvider } from './media.js';
import { focusOnTransition } from '../focus.js';
import { formatVoiceError } from '../format.js';

const $ = selector => document.querySelector(selector);
const stateMessages = {
  idle: 'Pronto para gravar até 30 segundos. O navegador pedirá o microfone.',
  requesting: 'Aguardando permissão do microfone. Você pode cancelar.',
  recording: 'Gravando… Pare para transcrever ou cancele para descartar.',
  captured: 'Gravação encerrada após 30 segundos. Transcreva ou descarte.',
  transcribing: 'Transcrevendo localmente…',
  review: 'Revise a transcrição. Nada foi enviado ainda.',
  confirmed: 'Enviando o texto revisado…',
  sending: 'Enviando o texto revisado…',
  sent: 'Texto entregue ao painel como nova tarefa. Confira o aviso de resultado.',
  cancelled: 'Gravação cancelada. O áudio e o texto foram descartados.',
};
let draft;
let lifecycle = 0;
let lastRequest;
let lastSend;
let lastOptions;

/** Reuse the configured Pi Voice model through the authenticated local service; no cloud upload. */
export async function startVoice(request, send, options = {}) {
  const wasInside = options.restoreFocus === true || isInsideVoice(document.activeElement);
  stopVoice();
  lastRequest = request; lastSend = send; lastOptions = options;
  const generation = lifecycle;
  if ($('#voice-status')) { $('#voice-status').textContent = 'Consultando o transcritor local…'; $('#voice-status').hidden = false; }
  if ($('#voice-record')) $('#voice-record').disabled = true;
  let status;
  try { status = await request('/web/api/voice/status'); }
  catch { status = { version: 1, state: 'blocked', reason: 'status_check_failed', languages: [] }; }
  if (lifecycle !== generation) return;
  const statusFailed = status?.reason === 'status_check_failed';
  if (!statusFailed) options.onStatusReady?.();
  draft = new VoiceDraft({ status, provider: status.state === 'available' ? localVoiceProvider(request) : null, media: browserMedia(), onSend: send, onChange: () => render() });
  render(wasInside);
  return !statusFailed;
}
export function stopVoice() {
  lifecycle++;
  if (draft && draft.state !== 'sending') draft.cancel();
  draft = undefined;
  if ($('#voice-status')) $('#voice-status').hidden = false;
  if ($('#voice-review')) $('#voice-review').hidden = true;
  if ($('#voice-transcript')) $('#voice-transcript').value = '';
  if ($('#voice-recovery')) $('#voice-recovery').hidden = true;
  if ($('#voice-status-recovery')) $('#voice-status-recovery').hidden = true;
  if ($('#voice-status-retry')) $('#voice-status-retry').disabled = false;
}
/** Leaving the Voice view hides the stop control, so a microphone still open is released first; audio already captured stays until an explicit discard. */
export function cancelVoiceCapture() {
  if (draft && ['requesting', 'recording'].includes(draft.state)) { draft.cancel(); render(); }
}
function isInsideVoice(active) {
  if (!active) return false;
  const voice = $('.voice');
  if (voice && typeof voice.contains === 'function') return voice.contains(active);
  return [$('#voice-record'), $('#voice-stop'), $('#voice-cancel'), $('#voice-transcript'), $('#voice-discard'), $('#voice-status-retry'), $('#voice-retry'), $('#voice-recovery-discard')].includes(active);
}
function isHiddenOrDisabled(active) {
  if (!active) return true;
  if (active.disabled || active.hidden) return true;
  if (typeof active.closest === 'function' && active.closest('[hidden]')) return true;
  for (const container of [$('#voice-review'), $('#voice-recovery'), $('#voice-status-recovery')]) {
    if (container?.hidden && typeof container.contains === 'function' && container.contains(active)) return true;
  }
  return false;
}
function render(forceFocus = false) {
  if (!draft) return;
  const statusFailed = draft.status?.reason === 'status_check_failed';
  const blocked = draft.status?.state !== 'available';
  const hasRetainedAudio = draft.state === 'failed' && Boolean(draft.audio);
  const active = document.activeElement;
  const activeInVoice = isInsideVoice(active);
  const statusMessage = hasRetainedAudio
    ? voiceMessages.transcription_retryable
    : (draft.reason && voiceMessages[draft.reason])
      || (statusFailed ? voiceMessages.status_check_failed : blocked ? voiceMessages.provider_unavailable : stateMessages[draft.state]);
  if ($('#voice-status')) {
    $('#voice-status').textContent = statusMessage;
    $('#voice-status').hidden = statusFailed || hasRetainedAudio;
  }
  if ($('#voice-status-recovery')) $('#voice-status-recovery').hidden = !statusFailed;
  if ($('#voice-status-retry')) $('#voice-status-retry').disabled = false;
  if ($('#voice-recovery')) $('#voice-recovery').hidden = !hasRetainedAudio;
  if ($('#voice-recovery-text') && hasRetainedAudio) $('#voice-recovery-text').textContent = voiceMessages.transcription_retryable;
  if ($('#voice-record')) $('#voice-record').disabled = blocked || hasRetainedAudio || !['idle', 'blocked', 'cancelled', 'failed', 'sent'].includes(draft.state);
  if ($('#voice-stop')) {
    $('#voice-stop').hidden = !['recording', 'captured'].includes(draft.state);
    $('#voice-stop').textContent = draft.state === 'captured' ? 'Transcrever gravação' : 'Parar e transcrever';
  }
  if ($('#voice-cancel')) $('#voice-cancel').hidden = !['requesting', 'recording', 'captured', 'transcribing'].includes(draft.state);
  if ($('#voice-review')) $('#voice-review').hidden = !['review', 'confirmed', 'sending'].includes(draft.state);
  if (draft.state === 'review' && $('#voice-transcript') && document.activeElement !== $('#voice-transcript')) $('#voice-transcript').value = draft.transcript;
  if ((activeInVoice || forceFocus) && (isHiddenOrDisabled(active) || !activeInVoice || document.activeElement !== active)) {
    const heading = $('#voice-heading');
    if (draft.state === 'recording' || draft.state === 'captured') {
      focusOnTransition({ target: [$('#voice-stop'), $('#voice-cancel')], fallback: heading });
    } else if (draft.state === 'requesting' || draft.state === 'transcribing') {
      focusOnTransition({ target: $('#voice-cancel'), fallback: heading });
    } else if (draft.state === 'review') {
      focusOnTransition({ target: $('#voice-transcript'), fallback: heading });
    } else if (hasRetainedAudio) {
      focusOnTransition({ target: [$('#voice-retry'), $('#voice-recovery-discard')], fallback: heading });
    } else if (statusFailed) {
      focusOnTransition({ target: $('#voice-status-retry'), fallback: heading });
    } else {
      focusOnTransition({ target: $('#voice-record'), fallback: heading });
    }
  }
}
async function act(operation) {
  if (!draft) return;
  const wasInside = isInsideVoice(document.activeElement);
  try { const pending = operation(draft); render(wasInside); await pending; }
  catch (error) {
    if (!draft || error?.status === 401) return;
    if ($('#voice-status')) $('#voice-status').textContent = formatVoiceError(error);
    return;
  }
  render(wasInside);
}
$('#voice-record')?.addEventListener('click', event => act(d => d.start(event)));
$('#voice-stop')?.addEventListener('click', event => act(d => d.stop(event)));
$('#voice-cancel')?.addEventListener('click', () => act(d => d.cancel()));
$('#voice-discard')?.addEventListener('click', () => act(d => d.cancel()));
$('#voice-retry')?.addEventListener('click', event => act(d => d.retryTranscribe(event)));
$('#voice-recovery-discard')?.addEventListener('click', () => act(d => d.cancel()));
$('#voice-status-retry')?.addEventListener('click', () => {
  if (!lastRequest) return;
  const retryButton = $('#voice-status-retry');
  if (retryButton) retryButton.disabled = true;
  void startVoice(lastRequest, lastSend, { ...lastOptions, restoreFocus: true });
});
$('#voice-transcript')?.addEventListener('input', event => { if (draft?.state === 'review') draft.edit(event.target.value); });
$('#voice-review')?.addEventListener('submit', event => {
  event.preventDefault();
  void act(async d => { d.confirm(event); await d.send(); });
});
