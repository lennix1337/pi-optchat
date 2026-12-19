import RFB from '@novnc/novnc/lib/rfb.js';
const screen = document.getElementById('screen');
const status = document.getElementById('status');
const releaseButton = document.getElementById('release-focus');
const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
let rfb = null;
let focusReleased = false;
let disconnected = false;

function isEscapeChord(event) {
  if (event.key !== 'Escape') return false;
  if (event.ctrlKey && event.altKey && !event.metaKey) return true;
  return event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}

function updateFocusButton() {
  if (!releaseButton) return;
  releaseButton.textContent = focusReleased ? 'Focus remote display' : 'Release keyboard focus';
}

function releaseRemoteFocus() {
  if (rfb && typeof rfb.blur === 'function') rfb.blur();
  focusReleased = true;
  updateFocusButton();
  if (status && !disconnected) {
    status.textContent = 'Keyboard focus released from remote display';
  }
  if (releaseButton) releaseButton.focus();
}

function restoreRemoteFocus() {
  if (disconnected) return;
  focusReleased = false;
  updateFocusButton();
  if (status) status.textContent = 'Isolated computer — human control';
  if (rfb && typeof rfb.focus === 'function') rfb.focus();
}

window.addEventListener('keydown', (event) => {
  if (!isEscapeChord(event)) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  releaseRemoteFocus();
}, { capture: true });

rfb = new RFB(screen, `${protocol}//${location.host}/websockify`);
rfb.scaleViewport = true;
rfb.resizeSession = false;
rfb.addEventListener('disconnect', () => {
  disconnected = true;
  if (status) status.textContent = 'Disconnected';
});

if (releaseButton) {
  releaseButton.addEventListener('click', () => {
    if (disconnected) return;
    if (focusReleased) restoreRemoteFocus();
    else releaseRemoteFocus();
  });
}

if (screen) {
  screen.addEventListener('focusin', () => {
    if (disconnected || !focusReleased) return;
    focusReleased = false;
    updateFocusButton();
    if (status) status.textContent = 'Isolated computer — human control';
  });
}
