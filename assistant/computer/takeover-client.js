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
const screenOverlay = document.getElementById('screen-overlay');
const overlayHeading = document.getElementById('overlay-heading');
const overlayMessage = document.getElementById('overlay-message');
const overlayAction = document.getElementById('overlay-action');
const overlayIconConnecting = document.getElementById('overlay-icon-connecting');
const overlayIconLock = document.getElementById('overlay-icon-lock');
const overlayIconDisconnected = document.getElementById('overlay-icon-disconnected');
const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
let rfb = null;
let cleanupRfb = null;
let focusReleased = false;
let disconnected = false;
let connecting = false;
let contended = false;
let hasConnectedOnce = false;
let connectAttempt = 0;

function isEscapeChord(event) {
  if (event.key !== 'Escape') return false;
  if (event.ctrlKey && event.altKey && !event.metaKey) return true;
  return event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}

function updateFocusButton() {
  if (!releaseButton) return;
  releaseButton.textContent = focusReleased ? 'Focus remote display' : 'Release keyboard focus';
  releaseButton.disabled = disconnected || connecting || contended;
}

function updateReconnectButton() {
  if (!reconnectButton) return;
  if (contended) {
    reconnectButton.hidden = true;
    reconnectButton.disabled = true;
    reconnectButton.textContent = 'Reconnect';
    return;
  }
  reconnectButton.hidden = !disconnected;
  reconnectButton.disabled = connecting;
  reconnectButton.textContent = connecting ? 'Reconnecting…' : 'Reconnect';
}

function showOverlay({ icon, heading, message, actionLabel }) {
  if (overlayIconConnecting) overlayIconConnecting.toggleAttribute('hidden', icon !== 'connecting');
  if (overlayIconLock) overlayIconLock.toggleAttribute('hidden', icon !== 'lock');
  if (overlayIconDisconnected) overlayIconDisconnected.toggleAttribute('hidden', icon !== 'disconnected');
  if (overlayHeading) overlayHeading.textContent = heading;
  if (overlayMessage) overlayMessage.textContent = message;
  if (overlayAction) {
    if (actionLabel) {
      overlayAction.textContent = actionLabel;
      overlayAction.hidden = false;
      overlayAction.disabled = false;
    } else {
      overlayAction.hidden = true;
      overlayAction.disabled = true;
    }
  }
  if (screenOverlay) screenOverlay.hidden = false;
}

function hideOverlay() {
  if (screenOverlay) screenOverlay.hidden = true;
}

async function checkControllerOccupied() {
  try {
    const response = await fetch('/takeover-status', { cache: 'no-store' });
    if (!response.ok) return null;
    const data = await response.json();
    return Boolean(data?.activeController);
  } catch {
    return null;
  }
}

function enterContentionState(restoreActionFocus = false) {
  detachCurrentRfb();
  connecting = false;
  disconnected = true;
  contended = true;
  focusReleased = false;
  updateFocusButton();
  updateReconnectButton();
  if (status) status.textContent = 'Controlled in another browser tab';
  announceStatus('Controlled in another browser tab. Close the other tab, then choose Check again to take control here.');
  showOverlay({
    icon: 'lock',
    heading: 'Controlled in another browser tab',
    message: 'Another browser tab currently holds control of this isolated computer. Close the other tab, then check again to take control here.',
    actionLabel: 'Check again',
  });
  if (restoreActionFocus && overlayAction && document.activeElement === document.body) {
    overlayAction.focus();
  }
}

function releaseRemoteFocus() {
  if (disconnected || connecting || contended) return;
  if (rfb && typeof rfb.blur === 'function') rfb.blur();
  focusReleased = true;
  updateFocusButton();
  if (status) {
    status.textContent = 'Keyboard focus released from remote display';
  }
  if (releaseButton) releaseButton.focus();
}

