const NATIVELY_FOCUSABLE = 'a[href], area[href], button, input, select, textarea, summary, iframe, [contenteditable]:not([contenteditable="false"])';

function isNativelyFocusable(el) {
  if (typeof el.matches === 'function') return el.matches(NATIVELY_FOCUSABLE);
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'IFRAME'].includes(tag)) return true;
  if ((tag === 'A' || tag === 'AREA') && (el.href || el.hasAttribute?.('href'))) return true;
  return false;
}

function isFocusableTarget(el) {
  if (!el || typeof el.focus !== 'function') return false;
  if ('isConnected' in el && el.isConnected === false) return false;
  if (el.hidden || el.disabled) return false;
  if (typeof el.closest === 'function' && el.closest('[hidden]')) return false;
  return true;
}

/** Move focus safely to an element, setting tabIndex = -1 on non-interactive targets without positive tabIndex values. */
export function focusElement(el, options) {
  if (!isFocusableTarget(el)) return false;
  const hasExplicitTabIndex = typeof el.hasAttribute === 'function' && el.hasAttribute('tabindex');
  if (!isNativelyFocusable(el) && !(hasExplicitTabIndex && el.tabIndex === 0)) {
    el.tabIndex = -1;
  }
  try {
    if (options) el.focus(options);
    else el.focus();
  } catch {
    el.focus();
  }
  return true;
}

/** Transfer focus on view or state transitions to the first eligible target or fallback element. */
export function focusOnTransition({ target, fallback, options } = {}) {
  const candidates = [
    ...(Array.isArray(target) ? target : [target]),
    ...(Array.isArray(fallback) ? fallback : [fallback]),
  ];
  for (const candidate of candidates) {
    if (focusElement(candidate, options)) return true;
  }
  return false;
}
