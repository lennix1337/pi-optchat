import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { once } from 'node:events';
import { TaskStore } from '../src/store/db.ts';
import { queuedTask, storeEvent } from './task-fixtures.ts';

export type Task = { taskId: string; title: string; status: string; revision: number; inputRevision: number };
type Entry = { event: { taskId: string; channelId: string; source: { actorId: string }; evidence: { reference: string } } };

/**
 * A loopback OpenAI-compatible provider: records every request; never reached over the network.
 * A task without an answer gets a question, unless `draftsOnly`; a body containing "travar" hangs.
 */
export async function fakeProvider(options: { draftsOnly?: boolean; quickAnswers?: string[]; preview?: string } = {}) {
  const requests: string[] = [];
  const hanging: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push(body);
    if (body.includes('travar')) { hanging.push(res); return; }
    const answer = options.preview !== undefined ? { kind: 'browser_text', text: options.preview } : !options.draftsOnly && /\\"response\\":null/.test(body) ? { kind: 'input', text: 'Qual é o tom da mensagem?', ...(options.quickAnswers ? { options: options.quickAnswers } : {}) } : { kind: 'draft', text: 'Olá equipe, reunião amanhã às 10h.' };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'draft', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', content: JSON.stringify(answer) }, null) + chunk({}, 'stop') +
      `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'draft', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { requests, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    async close() { for (const res of hanging) res.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}

/** A Pi config root whose only model is the fake provider's `fixture/draft`. */
export function fixtureAgentDir(dir: string, providerUrl: string): string {
  const agentDir = join(dir, 'agent'); mkdirSync(agentDir);
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl: providerUrl, api: 'openai-completions', apiKey: 'synthetic', models: [{ id: 'draft' }] } } }));
  return agentDir;
}

/** The running service as its clients use it: the operator's tasks enter the store as `google.mjs start` writes them; everything else is `/v1`. */
export function serviceClient(config: { profileId: string; databasePath: string; endpoint: string; token: string }) {
  const { profileId, databasePath, endpoint, token } = config;
  const get = async (path: string) => {
    const res = await fetch(endpoint + path, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200, path);
    return res.json();
  };
  const create = (title: string): string => {
    const taskId = randomUUID(), store = new TaskStore(databasePath, profileId);
    try {
      store.create(queuedTask(profileId, taskId, title, `create-${taskId}`), { ...storeEvent(profileId, taskId, store.nextSequence(),
        { eventId: randomUUID(), sourceEventId: `create-${taskId}`, correlationId: randomUUID(), actorId: 'operator', sourceKind: 'trusted-local-human', reference: 'test' }), channelId: 'Rascunhos' });
    } finally { store.close(); }
    return taskId;
  };
  const respond = (task: Task, text: string) => fetch(`${endpoint}/v1/tasks/${task.taskId}/respond`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ response: { version: 1, profileId, taskId: task.taskId, revision: task.revision, inputRevision: task.inputRevision, text },
      context: { sessionId: 'session', channelId: 'Rascunhos', runId: 'run', sourceEventId: randomUUID(), evidenceReference: 'answer' } }) });
  const tasks = async () => (await get('/v1/tasks') as { tasks: Task[] }).tasks;
  const task = async (id: string) => await get(`/v1/tasks/${id}`) as Task;
  const events = async (id: string) => (await get('/v1/events?limit=100') as Entry[]).filter(e => e.event.taskId === id).map(e => e.event);
  const notes = async (id: string) => (await events(id)).filter(e => e.source.actorId === 'draft-executor').map(e => e.evidence.reference);
  const until = async (id: string, status: string, ms: number) => {
    const deadline = Date.now() + ms;
    for (;;) { const current = await task(id); if (current.status === status) return current; if (Date.now() > deadline) throw new Error(`${id} stayed ${current.status}`); await new Promise(r => setTimeout(r, 250)); }
  };
  return { create, respond, tasks, task, events, notes, until };
}
