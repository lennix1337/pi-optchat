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

test('web inbox search composes active filters, syncs visible counts, and recovers from search failures with inline retry', async t => {
  const chromeBinary = findChromeBinary();
  if (!chromeBinary) {
    t.skip('No headless Chromium binary available');
    return;
  }

  let failSearch = false;
  const searchRequests = [];

  const allTasks = [
    { version: 1, profileId: 'search-test', taskId: 't-attn-fin', title: 'Revisar fatura mensal', status: 'needs_input', verification: 'not_verified', revision: 1, inputRevision: 1, sourceEventId: 'e1' },
    { version: 1, profileId: 'search-test', taskId: 't-attn-ops', title: 'Revisar fatura fornecedor', status: 'ready_for_review', verification: 'not_verified', revision: 1, inputRevision: 1, sourceEventId: 'e2' },
    { version: 1, profileId: 'search-test', taskId: 't-active-fin', title: 'Processar fatura automática', status: 'working', verification: 'not_verified', revision: 1, inputRevision: 1, sourceEventId: 'e3' },
    { version: 1, profileId: 'search-test', taskId: 't-archive-fin', title: 'Fatura antiga arquivada', status: 'resolved', verification: 'verified', revision: 1, inputRevision: 1, sourceEventId: 'e4' },
  ];
  const channelsByTask = {
    't-attn-fin': 'Cobrança · Financeiro',
    't-attn-ops': 'Contratos · Jurídico',
    't-active-fin': 'Cobrança · Financeiro',
    't-archive-fin': 'Cobrança · Financeiro',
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
    if (url.pathname === '/web/session') return json(200, { profileId: 'search-test', csrf: 'csrf-token' });
    if (url.pathname === '/web/api/events') return json(200, []);
    if (url.pathname.endsWith('/prompt')) return json(200, { revision: 1, inputRevision: 1, prompt: null });
    if (url.pathname === '/web/api/tasks') {
      const q = url.searchParams.get('q');
      const statusParam = url.searchParams.get('status');
      if (q !== null) {
        searchRequests.push({ q, status: statusParam });
        if (failSearch) return json(503, { error: 'search_unavailable' });
      }
      const allowed = statusParam ? new Set(statusParam.split(',')) : null;
      const matched = allTasks.filter(task => {
        if (allowed && !allowed.has(task.status)) return false;
        if (q && !task.title.toLowerCase().includes(q.toLowerCase())) return false;
        return true;
      });
      const channels = Object.fromEntries(matched.map(task => [task.taskId, channelsByTask[task.taskId]]));
      return json(200, { tasks: matched, channels, nextCursor: null });
    }
    return json(404, { error: 'not_found' });
  });

  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'web-search-chrome-'));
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

    // Wait for initial render with attention tasks
    await waitFor('document.querySelectorAll("#task-list .task").length === 2');

    // 1. Search under "Precisa de você" (attention)
    await evalJson(`(() => {
      const input = document.getElementById('search');
      input.value = 'fatura';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    await waitFor('document.getElementById("search-status").textContent === "2 tarefas encontradas."');
    assert.equal(searchRequests.at(-1)?.status, 'needs_input,ready_for_review,suggested');
    assert.deepEqual(
      await evalJson('Array.from(document.querySelectorAll("#task-list .task")).map(el => el.dataset.taskId)'),
      ['t-attn-ops', 't-attn-fin'],
    );

    // 2. Narrow with #project while search is active -> visible count & #search-status stay synced
    await evalJson(`(() => {
      const project = document.getElementById('project');
      project.value = 'Financeiro';
      project.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('document.querySelectorAll("#task-list .task").length === 1');
    assert.equal(
      await evalJson('document.getElementById("search-status").textContent'),
      '1 tarefa visível (2 no servidor; filtros ativos ocultam 1).',
    );

    // 3. Narrow further with non-matching #channel -> 0 visible tasks reported instead of raw server count
    await evalJson(`(() => {
      const channel = document.getElementById('channel');
      channel.value = 'Contratos';
      channel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('document.querySelectorAll("#task-list .task").length === 0');
    assert.equal(
      await evalJson('document.getElementById("search-status").textContent'),
      '0 tarefas visíveis (2 correspondências no servidor ocultas pelos filtros ativos).',
    );

    // Reset client dropdowns before testing status tab switches
    await evalJson(`(() => {
      const project = document.getElementById('project');
      const channel = document.getElementById('channel');
      project.value = '';
      channel.value = '';
      project.dispatchEvent(new Event('change', { bubbles: true }));
      channel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('document.querySelectorAll("#task-list .task").length === 2');

    // 4. Switch to "Em andamento" (active) while keeping search query
    await evalJson('document.querySelector(\'#filters [data-filter="active"]\').click()');
    await waitFor('document.querySelectorAll("#task-list .task").length === 1 && document.querySelector("#task-list .task").dataset.taskId === "t-active-fin"');
    assert.equal(await evalJson('document.getElementById("search").value'), 'fatura');
    assert.equal(searchRequests.at(-1)?.status, 'queued,working');
    assert.equal(await evalJson('document.getElementById("search-status").textContent'), '1 tarefa encontrada.');

    // 5. Switch to "Arquivo" (archive) while keeping search query
    await evalJson('document.querySelector(\'#filters [data-filter="archive"]\').click()');
    await waitFor('document.querySelectorAll("#task-list .task").length === 1 && document.querySelector("#task-list .task").dataset.taskId === "t-archive-fin"');
    assert.equal(searchRequests.at(-1)?.status, 'resolved');

    // 6. Trigger search failure under "Precisa de você" + Financeiro + Cobrança -> inline error recovery card
    failSearch = true;
    await evalJson(`(() => {
      const project = document.getElementById('project');
      const channel = document.getElementById('channel');
      project.value = 'Financeiro';
      channel.value = 'Cobrança';
      project.dispatchEvent(new Event('change', { bubbles: true }));
      channel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await evalJson('document.querySelector(\'#filters [data-filter="attention"]\').click()');
    await waitFor('Boolean(document.querySelector("#task-list .search-error button[data-focus-key=search-retry]"))');

    const errorUi = await evalJson(`(() => {
      const card = document.querySelector('#task-list .search-error');
      const status = document.getElementById('search-status');
      return {
        hasEmptyZeroMatches: Boolean(document.querySelector('#task-list .empty')),
        heading: card.querySelector('h2')?.textContent ?? '',
        description: card.querySelector('p')?.textContent ?? '',
        buttons: Array.from(card.querySelectorAll('button')).map(b => b.textContent),
        statusText: status.textContent,
        statusHasErrorClass: status.classList.contains('search-status-error'),
      };
    })()`);
    assert.equal(errorUi.hasEmptyZeroMatches, false);
    assert.equal(errorUi.heading, 'Não foi possível buscar tarefas agora.');
    assert.equal(
      errorUi.description,
      'A consulta por “fatura” em Precisa de você · Financeiro · Cobrança falhou. Seus filtros continuam ativos.',
    );
    assert.deepEqual(errorUi.buttons, ['Tentar novamente', 'Limpar busca']);
    assert.equal(errorUi.statusText, 'Não foi possível buscar em Precisa de você.');
    assert.equal(errorUi.statusHasErrorClass, true);

    // 7. Click "Tentar novamente" -> retries the exact query & restores filtered results
    failSearch = false;
    const requestsBeforeRetry = searchRequests.length;
    await evalJson('document.querySelector("#task-list .search-error button[data-focus-key=search-retry]").click()');
    await waitFor('document.querySelectorAll("#task-list .task").length === 1 && !document.querySelector("#task-list .search-error")');
    assert.equal(searchRequests.length, requestsBeforeRetry + 1);
    assert.deepEqual(searchRequests.at(-1), { q: 'fatura', status: 'needs_input,ready_for_review,suggested' });
    assert.deepEqual(
      await evalJson('Array.from(document.querySelectorAll("#task-list .task")).map(el => el.dataset.taskId)'),
      ['t-attn-fin'],
    );
    assert.equal(
      await evalJson('document.getElementById("search-status").textContent'),
      '1 tarefa visível (2 no servidor; filtros ativos ocultam 1).',
    );
    assert.equal(await evalJson('document.getElementById("search-status").classList.contains("search-status-error")'), false);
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
