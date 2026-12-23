import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { VoiceDraft } from '../web/src/voice/voice.js';
import { browserMedia, localVoiceProvider } from '../web/src/voice/media.js';
test('the registered logout click stops voice immediately even when logout waits or fails', async () => {
  const source = readFileSync(new URL('../web/src/app.js', import.meta.url), 'utf8');
  const handlerSource = source.slice(source.indexOf("$('#logout').addEventListener"), source.indexOf("$('#theme').addEventListener"));
  for (const fail of [false, true]) {
    let handler; let finish; let stopped = 0;
    runInNewContext(handlerSource, { $: () => ({ addEventListener: (_event, callback) => { handler = callback; } }),
      stopVoice: () => stopped++, signedOut() {}, notice() {}, request: () => new Promise((resolve, reject) => { finish = () => fail ? reject(new Error('offline')) : resolve(); }) });
    const pending = handler(); assert.equal(stopped, 1); finish(); await pending; assert.equal(stopped, 1);
  }
});

test('recorder error followed by stop stays failed, never a successful timed capture', async t => {
  let recorder; let stops = 0;
  class Recorder extends EventTarget { state = 'inactive'; constructor() { super(); recorder = this; } start() { this.state = 'recording'; } stop() { this.state = 'inactive'; this.dispatchEvent(new Event('stop')); } }
  const originalRecorder = Object.getOwnPropertyDescriptor(globalThis, 'MediaRecorder');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'MediaRecorder', { configurable: true, value: Recorder });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() { stops++; } }] }) } } });
  t.after(() => { for (const [name, original] of [['MediaRecorder', originalRecorder], ['navigator', originalNavigator]]) { if (original) Object.defineProperty(globalThis, name, original); else delete globalThis[name]; } });
  const draft = new VoiceDraft({ status: available, provider: {}, media: browserMedia(), onSend: async () => {} });
  await draft.start(click); recorder.dispatchEvent(new Event('error')); recorder.stop();
  assert.equal(draft.state, 'failed'); assert.equal(draft.reason, 'capture_failed'); assert.ok(stops > 0);
});

const click = { isTrusted: true, type: 'click' };
const available = { version: 1, state: 'available', languages: ['pt-BR'] };

test('cancel or logout during conversion prevents upload; cancellation aborts a request already started', async () => {
  let encoded; let encoding;
  let requests = 0; let requestSignal;
  const provider = localVoiceProvider(async (_url, _body, options) => { requests++; requestSignal = options.signal; if (options.signal?.aborted) throw options.signal.reason; return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })); },
    () => { encoding?.(); return new Promise(resolve => { encoded = resolve; }); });
  const draft = new VoiceDraft({ status: available, provider, media: { getUserMedia: async () => ({ getTracks: () => [] }), record: () => ({ stop: async () => 'audio' }) }, onSend: async () => assert.fail('no send before confirmation') });
  let started = new Promise(resolve => { encoding = resolve; });
  await draft.start(click);
  const stopping = draft.stop(click); await started;
  draft.cancel(); encoded('AAAAAA=='); await stopping;
  assert.equal(requests, 0); assert.equal(draft.state, 'cancelled');
  started = new Promise(resolve => { encoding = resolve; });
  await draft.start(click);
  const next = draft.stop(click); await started; encoded('AAAAAA==');
  await Promise.resolve();
  assert.equal(requests, 1);
  draft.cancel(); await next;
  assert.equal(requestSignal.aborted, true); assert.equal(draft.state, 'cancelled');
});

test('automatic capture stop updates the draft and still requires explicit transcription and confirmation', async () => {
  let stopped; let changes = 0; let transcriptions = 0;
  const draft = new VoiceDraft({ status: available, provider: { async transcribe() { transcriptions++; return { text: 'tarefa local', language: 'pt-BR', complete: true }; } },
    media: { getUserMedia: async () => ({ getTracks: () => [] }), record: (_stream, callback) => { stopped = callback; return { stop: async () => 'audio' }; } }, onSend: async () => {}, onChange: () => changes++ });
  await draft.start(click); stopped();
  assert.deepEqual([draft.state, changes, transcriptions], ['captured', 1, 0]);
  await draft.stop(click); assert.equal(draft.state, 'review'); assert.equal(transcriptions, 1);
  await assert.rejects(draft.send(), /confirmation_required/);
});

