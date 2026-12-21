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

function makeTask(id, title, { status = 'needs_input', revision = 1 } = {}) {
  return {
    version: 1,
    profileId: 'poll-test',
    taskId: id,
    title,
    status,
    verification: 'not_verified',
    revision,
    inputRevision: 1,
    sourceEventId: `evt-${id}-${revision}`,
  };
}

function makeEvent(sequence, task, channelId = 'Operação') {
  return {
    task,
    event: {
      sequence,
      profileId: 'poll-test',
      taskId: task.taskId,
      channelId,
      observedAt: '2026-12-21T12:00:00.000Z',
      source: { actorId: 'assistant-client', sourceKind: 'worker', sourceEventId: `src-${sequence}` },
      evidence: { kind: 'observed', reference: `ref-${sequence}` },
    },
  };
}

test('web inbox uses gated incremental event polling, pauses when hidden or on non-task views, reconciles on refresh/offline/lag, verifies uncertain markers, and logs out on 401', async t => {
  const chromeBinary = findChromeBinary();
  if (!chromeBinary) {
    t.skip('No headless Chromium binary available');
    return;
  }

  const tasks = new Map();
  const eventsLog = [];
  const initialTask = makeTask('task-1', 'Revisar contrato inicial', { status: 'needs_input', revision: 1 });
  tasks.set(initialTask.taskId, initialTask);
  eventsLog.push(makeEvent(1, initialTask));

  let failPolls = false;
  let expireBackground = false;
  const requests = [];
  const lookupIds = [];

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
    if (url.pathname === '/web/session') return json(200, { profileId: 'poll-test', csrf: 'csrf-token' });
    if (url.pathname === '/web/api/tasks') {
      requests.push(`${url.pathname}${url.search}`);
      if (expireBackground && url.searchParams.get('background') === '1') return json(401, { error: 'Unauthorized' });
      if (failPolls) return json(503, { error: 'offline' });
      const list = [...tasks.values()];
      const channels = Object.fromEntries(list.map(item => [item.taskId, 'Operação']));
      return json(200, { tasks: list, channels, nextCursor: null });
    }
    if (url.pathname === '/web/api/events') {
      requests.push(`${url.pathname}${url.search}`);
      if (expireBackground && url.searchParams.get('background') === '1') return json(401, { error: 'Unauthorized' });
      if (failPolls) return json(503, { error: 'offline' });
      const after = Number(url.searchParams.get('after') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '100');
      return json(200, eventsLog.filter(entry => entry.event.sequence > after).slice(0, limit));
    }
    if (url.pathname.startsWith('/web/api/requests/')) {
      const id = decodeURIComponent(url.pathname.slice('/web/api/requests/'.length));
      lookupIds.push(id);
      return json(200, { committed: false, entry: null });
    }
    if (url.pathname === '/web/api/tasks/task-1/prompt' || /^\/web\/api\/tasks\/[^/]+\/prompt$/.test(url.pathname)) {
      return json(200, { revision: 1, inputRevision: 1, prompt: null });
    }
    if (url.pathname === '/web/api/briefing') return json(200, { briefing: null });
    if (url.pathname === '/web/api/artifacts') return json(200, { artifacts: [], more: false });
    if (url.pathname === '/web/api/voice/status') return json(200, { state: 'unavailable', reason: 'disabled' });
    if (url.pathname === '/web/api/setup') return json(200, { items: [], capabilities: [] });
    if (url.pathname === '/web/api/fleet') return json(200, { coordinator: 'local', bots: [] });
    if (url.pathname === '/web/api/inspection') return json(200, { items: [] });
    return json(404, { error: 'not_found' });
  });

  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'web-polling-chrome-'));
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
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const realSetTimeout = window.setTimeout.bind(window);
        window.setTimeout = (fn, delay, ...args) => realSetTimeout(fn, delay === 5000 ? 120 : delay, ...args);
        let simulatedHidden = false;
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => simulatedHidden });
        window.__setHidden = value => {
          simulatedHidden = Boolean(value);
          document.dispatchEvent(new Event('visibilitychange'));
        };
      })();`,
    });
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
        await new Promise(r => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for: ${predicateExpr}`);
    };
    const waitForRequestCount = async (minCount, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (requests.length >= minCount) return;
        await new Promise(r => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for ${minCount} requests; saw ${requests.length}: ${JSON.stringify(requests)}`);
    };

    await waitFor('document.querySelectorAll("#task-list .task").length === 1');
    await waitForRequestCount(5);

    assert.equal(requests[0], '/web/api/tasks?limit=100');
    assert.equal(requests[1], '/web/api/events?after=0&limit=100');
    for (const entry of requests.slice(2)) {
      assert.equal(entry, '/web/api/events?after=1&limit=100&background=1', `steady-state tick must only poll incremental events, saw ${entry}`);
    }

    for (const view of ['briefing', 'artifacts', 'voice', 'setup']) {
      await evalJson(`document.querySelector('#workspace-nav [data-view="${view}"]').click()`);
      await new Promise(r => setTimeout(r, 60));
      const before = requests.length;
      await new Promise(r => setTimeout(r, 350));
      assert.equal(requests.length, before, `view "${view}" must send 0 background task/event requests`);
    }

    const task2 = makeTask('task-2', 'Nova tarefa recebida fora da aba', { status: 'needs_input', revision: 1 });
    tasks.set(task2.taskId, task2);
    eventsLog.push(makeEvent(2, task2));

    const beforeReturn = requests.length;
    await evalJson('document.querySelector(\'#workspace-nav [data-view="tasks"]\').click()');
    await waitFor('document.querySelectorAll("#task-list .task").length === 2');
    assert.equal(await evalJson('document.getElementById("attention-count").textContent'), '2');
    assert.equal(requests[beforeReturn], '/web/api/events?after=1&limit=100', 'returning to tasks triggers immediate incremental catch-up');

    await evalJson('window.__setHidden(true)');
    await new Promise(r => setTimeout(r, 60));
    const beforeHidden = requests.length;
    await new Promise(r => setTimeout(r, 350));
    assert.equal(requests.length, beforeHidden, 'hidden tab must send 0 background requests');

    const task3 = makeTask('task-3', 'Tarefa chegada com aba oculta', { status: 'needs_input', revision: 1 });
    tasks.set(task3.taskId, task3);
    eventsLog.push(makeEvent(3, task3));

    const beforeVisible = requests.length;
    await evalJson('window.__setHidden(false)');
    await waitFor('document.querySelectorAll("#task-list .task").length === 3');
    assert.equal(await evalJson('document.getElementById("attention-count").textContent'), '3');
    assert.equal(requests[beforeVisible], '/web/api/events?after=2&limit=100&background=1');

    const beforeRefresh = requests.length;
    await evalJson('document.getElementById("refresh").click()');
    await waitForRequestCount(beforeRefresh + 2);
    assert.equal(requests[beforeRefresh], '/web/api/tasks?limit=100');
    assert.equal(requests[beforeRefresh + 1], '/web/api/events?after=3&limit=100');

    failPolls = true;
    await waitFor('/Sem conexão/.test(document.getElementById("connection").textContent)');
    failPolls = false;
    const beforeRecovery = requests.length;
    await waitFor('/Atualizado/.test(document.getElementById("connection").textContent)');
    const recoverySlice = requests.slice(beforeRecovery);
    assert.ok(recoverySlice.some(path => path.startsWith('/web/api/tasks?limit=100')), `offline recovery must run full tasks sync: ${JSON.stringify(recoverySlice)}`);
    assert.ok(recoverySlice.some(path => path.startsWith('/web/api/events?after=3&limit=100')), `offline recovery must run events sync: ${JSON.stringify(recoverySlice)}`);

    for (let seq = 4; seq <= 104; seq++) {
      const tEntry = makeTask(`lag-${seq}`, `Evento histórico ${seq}`, { status: 'queued', revision: 1 });
      tasks.set(tEntry.taskId, tEntry);
      eventsLog.push(makeEvent(seq, tEntry));
    }
    const beforeLag = requests.length;
    await waitFor('/evento 104/.test(document.getElementById("connection").textContent)');
    const lagSlice = requests.slice(beforeLag);
    assert.ok(lagSlice.includes('/web/api/events?after=3&limit=100&background=1'));
    assert.ok(lagSlice.includes('/web/api/events?after=103&limit=100&background=1'));
    assert.ok(lagSlice.includes('/web/api/tasks?limit=100&background=1'), 'lagging cursor keeps full reconciliation until caught up');
    assert.equal(await evalJson('document.getElementById("more-events").hidden'), true);

    const pendingId = '11111111-1111-4111-8111-111111111111';
    await evalJson(`(() => {
      localStorage.setItem('assistant-panel-pending:poll-test', JSON.stringify({ requestId: '${pendingId}', action: 'create', path: '/web/api/tasks', payload: { title: 'Pendente', channelId: 'Operação' } }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'assistant-panel-pending:poll-test' }));
    })()`);
    const deadlineLookup = Date.now() + 3000;
    while (Date.now() < deadlineLookup && !lookupIds.includes(pendingId)) {
      await new Promise(r => setTimeout(r, 30));
    }
    assert.ok(lookupIds.includes(pendingId), 'steady-state incremental sync must still verify uncertain pending mutations');

    expireBackground = true;
    await waitFor('document.getElementById("workspace").hidden === true && document.getElementById("login").hidden === false');
    const afterLogoutCount = requests.length;
    await new Promise(r => setTimeout(r, 300));
    assert.equal(requests.length, afterLogoutCount, 'signedOut must stop all background polling');
  } finally {
    cdp?.close();
    const exited = new Promise(resolvePromise => chrome.once('exit', resolvePromise));
    chrome.kill('SIGKILL');
    await Promise.race([exited, new Promise(resolvePromise => setTimeout(resolvePromise, 2000))]);
    await new Promise(resolvePromise => server.close(resolvePromise));
    try { rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});
