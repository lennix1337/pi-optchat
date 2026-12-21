import RFB from '@novnc/novnc/lib/rfb.js';
const alertRegion = document.getElementById('live-alert') ?? (() => {
  const node = document.createElement('div');
  node.id = 'live-alert';
  node.className = 'sr-only';
  node.setAttribute('role', 'alert');
  node.setAttribute('aria-live', 'assertive');
  node.setAttribute('aria-atomic', 'true');
  (document.querySelector('header') ?? document.body).append(node);
  return node;
})();
let alertTimer;
function announceStatus(message) {
  clearTimeout(alertTimer);
  const text = String(message ?? '').trim();
  alertRegion.textContent = '';
  if (!text) return;
  alertTimer = setTimeout(() => { alertRegion.textContent = text; }, 50);
}
const screen = document.getElementById('screen');
const status = document.getElementById('status');
const releaseButton = document.getElementById('release-focus');
const reconnectButton = document.getElementById('reconnect');
const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
let rfb = null;
let cleanupRfb = null;
let focusReleased = false;
let disconnected = false;
let connecting = false;

function isEscapeChord(event) {
  if (event.key !== 'Escape') return false;
  if (event.ctrlKey && event.altKey && !event.metaKey) return true;
  return event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}

function updateFocusButton() {
  if (!releaseButton) return;
  releaseButton.textContent = focusReleased ? 'Focus remote display' : 'Release keyboard focus';
  releaseButton.disabled = disconnected || connecting;
}

function updateReconnectButton() {
  if (!reconnectButton) return;
  reconnectButton.hidden = !disconnected && !connecting;
  reconnectButton.disabled = connecting;
  reconnectButton.textContent = connecting ? 'Reconnecting…' : 'Reconnect';
}

function releaseRemoteFocus() {
  if (disconnected || connecting) return;
  if (rfb && typeof rfb.blur === 'function') rfb.blur();
  focusReleased = true;
  updateFocusButton();
  if (status) {
    status.textContent = 'Keyboard focus released from remote display';
  }
  if (releaseButton) releaseButton.focus();
}

function restoreRemoteFocus() {
  if (disconnected || connecting) return;
  focusReleased = false;
  updateFocusButton();
  if (status) status.textContent = 'Isolated computer — human control';
  if (rfb && typeof rfb.focus === 'function') rfb.focus();
}

function detachCurrentRfb() {
  if (cleanupRfb) {
    cleanupRfb();
    cleanupRfb = null;
  }
  rfb = null;
}

function connect(isReconnect = false) {
  if (connecting) return;
  detachCurrentRfb();
  if (isReconnect) {
    connecting = true;
    disconnected = true;
    focusReleased = false;
    updateFocusButton();
    updateReconnectButton();
    if (status) status.textContent = 'Reconnecting to isolated computer…';
    announceStatus('Reconnecting to isolated computer…');
    if (screen) screen.replaceChildren();
  }

  let instance;
  try {
    instance = new RFB(screen, `${protocol}//${location.host}/websockify`);
  } catch {
    connecting = false;
    disconnected = true;
    focusReleased = false;
    updateFocusButton();
    updateReconnectButton();
    const message = 'Could not start a new remote session. Click Reconnect to try again.';
    if (status) status.textContent = message;
    announceStatus(message);
    return;
  }

  rfb = instance;
  instance.scaleViewport = true;
  instance.resizeSession = false;

  const onConnect = () => {
    if (rfb !== instance) return;
    const wasReconnect = connecting || disconnected;
    connecting = false;
    disconnected = false;
    focusReleased = false;
    updateFocusButton();
    updateReconnectButton();
    if (status) status.textContent = 'Isolated computer — human control';
    if (wasReconnect) {
      announceStatus('Reconnected to isolated computer');
      if (typeof instance.focus === 'function') instance.focus();
    }
  };

  const onDisconnect = (event) => {
    if (rfb !== instance) return;
    connecting = false;
    disconnected = true;
    focusReleased = false;
    updateFocusButton();
    updateReconnectButton();
    const clean = Boolean(event?.detail?.clean);
    const message = clean
      ? 'Disconnected cleanly — the remote session closed. Click Reconnect if takeover is still active.'
      : 'Disconnected unexpectedly — connection lost. Click Reconnect to resume control.';
    if (status) status.textContent = message;
    announceStatus(message);
  };

  instance.addEventListener('connect', onConnect);
  instance.addEventListener('disconnect', onDisconnect);
  cleanupRfb = () => {
    if (typeof instance.removeEventListener === 'function') {
      instance.removeEventListener('connect', onConnect);
      instance.removeEventListener('disconnect', onDisconnect);
    }
  };
}

window.addEventListener('keydown', (event) => {
  if (disconnected || connecting || !isEscapeChord(event)) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  releaseRemoteFocus();
}, { capture: true });

connect(false);

if (releaseButton) {
  releaseButton.addEventListener('click', () => {
    if (disconnected || connecting) return;
    if (focusReleased) restoreRemoteFocus();
    else releaseRemoteFocus();
  });
}

if (reconnectButton) {
  reconnectButton.addEventListener('click', () => {
    connect(true);
  });
}

if (screen) {
  screen.addEventListener('focusin', () => {
    if (disconnected || connecting || !focusReleased) return;
    focusReleased = false;
    updateFocusButton();
    if (status) status.textContent = 'Isolated computer — human control';
  });
}
