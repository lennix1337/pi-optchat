import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connect, type AddressInfo } from 'node:net';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';
import type { ViewEntriesState } from '../src/cache.ts';

// external: Anthropic prompt caching uses a 20-block lookback, at most four marks, and longer-lived marks first.

const root = mkdtempSync(join(tmpdir(), 'oc-cache-'));
const oldHome = process.env.OPTCHAT_HOME;
process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
process.env.OPTCHAT_HOME = join(root, 'home');
after(() => {
  if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
  removeDir(root);
});

type Block = Record<string, unknown>;
interface Usage { read: number; write: number; input: number; prefix: number; marks: number; tools: string; status: number; error?: string; body?: string }
const tokens = (block: Block) => Math.ceil(JSON.stringify(block).length / 4);
// external: Anthropic prompt cache order is tools, system, then messages.
class SimulatedCache {
  private readonly entries = new Set<string>();
  readonly requests: Usage[] = [];
  answer(body: Record<string, unknown>): Usage {
    const blocks: { block: Block; mark?: { ttl?: string } }[] = [];
    const add = (block: Block) => {
      const { cache_control, ...rest } = block as Block & { cache_control?: { ttl?: string } };
      blocks.push({ block: rest, ...(cache_control ? { mark: cache_control } : {}) });
    };
    for (const tool of (body.tools ?? []) as Block[]) add(tool);
    for (const block of (body.system ?? []) as Block[]) add(block);
    const prefix = blocks.reduce((sum, b) => sum + tokens(b.block), 0);
    for (const message of body.messages as { role: string; content: string | Block[] }[])
      for (const block of typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content) add({ role: message.role, ...block });
    if (body.cache_control) blocks.at(-1)!.mark = body.cache_control as { ttl?: string };
    const marks = blocks.flatMap((b, j) => b.mark ? [j] : []);
    const tools = createHash('sha256').update(JSON.stringify(body.tools ?? [])).digest('hex').slice(0, 8);
    const ttls = marks.map(j => blocks[j].mark!.ttl ?? '5m');

    const fail = (error: string) => {
      const usage = { read: 0, write: 0, input: 0, prefix, marks: marks.length, tools, status: 400, error };
      this.requests.push(usage);
      console.error(`simulated Anthropic rejected request ${this.requests.length}: ${error} (marks ${marks.join(',')}, ttls ${ttls.join(',')})`);
      return usage;
    };
    if (marks.length > 4) return fail(`${marks.length} cache_control blocks, limit 4`);
    if (ttls.some((ttl, j) => ttl === '1h' && ttls.slice(0, j).includes('5m'))) return fail('a 1h mark after a 5m mark');
    const chain: string[] = [];
    let digest = String(body.model);
    for (const { block } of blocks) chain.push(digest = createHash('sha256').update(digest).update(JSON.stringify(block)).digest('hex'));
    let found = -1;
    for (const mark of marks) for (let j = mark; j >= Math.max(0, mark - 20); j--) if (this.entries.has(chain[j])) { found = Math.max(found, j); break; }
    for (const mark of marks) this.entries.add(chain[mark]);
    const size = (from: number, to: number) => { let sum = 0; for (const b of blocks.slice(from, to)) sum += tokens(b.block); return sum; };
    const end = marks.length ? marks.at(-1)! + 1 : 0;
    const usage = { read: size(0, found + 1), write: size(found + 1, end), input: size(Math.max(end, found + 1), blocks.length), prefix, marks: marks.length, tools, status: 200,
      body: JSON.stringify(body.messages) };
    this.requests.push(usage);
    return usage;
  }
}



