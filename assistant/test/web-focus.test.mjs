import { test } from 'node:test';
import assert from 'node:assert/strict';
import { focusElement, focusOnTransition } from '../web/src/focus.js';

function fakeEl({ tagName = 'DIV', hidden = false, disabled = false, isConnected = true, hasHref = false, tabIndex = undefined, ancestorHidden = false, throwOnOptions = false } = {}) {
  const calls = [];
  const attrs = new Map();
  if (hasHref) attrs.set('href', '#test');
  if (tabIndex !== undefined) attrs.set('tabindex', String(tabIndex));
  return {
    tagName,
    hidden,
    disabled,
    isConnected,
    href: hasHref ? '#test' : '',
    tabIndex: tabIndex ?? (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY'].includes(tagName) || hasHref ? 0 : -1),
    calls,
    hasAttribute: name => attrs.has(name),
    getAttribute: name => attrs.get(name) ?? null,
    closest: selector => (selector === '[hidden]' && (hidden || ancestorHidden) ? {} : null),
    focus(options) {
      if (options && throwOnOptions) throw new TypeError('unsupported options');
      calls.push(options ?? null);
    },
  };
}

test('focusElement sets tabIndex = -1 on non-interactive targets and preserves interactive controls', () => {
  const heading = fakeEl({ tagName: 'H2' });
  assert.equal(focusElement(heading, { preventScroll: true }), true);
  assert.equal(heading.tabIndex, -1);
  assert.deepEqual(heading.calls, [{ preventScroll: true }]);

  const button = fakeEl({ tagName: 'BUTTON' });
  assert.equal(focusElement(button), true);
  assert.equal(button.tabIndex, 0);
  assert.deepEqual(button.calls, [null]);

  const legacy = fakeEl({ tagName: 'H1', throwOnOptions: true });
  assert.equal(focusElement(legacy, { preventScroll: true }), true);
  assert.equal(legacy.tabIndex, -1);
  assert.deepEqual(legacy.calls, [null]);
});

test('focusElement skips hidden, disabled, disconnected, or hidden-ancestor elements', () => {
  for (const el of [
    null,
    fakeEl({ tagName: 'BUTTON', hidden: true }),
    fakeEl({ tagName: 'BUTTON', disabled: true }),
    fakeEl({ tagName: 'BUTTON', isConnected: false }),
    fakeEl({ tagName: 'BUTTON', ancestorHidden: true }),
  ]) {
    assert.equal(focusElement(el), false);
    if (el) assert.deepEqual(el.calls, []);
  }
});

test('focusOnTransition moves to the first eligible target or falls back', () => {
  const disabled = fakeEl({ tagName: 'BUTTON', disabled: true });
  const hidden = fakeEl({ tagName: 'BUTTON', hidden: true });
  const heading = fakeEl({ tagName: 'H2' });
  assert.equal(focusOnTransition({ target: [disabled, hidden], fallback: heading }), true);
  assert.equal(heading.tabIndex, -1);
  assert.deepEqual(heading.calls, [null]);
});

test('voice UI moves focus across recording, review, and cancel without stealing focus from outside .voice', async t => {
  const nodes = new Map();
  let activeElement = null;
  const makeNode = (selector, tagName = 'BUTTON') => {
    const listeners = new Map();
    const node = {
      selector,
      tagName,
      hidden: selector === '#voice-stop' || selector === '#voice-cancel' || selector === '#voice-review',
      disabled: selector === '#voice-record',
      isConnected: true,
      value: '',
      textContent: '',
      tabIndex: tagName === 'H2' ? -1 : 0,
      hasAttribute: () => false,
      closest: sel => {
        if (sel !== '[hidden]') return null;
        if (node.hidden) return node;
        if ((selector === '#voice-transcript' || selector === '#voice-discard') && nodes.get('#voice-review')?.hidden) {
          return nodes.get('#voice-review');
        }
        return null;
      },
      contains: child => {
        if (selector === '.voice') return child !== outside;
        if (selector === '#voice-review') return child === nodes.get('#voice-transcript') || child === nodes.get('#voice-discard');
        return child === node;
      },
      addEventListener(type, fn) { listeners.set(type, fn); },
      click(event = { isTrusted: true, type: 'click' }) { return listeners.get('click')?.(event); },
      focus() { activeElement = node; },
    };
    nodes.set(selector, node);
    return node;
  };
  const outside = { tagName: 'BUTTON', hidden: false, disabled: false, isConnected: true, focus() { activeElement = outside; } };
  makeNode('.voice', 'SECTION');
  const heading = makeNode('#voice-heading', 'H2');
  makeNode('#voice-status', 'P');
  const record = makeNode('#voice-record', 'BUTTON');
  const stop = makeNode('#voice-stop', 'BUTTON');
  const cancel = makeNode('#voice-cancel', 'BUTTON');
  makeNode('#voice-review', 'FORM');
  const transcript = makeNode('#voice-transcript', 'TEXTAREA');
  const discard = makeNode('#voice-discard', 'BUTTON');

  const originalDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const originalNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalMR = Object.getOwnPropertyDescriptor(globalThis, 'MediaRecorder');
  const originalAC = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  const originalOAC = Object.getOwnPropertyDescriptor(globalThis, 'OfflineAudioContext');
  class FakeRecorder extends EventTarget {
    state = 'inactive';
    mimeType = 'audio/webm';
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob(['abc'], { type: 'audio/webm' }) }));
      this.dispatchEvent(new Event('stop'));
    }
  }
  class FakeAudioContext {
    async decodeAudioData() { return { duration: 1 }; }
    async close() {}
  }
  class FakeOfflineAudioContext {
    createBufferSource() { return { connect() {}, start() {} }; }
    async startRendering() { return { getChannelData: () => new Float32Array(16000) }; }
  }
  Object.defineProperty(globalThis, 'MediaRecorder', { configurable: true, value: FakeRecorder });
  Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: FakeAudioContext });
  Object.defineProperty(globalThis, 'OfflineAudioContext', { configurable: true, value: FakeOfflineAudioContext });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: selector => nodes.get(selector) ?? null,
      get activeElement() { return activeElement; },
    },
  });
  t.after(() => {
    for (const [name, desc] of [['document', originalDoc], ['navigator', originalNav], ['MediaRecorder', originalMR], ['AudioContext', originalAC], ['OfflineAudioContext', originalOAC]]) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  });

  const { startVoice, stopVoice, cancelVoiceCapture } = await import(`../web/src/voice/voice-ui.js?focus-test=${Date.now()}`);
  activeElement = outside;
  await startVoice(async path => {
    if (path === '/web/api/voice/status') return { version: 1, state: 'available', languages: ['pt-BR'] };
    if (path === '/web/api/voice/transcribe') return { text: 'Lembrar de revisar PR', language: 'pt-BR', complete: true };
    throw new Error(`unexpected ${path}`);
  }, async () => {});
  assert.equal(activeElement, outside, 'background voice initialization must not steal focus');

  activeElement = record;
  await record.click();
  assert.ok(activeElement === stop || activeElement === cancel, 'recording moves focus to #voice-stop or #voice-cancel');

  activeElement = stop;
  await stop.click();
  assert.equal(activeElement, transcript, 'entering review moves focus to #voice-transcript');

  activeElement = discard;
  await discard.click();
  assert.equal(activeElement, record, 'discarding review returns focus to #voice-record');

  activeElement = record;
  await record.click();
  assert.equal(stop.hidden, false, 'a capture is open and can be stopped');
  cancelVoiceCapture();
  assert.equal(cancel.hidden, true, 'leaving the Voice view cancels an open capture');
  assert.equal(record.disabled, false, 'the capture can be started again after the cancel');

  activeElement = record;
  await startVoice(async () => ({ version: 1, state: 'blocked', languages: [] }), async () => {});
  assert.equal(activeElement, heading, 'falls back to #voice-heading when #voice-record is disabled');
  stopVoice();
});