function restoreRemoteFocus() {
  if (disconnected || connecting || contended) return;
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

async function connect(isReconnect = false) {
  if (connecting) return;
  const startedFromOverlayAction = Boolean(overlayAction && document.activeElement === overlayAction);
  const attempt = ++connectAttempt;
  detachCurrentRfb();
  connecting = true;
  disconnected = isReconnect;
  contended = false;
  focusReleased = false;
  updateFocusButton();
  updateReconnectButton();
  if (isReconnect) {
    if (status) status.textContent = 'Reconnecting to isolated computer…';
    announceStatus('Reconnecting to isolated computer…');
    if (screen) screen.replaceChildren();
    showOverlay({
      icon: 'connecting',
      heading: 'Reconnecting to isolated computer…',
      message: 'Establishing a secure display session for this isolated computer.',
      actionLabel: null,
    });
  } else {
    if (status) status.textContent = 'Connecting to isolated computer...';
    showOverlay({
      icon: 'connecting',
      heading: 'Connecting to isolated computer...',
      message: 'Establishing a secure display session for this isolated computer.',
      actionLabel: null,
    });
  }

  const occupied = await checkControllerOccupied();
  if (attempt !== connectAttempt) return;
  if (occupied === true) {
    enterContentionState(startedFromOverlayAction);
    return;
  }

  let instance;
  try {
    instance = new RFB(screen, `${protocol}//${location.host}/websockify`);
  } catch {
    connecting = false;
    disconnected = true;
    contended = false;
    focusReleased = false;
    updateFocusButton();
    updateReconnectButton();
    const message = 'Could not start a new remote session. Click Reconnect to try again.';
    if (status) status.textContent = message;
    announceStatus(message);
    showOverlay({
      icon: 'disconnected',
      heading: 'Could not start remote session',
      message,
      actionLabel: 'Reconnect',
    });
    if (startedFromOverlayAction && overlayAction && document.activeElement === document.body) {
      overlayAction.focus();
    }
    return;
  }

  rfb = instance;
  instance.scaleViewport = true;
  instance.resizeSession = false;

  let connectedThisAttempt = false;
  const onConnect = () => {
    if (rfb !== instance) return;
    connectedThisAttempt = true;
    connecting = false;
    disconnected = false;
    contended = false;
    focusReleased = false;
    hasConnectedOnce = true;
    updateFocusButton();
    updateReconnectButton();
    hideOverlay();
    if (status) status.textContent = 'Isolated computer — human control';
    if (isReconnect) {
      announceStatus('Reconnected to isolated computer');
    }
    if (typeof instance.focus === 'function' && (isReconnect || (startedFromOverlayAction && document.activeElement === document.body))) {
      instance.focus();
    }
  };

  const onDisconnect = async (event) => {
    if (rfb !== instance) return;
    const clean = Boolean(event?.detail?.clean);
    connecting = false;
    disconnected = true;
    focusReleased = false;
    updateFocusButton();

    if (!clean) {
      const disconnectAttempt = ++connectAttempt;
      const occupiedAfterDisconnect = await checkControllerOccupied();
      if (disconnectAttempt !== connectAttempt || rfb !== instance) return;
      if (occupiedAfterDisconnect === true) {
        enterContentionState(!connectedThisAttempt && startedFromOverlayAction);
        return;
      }
    }

    contended = false;
    updateFocusButton();
    updateReconnectButton();
    const message = clean
      ? 'Disconnected cleanly — the remote session closed. Click Reconnect if takeover is still active.'
      : 'Disconnected unexpectedly — connection lost. Click Reconnect to resume control.';
    if (status) status.textContent = message;
    announceStatus(message);
    showOverlay({
      icon: 'disconnected',
      heading: clean ? 'Remote session closed' : 'Connection lost',
      message: clean
        ? 'The remote session closed cleanly. Click Reconnect if takeover is still active.'
        : 'The connection to the isolated computer was lost. Click Reconnect to resume control.',
      actionLabel: 'Reconnect',
    });
    if (!connectedThisAttempt && startedFromOverlayAction && overlayAction && document.activeElement === document.body) {
      overlayAction.focus();
    }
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
  if (disconnected || connecting || contended || !isEscapeChord(event)) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  releaseRemoteFocus();
}, { capture: true });

connect(false);

if (releaseButton) {
  releaseButton.addEventListener('click', () => {
    if (disconnected || connecting || contended) return;
    if (focusReleased) restoreRemoteFocus();
    else releaseRemoteFocus();
  });
}

if (reconnectButton) {
  reconnectButton.addEventListener('click', () => {
    connect(true);
  });
}

if (overlayAction) {
  overlayAction.addEventListener('click', () => {
    if (connecting) return;
    connect(contended ? hasConnectedOnce : true);
  });
}

if (screen) {
  screen.addEventListener('focusin', () => {
    if (disconnected || connecting || contended || !focusReleased) return;
    focusReleased = false;
    updateFocusButton();
    if (status) status.textContent = 'Isolated computer — human control';
  });
}