test('late status responses cannot revive voice after logout or replace a newer session', async t => {
  const nodes = new Map();
  const element = selector => { if (!nodes.has(selector)) nodes.set(selector, { hidden: true, value: '', disabled: true, textContent: '', addEventListener() {} }); return nodes.get(selector); };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { querySelector: element, activeElement: null } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'document', original); else delete globalThis.document; });
  const { startVoice, stopVoice } = await import('../web/src/voice/voice-ui.js');
  let oldStatus;
  const pending = startVoice(() => new Promise(resolve => { oldStatus = resolve; }), async () => {});
  stopVoice(); oldStatus(available); await pending;
  assert.equal(element('#voice-record').disabled, true);
  const stale = startVoice(() => new Promise(resolve => { oldStatus = resolve; }), async () => {});
  await startVoice(async () => ({ version: 1, state: 'blocked', languages: [] }), async () => {});
  oldStatus(available); await stale;
  assert.equal(element('#voice-record').disabled, true);
  assert.match(element('#voice-status').textContent, /indisponível/);
  stopVoice();
});

test('VoiceDraft retains audio on retryable transcription failure, requires human gesture to retry, and clears audio on success, new start, or cancel', async () => {
  const audio = { kind: 'in-memory-blob' };
  let captures = 0;
  let attempts = 0;
  let mode = 'fail503';
  const draft = new VoiceDraft({
    status: available,
    provider: {
      async transcribe(input, language) {
        attempts++;
        assert.equal(input, audio);
        assert.equal(language, 'pt-BR');
        if (mode === 'fail503') throw Object.assign(new Error('request_503'), { status: 503 });
        return { text: 'Enviar resumo semanal', language: 'pt-BR', complete: true };
      },
    },
    media: {
      getUserMedia: async () => ({ getTracks: () => [] }),
      record: () => { captures++; return { stop: async () => audio }; },
    },
    onSend: async () => {},
  });

  await draft.start(click);
  await draft.stop(click);
  assert.equal(captures, 1);
  assert.equal(attempts, 1);
  assert.equal(draft.state, 'failed');
  assert.equal(draft.reason, 'transcription_failed');
  assert.equal(draft.audio, audio);

  await assert.rejects(draft.retryTranscribe({ isTrusted: false, type: 'click' }), /retry_requires_human_gesture/);
  assert.equal(attempts, 1);
  assert.equal(draft.audio, audio);

  mode = 'ok';
  await draft.retryTranscribe(click);
  assert.equal(captures, 1, 'retry must not re-record');
  assert.equal(attempts, 2);
  assert.equal(draft.state, 'review');
  assert.equal(draft.transcript, 'Enviar resumo semanal');
  assert.equal(draft.audio, null, 'successful transcription clears retained audio');

  draft.cancel();
  mode = 'fail503';
  await draft.start(click);
  await draft.stop(click);
  assert.equal(draft.audio, audio);
  await draft.start(click);
  assert.equal(draft.audio, null, 'starting a new recording clears retained audio immediately');
  draft.cancel();
  assert.equal(draft.audio, null);
  await assert.rejects(draft.retryTranscribe(click), /no_audio_to_retry/);
});