function reply(body: { messages: { role: string; content: string | Block[] }[] }): { tool?: string; input?: Record<string, unknown>; text?: string } {
  const blocks = (m: { content: string | Block[] }) => typeof m.content === 'string' ? [{ type: 'text', text: m.content }] as Block[] : m.content;
  const asked = body.messages.findLastIndex(m => m.role === 'user' && blocks(m).some(b => b.type === 'text' && /(enable web|busy \d+|wait \d+|long \d+|record state|question)\s*$/.test(String(b.text))));
  const prompt = asked < 0 ? '' : blocks(body.messages[asked]).map(b => String(b.text ?? '')).join('');
  const results = body.messages.slice(asked + 1).flatMap(m => blocks(m).filter(b => b.type === 'tool_result')).length;
  if (/enable web\s*$/.test(prompt) && !results) return { tool: 'enable_web' };
  const busy = /busy (\d+)\s*$/.exec(prompt);
  if (busy && results < Number(busy[1])) return { tool: 'noop' };
  const wait = /wait (\d+)\s*$/.exec(prompt);
  if (wait && !results) return { tool: 'bash', input: { command: `sleep ${wait[1]}; echo waited` } };
  const long = /long (\d+)\s*$/.exec(prompt);
  if (long && !results) return { tool: 'bash', input: { command: `node -e "setTimeout(() => console.log('late-ok'), ${Number(long[1]) * 1000})"`, timeout: 121 } };
  if (/record state\s*$/.test(prompt) && !results)
    return { tool: 'operational_state', input: { update: { kind: 'authorization', text: 'first question', sourceMessageId: '0' } } };
  return { text: 'OK' };
}

