import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { mutationHash } from '../web/src/state.js';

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
  let respondConflict = false;
  let lookupCommitted = false;
  let lookupCancelled = false;
  let cancelCommitted = false;
  let cancelResponseLost = false;
  let holdCancel = false;
  let releaseCancel = null;
  let lookupMismatch = false;
  let respondCancelled = false;
  let promptFetches = 0;
  let versionFetches = 0;
  let syncFetches = 0;
  const seenRespondRequestIds = [];
  const seenCancelRequestIds = [];
  const recordedHashes = new Map();
  const verdictFor = (requestId, hash) => (!hash ? 'unknown' : recordedHashes.get(requestId) === hash ? 'match' : 'mismatch');
  const seenLookupHashes = [];
  const completeMarker = (requestId, text = 'Sim, continuar') => ({
    requestId,
    action: 'respond',
    taskId: 'task-1',
    path: '/web/api/tasks/task-1/respond',
    payload: { revision: 2, inputRevision: 1, text, channelId: 'Operação' },
  });
  const recordServiceBody = async (requestId, text) => { recordedHashes.set(requestId, await mutationHash(completeMarker(requestId, text))); };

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
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        seenRespondRequestIds.push(body.requestId);
        if (failRespond) return json(500, { error: 'uncertain' });
        if (respondCancelled) return json(409, { error: 'Cancelled', cancelled: true });
        if (respondConflict) return json(409, { error: 'Conflict', task: { ...task, revision: 3, status: 'working' } });
        return json(200, { ...task, revision: 3, status: 'working' });
      });
      return;
    }
    if (req.method === 'POST' && !cancelCommitted && /^\/web\/api\/requests\/[^/]+\/cancel$/.test(url.pathname)) {
      seenCancelRequestIds.push(decodeURIComponent(url.pathname.split('/')[4]));
      if (cancelResponseLost) {
        lookupCancelled = true;
        req.socket.destroy();
        return;
      }
      if (holdCancel) {
        holdCancel = false;
        releaseCancel = () => json(200, { committed: false, entry: null, cancelled: true });
        return;
      }
      return json(200, { committed: false, entry: null, cancelled: true });
    }
    if (url.pathname.startsWith('/web/api/requests/')) {
      const reqId = decodeURIComponent(url.pathname.slice('/web/api/requests/'.length)).replace(/\/cancel$/, '');
      const answer = hash => {
        seenLookupHashes.push({ method: req.method, requestId: reqId, hash });
        const body = verdictFor(reqId, hash);
        if (lookupMismatch) return json(200, { committed: true, body, entry: { operation: 'respond', event: { sequence: 2, profileId: 'recovery-test', taskId: 'task-1', channelId: 'Operação', observedAt: '2026-12-20T12:01:00.000Z', source: { actorId: 'web-operator', sourceKind: 'external', sourceEventId: reqId }, evidence: { kind: 'observed', reference: 'web-panel' } }, task: { ...task, revision: 3, status: 'working' } } });
        if (lookupCommitted || (cancelCommitted && url.pathname.endsWith('/cancel'))) {
          return json(200, {
            committed: true,
            body,
            entry: {
              operation: 'respond',
              event: {
                sequence: 2,
                profileId: 'recovery-test',
                taskId: 'task-1',
                channelId: 'Operação',
                observedAt: '2026-12-20T12:01:00.000Z',
                source: { actorId: 'web-operator', sourceKind: 'external', sourceEventId: reqId },
                evidence: { kind: 'observed', reference: 'web-panel' },
              },
              task: { ...task, revision: 3, status: 'working' },
            },
          });
        }
        return json(200, lookupCancelled ? { committed: false, entry: null, cancelled: true } : { committed: false, entry: null });
      };
      if (req.method !== 'POST') return answer(url.searchParams.get('hash'));
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => answer(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').bodyHash ?? null));
      return;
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

    await evalJson('document.querySelector(\'#workspace-nav [data-view="artifacts"]\').click()');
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

    await evalJson('document.querySelector(".artifact-versions summary").click()');
    await evalJson('document.querySelector(".artifact-versions summary").click()');
    await waitFor('document.querySelector(".artifact-versions").dataset.versionsState === "error"');
    assert.ok(versionFetches >= 2, `Expected reopen to retry version fetch, got ${versionFetches}`);

    failVersions = false;
    await evalJson('document.querySelector(".artifact-versions-error button").click()');
    await waitFor('document.querySelector(".artifact-versions").dataset.versionsState === "loaded"');
    const versionRecovered = await evalJson(`({
      items: document.querySelectorAll('.artifact-versions ol li').length,
      errorGone: !document.querySelector('.artifact-versions-error'),
    })`);
    assert.equal(versionRecovered.items, 1);
    assert.equal(versionRecovered.errorGone, true);

    await evalJson('document.querySelector(\'#workspace-nav [data-view="tasks"]\').click()');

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

    failSync = false;
    const syncsBefore = syncFetches;
    await evalJson('document.querySelector("#notice .notice-action").click()');
    await waitFor('document.getElementById("notice").childElementCount === 0');
    assert.ok(syncFetches > syncsBefore, 'Inline Atualizar button should trigger sync(true)');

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
    assert.equal(uncertainBanner.actionText, 'Verificar');
    assert.equal(uncertainBanner.inViewport, true);
    assert.equal(uncertainBanner.createDisabled, true);

    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('Boolean(document.querySelector("#notice [data-recovery-action=retry]"))');
    const absentBanner = await evalJson(`(() => {
      const notice = document.getElementById('notice');
      return {
        text: notice.querySelector('.notice-message')?.textContent ?? '',
        buttons: Array.from(notice.querySelectorAll('.notice-action')).map(b => b.textContent),
        createDisabled: document.querySelector('#create-form button').disabled,
      };
    })()`);
    assert.match(absentBanner.text, /não foi salva/i);
    assert.deepEqual(absentBanner.buttons, ['Tentar novamente', 'Descartar']);
    assert.equal(absentBanner.createDisabled, true);

    const shownMarker = await evalJson(`localStorage.getItem('assistant-panel-pending:recovery-test')`);
    const otherMarker = JSON.stringify({ requestId: '33333333-3333-4333-8333-333333333333', action: 'respond', taskId: 'task-1' });
    await evalJson(`localStorage.setItem('assistant-panel-pending:recovery-test', ${JSON.stringify(otherMarker)})`);
    await evalJson('document.querySelector("#notice [data-recovery-action=discard]").click()');
    await waitFor('/mudou em outra aba/.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.equal(await evalJson(`localStorage.getItem('assistant-panel-pending:recovery-test')`), otherMarker, 'discard must not clear a marker the operator did not see');
    await evalJson(`localStorage.setItem('assistant-panel-pending:recovery-test', ${JSON.stringify(shownMarker)})`);
    await evalJson('document.querySelector("#create-form button").disabled');
    await evalJson(`window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:recovery-test' }))`);
    await waitFor('document.querySelector("#create-form button").disabled === true');
    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('Boolean(document.querySelector("#notice [data-recovery-action=discard]"))');

    holdCancel = true;
    await evalJson('document.querySelector("#notice [data-recovery-action=discard]").click()');
    await waitFor('Array.from(document.querySelectorAll("#notice .notice-action")).every(b => b.disabled)');
    for (let attempt = 0; attempt < 100 && !releaseCancel; attempt += 1) await new Promise(r => setTimeout(r, 20));
    const inFlightDiscard = await evalJson(`({
      disabledStates: Array.from(document.querySelectorAll('#notice .notice-action')).map(b => [b.dataset.recoveryAction, b.disabled]),
      hasDismiss: Boolean(document.querySelector('#notice .notice-dismiss')),
    })`);
    assert.deepEqual(inFlightDiscard.disabledStates, [['retry', true], ['discard', true]], 'Descartar disables all #notice .notice-action buttons while cancelRequest() is in flight');
    assert.equal(inFlightDiscard.hasDismiss, false, 'persistent recovery banner must not expose Fechar while uncertain');
    const finishCancel = releaseCancel;
    releaseCancel = null;
    assert.equal(typeof finishCancel, 'function');
    finishCancel();
    await waitFor('!document.querySelector("#create-form button").disabled');
    const afterDiscard = await evalJson(`({
      stored: localStorage.getItem('assistant-panel-pending:recovery-test'),
      createDisabled: document.querySelector('#create-form button').disabled,
      submitDisabled: document.querySelector('.response-form button[type=submit]').disabled,
      quickReplyDisabled: document.querySelector('.quick-replies button').disabled,
      noticeText: document.querySelector('#notice .notice-message')?.textContent ?? '',
    })`);
    assert.equal(afterDiscard.stored, null);
    assert.deepEqual(seenCancelRequestIds, [JSON.parse(shownMarker).requestId], 'discard asks the service to cancel exactly the displayed request');
    assert.equal(afterDiscard.createDisabled, false);
    assert.equal(afterDiscard.submitDisabled, false);
    assert.equal(afterDiscard.quickReplyDisabled, false);
    assert.match(afterDiscard.noticeText, /descartada/i);

    const beforeRetryCount = seenRespondRequestIds.length;
    await evalJson('document.querySelector(".response-form button[type=submit]").click()');
    await waitFor('Boolean(document.querySelector("#notice [data-recovery-action=verify]"))');
    const firstAttemptId = seenRespondRequestIds[beforeRetryCount];
    assert.ok(firstAttemptId);
    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('Boolean(document.querySelector("#notice [data-recovery-action=retry]"))');

    failRespond = false;
    respondConflict = true;
    await evalJson('document.querySelector("#notice [data-recovery-action=retry]").click()');
    await waitFor('!document.querySelector("#create-form button").disabled');
    assert.equal(seenRespondRequestIds[beforeRetryCount + 1], firstAttemptId, 'Try again must reuse the original requestId');
    const afterConflict = await evalJson(`({
      stored: localStorage.getItem('assistant-panel-pending:recovery-test'),
      noticeText: document.querySelector('#notice .notice-message')?.textContent ?? '',
    })`);
    assert.equal(afterConflict.stored, null);
    assert.match(afterConflict.noticeText, /atualizado/i);

    await recordServiceBody('11111111-1111-4111-8111-111111111111');
    await evalJson(`(() => {
      localStorage.setItem('assistant-panel-pending:recovery-test', ${JSON.stringify(JSON.stringify(completeMarker('11111111-1111-4111-8111-111111111111')))});
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:recovery-test' }));
    })()`);
    await waitFor('document.querySelector("#create-form button").disabled === true');
    lookupCommitted = true;
    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('document.querySelector("#create-form button").disabled === false');
    const afterCommittedVerify = await evalJson(`({
      stored: localStorage.getItem('assistant-panel-pending:recovery-test'),
      noticeText: document.querySelector('#notice .notice-message')?.textContent ?? '',
    })`);
    assert.equal(afterCommittedVerify.stored, null);
    assert.match(afterCommittedVerify.noticeText, /confirmada/i);
    const verifyLookup = seenLookupHashes.find(entry => entry.requestId === '11111111-1111-4111-8111-111111111111' && entry.method === 'GET');
    assert.equal(verifyLookup?.hash, recordedHashes.get('11111111-1111-4111-8111-111111111111'), 'the client sends the hash of the complete pending mutation');

    await evalJson(`(() => {
      localStorage.setItem('assistant-panel-pending:recovery-test', JSON.stringify({ requestId: '99999999-9999-4999-8999-999999999999', action: 'respond', taskId: 'task-1' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:recovery-test' }));
    })()`);
    await waitFor('document.querySelector("#create-form button").disabled === true');
    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('/antes da atualização/.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.notEqual(await evalJson(`localStorage.getItem('assistant-panel-pending:recovery-test')`), null, 'a marker without a payload cannot be confirmed');
    assert.equal(seenLookupHashes.find(entry => entry.requestId === '99999999-9999-4999-8999-999999999999')?.hash, null, 'no payload, no hash');
    await evalJson('document.querySelector("#notice [data-recovery-action=dismiss]").click()');
    await waitFor('document.querySelector("#create-form button").disabled === false');
    assert.equal(await evalJson(`localStorage.getItem('assistant-panel-pending:recovery-test')`), null);

    await evalJson(`(() => {
      localStorage.setItem('assistant-panel-pending:recovery-test', JSON.stringify({ requestId: '22222222-2222-4222-8222-222222222222', action: 'create' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:recovery-test' }));
    })()`);
    await waitFor('document.querySelector("#create-form button").disabled === true');
    await evalJson(`(() => {
      localStorage.removeItem('assistant-panel-pending:recovery-test');
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:recovery-test' }));
    })()`);
    await waitFor('document.querySelector("#create-form button").disabled === false');

    lookupCommitted = false;
    lookupCancelled = true;
    await evalJson(`(() => {
      localStorage.setItem('assistant-panel-pending:recovery-test', JSON.stringify({ requestId: '44444444-4444-4444-8444-444444444444', action: 'respond', taskId: 'task-1' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:recovery-test' }));
    })()`);
    await waitFor('document.querySelector("#create-form button").disabled === true');
    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('document.querySelector("#create-form button").disabled === false');
    const afterCancelledVerify = await evalJson(`({
      stored: localStorage.getItem('assistant-panel-pending:recovery-test'),
      noticeText: document.querySelector('#notice .notice-message')?.textContent ?? '',
    })`);
    assert.equal(afterCancelledVerify.stored, null);
    assert.match(afterCancelledVerify.noticeText, /cancelamento.*Nada foi aplicado/i);

    lookupCancelled = false;
    respondCancelled = true;
    await evalJson(`(() => {
      localStorage.setItem('assistant-panel-pending:recovery-test', JSON.stringify({ requestId: '55555555-5555-4555-8555-555555555555', action: 'respond', taskId: 'task-1', path: '/web/api/tasks/task-1/respond', payload: { revision: 2, inputRevision: 1, text: 'Sim, continuar', channelId: 'Operação' } }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:recovery-test' }));
    })()`);
    await waitFor('document.querySelector("#create-form button").disabled === true');
    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('Boolean(document.querySelector("#notice [data-recovery-action=retry]"))');
    await evalJson('document.querySelector("#notice [data-recovery-action=retry]").click()');
    await waitFor('document.querySelector("#create-form button").disabled === false');
    const afterCancelledReplay = await evalJson(`({
      stored: localStorage.getItem('assistant-panel-pending:recovery-test'),
      noticeText: document.querySelector('#notice .notice-message')?.textContent ?? '',
    })`);
    assert.equal(afterCancelledReplay.stored, null);
    assert.match(afterCancelledReplay.noticeText, /cancelad.*Nada foi aplicado/i, 'a refused replay of a cancelled request must not claim the action was saved');

    cancelResponseLost = true;
    await recordServiceBody('77777777-7777-4777-8777-777777777777');
    await evalJson(`(() => {
      localStorage.setItem('assistant-panel-pending:recovery-test', ${JSON.stringify(JSON.stringify(completeMarker('77777777-7777-4777-8777-777777777777')))});
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:recovery-test' }));
    })()`);
    await waitFor('document.querySelector("#create-form button").disabled === true');
    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('Boolean(document.querySelector("#notice [data-recovery-action=discard]"))');
    await evalJson('document.querySelector("#notice [data-recovery-action=discard]").click()');
    await waitFor('/resultado desconhecido/i.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    const afterLostCancel = await evalJson(`({
      stored: localStorage.getItem('assistant-panel-pending:recovery-test'),
      noticeText: document.querySelector('#notice .notice-message')?.textContent ?? '',
      verify: Boolean(document.querySelector('#notice [data-recovery-action=verify]')),
      locked: document.querySelector('#create-form button').disabled,
    })`);
    assert.notEqual(afterLostCancel.stored, null, 'a lost cancel response keeps the marker');
    assert.match(afterLostCancel.noticeText, /Use Verificar/);
    assert.doesNotMatch(afterLostCancel.noticeText, /Nada foi descartado/);
    assert.equal(afterLostCancel.verify, true, 'Verificar stays available');
    assert.equal(afterLostCancel.locked, true, 'the panel stays locked until the result is known');
    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('document.querySelector("#create-form button").disabled === false');
    assert.equal(await evalJson(`localStorage.getItem('assistant-panel-pending:recovery-test')`), null, 'Verificar learns the cancel was recorded and clears the marker');
    cancelResponseLost = false;
    lookupCancelled = false;

    cancelCommitted = true;
    await recordServiceBody('66666666-6666-4666-8666-666666666666');
    await evalJson(`(() => {
      localStorage.setItem('assistant-panel-pending:recovery-test', ${JSON.stringify(JSON.stringify(completeMarker('66666666-6666-4666-8666-666666666666')))});
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:recovery-test' }));
    })()`);
    await waitFor('document.querySelector("#create-form button").disabled === true');
    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('Boolean(document.querySelector("#notice [data-recovery-action=discard]"))');
    await evalJson('document.querySelector("#notice [data-recovery-action=discard]").click()');
    await waitFor('document.querySelector("#create-form button").disabled === false');
    const afterCommittedDiscard = await evalJson(`({
      stored: localStorage.getItem('assistant-panel-pending:recovery-test'),
      noticeText: document.querySelector('#notice .notice-message')?.textContent ?? '',
    })`);
    assert.equal(afterCommittedDiscard.stored, null);
    assert.match(afterCommittedDiscard.noticeText, /confirmada/i);
    assert.equal(seenLookupHashes.find(entry => entry.requestId === '66666666-6666-4666-8666-666666666666' && entry.method === 'POST')?.hash, recordedHashes.get('66666666-6666-4666-8666-666666666666'), 'the cancel call carries the body hash');

    cancelCommitted = false;
    lookupMismatch = true;
    await recordServiceBody('88888888-8888-4888-8888-888888888888', 'Texto diferente gravado');
    await evalJson(`(() => {
      localStorage.setItem('assistant-panel-pending:recovery-test', ${JSON.stringify(JSON.stringify(completeMarker('88888888-8888-4888-8888-888888888888')))});
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:recovery-test' }));
    })()`);
    await waitFor('document.querySelector("#create-form button").disabled === true');
    await evalJson('document.querySelector("#notice [data-recovery-action=verify]").click()');
    await waitFor('/para outra operação/.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    const afterMismatch = await evalJson(`({
      stored: localStorage.getItem('assistant-panel-pending:recovery-test'),
      verifyDisabled: document.querySelector('#notice [data-recovery-action=verify]')?.disabled ?? null,
    })`);
    assert.notEqual(afterMismatch.stored, null, 'a mismatching answer keeps the marker');
    assert.equal(afterMismatch.verifyDisabled, false, 'Verificar stays available after a mismatching answer');
    const mismatchButtons = await evalJson(`Array.from(document.querySelectorAll('#notice .notice-action')).map(b => b.textContent)`);
    assert.deepEqual(mismatchButtons, ['Verificar', 'Descartar aviso']);
    await evalJson('document.querySelector("#notice [data-recovery-action=dismiss]").click()');
    await waitFor('document.querySelector("#create-form button").disabled === false');
    const afterDismiss = await evalJson(`({
      stored: localStorage.getItem('assistant-panel-pending:recovery-test'),
      noticeText: document.querySelector('#notice .notice-message')?.textContent ?? '',
    })`);
    assert.equal(afterDismiss.stored, null, 'dismissing the notice clears the marker');
    assert.match(afterDismiss.noticeText, /NÃO foi aplicada/);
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

test('web inbox notice banner uses semantic tones, Fechar dismiss control, view-switch cleanup, and plain Portuguese copy', async t => {
  const appSource = readFileSync(join(webRoot, 'src', 'app.js'), 'utf8');
  assert.doesNotMatch(appSource, /marcador/i, 'app.js must not expose internal marcador jargon');

  const chromeBinary = findChromeBinary();
  if (!chromeBinary) {
    t.skip('No headless Chromium binary available');
    return;
  }

  const task = {
    version: 1,
    profileId: 'notice-tone-test',
    taskId: 'task-1',
    title: 'Revisar resposta do fornecedor',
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
      profileId: 'notice-tone-test',
      taskId: 'task-1',
      channelId: 'Operação',
      observedAt: '2026-12-20T12:00:00.000Z',
      source: { actorId: 'assistant-client', sourceKind: 'worker' },
      evidence: { kind: 'observed', reference: 'Preciso da sua escolha antes de prosseguir.' },
    },
  };

  let failRespond = false;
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
    if (url.pathname === '/web/session') return json(200, { profileId: 'notice-tone-test', csrf: 'csrf-token' });
    if (url.pathname === '/web/session/logout') return json(200, { ok: true });
    if (url.pathname === '/web/api/tasks') return json(200, { tasks: [task], channels: { 'task-1': 'Operação' }, nextCursor: null });
    if (url.pathname === '/web/api/events') return json(200, [taskEvent]);
    if (url.pathname === '/web/api/tasks/task-1/prompt') return json(200, { revision: 2, inputRevision: 1, prompt: { options: ['Sim, continuar'] } });
    if (url.pathname === '/web/api/tasks/task-1/respond') {
      if (failRespond) return json(500, { error: 'uncertain' });
      return json(200, { ...task, revision: 3, status: 'working' });
    }
    if (url.pathname === '/web/api/briefing') return json(200, { briefing: null });
    if (url.pathname === '/web/api/artifacts') return json(200, { artifacts: [], more: false });
    if (url.pathname === '/web/api/voice/status') return json(200, { available: false, reason: 'disabled in test' });
    if (url.pathname === '/web/api/setup') return json(200, { items: [], capabilities: [] });
    if (url.pathname === '/web/api/fleet') return json(200, { coordinator: 'local', bots: [] });
    if (url.pathname === '/web/api/inspection') return json(200, { learning: null, notices: [], restored: [] });
    if (url.pathname.startsWith('/web/api/requests/')) return json(200, { committed: false, entry: null });
    return json(404, { error: 'not_found' });
  });

  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'web-notice-tone-chrome-'));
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

    await waitFor('Boolean(document.querySelector(".quick-replies button"))');
    await evalJson('document.querySelector(".quick-replies button").click()');
    await waitFor('document.getElementById("notice").dataset.tone === "success"');
    const savedNotice = await evalJson(`(() => {
      const box = document.getElementById('notice');
      return {
        tone: box.dataset.tone,
        role: box.getAttribute('role'),
        live: box.getAttribute('aria-live'),
        text: box.querySelector('.notice-message')?.textContent ?? '',
        dismissText: box.querySelector('.notice-dismiss')?.textContent ?? '',
      };
    })()`);
    assert.equal(savedNotice.tone, 'success');
    assert.equal(savedNotice.role, 'status');
    assert.equal(savedNotice.live, 'polite');
    assert.match(savedNotice.text, /Estado salvo/);
    assert.equal(savedNotice.dismissText, 'Fechar');

    await evalJson('document.querySelector("#notice .notice-dismiss").click()');
    await waitFor('document.getElementById("notice").childElementCount === 0');
    assert.equal(await evalJson('document.getElementById("notice").dataset.tone ?? null'), null);

    await evalJson(`(() => {
      const select = document.getElementById('channel');
      select.value = 'Operação';
      select.dispatchEvent(new Event('change'));
      document.getElementById('archive-channel').click();
    })()`);
    await waitFor('document.getElementById("notice").dataset.tone === "success"');
    await evalJson('document.querySelector(\'#workspace-nav [data-view="briefing"]\').click()');
    await waitFor('document.getElementById("notice").childElementCount === 0');

    await evalJson('document.querySelector(\'#workspace-nav [data-view="tasks"]\').click()');
    await evalJson(`(() => {
      localStorage.setItem('assistant-panel-pending:notice-tone-test', JSON.stringify({ requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', action: 'respond', taskId: 'task-1' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:notice-tone-test' }));
    })()`);
    await waitFor('document.getElementById("notice").dataset.tone === "warn"');
    assert.equal(await evalJson('Boolean(document.querySelector("#notice .notice-dismiss"))'), false);
    await evalJson('document.querySelector(\'#workspace-nav [data-view="artifacts"]\').click()');
    assert.equal(await evalJson('document.getElementById("notice").dataset.tone'), 'warn', 'active recovery banner must survive view switches');

    await evalJson(`(() => {
      localStorage.removeItem('assistant-panel-pending:notice-tone-test');
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:notice-tone-test' }));
    })()`);
    await evalJson('document.getElementById("logout").click()');
    await waitFor('document.getElementById("notice").dataset.tone === "info"');
    const logoutNotice = await evalJson(`({
      tone: document.getElementById('notice').dataset.tone,
      role: document.getElementById('notice').getAttribute('role'),
      dismissText: document.querySelector('#notice .notice-dismiss')?.textContent ?? '',
    })`);
    assert.equal(logoutNotice.tone, 'info');
    assert.equal(logoutNotice.role, 'status');
    assert.equal(logoutNotice.dismissText, 'Fechar');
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
