import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('../web', import.meta.url));

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find(candidate => existsSync(candidate));
}

async function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolvePromise, reject) => {
    ws.addEventListener('open', () => resolvePromise(), { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.id === undefined) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message ?? 'CDP error'));
    else entry.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolvePromise, reject) => {
    const id = nextId++;
    pending.set(id, { resolve: resolvePromise, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { send, close: () => { ws.close(); } };
}

function contentTypeFor(filePath) {
  if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
  if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
  if (filePath.endsWith('.js')) return 'application/javascript; charset=utf-8';
  return 'application/octet-stream';
}

test('web inbox exposes top-of-main #notice with inline Refresh and inline Retry controls for prompts and artifact versions', async t => {
  const chromeBinary = findChromeBinary();
  if (!chromeBinary) {
    t.skip('No headless Chromium binary available');
    return;
  }

  let failSync = false;
  let failPrompt = true;
  let failVersions = true;
  let failRespond = false;
  let promptFetches = 0;
  let versionFetches = 0;
  let syncFetches = 0;

  const task = {
    version: 1,
    profileId: 'recovery-test',
    taskId: 'task-1',
    title: 'Confirmar envio do relatório',
    status: 'needs_input',
    verification: 'not_verified',
    revision: 2,
    inputRevision: 1,
    sourceEventId: 'evt-1',
  };
  const taskEvent = {
    task,
    event: {
      sequence: 1,
      profileId: 'recovery-test',
      taskId: 'task-1',
      channelId: 'Operação',
      observedAt: '2026-12-20T12:00:00.000Z',
      source: { actorId: 'assistant-client', sourceKind: 'worker' },
      evidence: { kind: 'observed', reference: 'Preciso da sua escolha antes de prosseguir.' },
    },
  };
  const artifact = {
    artifactId: 'art-1',
    artifactVersion: 2,
    type: 'document',
    fileName: 'relatorio.md',
    review: 'not_reviewed',
    producerId: 'worker:test',
    provenance: 'fixture://relatorio.md',
    hash: 'abc123',
    createdAt: '2026-12-20T12:00:00.000Z',
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(readFileSync(join(webRoot, 'index.html')));
      return;
    }
    if (url.pathname.startsWith('/app/')) {
      const rel = url.pathname.slice('/app/'.length);
      const target = resolve(webRoot, 'src', rel);
      if (target.startsWith(resolve(webRoot, 'src')) && existsSync(target)) {
        res.writeHead(200, { 'content-type': contentTypeFor(target) });
        res.end(readFileSync(target));
        return;
      }
      res.writeHead(404); res.end(); return;
    }
    if (url.pathname === '/web/session') return json(200, { profileId: 'recovery-test', csrf: 'csrf-token' });
    if (url.pathname === '/web/api/tasks') {
      syncFetches += 1;
      if (failSync) return json(503, { error: 'offline' });
      return json(200, { tasks: [task], channels: { 'task-1': 'Operação' }, nextCursor: null });
    }
    if (url.pathname === '/web/api/events') {
      if (failSync) return json(503, { error: 'offline' });
      return json(200, [taskEvent]);
    }
    if (url.pathname === '/web/api/tasks/task-1/prompt') {
      promptFetches += 1;
      if (failPrompt) return json(503, { error: 'prompt_unavailable' });
      return json(200, { revision: 2, inputRevision: 1, prompt: { options: ['Sim, continuar', 'Aguardar'] } });
    }
    if (url.pathname === '/web/api/tasks/task-1/respond') {
      if (failRespond) return json(500, { error: 'uncertain' });
      return json(200, { task: { ...task, revision: 3, status: 'working' } });
    }
    if (url.pathname === '/web/api/artifacts') {
      return json(200, { artifacts: [artifact], more: false });
    }
    if (url.pathname === '/web/api/artifacts/art-1') {
      versionFetches += 1;
      if (failVersions) return json(503, { error: 'versions_unavailable' });
      return json(200, {
        versions: [
          { ...artifact, artifactVersion: 1, createdAt: '2026-12-19T12:00:00.000Z' },
          artifact,
        ],
      });
    }
    if (url.pathname === '/web/api/voice/status') return json(200, { available: false, reason: 'disabled in test' });
    if (url.pathname === '/__control') {
      if (url.searchParams.has('failSync')) failSync = url.searchParams.get('failSync') === '1';
      if (url.searchParams.has('failPrompt')) failPrompt = url.searchParams.get('failPrompt') === '1';
      if (url.searchParams.has('failVersions')) failVersions = url.searchParams.get('failVersions') === '1';
      if (url.searchParams.has('failRespond')) failRespond = url.searchParams.get('failRespond') === '1';
      return json(200, { ok: true, promptFetches, versionFetches, syncFetches });
    }
    return json(404, { error: 'not_found' });
  });

  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'web-recovery-chrome-'));
  const chrome = spawn(chromeBinary, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp;

  try {
    const debugPort = await new Promise((resolvePromise, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chrome: ${stderr}`)), 15_000);
      chrome.stderr.on('data', chunk => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (match) { clearTimeout(timer); resolvePromise(Number(match[1])); }
      });
      chrome.once('exit', code => { clearTimeout(timer); reject(new Error(`Chrome exited ${code}: ${stderr}`)); });
    });
    const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json());
    const pageTarget = targets.find(entry => entry.type === 'page' && entry.webSocketDebuggerUrl);
    cdp = await createCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: baseUrl });

    const evalJson = async expression => {
      const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails));
      return res.result.value;
    };

    const waitFor = async (predicateExpr, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await evalJson(predicateExpr)) return;
        await new Promise(r => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for: ${predicateExpr}`);
    };

    // 1. Prompt load fails -> inline error with Retry button, manual textarea remains usable
    await waitFor('Boolean(document.querySelector(".prompt-error button"))');
    const promptErrorState = await evalJson(`(() => {
      const box = document.querySelector('.prompt-error');
      const textarea = document.querySelector('.response-form textarea');
      textarea.value = 'Resposta manual de teste';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      return {
        errorText: box.querySelector('p')?.textContent ?? '',
        retryText: box.querySelector('button')?.textContent ?? '',
        textareaDisabled: textarea.disabled,
        textareaValue: textarea.value,
      };
    })()`);
    assert.match(promptErrorState.errorText, /respostas rápidas/i);
    assert.equal(promptErrorState.retryText, 'Tentar novamente');
    assert.equal(promptErrorState.textareaDisabled, false);
    assert.equal(promptErrorState.textareaValue, 'Resposta manual de teste');

    // Retry prompt load -> succeeds and renders quick-reply buttons while keeping manual textarea
    failPrompt = false;
    await evalJson('document.querySelector(".prompt-error button").click()');
    await waitFor('document.querySelectorAll(".quick-replies button").length === 2');
    const promptRecovered = await evalJson(`({
      buttons: Array.from(document.querySelectorAll('.quick-replies button')).map(b => b.textContent),
      errorGone: !document.querySelector('.prompt-error'),
      textareaValue: document.querySelector('.response-form textarea')?.value ?? '',
    })`);
    assert.deepEqual(promptRecovered.buttons, ['Sim, continuar', 'Aguardar']);
    assert.equal(promptRecovered.errorGone, true);
    assert.equal(promptRecovered.textareaValue, 'Resposta manual de teste');
    assert.equal(promptFetches, 2);

    // 2. Artifact versions fail -> displays error + Retry; reopen retries; clicking Retry recovers
    await waitFor('Boolean(document.querySelector(".artifact-versions summary"))');
    await evalJson('document.querySelector(".artifact-versions summary").click()');
    await waitFor('Boolean(document.querySelector(".artifact-versions-error button"))');
    const versionErr1 = await evalJson(`({
      state: document.querySelector('.artifact-versions').dataset.versionsState,
      text: document.querySelector('.artifact-versions-error p')?.textContent ?? '',
      retry: document.querySelector('.artifact-versions-error button')?.textContent ?? '',
    })`);
    assert.equal(versionErr1.state, 'error');
    assert.match(versionErr1.text, /Não foi possível carregar as versões/);
    assert.equal(versionErr1.retry, 'Tentar novamente');
    assert.equal(versionFetches, 1);

    // Close and reopen while still failing -> re-fetches instead of being blocked by childElementCount
    await evalJson('document.querySelector(".artifact-versions summary").click()');
    await evalJson('document.querySelector(".artifact-versions summary").click()');
    await waitFor('document.querySelector(".artifact-versions").dataset.versionsState === "error"');
    assert.ok(versionFetches >= 2, `Expected reopen to retry version fetch, got ${versionFetches}`);

    // Now allow versions to succeed and click Retry
    failVersions = false;
    await evalJson('document.querySelector(".artifact-versions-error button").click()');
    await waitFor('document.querySelector(".artifact-versions").dataset.versionsState === "loaded"');
    const versionRecovered = await evalJson(`({
      items: document.querySelectorAll('.artifact-versions ol li').length,
      errorGone: !document.querySelector('.artifact-versions-error'),
    })`);
    assert.equal(versionRecovered.items, 1);
    assert.equal(versionRecovered.errorGone, true);

    // 3. Sync failure -> top-of-main #notice visible in viewport with inline Atualizar button
    failSync = true;
    await evalJson('window.scrollTo(0, 0); document.getElementById("refresh").click();');
    await waitFor('Boolean(document.querySelector("#notice .notice-action"))');
    const syncBanner = await evalJson(`(() => {
      const notice = document.getElementById('notice');
      const rect = notice.getBoundingClientRect();
      return {
        text: notice.querySelector('.notice-message')?.textContent ?? '',
        actionText: notice.querySelector('.notice-action')?.textContent ?? '',
        inViewport: rect.top >= 0 && rect.bottom <= window.innerHeight && rect.height > 0,
        isFirstChildOfMain: document.getElementById('main').firstElementChild === notice,
      };
    })()`);
    assert.match(syncBanner.text, /Não foi possível atualizar/);
    assert.equal(syncBanner.actionText, 'Atualizar');
    assert.equal(syncBanner.inViewport, true);
    assert.equal(syncBanner.isFirstChildOfMain, true);

    // Click inline Atualizar in #notice -> triggers sync(true) and clears notice
    failSync = false;
    const syncsBefore = syncFetches;
    await evalJson('document.querySelector("#notice .notice-action").click()');
    await waitFor('document.getElementById("notice").childElementCount === 0');
    assert.ok(syncFetches > syncsBefore, 'Inline Atualizar button should trigger sync(true)');

    // 4. Uncertain mutation lock -> top #notice visible with inline Atualizar button
    failRespond = true;
    await evalJson('document.querySelector(".response-form button[type=submit]").click()');
    await waitFor('Boolean(document.querySelector("#notice .notice-action"))');
    const uncertainBanner = await evalJson(`(() => {
      const notice = document.getElementById('notice');
      const rect = notice.getBoundingClientRect();
      return {
        text: notice.querySelector('.notice-message')?.textContent ?? '',
        actionText: notice.querySelector('.notice-action')?.textContent ?? '',
        inViewport: rect.top >= 0 && rect.bottom <= window.innerHeight && rect.height > 0,
        createDisabled: document.querySelector('#create-form button').disabled,
      };
    })()`);
    assert.match(uncertainBanner.text, /Resultado não confirmado/);
    assert.equal(uncertainBanner.actionText, 'Atualizar');
    assert.equal(uncertainBanner.inViewport, true);
    assert.equal(uncertainBanner.createDisabled, true);
  } finally {
    cdp?.close();
    const exited = chrome.exitCode !== null
      ? Promise.resolve()
      : new Promise(resolvePromise => {
          chrome.once('close', () => resolvePromise());
          setTimeout(resolvePromise, 2000);
        });
    chrome.kill('SIGKILL');
    await exited;
    await new Promise(resolvePromise => server.close(() => resolvePromise()));
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