function sse(response: ServerResponse, usage: Usage, answer: ReturnType<typeof reply>, id: number) {
  const send = (event: Record<string, unknown>) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  send({ type: 'message_start', message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: 'claude-sim', content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: usage.input, cache_read_input_tokens: usage.read, cache_creation_input_tokens: usage.write, output_tokens: 1 } } });
  if (answer.tool) {
    send({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${id}`, name: answer.tool, input: {} } });
    send({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(answer.input ?? {}) } });
  } else {
    send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer.text } });
  }
  send({ type: 'content_block_stop', index: 0 });
  send({ type: 'message_delta', delta: { stop_reason: answer.tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
  send({ type: 'message_stop' });
  response.end();
}

async function simulatedAnthropic() {
  const cache = new SimulatedCache();
  let id = 0;
  // external: Pi can report a provider failure only as Connection error.

  const transport = { connections: 0, events: [] as string[] };
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const n = id + 1;
    response.on('close', () => { if (!response.writableFinished) transport.events.push(`response ${n} closed before it finished`); });
    const chunks: Buffer[] = [];
    let body;
    try {
      for await (const chunk of request) chunks.push(chunk as Buffer);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      transport.events.push(`request ${n} body failed after ${chunks.reduce((sum, c) => sum + c.length, 0)} bytes: ${String(error).slice(0, 120)}`);
      response.destroy();
      return;
    }
    const usage = cache.answer(body);
    if (usage.status !== 200) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: usage.error } }));
      return;
    }
    sse(response, usage, reply(body), ++id);
  });
  server.on('connection', socket => {
    const n = ++transport.connections, opened = Date.now();
    socket.on('error', error => transport.events.push(`socket ${n} error ${(error as NodeJS.ErrnoException).code ?? error.message}`));
    socket.on('close', hadError => { if (hadError) transport.events.push(`socket ${n} closed with an error after ${Date.now() - opened} ms`); });
  });
  server.on('clientError', (error: NodeJS.ErrnoException) => transport.events.push(`clientError ${error.code ?? error.message}`));

  server.keepAliveTimeout = 0;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // external: The SDK wraps a rejected fetch as Connection error and can discard its cause.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const started = Date.now();
    try {
      return await realFetch(input, init);
    } catch (error) {


      const target = String(input instanceof Request ? input.url : input);
      const causes: string[] = [];
      for (let e: any = error; e && causes.length < 4; e = e.cause) causes.push(`${e.name ?? ''} ${e.code ?? ''} ${String(e.message ?? '').slice(0, 100)}`.trim());
      transport.events.push(`fetch to ${target.startsWith(url) ? 'the simulated server' : target.slice(0, 80)} rejected after ${Date.now() - started} ms: ${causes.join(' <- ')}`);
      throw error;
    }
  };
  return { cache, transport, url,
    close: () => new Promise(resolve => { globalThis.fetch = realFetch; server.close(resolve); server.closeAllConnections(); }) };
}


const webTools = (pi: ExtensionAPI) => {
  pi.registerTool({ name: 'web_x', label: 'web', description: 'Search the web. '.repeat(20), parameters: Type.Object({}), defaultActive: false,
    async execute() { return { content: [{ type: 'text', text: 'results' }], details: {} }; } });
  pi.registerTool({ name: 'enable_web', label: 'enable', description: 'Enable web tools.', parameters: Type.Object({}),
    async execute() { pi.setActiveTools([...pi.getActiveTools(), 'web_x']); return { content: [{ type: 'text', text: 'Enabled: web_x' }], details: {} }; } });
  pi.registerTool({ name: 'noop', label: 'noop', description: 'Does nothing.', parameters: Type.Object({}),
    async execute() { return { content: [{ type: 'text', text: 'done' }], details: {} }; } });
};


async function piSession(anthropic: { url: string }, name: string, extra: (pi: ExtensionAPI) => void, carryTurnsK = 64) {
  createProfile(name);
  const choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
  saveConfig(profilePath(name), { ...loadConfig(profilePath(name)), compactor: choice, subagent: choice, carryTurnsK });
  const dir = mkdtempSync(join(root, 's-'));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model) {
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'talk: OK' }], api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  runtime.registerProvider('anthropic', {
    baseUrl: anthropic.url, apiKey: 'sk-ant-simulated', api: 'anthropic-messages',
    models: [{ id: 'claude-sim', name: 'Claude (simulated)', reasoning: false, input: ['text'], cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      contextWindow: 1_000_000, maxTokens: 1000, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } }],
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat, extra] });
  await loader.reload();
  const manager = SessionManager.create(dir, join(dir, 'sessions'));
  const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('anthropic', 'claude-sim'), resourceLoader: loader, settingsManager, sessionManager: manager });
  session.extensionRunner.setFlagValue('optchat-profile', name);
  const errors: string[] = [];
  await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify: (message: string, type?: string) => { if (type === 'error') errors.push(`notify: ${message}`); } }, mode: 'print', onError: error => { errors.push(error.error); } });
  return { session, errors };
}

// external: Node keep-alive timeouts can race a stalled client and lead to ECONNRESET.

test('the simulated server never closes an idle keep-alive connection itself, so a busy turn cannot reuse a socket it is closing', { timeout: 30_000 }, async () => {
  const anthropic = await simulatedAnthropic();
  const socket = connect(Number(new URL(anthropic.url).port), '127.0.0.1');
  try {
    let closedByServer = false;
    socket.on('end', () => { closedByServer = true; });
    let received = '';
    const answered = new Promise<void>(resolve => socket.on('data', chunk => { received += chunk; if (received.includes('message_stop')) resolve(); }));
    const body = JSON.stringify({ model: 'claude-sim', messages: [{ role: 'user', content: 'hi' }] });
    socket.write(`POST /v1/messages HTTP/1.1\r\nHost: sim\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    await answered;
    await new Promise(resolve => setTimeout(resolve, 7_000)); // external: Node 24 defaults to a 5-second keepAliveTimeout.
    assert.equal(closedByServer, false, 'the server closed an idle keep-alive connection');
  } finally {
    socket.destroy();
    await anthropic.close();
  }
});

