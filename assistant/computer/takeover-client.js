import RFB from '@novnc/novnc/lib/rfb.js';
const status = document.getElementById('status');
const alertRegion = document.getElementById('live-alert') ?? (() => {
  const node = document.createElement('div');
  node.id = 'live-alert';
  node.className = 'sr-only';
  node.setAttribute('role', 'alert');
  node.setAttribute('aria-live', 'assertive');
  node.setAttribute('aria-atomic', 'true');
  document.body.append(node);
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
const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
const rfb = new RFB(screen, `${protocol}//${location.host}/websockify`);
rfb.scaleViewport = true;
rfb.resizeSession = false;
rfb.addEventListener('disconnect', () => {
  status.textContent = 'Disconnected';
  announceStatus('Disconnected');
});
