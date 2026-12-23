import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Event } from '../src/contracts/events.ts';
import { createAssistantServer } from '../src/http/server.ts';
import { TaskStore } from '../src/store/db.ts';

const token = 'disposable-reopen-e2e-token';
const chromeBinary = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .filter((candidate): candidate is string => Boolean(candidate)).find(candidate => existsSync(candidate));

function makeEvent(store: TaskStore, taskId: string, channelId = 'Pesquisa'): Event {
  return {
    version: 1,
    eventId: randomUUID(),
    correlationId: randomUUID(),
    profileId: 'reopen-e2e',
    taskId,
    sessionId: 'seed-session',
    channelId,
    runId: 'seed-run',
    source: { actorId: 'fixture-worker', sourceKind: 'worker', sourceEventId: randomUUID() },
    observedAt: new Date().toISOString(),
    sequence: store.nextSequence(),
    evidence: { kind: 'observed', reference: 'seed://reopen-e2e' },
  };
}

test('real browser against the real service: single/bulk undo notice, archive single/bulk reopen, and 409 conflict', { skip: chromeBinary ? false : 'No headless Chromium binary available' }, async () => {
  const store = new TaskStore(':memory:', 'reopen-e2e');
  const seed = (taskId: string, title: string, status: 'suggested' | 'queued', channelId = 'Pesquisa') => {
    const ev = makeEvent(store, taskId, channelId);
    store.create({
      version: 1,
      profileId: 'reopen-e2e',
      taskId,
      title,
      status,
      verification: 'not_verified',
      revision: 1,
      inputRevision: 1,
      sourceEventId: ev.source.sourceEventId,
    }, ev);
  };

  seed('task-sugg', 'Sugestão para recusar e desfazer', 'suggested', 'Pesquisa');
  seed('task-done-1', 'Revisar resumo da pesquisa local', 'queued', 'Pesquisa');
  store.transition('task-done-1', 1, 'working', makeEvent(store, 'task-done-1', 'Pesquisa'));
  store.transition('task-done-1', 2, 'succeeded', makeEvent(store, 'task-done-1', 'Pesquisa'));

  seed('task-done-2', 'Consolidar notas da reunião semanal', 'queued', 'Pessoal');
  store.transition('task-done-2', 1, 'working', makeEvent(store, 'task-done-2', 'Pessoal'));
  store.transition('task-done-2', 2, 'failed', makeEvent(store, 'task-done-2', 'Pessoal'));

  seed('task-arch-3', 'Verificar pendências do sprint', 'queued', 'Pesquisa');
  store.transition('task-arch-3', 1, 'working', makeEvent(store, 'task-arch-3', 'Pesquisa'));
  store.transition('task-arch-3', 2, 'succeeded', makeEvent(store, 'task-arch-3', 'Pesquisa'));
  store.transition('task-arch-3', 3, 'resolved', makeEvent(store, 'task-arch-3', 'Pesquisa'));

  const server = createAssistantServer({ store, token, profileId: 'reopen-e2e', web: true });
  let sessionProbed = false;
  server.on('request', (req, res) => { if (req.method === 'GET' && req.url === '/web/session') res.on('finish', () => { sessionProbed = true; }); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'web-reopen-e2e-'));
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
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: base });

    for (let attempt = 0; attempt < 600 && !sessionProbed; attempt += 1) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(sessionProbed, true);
    await waitFor('document.activeElement === document.querySelector("#login-heading")');
    await evaluate(`(() => { const input = document.querySelector('#token'); input.value = ${JSON.stringify(token)}; document.querySelector('#login-form button').click(); })()`);
    await waitFor('!document.querySelector("#workspace").hidden');
    await waitFor('Boolean(document.querySelector("[data-task-id=task-sugg]"))');

    await evaluate('document.querySelector("[data-task-id=task-sugg] [data-focus-key=\\"action:cancelled\\"]").click()');
    await waitFor('document.querySelector("#notice [data-undo-action=undo]")?.textContent === "Desfazer"');
    assert.equal(store.get('task-sugg')?.status, 'cancelled');
    assert.equal(store.get('task-sugg')?.revision, 2);

    await evaluate('document.querySelector("#notice [data-undo-action=undo]").click()');
    await waitFor('/desfeita/i.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.equal(store.get('task-sugg')?.status, 'suggested');
    assert.equal(store.get('task-sugg')?.revision, 3);

    await evaluate('document.querySelector("[data-filter=all]").click()');
    await waitFor('Boolean(document.querySelector("[data-task-id=task-done-1]")) && Boolean(document.querySelector("[data-task-id=task-done-2]"))');

    await evaluate(`(() => {
      document.querySelector('[data-task-id=task-done-1] input[type=checkbox]').click();
      document.querySelector('[data-task-id=task-done-2] input[type=checkbox]').click();
    })()`);
    await waitFor('!document.querySelector("#bulk-archive").hidden');
    await evaluate('document.querySelector("#bulk-archive").click()');
    await waitFor('document.querySelector("#notice [data-undo-action=undo]")?.textContent === "Desfazer"');
    assert.equal(store.get('task-done-1')?.status, 'resolved');
    assert.equal(store.get('task-done-2')?.status, 'resolved');

    await evaluate('document.querySelector("#notice [data-undo-action=undo]").click()');
    await waitFor('/restauradas/i.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.equal(store.get('task-done-1')?.status, 'succeeded');
    assert.equal(store.get('task-done-2')?.status, 'failed');

    await evaluate(`(() => {
      document.querySelector('[data-task-id=task-done-1] input[type=checkbox]').click();
      document.querySelector('[data-task-id=task-done-2] input[type=checkbox]').click();
    })()`);
    await waitFor('!document.querySelector("#bulk-archive").hidden');
    await evaluate('document.querySelector("#bulk-archive").click()');
    await waitFor('document.querySelector("#notice [data-undo-action=undo]")?.textContent === "Desfazer"');

    await evaluate('document.querySelector("[data-filter=archive]").click()');
    await waitFor('document.querySelectorAll("#task-list .task").length === 3');

    await evaluate('document.querySelector("[data-task-id=task-arch-3] [data-focus-key=\\"action:reopen\\"]").click()');
    await waitFor('/reaberta/i.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.equal(store.get('task-arch-3')?.status, 'succeeded');
    assert.equal(store.get('task-arch-3')?.revision, 5);

    await waitFor('document.querySelectorAll("#task-list .task").length === 2');
    await evaluate('document.querySelector("#bulk-select-all").click()');
    await waitFor('!document.querySelector("#bulk-reopen").hidden && /Reabrir \\(2\\)/.test(document.querySelector("#bulk-reopen").textContent)');
    await evaluate('document.querySelector("#bulk-reopen").click()');
    await waitFor('/2 tarefas reabertas/i.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.equal(store.get('task-done-1')?.status, 'succeeded');
    assert.equal(store.get('task-done-2')?.status, 'failed');

    await evaluate('document.querySelector("[data-filter=all]").click()');
    await waitFor('Boolean(document.querySelector("[data-task-id=task-done-1]"))');
    await evaluate('document.querySelector("[data-task-id=task-done-1] [data-focus-key=\\"action:resolved\\"]").click()');
    await waitFor('document.querySelector("#notice [data-undo-action=undo]")?.textContent === "Desfazer"');
    const revBeforeConflict = store.get('task-done-1')!.revision;
    store.transition('task-done-1', revBeforeConflict, 'suggested', makeEvent(store, 'task-done-1', 'Pesquisa'));
    await evaluate('document.querySelector("#notice [data-undo-action=undo]").click()');
    await waitFor('/já mudou/i.test(document.querySelector("#notice .notice-message")?.textContent ?? "")');
    assert.equal(store.get('task-done-1')?.status, 'suggested');
    assert.equal(store.get('task-done-1')?.revision, revBeforeConflict + 1);
  } finally {
    try { socket?.close(); } catch {}
    chrome.kill();
    await once(chrome, 'exit').catch(() => {});
    rmSync(userDataDir, { recursive: true, force: true });
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});