test('voice-ui distinguishes status_check_failed from provider_unavailable, retries status, and recovers or clears retained audio', async t => {
  const nodes = new Map();
  let activeElement = null;
  const makeNode = (selector, tagName = 'BUTTON') => {
    const listeners = new Map();
    const node = {
      selector,
      tagName,
      hidden: ['#voice-stop', '#voice-cancel', '#voice-review', '#voice-recovery', '#voice-status-recovery'].includes(selector),
      disabled: selector === '#voice-record',
      isConnected: true,
      value: '',
      textContent: '',
      tabIndex: tagName === 'H2' ? -1 : 0,
      hasAttribute: () => false,
      closest: sel => {
        if (sel !== '[hidden]') return null;
        if (node.hidden) return node;
        if ((selector === '#voice-retry' || selector === '#voice-recovery-discard') && nodes.get('#voice-recovery')?.hidden) return nodes.get('#voice-recovery');
        if (selector === '#voice-status-retry' && nodes.get('#voice-status-recovery')?.hidden) return nodes.get('#voice-status-recovery');
        if ((selector === '#voice-transcript' || selector === '#voice-discard') && nodes.get('#voice-review')?.hidden) return nodes.get('#voice-review');
        return null;
      },
      contains: child => {
        if (selector === '.voice') return nodes.has(child?.selector);
        if (selector === '#voice-recovery') return child === nodes.get('#voice-retry') || child === nodes.get('#voice-recovery-discard');
        if (selector === '#voice-status-recovery') return child === nodes.get('#voice-status-retry');
        if (selector === '#voice-review') return child === nodes.get('#voice-transcript') || child === nodes.get('#voice-discard');
        return child === node;
      },
      addEventListener(type, fn) { listeners.set(type, fn); },
      click(event = click) { return listeners.get('click')?.(event); },
      focus() { activeElement = node; },
    };
    nodes.set(selector, node);
    return node;
  };
  makeNode('.voice', 'SECTION');
  makeNode('#voice-heading', 'H2');
  const statusEl = makeNode('#voice-status', 'P');
  const statusRecovery = makeNode('#voice-status-recovery', 'DIV');
  const statusRetry = makeNode('#voice-status-retry', 'BUTTON');
  const recovery = makeNode('#voice-recovery', 'DIV');
  makeNode('#voice-recovery-text', 'P');
  const retryBtn = makeNode('#voice-retry', 'BUTTON');
  const recoveryDiscard = makeNode('#voice-recovery-discard', 'BUTTON');
  const record = makeNode('#voice-record', 'BUTTON');
  const stop = makeNode('#voice-stop', 'BUTTON');
  makeNode('#voice-cancel', 'BUTTON');
  makeNode('#voice-review', 'FORM');
  const transcript = makeNode('#voice-transcript', 'TEXTAREA');
  makeNode('#voice-discard', 'BUTTON');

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
    value: { querySelector: selector => nodes.get(selector) ?? null, get activeElement() { return activeElement; } },
  });
  t.after(() => {
    for (const [name, desc] of [['document', originalDoc], ['navigator', originalNav], ['MediaRecorder', originalMR], ['AudioContext', originalAC], ['OfflineAudioContext', originalOAC]]) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  });

  const { startVoice, stopVoice } = await import(`../web/src/voice/voice-ui.js?recovery-test=${Date.now()}`);
  let failStatus = true;
  let failTranscribe = true;
  let statusCalls = 0;
  let transcribeCalls = 0;
  let readyCallbacks = 0;
  const mockRequest = async path => {
    if (path === '/web/api/voice/status') {
      statusCalls++;
      if (failStatus) throw Object.assign(new Error('request_503'), { status: 503 });
      return available;
    }
    if (path === '/web/api/voice/transcribe') {
      transcribeCalls++;
      if (failTranscribe) throw Object.assign(new Error('request_503'), { status: 503 });
      return { text: 'Texto recuperado', language: 'pt-BR', complete: true };
    }
    throw new Error(`unexpected ${path}`);
  };

  activeElement = record;
  const initialReady = await startVoice(mockRequest, async () => {}, { onStatusReady: () => readyCallbacks++ });
  assert.equal(initialReady, false);
  assert.equal(readyCallbacks, 0);
  assert.equal(statusRecovery.hidden, false);
  assert.equal(record.disabled, true);
  assert.match(statusEl.textContent, /Não foi possível verificar o transcritor local/);
  assert.doesNotMatch(statusEl.textContent, /nenhum transcritor local em português está configurado/);
  assert.equal(activeElement, statusRetry, 'focus moves to status retry button');

  failStatus = false;
  statusRetry.click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(statusCalls, 2);
  assert.equal(readyCallbacks, 1);
  assert.equal(statusRecovery.hidden, true);
  assert.equal(record.disabled, false);
  assert.equal(activeElement, record, 'focus returns to #voice-record after status recovery');

  await record.click();
  await stop.click();
  assert.equal(transcribeCalls, 1);
  assert.equal(recovery.hidden, false);
  assert.equal(record.disabled, true);
  assert.equal(activeElement, retryBtn, 'focus moves to #voice-retry when transcription fails with retained audio');

  failTranscribe = false;
  await retryBtn.click();
  assert.equal(transcribeCalls, 2);
  assert.equal(recovery.hidden, true);
  assert.equal(transcript.value, 'Texto recuperado');
  assert.equal(activeElement, transcript);

  await nodes.get('#voice-discard').click();
  failTranscribe = true;
  await record.click();
  await stop.click();
  assert.equal(recovery.hidden, false);
  await recoveryDiscard.click();
  assert.equal(recovery.hidden, true);
  assert.equal(record.disabled, false);
  assert.equal(activeElement, record);

  await record.click();
  await stop.click();
  assert.equal(recovery.hidden, false);
  stopVoice();
  assert.equal(recovery.hidden, true, 'stopVoice hides recovery bar and clears retained audio');
});
