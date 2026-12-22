import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createAssistantServer } from '../src/http/server.ts';
import { TaskStore } from '../src/store/db.ts';

const token = 'disposable-discard-e2e-token';
const chromeBinary = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .filter((candidate): candidate is string => Boolean(candidate)).find(candidate => existsSync(candidate));

test('real browser against the real service: Descartar cancels the original request and a late original POST gets 409', { skip: chromeBinary ? false : 'No headless Chromium binary available' }, async () => {
  const store = new TaskStore(':memory:', 'discard-e2e');
  const server = createAssistantServer({ store, token, profileId: 'discard-e2e', web: true });
  let sessionProbed = false;
  server.on('request', (req, res) => { if (req.method === 'GET' && req.url === '/web/session') res.on('finish', () => { sessionProbed = true; }); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'web-discard-e2e-'));
  const chrome = spawn(chromeBinary!, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let socket: WebSocket | undefined;
  try {
    const debugPort = await new Promise<number>((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome: ${stderr}`)), 15_000);
      chrome.stderr.on('data', chunk => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
      chrome.once('exit', code => { clearTimeout(timer); reject(new Error(`Chrome exited ${code}: ${stderr}`)); });
    });
    const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(response => response.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const page = targets.find(entry => entry.type === 'page' && entry.webSocketDebuggerUrl)!;
    socket = new WebSocket(page.webSocketDebuggerUrl!);
    await new Promise((resolve, reject) => { socket!.addEventListener('open', resolve, { once: true }); socket!.addEventListener('error', reject, { once: true }); });
    let nextId = 1;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    socket.addEventListener('message', message => {
      const data = JSON.parse(String(message.data));
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      if (data.error) entry.reject(new Error(data.error.message)); else entry.resolve(data.result);
    });
    const send = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
      const id = nextId++; pending.set(id, { resolve, reject }); socket!.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression: string) => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const waitFor = async (expression: string, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) { if (await evaluate(expression)) return; await new Promise(resolve => setTimeout(resolve, 40)); }
      throw new Error(`Timed out waiting for: ${expression}`);
    };
    await send('Page.enable'); await send('Runtime.enable');
    await send('Page.navigate', { url: base });

    for (let attempt = 0; attempt < 600 && !sessionProbed; attempt += 1) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(sessionProbed, true, 'the panel asked the service for its session before login');
    await waitFor('document.activeElement === document.querySelector("#login-heading")');
    await evaluate(`(() => { const input = document.querySelector('#token'); input.value = ${JSON.stringify(token)}; document.querySelector('#login-form button').click(); })()`);
    await waitFor('!document.querySelector("#workspace").hidden');

    await evaluate(`(() => {
      window.__original = window.fetch.bind(window);
      window.__lost = null;
      window.fetch = (input, init = {}) => {
        const url = typeof input === 'string' ? input : input.url;
        if (init.method === 'POST' && url.endsWith('/web/api/tasks') && !window.__lost) {
          window.__lost = { url, init: { method: init.method, headers: init.headers, body: init.body, credentials: init.credentials } };
          return Promise.reject(new TypeError('network lost after sending'));
        }
        return window.__original(input, init);
      };
    })()`);
    const submitCreate = `(() => {
      document.querySelector('.new-task').open = true;
      document.querySelector('#title').value = 'Tarefa em voo';
      document.querySelector('#new-channel').value = 'Pessoal';
      document.querySelector('#create-form button').click();
      return Boolean(window.__lost);
    })()`;
    for (let attempt = 0; attempt < 100 && !(await evaluate(submitCreate)); attempt += 1) await new Promise(resolve => setTimeout(resolve, 100));
    await waitFor('Boolean(document.querySelector("#notice [data-recovery-action=verify]"))');
    await evaluate('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('Boolean(document.querySelector("#notice [data-recovery-action=discard]"))');
    const requestId = await evaluate('JSON.parse(window.__lost.init.body).requestId');
    assert.match(requestId, /^[0-9a-f-]{36}$/);

    await evaluate('document.querySelector("#notice [data-recovery-action=discard]").click()');
    await waitFor('/recusará o envio original/.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.equal(store.isRequestCancelled(requestId), true, 'the click made the service record the cancellation');

    const late = await evaluate(`(async () => {
      const response = await window.__original(window.__lost.url, window.__lost.init);
      return { status: response.status, body: await response.json() };
    })()`);
    assert.equal(late.status, 409);
    assert.deepEqual(late.body, { error: 'Cancelled', cancelled: true });
    assert.equal(store.eventBySourceId(requestId), null, 'the late original POST created no task');

    const pendingKey = 'assistant-panel-pending:discard-e2e';
    const lost = await evaluate('window.__lost');
    const savedRequest = (id: string, title: string) => evaluate(`(async () => {
      const response = await fetch(${JSON.stringify(lost.url)}, { ...${JSON.stringify(lost.init)}, body: JSON.stringify({ requestId: ${JSON.stringify(id)}, title: ${JSON.stringify(title)}, channelId: 'Pessoal' }) });
      return response.status;
    })()`);
    const reloadWithMarker = async (id: string, title: string) => {
      await evaluate(`localStorage.setItem(${JSON.stringify(pendingKey)}, ${JSON.stringify(JSON.stringify({ requestId: id, action: 'create', path: '/web/api/tasks', payload: { channelId: 'Pessoal', title } }))})`);
      await send('Page.reload');
      await waitFor('document.querySelector("#workspace")?.hidden === false');
    };
    const mismatchId = crypto.randomUUID();
    assert.equal(await savedRequest(mismatchId, 'Título gravado'), 200);
    await reloadWithMarker(mismatchId, 'Outro título');
    await waitFor('/para outra operação/.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.notEqual(await evaluate(`localStorage.getItem(${JSON.stringify(pendingKey)})`), null, 'a body mismatch keeps the marker');
    await evaluate('document.querySelector("#notice [data-recovery-action=dismiss]").click()');
    await waitFor('/NÃO foi aplicada/.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.equal(await evaluate(`localStorage.getItem(${JSON.stringify(pendingKey)})`), null, 'Descartar aviso clears the marker');

    const legacyId = crypto.randomUUID();
    assert.equal(await savedRequest(legacyId, 'Título antigo'), 200);
    (store as unknown as { db: { prepare(sql: string): { run(...args: string[]): void } } }).db.prepare('DELETE FROM request_bodies WHERE request_id = ?').run(legacyId);
    await reloadWithMarker(legacyId, 'Título antigo');
    await waitFor('/antes da atualização/.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.notEqual(await evaluate(`localStorage.getItem(${JSON.stringify(pendingKey)})`), null, 'an unverifiable action keeps the marker until the operator dismisses it');
    await evaluate('document.querySelector("#notice [data-recovery-action=dismiss]").click()');
    await waitFor('/não sabe se a ação foi aplicada/.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.equal(await evaluate(`localStorage.getItem(${JSON.stringify(pendingKey)})`), null, 'dismissing the legacy notice unlocks the panel');

    const matchId = crypto.randomUUID();
    assert.equal(await savedRequest(matchId, 'Título igual'), 200);
    await reloadWithMarker(matchId, 'Título igual');
    await waitFor('/confirmada no serviço/.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.equal(await evaluate(`localStorage.getItem(${JSON.stringify(pendingKey)})`), null, 'a matching body confirms and clears the marker');
  } finally {
    socket?.close();
    if (chrome.exitCode === null) { chrome.kill(); await once(chrome, 'exit'); }
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
