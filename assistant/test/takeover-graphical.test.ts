import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { ComputerManager } from '../src/computer/manager.ts';
import { beginGraphicalTakeover } from '../src/computer/graphical-takeover.ts';
import type { Environment } from '../src/environment/local.ts';

function takeoverAssetPath(name: string): string {
  const local = fileURLToPath(new URL(`../computer/${name}`, import.meta.url));
  if (existsSync(local)) return local;
  return join(process.cwd(), 'assistant/computer', name);
}

function findChromeBinary(): string | undefined {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((value): value is string => Boolean(value));
  return candidates.find(candidate => existsSync(candidate));
}

async function createCdpClient(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  ws.addEventListener('message', event => {
    const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
    if (message.id === undefined) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message ?? 'CDP error'));
    else entry.resolve(message.result);
  });
  const send = (method: string, params: Record<string, unknown> = {}) => new Promise<unknown>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return {
    send,
    close: () => { ws.close(); },
  };
}

test('takeover.html provides viewport meta, landmarks, heading, accessible #screen, and flex reflow styles', () => {
  const html = readFileSync(takeoverAssetPath('takeover.html'), 'utf8');
  assert.match(html, /Isolated computer/);
  assert.match(html, /<meta\s+name="viewport"\s+content="width=device-width,\s*initial-scale=1">/);
  assert.match(html, /<header>[\s\S]*<h1>Isolated computer<\/h1>[\s\S]*<p\s+id="status"\s+role="status"\s+aria-live="polite">Connecting to isolated computer\.\.\.<\/p>/);
  assert.match(html, /<p\s+id="escape-hint">[\s\S]*Ctrl[\s\S]*Alt[\s\S]*Escape[\s\S]*Shift[\s\S]*Escape[\s\S]*<\/p>/);
  assert.match(html, /<button\s+type="button"\s+id="reconnect"\s+hidden>Reconnect<\/button>/);
  assert.match(html, /<button\s+type="button"\s+id="release-focus"\s+disabled>Release keyboard focus<\/button>/);
  assert.match(html, /<main>[\s\S]*<div\s+id="screen"\s+role="region"\s+aria-label="Isolated computer remote display"\s+aria-describedby="escape-hint"><\/div>[\s\S]*<div\s+id="screen-overlay">[\s\S]*<h2\s+id="overlay-heading">Connecting to isolated computer\.\.\.<\/h2>[\s\S]*<p\s+id="overlay-message">[\s\S]*<button\s+type="button"\s+id="overlay-action"\s+hidden>Check again<\/button>[\s\S]*<\/main>/);
  assert.match(html, /min-height:\s*100vh/);
  assert.match(html, /min-height:\s*100dvh/);
  assert.match(html, /display:\s*flex/);
  assert.doesNotMatch(html, /#screen\s*\{\s*height:\s*95%/);
  assert.doesNotMatch(html, /#screen:focus-visible/);
  assert.match(html, /#screen:focus-within\s*\{[\s\S]*outline:\s*2px\s+solid\s+#7cc4ff;[\s\S]*outline-offset:\s*-2px;/);
  assert.match(html, /#screen:focus-within::after\s*\{[\s\S]*pointer-events:\s*none;[\s\S]*border:\s*2px\s+solid\s+#7cc4ff;[\s\S]*box-shadow:\s*inset\s+0\s+0\s+0\s+2px\s+#1b1b1b;/);
  assert.match(html, /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*#screen:focus-within::after\s*\{[\s\S]*display:\s*none;/);
});

test('takeover viewer passes landmark/heading checks, reflows at 320px, and releases canvas focus on escape chords', async t => {
  const chromeBinary = findChromeBinary();
  if (!chromeBinary) {
    t.skip('No headless Chromium binary available');
    return;
  }
  const html = readFileSync(takeoverAssetPath('takeover.html'), 'utf8');
  const clientSource = readFileSync(takeoverAssetPath('takeover-client.js'), 'utf8');
  const mockRfbPrefix = `window.__mockRfbs = [];
class RFB {
  constructor(target, url) {
    this.target = target;
    this.url = url;
    this.scaleViewport = false;
    this.resizeSession = true;
    this.blurCalls = 0;
    this.focusCalls = 0;
    this.canvasKeys = [];
    this.listeners = new Map();
    this.canvas = document.createElement('canvas');
    this.canvas.tabIndex = -1;
    this.canvas.style.outline = 'none';
    this.canvas.width = 800;
    this.canvas.height = 600;
    this.canvas.addEventListener('keydown', (event) => {
      this.canvasKeys.push({ key: event.key, ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey });
    });
    target.appendChild(this.canvas);
    window.__mockRfb = this;
    window.__mockRfbs.push(this);
  }
  focus() {
    this.focusCalls += 1;
    this.canvas.focus();
  }
  blur() {
    this.blurCalls += 1;
    this.canvas.blur();
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter(item => item !== fn));
  }
  emit(type, event) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
}
`;
  const servedClient = clientSource.replace(/^import RFB from '@novnc\/novnc\/lib\/rfb\.js';\r?\n/, mockRfbPrefix);
  const server = createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (req.url === '/takeover-client.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(servedClient);
      return;
    }
    if (req.url === '/takeover-status') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ activeController: false }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'takeover-chrome-'));
  const chrome = spawn(chromeBinary, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp: Awaited<ReturnType<typeof createCdpClient>> | undefined;
  try {
    const debugPort = await new Promise<number>((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome DevTools port: ${stderr}`)), 15_000);
      chrome.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      chrome.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early with code ${code}: ${stderr}`));
      });
    });
    const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find(entry => entry.type === 'page' && entry.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl);
    cdp = await createCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true });
    await cdp.send('Page.navigate', { url: baseUrl });
    for (let attempt = 0; attempt < 40; attempt++) {
      const ready = await cdp.send('Runtime.evaluate', { expression: 'Boolean(window.__mockRfb)', returnByValue: true }) as { result: { value: boolean } };
      if (ready.result.value) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    const evaluation = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `(async () => {
        const waitFor = async (predicate, timeoutMs = 2000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 15));
          }
          throw new Error('Timed out waiting for condition');
        };
        const header = document.querySelector('header');
        const main = document.querySelector('main');
        const h1s = Array.from(document.querySelectorAll('h1'));
        const status = document.getElementById('status');
        const hint = document.getElementById('escape-hint');
        const button = document.getElementById('release-focus');
        const reconnect = document.getElementById('reconnect');
        const screen = document.getElementById('screen');
        const overlay = document.getElementById('screen-overlay');
        const overlayHeading = document.getElementById('overlay-heading');
        const overlayAction = document.getElementById('overlay-action');
        const visibleOutsideLandmarks = Array.from(document.body.children).filter(el => {
          if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return false;
          return !['HEADER', 'MAIN', 'NAV', 'FOOTER', 'ASIDE'].includes(el.tagName);
        }).length;
        const headerRect = header.getBoundingClientRect();
        const mainRect = main.getBoundingClientRect();
        const statusRect = status.getBoundingClientRect();
        const hintRect = hint.getBoundingClientRect();
        const buttonRect = button.getBoundingClientRect();
        const screenRect = screen.getBoundingClientRect();

        button.click();
        const initialConnecting = {
          statusText: status.textContent,
          buttonDisabled: button.disabled,
          reconnectHidden: reconnect.hidden,
          overlayHidden: overlay.hidden,
          overlayHeadingText: overlayHeading.textContent,
          overlayActionHidden: overlayAction.hidden,
          scrollWidth: document.documentElement.scrollWidth,
        };

        window.__mockRfb.emit('connect');
        const afterInitialConnect = {
          statusText: status.textContent,
          buttonDisabled: button.disabled,
          reconnectHidden: reconnect.hidden,
          overlayHidden: overlay.hidden,
        };

        const readScreenFocus = () => {
          const style = getComputedStyle(screen);
          const after = getComputedStyle(screen, '::after');
          return {
            matchesFocusWithin: screen.matches(':focus-within'),
            outlineStyle: style.outlineStyle,
            outlineWidth: style.outlineWidth,
            outlineColor: style.outlineColor,
            outlineOffset: style.outlineOffset,
            afterContent: after.content,
            afterBorderWidth: after.borderTopWidth,
            afterBorderColor: after.borderTopColor,
            afterBoxShadow: after.boxShadow,
            afterPointerEvents: after.pointerEvents,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
          };
        };

        window.__mockRfb.focus();
        const focusedCanvasBefore = document.activeElement === window.__mockRfb.canvas;
        const focusIndicatorWhenCanvasFocused = readScreenFocus();

        window.__mockRfb.canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        const plainEscapeReachedCanvas = window.__mockRfb.canvasKeys.some(k => k.key === 'Escape' && !k.ctrlKey && !k.altKey && !k.shiftKey);

        window.__mockRfb.canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
        const afterCtrlAltEscape = {
          activeId: document.activeElement?.id ?? null,
          blurCalls: window.__mockRfb.blurCalls,
          statusText: status.textContent,
          buttonText: button.textContent,
          leakedChord: window.__mockRfb.canvasKeys.some(k => k.ctrlKey && k.altKey && k.key === 'Escape'),
          screenFocus: readScreenFocus(),
        };

        button.click();
        const afterRestoreClick = {
          activeTag: document.activeElement?.tagName ?? null,
          focusCalls: window.__mockRfb.focusCalls,
          statusText: status.textContent,
          buttonText: button.textContent,
          screenFocus: readScreenFocus(),
        };

        window.__mockRfb.canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true, bubbles: true, cancelable: true }));
        const afterShiftEscape = {
          activeId: document.activeElement?.id ?? null,
          blurCalls: window.__mockRfb.blurCalls,
          leakedChord: window.__mockRfb.canvasKeys.some(k => k.shiftKey && k.key === 'Escape'),
          screenFocus: readScreenFocus(),
        };

        button.click();
        const firstRfb = window.__mockRfb;
        firstRfb.emit('disconnect', { detail: { clean: false } });
        await waitFor(() => !reconnect.hidden && /unexpectedly/i.test(status.textContent ?? ''));
        const afterUnexpectedDisconnect = {
          statusText: status.textContent,
          buttonDisabled: button.disabled,
          reconnectHidden: reconnect.hidden,
          reconnectDisabled: reconnect.disabled,
          overlayHidden: overlay.hidden,
          overlayActionHidden: overlayAction.hidden,
          overlayActionText: overlayAction.textContent,
          scrollWidth: document.documentElement.scrollWidth,
        };

        reconnect.click();
        await waitFor(() => window.__mockRfbs.length === 2);
        const secondRfb = window.__mockRfb;
        const whileReconnecting = {
          rfbCount: window.__mockRfbs.length,
          reconnectUrl: secondRfb.url,
          buttonDisabled: button.disabled,
          reconnectDisabled: reconnect.disabled,
          overlayHidden: overlay.hidden,
          oldListenersRemaining: (firstRfb.listeners.get('disconnect')?.length ?? 0) + (firstRfb.listeners.get('connect')?.length ?? 0),
          statusText: status.textContent,
        };

        firstRfb.emit('disconnect', { detail: { clean: true } });
        secondRfb.emit('connect');
        const afterReconnect = {
          statusText: status.textContent,
          buttonDisabled: button.disabled,
          reconnectHidden: reconnect.hidden,
          overlayHidden: overlay.hidden,
          focusCalls: secondRfb.focusCalls,
          screenFocus: readScreenFocus(),
        };

        secondRfb.canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true, bubbles: true, cancelable: true }));
        const escapeAfterReconnect = {
          activeId: document.activeElement?.id ?? null,
          blurCalls: secondRfb.blurCalls,
        };

        secondRfb.emit('disconnect', { detail: { clean: true } });
        await waitFor(() => !reconnect.hidden && /cleanly/i.test(status.textContent ?? ''));
        const afterCleanDisconnect = {
          statusText: status.textContent,
          buttonDisabled: button.disabled,
          reconnectHidden: reconnect.hidden,
          overlayHidden: overlay.hidden,
        };

        return {
          mainCount: document.querySelectorAll('main').length,
          h1Count: h1s.length,
          h1Text: h1s[0]?.textContent?.trim() ?? '',
          visibleOutsideLandmarks,
          statusRole: status.getAttribute('role'),
          statusLive: status.getAttribute('aria-live'),
          screenRole: screen.getAttribute('role'),
          screenLabel: screen.getAttribute('aria-label'),
          screenDescribedBy: screen.getAttribute('aria-describedby'),
          scaleViewport: window.__mockRfb.scaleViewport,
          resizeSession: window.__mockRfb.resizeSession,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          headerBottom: headerRect.bottom,
          mainTop: mainRect.top,
          rects: {
            status: { right: statusRect.right, height: statusRect.height },
            hint: { right: hintRect.right, height: hintRect.height },
            button: { right: buttonRect.right, height: buttonRect.height },
            screen: { right: screenRect.right, height: screenRect.height },
          },
          initialConnecting,
          afterInitialConnect,
          focusedCanvasBefore,
          focusIndicatorWhenCanvasFocused,
          plainEscapeReachedCanvas,
          afterCtrlAltEscape,
          afterRestoreClick,
          afterShiftEscape,
          afterUnexpectedDisconnect,
          whileReconnecting,
          afterReconnect,
          escapeAfterReconnect,
          afterCleanDisconnect,
        };
      })()`,
    }) as { result: { value: Record<string, unknown> }; exceptionDetails?: { text?: string } };

    assert.equal(evaluation.exceptionDetails, undefined, JSON.stringify(evaluation.exceptionDetails));
    type ScreenFocusState = {
      matchesFocusWithin: boolean;
      outlineStyle: string;
      outlineWidth: string;
      outlineColor: string;
      outlineOffset: string;
      afterContent: string;
      afterBorderWidth: string;
      afterBorderColor: string;
      afterBoxShadow: string;
      afterPointerEvents: string;
      scrollWidth: number;
      innerWidth: number;
    };
    const report = evaluation.result.value as {
      mainCount: number;
      h1Count: number;
      h1Text: string;
      visibleOutsideLandmarks: number;
      statusRole: string;
      statusLive: string;
      screenRole: string;
      screenLabel: string;
      screenDescribedBy: string;
      scaleViewport: boolean;
      resizeSession: boolean;
      scrollWidth: number;
      innerWidth: number;
      headerBottom: number;
      mainTop: number;
      rects: Record<string, { right: number; height: number }>;
      initialConnecting: { statusText: string; buttonDisabled: boolean; reconnectHidden: boolean; overlayHidden: boolean; overlayHeadingText: string; overlayActionHidden: boolean; scrollWidth: number };
      afterInitialConnect: { statusText: string; buttonDisabled: boolean; reconnectHidden: boolean; overlayHidden: boolean };
      focusedCanvasBefore: boolean;
      focusIndicatorWhenCanvasFocused: ScreenFocusState;
      plainEscapeReachedCanvas: boolean;
      afterCtrlAltEscape: { activeId: string | null; blurCalls: number; statusText: string; buttonText: string; leakedChord: boolean; screenFocus: ScreenFocusState };
      afterRestoreClick: { activeTag: string | null; focusCalls: number; statusText: string; buttonText: string; screenFocus: ScreenFocusState };
      afterShiftEscape: { activeId: string | null; blurCalls: number; leakedChord: boolean; screenFocus: ScreenFocusState };
      afterUnexpectedDisconnect: { statusText: string; buttonDisabled: boolean; reconnectHidden: boolean; reconnectDisabled: boolean; overlayHidden: boolean; overlayActionHidden: boolean; overlayActionText: string; scrollWidth: number };
      whileReconnecting: { rfbCount: number; reconnectUrl: string; buttonDisabled: boolean; reconnectDisabled: boolean; overlayHidden: boolean; oldListenersRemaining: number; statusText: string };
      afterReconnect: { statusText: string; buttonDisabled: boolean; reconnectHidden: boolean; overlayHidden: boolean; focusCalls: number; screenFocus: ScreenFocusState };
      escapeAfterReconnect: { activeId: string | null; blurCalls: number };
      afterCleanDisconnect: { statusText: string; buttonDisabled: boolean; reconnectHidden: boolean; overlayHidden: boolean };
    };

    assert.equal(report.mainCount, 1);
    assert.equal(report.h1Count, 1);
    assert.equal(report.h1Text, 'Isolated computer');
    assert.equal(report.visibleOutsideLandmarks, 0);
    assert.equal(report.statusRole, 'status');
    assert.equal(report.statusLive, 'polite');
    assert.equal(report.screenRole, 'region');
    assert.equal(report.screenLabel, 'Isolated computer remote display');
    assert.equal(report.screenDescribedBy, 'escape-hint');
    assert.equal(report.scaleViewport, true);
    assert.equal(report.resizeSession, false);
    assert.ok(report.scrollWidth <= report.innerWidth, `Expected no horizontal overflow at 320px: scrollWidth=${report.scrollWidth}, innerWidth=${report.innerWidth}`);
    assert.ok(report.headerBottom <= report.mainTop + 1, `Expected header not to overlap main: headerBottom=${report.headerBottom}, mainTop=${report.mainTop}`);
    for (const [name, rect] of Object.entries(report.rects)) {
      assert.ok(rect.height > 0, `Expected ${name} to have positive height`);
      assert.ok(rect.right <= report.innerWidth + 1, `Expected ${name} not to clip horizontally: right=${rect.right}, innerWidth=${report.innerWidth}`);
    }
    const assertScreenFocusActive = (state: ScreenFocusState, label: string) => {
      assert.equal(state.matchesFocusWithin, true, `${label}: expected #screen to match :focus-within`);
      assert.equal(state.outlineStyle, 'solid', `${label}: expected solid outline on #screen`);
      assert.equal(state.outlineWidth, '2px', `${label}: expected 2px outline width on #screen`);
      assert.equal(state.outlineColor, 'rgb(124, 196, 255)', `${label}: expected #7cc4ff outline color on #screen`);
      assert.equal(state.outlineOffset, '-2px', `${label}: expected inset -2px outline-offset on #screen`);
      assert.equal(state.afterBorderWidth, '2px', `${label}: expected 2px border on #screen::after`);
      assert.equal(state.afterBorderColor, 'rgb(124, 196, 255)', `${label}: expected #7cc4ff border color on #screen::after`);
      assert.match(state.afterBoxShadow, /rgb\(27,\s*27,\s*27\)/, `${label}: expected #1b1b1b inner ring on #screen::after`);
      assert.equal(state.afterPointerEvents, 'none', `${label}: expected pointer-events: none on #screen::after`);
      assert.ok(state.scrollWidth <= state.innerWidth, `${label}: expected no horizontal overflow at 320px (scrollWidth=${state.scrollWidth}, innerWidth=${state.innerWidth})`);
    };
    const assertScreenFocusCleared = (state: ScreenFocusState, label: string) => {
      assert.equal(state.matchesFocusWithin, false, `${label}: expected #screen not to match :focus-within`);
      assert.equal(state.outlineStyle, 'none', `${label}: expected no outline on #screen`);
      assert.equal(state.afterContent, 'none', `${label}: expected #screen::after overlay to be cleared`);
    };

    assert.equal(report.initialConnecting.statusText, 'Connecting to isolated computer...');
    assert.equal(report.initialConnecting.buttonDisabled, true);
    assert.equal(report.initialConnecting.reconnectHidden, true);
    assert.equal(report.initialConnecting.overlayHidden, false);
    assert.equal(report.initialConnecting.overlayHeadingText, 'Connecting to isolated computer...');
    assert.equal(report.initialConnecting.overlayActionHidden, true);
    assert.ok(report.initialConnecting.scrollWidth <= report.innerWidth, 'No horizontal overflow at 320px during initial connecting state');
    assert.equal(report.afterInitialConnect.statusText, 'Isolated computer — human control');
    assert.equal(report.afterInitialConnect.buttonDisabled, false);
    assert.equal(report.afterInitialConnect.reconnectHidden, true);
    assert.equal(report.afterInitialConnect.overlayHidden, true);

    assert.equal(report.focusedCanvasBefore, true);
    assertScreenFocusActive(report.focusIndicatorWhenCanvasFocused, 'initial canvas focus');
    assert.equal(report.plainEscapeReachedCanvas, true);
    assert.equal(report.afterCtrlAltEscape.activeId, 'release-focus');
    assert.equal(report.afterCtrlAltEscape.blurCalls, 1);
    assert.match(report.afterCtrlAltEscape.statusText, /released/i);
    assert.equal(report.afterCtrlAltEscape.buttonText, 'Focus remote display');
    assert.equal(report.afterCtrlAltEscape.leakedChord, false);
    assertScreenFocusCleared(report.afterCtrlAltEscape.screenFocus, 'after Ctrl+Alt+Escape');
    assert.equal(report.afterRestoreClick.activeTag, 'CANVAS');
    assert.equal(report.afterRestoreClick.focusCalls, 2);
    assert.match(report.afterRestoreClick.statusText, /Isolated computer/);
    assert.equal(report.afterRestoreClick.buttonText, 'Release keyboard focus');
    assertScreenFocusActive(report.afterRestoreClick.screenFocus, 'after restore focus click');
    assert.equal(report.afterShiftEscape.activeId, 'release-focus');
    assert.equal(report.afterShiftEscape.blurCalls, 2);
    assert.equal(report.afterShiftEscape.leakedChord, false);
    assertScreenFocusCleared(report.afterShiftEscape.screenFocus, 'after Shift+Escape');
    assert.match(report.afterUnexpectedDisconnect.statusText, /unexpectedly/i);
    assert.equal(report.afterUnexpectedDisconnect.buttonDisabled, true);
    assert.equal(report.afterUnexpectedDisconnect.reconnectHidden, false);
    assert.equal(report.afterUnexpectedDisconnect.reconnectDisabled, false);
    assert.equal(report.afterUnexpectedDisconnect.overlayHidden, false);
    assert.equal(report.afterUnexpectedDisconnect.overlayActionHidden, false);
    assert.equal(report.afterUnexpectedDisconnect.overlayActionText, 'Reconnect');
    assert.ok(report.afterUnexpectedDisconnect.scrollWidth <= report.innerWidth, 'No horizontal overflow at 320px when Reconnect is shown');
    assert.equal(report.whileReconnecting.rfbCount, 2);
    assert.match(report.whileReconnecting.reconnectUrl, /\/websockify$/);
    assert.equal(report.whileReconnecting.buttonDisabled, true);
    assert.equal(report.whileReconnecting.reconnectDisabled, true);
    assert.equal(report.whileReconnecting.overlayHidden, false);
    assert.equal(report.whileReconnecting.oldListenersRemaining, 0);
    assert.match(report.whileReconnecting.statusText, /Reconnecting/i);
    assert.match(report.afterReconnect.statusText, /Isolated computer/);
    assert.equal(report.afterReconnect.buttonDisabled, false);
    assert.equal(report.afterReconnect.reconnectHidden, true);
    assert.equal(report.afterReconnect.overlayHidden, true);
    assert.equal(report.afterReconnect.focusCalls, 1);
    assertScreenFocusActive(report.afterReconnect.screenFocus, 'after reconnect');
    assert.equal(report.escapeAfterReconnect.activeId, 'release-focus');
    assert.equal(report.escapeAfterReconnect.blurCalls, 1);
    assert.match(report.afterCleanDisconnect.statusText, /cleanly/i);
    assert.equal(report.afterCleanDisconnect.buttonDisabled, true);
    assert.equal(report.afterCleanDisconnect.reconnectHidden, false);
    assert.equal(report.afterCleanDisconnect.overlayHidden, false);
  } finally {
    cdp?.close();
    const exited = chrome.exitCode !== null
      ? Promise.resolve()
      : new Promise<void>(resolve => {
          chrome.once('close', () => resolve());
          setTimeout(resolve, 2000);
        });
    chrome.kill('SIGKILL');
    await exited;
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('takeover viewer shows contention overlay when another tab holds control and recovers on Check again', async t => {
  const chromeBinary = findChromeBinary();
  if (!chromeBinary) {
    t.skip('No headless Chromium binary available');
    return;
  }
  const html = readFileSync(takeoverAssetPath('takeover.html'), 'utf8');
  const clientSource = readFileSync(takeoverAssetPath('takeover-client.js'), 'utf8');
  const mockRfbPrefix = `window.__mockRfbs = [];
class RFB {
  constructor(target, url) {
    this.target = target;
    this.url = url;
    this.scaleViewport = false;
    this.resizeSession = true;
    this.listeners = new Map();
    this.canvas = document.createElement('canvas');
    this.canvas.tabIndex = -1;
    target.appendChild(this.canvas);
    window.__mockRfb = this;
    window.__mockRfbs.push(this);
  }
  focus() { this.canvas.focus(); }
  blur() { this.canvas.blur(); }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter(item => item !== fn));
  }
  emit(type, event) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
}
`;
  const servedClient = clientSource.replace(/^import RFB from '@novnc\/novnc\/lib\/rfb\.js';\r?\n/, mockRfbPrefix);
  let statusQueue: boolean[] = [true, false, true, false];
  let statusCalls = 0;
  const server = createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (req.url === '/takeover-client.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(servedClient);
      return;
    }
    if (req.url === '/takeover-status') {
      statusCalls += 1;
      const activeController = statusQueue.length > 1 ? statusQueue.shift()! : statusQueue[0]!;
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ activeController }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'takeover-contention-chrome-'));
  const chrome = spawn(chromeBinary, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp: Awaited<ReturnType<typeof createCdpClient>> | undefined;
  try {
    const debugPort = await new Promise<number>((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome DevTools port: ${stderr}`)), 15_000);
      chrome.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      chrome.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early with code ${code}: ${stderr}`));
      });
    });
    const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find(entry => entry.type === 'page' && entry.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl);
    cdp = await createCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true });
    await cdp.send('Page.navigate', { url: baseUrl });

    const evaluation = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `(async () => {
        const waitFor = async (predicate, timeoutMs = 2000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 15));
          }
          throw new Error('Timed out waiting for contention condition');
        };
        await waitFor(() => document.getElementById('status')?.textContent === 'Controlled in another browser tab');
        await waitFor(() => /Controlled in another browser tab/i.test(document.getElementById('live-alert')?.textContent ?? ''));

        const status = document.getElementById('status');
        const liveAlert = document.getElementById('live-alert');
        const releaseButton = document.getElementById('release-focus');
        const reconnectButton = document.getElementById('reconnect');
        const overlay = document.getElementById('screen-overlay');
        const overlayHeading = document.getElementById('overlay-heading');
        const overlayMessage = document.getElementById('overlay-message');
        const overlayAction = document.getElementById('overlay-action');
        const lockIcon = document.getElementById('overlay-icon-lock');
        const connectingIcon = document.getElementById('overlay-icon-connecting');

        const initialContention = {
          rfbCount: window.__mockRfbs.length,
          statusText: status.textContent,
          liveAlertText: liveAlert.textContent,
          releaseDisabled: releaseButton.disabled,
          reconnectHidden: reconnectButton.hidden,
          overlayHidden: overlay.hidden,
          lockIconHidden: lockIcon.hasAttribute('hidden'),
          connectingIconHidden: connectingIcon.hasAttribute('hidden'),
          overlayHeadingText: overlayHeading.textContent,
          overlayMessageText: overlayMessage.textContent,
          overlayActionHidden: overlayAction.hidden,
          overlayActionText: overlayAction.textContent,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };

        overlayAction.click();
        await waitFor(() => window.__mockRfbs.length === 1);
        window.__mockRfb.emit('disconnect', { detail: { clean: false } });
        await waitFor(() => status.textContent === 'Controlled in another browser tab' && !overlayAction.hidden);

        const afterRaceContention = {
          statusText: status.textContent,
          releaseDisabled: releaseButton.disabled,
          reconnectHidden: reconnectButton.hidden,
          overlayHidden: overlay.hidden,
          overlayHeadingText: overlayHeading.textContent,
          overlayActionText: overlayAction.textContent,
        };

        overlayAction.click();
        await waitFor(() => window.__mockRfbs.length === 2);
        window.__mockRfb.emit('connect');

        const afterRecovery = {
          statusText: status.textContent,
          releaseDisabled: releaseButton.disabled,
          reconnectHidden: reconnectButton.hidden,
          overlayHidden: overlay.hidden,
        };

        return { initialContention, afterRaceContention, afterRecovery };
      })()`,
    }) as { result: { value: Record<string, Record<string, unknown>> }; exceptionDetails?: { text?: string } };

    assert.equal(evaluation.exceptionDetails, undefined, JSON.stringify(evaluation.exceptionDetails));
    const { initialContention, afterRaceContention, afterRecovery } = evaluation.result.value;
    assert.equal(statusCalls, 4);
    assert.equal(initialContention.rfbCount, 0);
    assert.equal(initialContention.statusText, 'Controlled in another browser tab');
    assert.match(String(initialContention.liveAlertText), /another browser tab/i);
    assert.equal(initialContention.releaseDisabled, true);
    assert.equal(initialContention.reconnectHidden, true);
    assert.equal(initialContention.overlayHidden, false);
    assert.equal(initialContention.lockIconHidden, false);
    assert.equal(initialContention.connectingIconHidden, true);
    assert.equal(initialContention.overlayHeadingText, 'Controlled in another browser tab');
    assert.match(String(initialContention.overlayMessageText), /Close the other tab/i);
    assert.equal(initialContention.overlayActionHidden, false);
    assert.equal(initialContention.overlayActionText, 'Check again');
    assert.ok(Number(initialContention.scrollWidth) <= Number(initialContention.innerWidth));

    assert.equal(afterRaceContention.statusText, 'Controlled in another browser tab');
    assert.equal(afterRaceContention.releaseDisabled, true);
    assert.equal(afterRaceContention.reconnectHidden, true);
    assert.equal(afterRaceContention.overlayHidden, false);
    assert.equal(afterRaceContention.overlayHeadingText, 'Controlled in another browser tab');
    assert.equal(afterRaceContention.overlayActionText, 'Check again');

    assert.equal(afterRecovery.statusText, 'Isolated computer — human control');
    assert.equal(afterRecovery.releaseDisabled, false);
    assert.equal(afterRecovery.reconnectHidden, true);
    assert.equal(afterRecovery.overlayHidden, true);
  } finally {
    cdp?.close();
    const exited = chrome.exitCode !== null
      ? Promise.resolve()
      : new Promise<void>(resolve => {
          chrome.once('close', () => resolve());
          setTimeout(resolve, 2000);
        });
    chrome.kill('SIGKILL');
    await exited;
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('takeover overlay reflows below header at 320x256 and preserves focus across Check again and Reconnect', async t => {
  const chromeBinary = findChromeBinary();
  if (!chromeBinary) {
    t.skip('No headless Chromium binary available');
    return;
  }
  const html = readFileSync(takeoverAssetPath('takeover.html'), 'utf8');
  const clientSource = readFileSync(takeoverAssetPath('takeover-client.js'), 'utf8');
  const mockRfbPrefix = `window.__mockRfbs = [];
window.__throwNextRfb = false;
class RFB {
  constructor(target, url) {
    if (window.__throwNextRfb) {
      window.__throwNextRfb = false;
      throw new Error('simulated rfb failure');
    }
    this.target = target;
    this.url = url;
    this.scaleViewport = false;
    this.resizeSession = true;
    this.focusCalls = 0;
    this.listeners = new Map();
    this.canvas = document.createElement('canvas');
    this.canvas.tabIndex = -1;
    target.appendChild(this.canvas);
    window.__mockRfb = this;
    window.__mockRfbs.push(this);
  }
  focus() {
    this.focusCalls += 1;
    this.canvas.focus();
  }
  blur() { this.canvas.blur(); }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter(item => item !== fn));
  }
  emit(type, event) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
}
`;
  const servedClient = clientSource.replace(/^import RFB from '@novnc\/novnc\/lib\/rfb\.js';\r?\n/, mockRfbPrefix);
  let holdFirstStatus = true;
  let releaseFirstStatus: (() => void) | undefined;
  const statusQueue: boolean[] = [true, true, false, false, false];
  let statusCalls = 0;
  const server = createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (req.url === '/takeover-client.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(servedClient);
      return;
    }
    if (req.url === '/takeover-status') {
      statusCalls += 1;
      const respond = () => {
        const activeController = statusQueue.length > 1 ? statusQueue.shift()! : statusQueue[0]!;
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ activeController }));
      };
      if (holdFirstStatus) {
        holdFirstStatus = false;
        releaseFirstStatus = respond;
        return;
      }
      respond();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'takeover-reflow-chrome-'));
  const chrome = spawn(chromeBinary, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp: Awaited<ReturnType<typeof createCdpClient>> | undefined;
  try {
    const debugPort = await new Promise<number>((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome DevTools port: ${stderr}`)), 15_000);
      chrome.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      chrome.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early with code ${code}: ${stderr}`));
      });
    });
    const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find(entry => entry.type === 'page' && entry.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl);
    cdp = await createCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 256, deviceScaleFactor: 1, mobile: true });
    await cdp.send('Page.navigate', { url: baseUrl });

    for (let attempt = 0; attempt < 40; attempt++) {
      if (releaseFirstStatus) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(releaseFirstStatus, 'Expected initial /takeover-status request while in connecting state');

    const measureExpression = `(() => {
      const header = document.querySelector('header');
      const main = document.querySelector('main');
      const releaseButton = document.getElementById('release-focus');
      const overlay = document.getElementById('screen-overlay');
      const card = document.querySelector('.overlay-card');
      releaseButton.scrollIntoView({ block: 'center' });
      const headerRect = header.getBoundingClientRect();
      const mainRect = main.getBoundingClientRect();
      const releaseRect = releaseButton.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const hitX = releaseRect.left + releaseRect.width / 2;
      const hitY = releaseRect.top + releaseRect.height / 2;
      const hitEl = document.elementFromPoint(hitX, hitY);
      return {
        headingText: document.getElementById('overlay-heading')?.textContent ?? '',
        overlayHidden: overlay.hidden,
        headerBottom: headerRect.bottom,
        cardTop: cardRect.top,
        cardBottom: cardRect.bottom,
        cardLeft: cardRect.left,
        cardRight: cardRect.right,
        mainTop: mainRect.top,
        mainBottom: mainRect.bottom,
        mainLeft: mainRect.left,
        mainRight: mainRect.right,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        releaseHitInHeader: Boolean(hitEl && header.contains(hitEl)),
        releaseHitInOverlay: Boolean(hitEl && overlay.contains(hitEl)),
        activeId: document.activeElement?.id ?? null,
        activeTag: document.activeElement?.tagName ?? null,
      };
    })()`;

    type LayoutSnapshot = {
      headingText: string;
      overlayHidden: boolean;
      headerBottom: number;
      cardTop: number;
      cardBottom: number;
      cardLeft: number;
      cardRight: number;
      mainTop: number;
      mainBottom: number;
      mainLeft: number;
      mainRight: number;
      scrollWidth: number;
      innerWidth: number;
      releaseHitInHeader: boolean;
      releaseHitInOverlay: boolean;
      activeId: string | null;
      activeTag: string | null;
    };

    const measure = async (): Promise<LayoutSnapshot> => {
      const res = await cdp!.send('Runtime.evaluate', { expression: measureExpression, returnByValue: true }) as { result: { value: LayoutSnapshot }; exceptionDetails?: { text?: string } };
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails));
      return res.result.value;
    };

    const assertReflowClean = (snap: LayoutSnapshot, label: string) => {
      assert.equal(snap.overlayHidden, false, `${label}: expected overlay visible`);
      assert.ok(snap.cardTop >= snap.headerBottom - 0.5, `${label}: expected .overlay-card (${snap.cardTop}) below <header> (${snap.headerBottom})`);
      assert.ok(snap.scrollWidth <= snap.innerWidth, `${label}: expected no horizontal overflow (scrollWidth=${snap.scrollWidth}, innerWidth=${snap.innerWidth})`);
      assert.equal(snap.releaseHitInHeader, true, `${label}: expected #release-focus hit-test to land in <header>`);
      assert.equal(snap.releaseHitInOverlay, false, `${label}: expected #release-focus hit-test not to be blocked by #screen-overlay`);
    };

    const connectingSnap = await measure();
    assert.match(connectingSnap.headingText, /Connecting/i);
    assertReflowClean(connectingSnap, '320x256 connecting');

    releaseFirstStatus();
    const contentionEval = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `(async () => {
        const waitFor = async (predicate, timeoutMs = 2000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 15));
          }
          throw new Error('Timed out waiting for contention state');
        };
        await waitFor(() => !document.getElementById('overlay-action').hidden && document.getElementById('overlay-heading').textContent === 'Controlled in another browser tab');
        return true;
      })()`,
    }) as { exceptionDetails?: { text?: string } };
    assert.equal(contentionEval.exceptionDetails, undefined, JSON.stringify(contentionEval.exceptionDetails));

    const contentionSnap = await measure();
    assertReflowClean(contentionSnap, '320x256 contention');

    const persistentContentionEval = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `(async () => {
        const overlayAction = document.getElementById('overlay-action');
        overlayAction.focus();
        const focusedBefore = document.activeElement === overlayAction;
        overlayAction.click();
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          if (!overlayAction.hidden && !overlayAction.disabled) break;
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        return {
          focusedBefore,
          activeId: document.activeElement?.id ?? null,
          activeTag: document.activeElement?.tagName ?? null,
        };
      })()`,
    }) as { result: { value: { focusedBefore: boolean; activeId: string | null; activeTag: string | null } }; exceptionDetails?: { text?: string } };
    assert.equal(persistentContentionEval.exceptionDetails, undefined, JSON.stringify(persistentContentionEval.exceptionDetails));
    assert.equal(persistentContentionEval.result.value.focusedBefore, true);
    assert.equal(persistentContentionEval.result.value.activeId, 'overlay-action');

    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const style = document.createElement('style');
        style.id = 'wcag-text-spacing';
        style.textContent = '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }';
        document.head.appendChild(style);
      })()`,
    });
    const contentionSpacingSnap = await measure();
    assertReflowClean(contentionSpacingSnap, '320x256 contention with WCAG 1.4.12 text spacing');

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 225, deviceScaleFactor: 1, mobile: true });
    const contention225Snap = await measure();
    assertReflowClean(contention225Snap, '320x225 contention with WCAG 1.4.12 text spacing');

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 256, deviceScaleFactor: 1, mobile: true });
    const recoveryAndDisconnectEval = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `(async () => {
        const waitFor = async (predicate, timeoutMs = 2000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (predicate()) return;
            await new Promise(resolve => setTimeout(resolve, 15));
          }
          throw new Error('Timed out waiting for recovery/disconnect condition');
        };
        const overlayAction = document.getElementById('overlay-action');
        overlayAction.focus();
        overlayAction.click();
        await waitFor(() => window.__mockRfbs.length === 1);
        window.__mockRfb.emit('connect');
        const afterRecoveryFocus = {
          activeIsCanvas: document.activeElement === window.__mockRfb.canvas,
          focusCalls: window.__mockRfb.focusCalls,
        };
        window.__mockRfb.emit('disconnect', { detail: { clean: false } });
        await waitFor(() => !overlayAction.hidden && !overlayAction.disabled && document.getElementById('overlay-heading').textContent === 'Connection lost');
        return afterRecoveryFocus;
      })()`,
    }) as { result: { value: { activeIsCanvas: boolean; focusCalls: number } }; exceptionDetails?: { text?: string } };
    assert.equal(recoveryAndDisconnectEval.exceptionDetails, undefined, JSON.stringify(recoveryAndDisconnectEval.exceptionDetails));
    assert.equal(recoveryAndDisconnectEval.result.value.activeIsCanvas, true);
    assert.equal(recoveryAndDisconnectEval.result.value.focusCalls, 1);

    const disconnectedSpacingSnap = await measure();
    assertReflowClean(disconnectedSpacingSnap, '320x256 disconnected with WCAG 1.4.12 text spacing');

    await cdp.send('Runtime.evaluate', { expression: `document.getElementById('wcag-text-spacing')?.remove();` });
    const disconnectedSnap = await measure();
    assertReflowClean(disconnectedSnap, '320x256 disconnected');

    const rfbErrorFocusEval = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `(async () => {
        const overlayAction = document.getElementById('overlay-action');
        window.__throwNextRfb = true;
        overlayAction.focus();
        overlayAction.click();
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          if (!overlayAction.hidden && !overlayAction.disabled && document.getElementById('overlay-heading').textContent === 'Could not start remote session') break;
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        return {
          headingText: document.getElementById('overlay-heading').textContent,
          activeId: document.activeElement?.id ?? null,
        };
      })()`,
    }) as { result: { value: { headingText: string; activeId: string | null } }; exceptionDetails?: { text?: string } };
    assert.equal(rfbErrorFocusEval.exceptionDetails, undefined, JSON.stringify(rfbErrorFocusEval.exceptionDetails));
    assert.equal(rfbErrorFocusEval.result.value.headingText, 'Could not start remote session');
    assert.equal(rfbErrorFocusEval.result.value.activeId, 'overlay-action');

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    const desktopSnap = await measure();
    assertReflowClean(desktopSnap, '1280x800 desktop overlay');
    const mainCenterY = (desktopSnap.mainTop + desktopSnap.mainBottom) / 2;
    const cardCenterY = (desktopSnap.cardTop + desktopSnap.cardBottom) / 2;
    const mainCenterX = (desktopSnap.mainLeft + desktopSnap.mainRight) / 2;
    const cardCenterX = (desktopSnap.cardLeft + desktopSnap.cardRight) / 2;
    assert.ok(Math.abs(cardCenterY - mainCenterY) <= 2, `Expected desktop vertical centering: cardCenterY=${cardCenterY}, mainCenterY=${mainCenterY}`);
    assert.ok(Math.abs(cardCenterX - mainCenterX) <= 2, `Expected desktop horizontal centering: cardCenterX=${cardCenterX}, mainCenterX=${mainCenterX}`);
    assert.ok(statusCalls >= 4);
  } finally {
    cdp?.close();
    const exited = chrome.exitCode !== null
      ? Promise.resolve()
      : new Promise<void>(resolve => {
          chrome.once('close', () => resolve());
          setTimeout(resolve, 2000);
        });
    chrome.kill('SIGKILL');
    await exited;
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('beginGraphicalTakeover exposes /takeover-status and returns HTTP 409 Conflict on a second authorized upgrade', async () => {
  const authority = {};
  const fakeManager = {
    async beginGraphical() {
      return { generation: 1, target: 'mock-container' };
    },
    async endGraphical() {
      return undefined;
    },
  } as unknown as ComputerManager;
  const fakeEnvironment: Environment = {
    async run() {
      return { code: 0, stdout: '', stderr: '' };
    },
    open() {
      const child = new EventEmitter() as ChildProcessWithoutNullStreams;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let closed = false;
      const closeChild = () => {
        if (closed) return;
        closed = true;
        stdin.end();
        stdout.end();
        stderr.end();
        child.emit('close', 0, null);
      };
      let handshakeSent = false;
      stdin.on('data', (chunk: Buffer) => {
        if (!handshakeSent && chunk.toString('latin1').includes('GET /websockify')) {
          handshakeSent = true;
          stdout.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        }
      });
      stdin.once('end', closeChild);
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = stderr;
      child.kill = (() => {
        closeChild();
        return true;
      }) as ChildProcessWithoutNullStreams['kill'];
      return child;
    },
  };
  const revocation = new AbortController();
  const session = await beginGraphicalTakeover({
    computers: fakeManager,
    id: 'mock-id',
    authority,
    revocation: revocation.signal,
    authorizeOwner: req => req.headers['x-fixture-owner'] === 'yes',
    environment: fakeEnvironment,
  });
  const baseUrl = `http://127.0.0.1:${session.port}`;
  try {
    const unauthorizedStatus = await fetch(`${baseUrl}/takeover-status`);
    assert.equal(unauthorizedStatus.status, 403);

    const wrongHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${baseUrl}/takeover-status`, { headers: { 'x-fixture-owner': 'yes', host: 'localhost' } }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(wrongHostStatus, 403);

    const idleStatus = await fetch(`${baseUrl}/takeover-status`, { headers: { 'x-fixture-owner': 'yes' } });
    assert.equal(idleStatus.status, 200);
    assert.equal(idleStatus.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await idleStatus.json(), { activeController: false });

    const firstSocket = connect(session.port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { firstSocket.once('connect', resolve); firstSocket.once('error', reject); });
    const firstHandshake = new Promise<string>((resolve, reject) => {
      firstSocket.once('data', data => resolve(data.toString()));
      firstSocket.once('error', reject);
    });
    firstSocket.write(`GET /websockify HTTP/1.1\r\nHost: 127.0.0.1:${session.port}\r\nOrigin: http://127.0.0.1:${session.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nX-Fixture-Owner: yes\r\n\r\n`);
    assert.match(await firstHandshake, /^HTTP\/1\.1 101/);

    const busyStatus = await fetch(`${baseUrl}/takeover-status`, { headers: { 'x-fixture-owner': 'yes' } });
    assert.equal(busyStatus.status, 200);
    assert.equal(busyStatus.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await busyStatus.json(), { activeController: true });

    const secondSocket = connect(session.port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { secondSocket.once('connect', resolve); secondSocket.once('error', reject); });
    const conflictResponse = await new Promise<string>((resolve, reject) => {
      let data = '';
      secondSocket.on('data', chunk => { data += chunk.toString(); });
      secondSocket.once('end', () => resolve(data));
      secondSocket.once('close', () => resolve(data));
      secondSocket.once('error', reject);
      secondSocket.write(`GET /websockify HTTP/1.1\r\nHost: 127.0.0.1:${session.port}\r\nOrigin: http://127.0.0.1:${session.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nX-Fixture-Owner: yes\r\n\r\n`);
    });
    assert.match(conflictResponse, /^HTTP\/1\.1 409 Conflict\r\n/);
    assert.match(conflictResponse, /Cache-Control: no-store/i);

    const unauthorizedUpgrade = connect(session.port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { unauthorizedUpgrade.once('connect', resolve); unauthorizedUpgrade.once('error', reject); });
    const rejectedUpgrade = await new Promise<string>(resolve => {
      unauthorizedUpgrade.once('data', chunk => { resolve(chunk.toString()); unauthorizedUpgrade.destroy(); });
      unauthorizedUpgrade.once('close', () => resolve(''));
      unauthorizedUpgrade.write(`GET /websockify HTTP/1.1\r\nHost: 127.0.0.1:${session.port}\r\nOrigin: http://127.0.0.1:${session.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    assert.equal(rejectedUpgrade, '');

    const firstClosed = new Promise<void>(resolve => firstSocket.once('close', () => resolve()));
    firstSocket.destroy();
    await firstClosed;
    await new Promise(resolve => setTimeout(resolve, 20));

    const releasedStatus = await fetch(`${baseUrl}/takeover-status`, { headers: { 'x-fixture-owner': 'yes' } });
    assert.equal(releasedStatus.status, 200);
    assert.deepEqual(await releasedStatus.json(), { activeController: false });
  } finally {
    await session.handBack(authority);
  }
});

test('isolated graphical fixture serves owner and returns the same computer on handback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'graphical-takeover-'));
  const authority = {};
  const manager = new ComputerManager({ databasePath: join(dir, 'state.sqlite'), owner: `demo-${Date.now()}`, image: 'optchat-computer-takeover:local', operatorAuthority: authority });
  let session: Awaited<ReturnType<typeof beginGraphicalTakeover>> | undefined;
  try {
    const computer = await manager.create('fixture', 'agent');
    const revocation = new AbortController();
    session = await beginGraphicalTakeover({ computers: manager, id: computer.id, authority, revocation: revocation.signal, authorizeOwner: request => request.headers['x-fixture-owner'] === 'yes' });
    const url = `http://127.0.0.1:${session.port}/`;
    assert.equal((await fetch(url)).status, 403);
    let result: Response | undefined;
    for (let attempt = 0; attempt < 30; attempt++) {
      result = await fetch(url, { headers: { 'x-fixture-owner': 'yes' } });
      if (result.status === 200) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal(result?.status, 200);
    assert.match(await result.text(), /Isolated computer/);
    await assert.rejects(manager.exec(computer.id, ['true']), /computer_human_control/);
    assert.throws(() => manager.handBack(computer.id, authority), /computer_not_in_takeover/);
    await assert.rejects(manager.destroy(computer.id), /computer_transition/);
    const foreignHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url, { headers: { 'x-fixture-owner': 'yes', host: 'localhost' } }, response => { response.resume(); resolve(response.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(foreignHost, 403);
    const foreignOrigin = connect(session.port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { foreignOrigin.once('connect', resolve); foreignOrigin.once('error', reject); });
    const rejectedOrigin = new Promise<string>(resolve => { foreignOrigin.once('data', chunk => { resolve(chunk.toString()); foreignOrigin.destroy(); }); foreignOrigin.once('close', () => resolve('')); });
    foreignOrigin.write(`GET /websockify HTTP/1.1\r\nHost: 127.0.0.1:${session.port}\r\nOrigin: http://localhost:${session.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nX-Fixture-Owner: yes\r\n\r\n`);
    assert.equal(await rejectedOrigin, '');
    const socket = connect(session.port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    const handshake = new Promise<string>((resolve, reject) => { socket.once('data', data => resolve(data.toString())); socket.once('error', reject); });
    socket.write(`GET /websockify HTTP/1.1\r\nHost: 127.0.0.1:${session.port}\r\nOrigin: http://127.0.0.1:${session.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nX-Fixture-Owner: yes\r\n\r\n`);
    assert.match(await handshake, /^HTTP\/1\.1 101/);
    const disconnected = new Promise<boolean>(resolve => socket.once('close', () => resolve(true)));
    revocation.abort();
    const revoked = await Promise.race([disconnected, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2000))]);
    if (!revoked) socket.destroy();
    assert.equal(revoked, true);
    await assert.rejects(session.handBack({}), /unauthorized/);
    const end = manager.endGraphical.bind(manager);
    let calls = 0;
    manager.endGraphical = async (...args) => { if (++calls === 1) throw new Error('fixture_removal_failure'); return end(...args); };
    await assert.rejects(session.handBack(authority), /fixture_removal_failure/);
    assert.equal(manager.get(computer.id).state, 'graphical');
    await assert.rejects(fetch(url), /fetch failed/);
    try { await assert.doesNotReject(session.handBack(authority)); }
    catch (error) {
      const generation = (await manager.inspectRecovery(authority)).computers[0]!.generation!;
      await end(computer.id, generation, authority);
      session = undefined;
      throw error;
    }
    assert.equal(calls, 2);
    session = undefined;
    assert.equal(manager.get(computer.id).state, 'ready');
  } finally {
    if (session) await session.handBack(authority);
    await manager.cleanup(); manager.close(); rmSync(dir, { recursive: true, force: true });
  }
});