test('real Pi + OptChat: /reload with a tool redefined reads the cached head and sends the change after the view', { timeout: 120_000 }, async () => {
  const anthropic = await simulatedAnthropic();
  let version = 'v1';

  const docs = (pi: ExtensionAPI) => pi.registerTool({ name: 'docs', label: 'docs', description: `Project docs ${version}. `.repeat(40), parameters: Type.Object({}),
    async execute() { return { content: [{ type: 'text', text: 'docs' }], details: {} }; } });
  const { session, errors } = await piSession(anthropic, 'cache-reload', docs);
  const requests = anthropic.cache.requests;
  try {
    await session.prompt('first question');
    await session.prompt('second question');
    const last = requests.at(-1)!;
    version = 'v2';
    await session.reload();
    assert.ok(session.getActiveToolNames().includes('docs'));
    const from = requests.length;
    await session.prompt('third question');
    const first = requests[from];
    assert.equal(first.tools, last.tools, 'the request keeps the tool list its cache entry was written with');
    assert.ok(first.read > 0, `the first request after /reload read ${first.read} and wrote ${first.write}; the one before it read ${last.read} and wrote ${last.write}`);
    assert.deepEqual(requests.filter(r => r.status !== 200), []);
    assert.deepEqual(errors, [], `extension notices; the transport saw ${JSON.stringify(anthropic.transport)}`);

    const diagnostics = readFileSync(join(profilePath('cache-reload'), 'cache-diagnostics.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(diagnostics.length, requests.length);
    assert.ok(diagnostics.every(d => d.blocks > 0 && Array.isArray(d.marks) && d.model === 'claude-sim' && Number.isFinite(Date.parse(d.date))),
      JSON.stringify(diagnostics));
    assert.ok(diagnostics.some(d => d.changedAt === null), `a later request whose view only grew says so: ${JSON.stringify(diagnostics)}`);
    console.log(JSON.stringify({ e2e: 'reload', before: [last.read, last.write], after: [first.read, first.write] }));
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    await anthropic.close();
  }
});


async function headAcrossReload(name: string, change: (session: Awaited<ReturnType<typeof piSession>>['session'], headFile: string) => void) {
  const anthropic = await simulatedAnthropic();
  let version = 'v1';
  const docs = (pi: ExtensionAPI) => pi.registerTool({ name: 'docs', label: 'docs', description: `Project docs ${version}. `.repeat(40), parameters: Type.Object({}),
    async execute() { return { content: [{ type: 'text', text: 'docs' }], details: {} }; } });
  const { session, errors } = await piSession(anthropic, name, docs);
  const requests = anthropic.cache.requests;
  try {
    await session.prompt('first question');
    await session.prompt('second question');
    const last = requests.at(-1)!;
    change(session, join(profilePath(name), 'head.json'));
    version = 'v2';
    await session.reload();
    const from = requests.length;
    await session.prompt('third question');
    return { first: requests[from], last, errors, session, requests };
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    await anthropic.close();
  }
}

const headEntries = (session: { sessionManager: { getEntries(): { type: string; customType?: string }[] } }) =>
  session.sessionManager.getEntries().filter(e => e.type === 'custom' && e.customType === 'optchat.head');

test('real Pi + OptChat: the stable head is kept in head.json, not appended to the session on each change, and /reload restores it from there', { timeout: 120_000 }, async () => {
  const name = 'head-file';
  let bytesBefore = 0;
  const { first, last, errors, session } = await headAcrossReload(name, (s, headFile) => {
    assert.deepEqual(headEntries(s), [], 'a head change was appended to the session');
    const saved = JSON.parse(readFileSync(headFile, 'utf8'));
    assert.equal(saved.sessionId, s.sessionManager.getSessionId());
    assert.ok(saved.head && typeof saved.head.model === 'string', JSON.stringify(saved));

    bytesBefore = JSON.stringify({ type: 'custom', customType: 'optchat.head', data: saved.head, id: 'xxxxxxxx', parentId: 'xxxxxxxx', timestamp: new Date().toISOString() }).length + 1;
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(headEntries(session), [], 'a head change after /reload was appended to the session');
  assert.equal(first.tools, last.tools, 'the request keeps the tool list its cache entry was written with');
  assert.ok(first.read > 0, `the first request after /reload read ${first.read} and wrote ${first.write}`);
  console.log(JSON.stringify({ e2e: 'head-file', sessionBytesPerHeadChange: { before: bytesBefore, after: 0 } }));
});

test('real Pi + OptChat: a session with only an old optchat.head entry and no head.json still restores its head', { timeout: 120_000 }, async () => {
  const name = 'head-legacy';
  const { first, last, errors } = await headAcrossReload(name, (s, headFile) => {

    const head = existsSync(headFile) ? JSON.parse(readFileSync(headFile, 'utf8')).head : (headEntries(s).at(-1) as unknown as { data: unknown }).data;
    s.sessionManager.appendCustomEntry('optchat.head', head);
    if (existsSync(headFile)) unlinkSync(headFile);
  });
  assert.deepEqual(errors, []);
  assert.equal(first.tools, last.tools, 'the request keeps the tool list its cache entry was written with');
  assert.ok(first.read > 0, `the first request after /reload read ${first.read} and wrote ${first.write}`);
});

test('real Pi + OptChat: a head.json written for another session is not restored', { timeout: 120_000 }, async () => {
  const name = 'head-other-session';
  const { first, last, errors } = await headAcrossReload(name, (_s, headFile) => {
    const saved = JSON.parse(readFileSync(headFile, 'utf8'));
    writeFileSync(headFile, JSON.stringify({ ...saved, sessionId: 'another-session' }));
  });
  assert.deepEqual(errors, []);
  assert.notEqual(first.tools, last.tools, 'the head of another session was restored');
});


function memoryCounts(name: string) {
  const count = (sub: string) => { const dir = join(profilePath(name), sub); return existsSync(dir) ? readdirSync(dir).reduce((n, f) => n + readFileSync(join(dir, f), 'utf8').split(/\r?\n/).filter(Boolean).length, 0) : -1; };
  return { entries: count('main'), nodes: count('tree') };
}

test('real Pi + OptChat: /reload keeps the view entries, so a turn that grew the view past the marks\' lookback still reads the view cached before it', { timeout: 300_000 }, async () => {
  const anthropic = await simulatedAnthropic();
  const { session, errors } = await piSession(anthropic, 'cache-reload-view', webTools, 0);
  const requests = anthropic.cache.requests;
  try {
    await session.prompt('first question');


    const firstFrom = requests.length;
    await session.prompt('now get busy 160');
    const from = requests.length;
    await session.prompt('again get busy 160');
    const start = requests[from];
    const busyRequests = [from - firstFrom, requests.length - from];

    const turnErrors = session.messages.flatMap(m => m.role === 'assistant' && m.stopReason !== 'toolUse' && m.stopReason !== 'stop'
      ? [`${m.stopReason}: ${String(m.errorMessage ?? '').slice(0, 200)}`] : []);
    const entriesFile = join(profilePath('cache-reload-view'), 'cache-entries.json');
    const beforeReload = JSON.parse(readFileSync(entriesFile, 'utf8')) as ViewEntriesState;
    const capturedAt = Date.now(), memoryBefore = memoryCounts('cache-reload-view');
    await session.reload();
    const after = requests.length;
    await session.prompt('next question');
    const afterReload = JSON.parse(readFileSync(entriesFile, 'utf8')) as ViewEntriesState;
    const next = requests[after];
    const diagnostics = readFileSync(join(profilePath('cache-reload-view'), 'cache-diagnostics.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

    assert.equal(requests.length, after + 1);
    const [busyView, reloaded] = diagnostics.slice(-2);





    const liveBefore = beforeReload.entries.filter(([, entry]) => entry.until > Date.parse(reloaded.date));
    const matchingAfter = liveBefore.filter(([digest, entry]) => afterReload.previous?.chain[entry.at] === digest);


    const at = (state: ViewEntriesState, entries: ViewEntriesState['entries']) => entries.map(([digest, entry]) =>
      ({ at: entry.at, digest: digest.slice(0, 8), chainHere: state.previous?.chain[entry.at]?.slice(0, 8), until: entry.until, ttl: entry.ttl }));
    const before = beforeReload.previous?.chain ?? [], afterChain = afterReload.previous?.chain ?? [];
    let commonPrefix = 0;
    while (commonPrefix < Math.min(before.length, afterChain.length) && before[commonPrefix] === afterChain[commonPrefix]) commonPrefix++;
    const evidence = JSON.stringify({ busyRequests, turnErrors, errors, transport: { connections: anthropic.transport.connections, events: anthropic.transport.events.slice(-12) }, memory: { before: memoryBefore, after: memoryCounts('cache-reload-view') }, start: { read: start.read, write: start.write }, next: { read: next.read, write: next.write }, busyView, reloaded, capturedAt,
      liveBefore: at(afterReload, liveBefore), matchingAfter: at(afterReload, matchingAfter), beforeEntries: at(beforeReload, beforeReload.entries),
      afterEntries: at(afterReload, afterReload.entries), chainLengths: [before.length, afterChain.length], commonPrefix });



    assert.ok(reloaded.blocks >= busyView.blocks + 40, `the busy turn did not grow the view past the marks' lookback, so this run cannot test /reload: ${evidence}`);
    assert.ok(matchingAfter.length > 0, `a live persisted digest must match the post-reload view: ${evidence}`);
    assert.ok(reloaded.gapMs !== undefined, `the first call after /reload compares its view with the last one: ${evidence}`);
    assert.ok(reloaded.marks.some((block: number) => matchingAfter.some(([, entry]) => block >= entry.at && block - entry.at <= 20)),
      `the first call after /reload reaches a live matching persisted entry: ${evidence}`);
    assert.ok(next.read > start.read + start.write / 2, `after /reload the next turn read ${next.read} and wrote ${next.write}; the busy turn had cached ${start.read} + ${start.write} at its start ` +
      `(evidence ${evidence})`);
    assert.deepEqual(requests.filter(r => r.status !== 200), []);
    assert.deepEqual(errors, [], `extension notices; the transport saw ${JSON.stringify(anthropic.transport)}`);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    await anthropic.close();
  }
});

for (const restore of [true, false]) test(`real Pi + OptChat: controlled view growth after reload ${restore ? 'requires the restored entries' : 'misses without the saved entries'}`, { timeout: 120_000 }, async () => {
  const anthropic = await simulatedAnthropic();
  let lines = 400;

  const fixedView = (pi: ExtensionAPI) => pi.on('context_with_system', event => {
    let replaced = 0;
    for (const message of event.messages) if (message.role === 'user' && Array.isArray(message.content))
      for (const block of message.content) if (block.type === 'text' && block.text.startsWith('<chat>\n')) {
        block.text = '<chat>\n' + Array.from({ length: lines }, (_, i) => `${i}+1|note: fixed history line ${i}\n`).join('') + '</chat>';
        replaced++;
      }
    assert.equal(replaced, 1, 'the fixture replaces exactly one history view');
    return { messages: event.messages };
  });
  const name = `cache-controlled-reload-${restore}`;
  const { session, errors } = await piSession(anthropic, name, fixedView);
  try {
    await session.prompt('first question');
    const start = anthropic.cache.requests.at(-1)!;
    const entriesFile = join(profilePath(name), 'cache-entries.json');
    const saved = JSON.parse(readFileSync(entriesFile, 'utf8')) as ViewEntriesState;
    assert.ok(saved.entries.length > 0, 'the real request persisted cache entries');

    if (!restore) unlinkSync(entriesFile);
    lines = 1040;
    await session.reload();
    await session.prompt('next question');
    const next = anthropic.cache.requests.at(-1)!;
    const state = JSON.parse(readFileSync(entriesFile, 'utf8')) as ViewEntriesState;
    const reports = readFileSync(join(profilePath(name), 'cache-diagnostics.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const report = reports.at(-1)!;
    const matching = saved.entries.filter(([digest, entry]) => entry.until > Date.parse(report.date) && state.previous?.chain[entry.at] === digest);
    assert.ok(matching.length > 0, 'the grown view preserves live provider entries');
    const defaults = [report.blocks - 2, report.blocks - 22];
    const reaches = (marks: number[]) => marks.some(block => matching.some(([, entry]) => block >= entry.at && block - entry.at <= 20));
    assert.equal(reaches(defaults), false, 'the default marks cannot reach the old entries');
    assert.equal(reaches(report.marks), restore, 'only restoration reaches the persisted view entry');
    const halfView = start.prefix + (start.read + start.write - start.prefix) / 2;
    assert.equal(next.read > halfView, restore, `read ${next.read}, wrote ${next.write}; prefix ${start.prefix}, half-view threshold ${halfView}`);
    assert.equal(anthropic.cache.requests.length, 2, 'no extra request can warm a competing entry');
    assert.deepEqual(anthropic.cache.requests.filter(r => r.status !== 200), []);
    assert.deepEqual(errors, [], `extension notices; the transport saw ${JSON.stringify(anthropic.transport)}`);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    await anthropic.close();
  }
});

test('real Pi + OptChat: an operational_state record mid-turn keeps the cached run; the next turn shows it with the view', { timeout: 120_000 }, async () => {
  const anthropic = await simulatedAnthropic();
  const { session, errors } = await piSession(anthropic, 'cache-state', () => {});
  const requests = anthropic.cache.requests;
  try {
    assert.ok(!session.getActiveToolNames().includes('operational_state'), 'operational_state starts deferred');
    session.setActiveToolsByName([...session.getActiveToolNames(), 'operational_state']);
    assert.ok(session.getActiveToolNames().includes('operational_state'));
    await session.prompt('first question');
    let from = requests.length;
    await session.prompt('please record state');
    const turn = requests.slice(from);
    assert.equal(turn.length, 2, 'the operational_state call, then the answer after it');
    const result = session.messages.find(m => m.role === 'toolResult' && m.toolName === 'operational_state');
    assert.ok(result && result.role === 'toolResult' && !result.isError, JSON.stringify(result));
    assert.match(JSON.stringify(result.content), /first question/, 'the tool result carries the new record into this turn');

    assert.ok(turn[1].read >= turn[0].read + turn[0].write,
      `after the record the request read ${turn[1].read} of the ${turn[0].read + turn[0].write} tokens cached before it`);
    from = requests.length;
    await session.prompt('next question');
    const messages = JSON.parse(requests[from].body!) as { role: string; content: string | Block[] }[];
    const told = messages.map(m => typeof m.content === 'string' ? m.content : m.content.map(b => String(b.text ?? '')).join('')).at(-1);
    assert.match(told ?? '', /in place of the state above[\s\S]*Operational state \(his prohibitions[\s\S]*- authorization [\s\S]*first question[\s\S]*next question/, 'the next turn shows the record before its question');
    assert.ok(requests[from].read >= turn[1].read + turn[1].write, `the next turn read ${requests[from].read} of the ${turn[1].read + turn[1].write} tokens the turn before it left cached`);
    assert.deepEqual(requests.filter(r => r.status !== 200), []);
    assert.deepEqual(errors, [], `extension notices; the transport saw ${JSON.stringify(anthropic.transport)}`);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    await anthropic.close();
  }
});


test('real Pi + OptChat: a long bash call that ends within the grace returns its output in the call, with no shell message after', { timeout: 60_000 }, async () => {
  const anthropic = await simulatedAnthropic();
  const { session, errors } = await piSession(anthropic, 'long-command', () => {});
  try {
    await session.prompt('long 3');
    const result = session.messages.find(m => m.role === 'toolResult' && m.toolName === 'bash');
    assert.ok(result && result.role === 'toolResult' && !result.isError, 'the bash call returns a result');
    const text = JSON.stringify(result.content);
    assert.match(text, /late-ok/, 'the call waited for the command, which ended within the grace');
    assert.doesNotMatch(text, /moved to background shell/);
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.doesNotMatch(JSON.stringify(session.messages), /\[shell [0-9a-f-]{36}\]/, 'no end notice follows a result the call already returned');
    assert.deepEqual(errors, [], `extension notices; the transport saw ${JSON.stringify(anthropic.transport)}`);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    await anthropic.close();
  }
});


test('real Pi + OptChat: a foreground sleep in bash runs instead of being refused, and its output comes back within the grace', { timeout: 60_000 }, async () => {
  const anthropic = await simulatedAnthropic();
  const { session, errors } = await piSession(anthropic, 'foreground-wait', () => {});
  try {
    await session.prompt('wait 16');
    const result = session.messages.find(m => m.role === 'toolResult' && m.toolName === 'bash');
    assert.ok(result && result.role === 'toolResult' && !result.isError, 'the bash call is not refused');
    const text = JSON.stringify(result.content);
    assert.match(text, /waited/, 'the wait ran and its output is the result');
    assert.doesNotMatch(text, /shell_start|moved to background shell/);
    assert.deepEqual(errors, [], `extension notices; the transport saw ${JSON.stringify(anthropic.transport)}`);
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    await anthropic.close();
  }
});

test('real Pi + OptChat on Anthropic\'s wire: a tool enabled mid-turn and a turn that grows the view by 300+ lines both read the cached prefix', { timeout: 300_000 }, async () => {
  const anthropic = await simulatedAnthropic();
  const { session, errors } = await piSession(anthropic, 'cache-e2e', webTools);
  const requests = anthropic.cache.requests;
  try {
    await session.prompt('first question');
    await session.prompt('second question');
    let from = requests.length;
    await session.prompt('please enable web');
    const enable = requests.slice(from);
    assert.equal(enable.length, 2, 'the tool call, then the answer after it');
    assert.equal(enable[1].tools, enable[0].tools, 'the request\'s tool list stays as it was');
    assert.ok(enable[1].read >= enable[0].read + enable[0].write, `after enable_web the request read ${enable[1].read} of the ${enable[0].read + enable[0].write} tokens cached before it`);
    assert.ok(session.getActiveToolNames().includes('web_x'));


    await session.prompt('now get busy 160');
    from = requests.length;
    await session.prompt('again get busy 160');
    const busy = requests.slice(from);

    const turnErrors = session.messages.flatMap(m => m.role === 'assistant' && m.stopReason !== 'toolUse' && m.stopReason !== 'stop'
      ? [`${m.stopReason}: ${String(m.errorMessage ?? '').slice(0, 200)}`] : []);
    assert.ok(busy.length >= 161, `160 tool calls and the answer, plus OptChat's side calls: ${busy.length}; errors ${JSON.stringify(errors)}; turnErrors ${JSON.stringify(turnErrors)}; non-200 ${JSON.stringify(requests.filter(r => r.status !== 200).map(r => r.status))}; transport ${JSON.stringify({ connections: anthropic.transport.connections, events: anthropic.transport.events.slice(-12) })}`);
    from = requests.length;
    await session.prompt('next question');
    const next = requests[from], start = busy[0];


    const cached = start.read + start.write;
    assert.ok(next.read > cached / 2 + start.read / 2, `the next turn read ${next.read} and wrote ${next.write} of the ${cached} the busy turn had cached at its start`);
    assert.deepEqual(requests.filter(r => r.status !== 200), [], 'every request was valid under Anthropic\'s mark rules');
    assert.deepEqual(errors, [], `extension notices; the transport saw ${JSON.stringify(anthropic.transport)}`);
    const total = requests.reduce((sum, r) => ({ read: sum.read + r.read, write: sum.write + r.write }), { read: 0, write: 0 });
    console.log(JSON.stringify({ e2e: 'cache', requests: requests.length, ...total, enable: enable.map(r => [r.read, r.write]), busyStart: [start.read, start.write], nextTurn: [next.read, next.write] }));
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose();
    await anthropic.close();
  }
});
