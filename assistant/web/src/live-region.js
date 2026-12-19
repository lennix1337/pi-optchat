function createRegion(doc, role, politeness) {
  const node = doc.createElement('div');
  node.className = 'sr-only';
  node.setAttribute('role', role);
  node.setAttribute('aria-live', politeness);
  node.setAttribute('aria-atomic', 'true');
  return node;
}

/** Creates a pair of persistent visually hidden polite and assertive live regions bound to a document. */
export function createLiveRegion(doc = globalThis.document) {
  let regions;
  const timers = { polite: [null, null], assertive: [null, null] };

  function mount() {
    if (regions || !doc?.body) return regions;
    const polite = createRegion(doc, 'status', 'polite');
    const assertive = createRegion(doc, 'alert', 'assertive');
    doc.body.append(polite, assertive);
    regions = { polite, assertive };
    return regions;
  }

  if (doc) {
    if (doc.body) mount();
    else if (typeof doc.addEventListener === 'function') doc.addEventListener('DOMContentLoaded', mount, { once: true });
  }

  function announceStatus(message, options = {}) {
    const politeness = options.politeness === 'assertive' ? 'assertive' : 'polite';
    const debounceMs = typeof options.debounceMs === 'number' && options.debounceMs > 0 ? options.debounceMs : 0;
    const active = mount();
    if (!active) return;
    const region = active[politeness];
    clearTimeout(timers[politeness][0]);
    clearTimeout(timers[politeness][1]);
    const text = String(message ?? '').trim();
    if (!text) {
      region.textContent = '';
      return;
    }
    const write = () => {
      region.textContent = '';
      timers[politeness][1] = setTimeout(() => { region.textContent = text; }, 50);
    };
    if (debounceMs > 0) timers[politeness][0] = setTimeout(write, debounceMs);
    else write();
  }

  return { mount, announceStatus, get regions() { return regions; } };
}

const defaultLiveRegion = createLiveRegion();

/** Announces a status or alert message through persistent visually hidden live regions without moving focus. */
export function announceStatus(message, options) {
  defaultLiveRegion.announceStatus(message, options);
}
