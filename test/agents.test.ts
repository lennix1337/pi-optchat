import { test, type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { BATCH_OPEN_CONCURRENCY, Children, taskDirectory, type AgentTiming } from '../src/agents.ts';
import { HANDOFF_MAX_BYTES, HandoffTooLarge } from '../src/handoff-envelope.ts';
import { addCommitment, readCommitments, registerCommitments, updateCommitment } from '../src/commitments.ts';
import type { Settings } from '../src/settings.ts';
import { Memory, PAGE } from '../src/memory.ts';
import { RunHistory } from '../src/runs.ts';
import { holdProfile, ProfileBusyError } from '../src/profiles.ts';
import { storeFor } from '../src/store.ts';
import { emptyUsage, UsageLedger } from '../src/usage.ts';
import { runTranscript, textContent, withoutFullChat } from '../src/transcript.ts';
import { memoryTools } from '../src/tools.ts';
import { removeDir } from './support.ts';


const nested = () => ({ subagentLevels: 3, maxAgents: 8 });


process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'optchat-agent-'));

async function until(condition: () => boolean) {
  const deadline = Date.now() + 10000;
  while (!condition()) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 10)); }
}

async function commitmentWorkers(t: TestContext, controls: { open?: (cwd: string) => Promise<void>; quotaBlock?: () => number | undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-spawn-link-'));
  const memory = new Memory(dir, async input => input.source, () => {});
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const prompts: ReturnType<typeof readCommitments>[] = [], reports: string[] = [], warnings: string[] = [];
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model) {
      prompts.push(readCommitments(dir));
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Finished, without close evidence.' }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      stream.push({ type: 'done', reason: 'stop', message }); stream.end();
      return stream;
    },
  });
  const commitments = registerCommitments({ registerTool() {}, on() {} } as never, () => ({ dir, sourceExists: () => true }));
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async text => { reports.push(text); }, text => warnings.push(text), dir, {
      settings: nested, onRunEnd: commitments.runEnded, quotaBlock: controls.quotaBlock,
      async createSession(options) {
        if (options?.cwd) await controls.open?.(options.cwd);
        return createAgentSession({ ...options, modelRuntime: runtime });
      },
    });
  t.after(async () => { await children.close(); await memory.close(); removeDir(dir); });
  return { dir, children, prompts, reports, warnings };
}

test('spawn links the commitment before the first prompt and the real worker end updates only that item', async t => {
  const { dir, children, prompts, reports, warnings } = await commitmentWorkers(t);
  const linked = addCommitment(dir, { text: 'Do the work', source: '0', links: { prs: ['owner/repo#1'], next: 'Inspect evidence' } });
  const unrelated = addCommitment(dir, { text: 'Unrelated', source: '0' });
  const started: string[] = [];
  await children.start([{ task: 'Do the work', commitmentId: linked.id }], dir, undefined, undefined, ids => {
    started.push(...ids);
    assert.deepEqual(readCommitments(dir).find(c => c.id === linked.id)?.links?.runs, ids);
  });
  await until(() => reports.length === 1);
  assert.deepEqual(prompts[0].find(c => c.id === linked.id)?.links?.runs, started);
  const [updated, untouched] = readCommitments(dir);
  assert.equal(updated.notes.at(-1)?.text, `worker run ${started[0]} completed`);
  assert.equal(updated.status, 'open');
  assert.equal(updated.evidence, undefined);
  assert.equal(updated.next, 'Inspect evidence');
  assert.deepEqual(updated.links?.prs, ['owner/repo#1']);
  assert.deepEqual(untouched, unrelated);
  await children.start([{ task: 'No commitment' }], dir);
  await until(() => reports.length === 2);
  assert.deepEqual(readCommitments(dir), [updated, untouched]);
  assert.deepEqual(warnings, []);
});

test('spawn rejects unknown and closed commitments before any session opens', async t => {
  let opens = 0;
  const { dir, children, prompts } = await commitmentWorkers(t, { async open() { opens++; } });
  const item = addCommitment(dir, { text: 'Closed task', source: '0' });
  updateCommitment(dir, { id: item.id, status: 'dropped', evidence: 'operator: "drop this task"' }, Date.now(), () => true);
  await assert.rejects(children.start([{ task: 'valid task' }, { task: 'bad ID', commitmentId: 'c_missing' }], dir), /No commitment c_missing/);
  await assert.rejects(children.start([{ task: 'closed', commitmentId: item.id }], dir), /already dropped/);
  assert.equal(opens, 0);
  assert.deepEqual(prompts, []);
  assert.equal(children.history.records.size, 0);
});

test('a batch failure before spawn acceptance leaves no run link or provider prompt', async t => {
  const { dir, children, prompts } = await commitmentWorkers(t, { async open(cwd) { if (cwd.endsWith('fail')) throw new Error('synthetic open failure'); } });
  const fail = join(dir, 'fail');
  mkdirSync(fail);
  const item = addCommitment(dir, { text: 'Do the work', source: '0' });
  await assert.rejects(children.start([{ task: 'first', commitmentId: item.id }, { task: 'second', cwd: fail }], dir), /synthetic open failure/);
  assert.deepEqual(readCommitments(dir), [item]);
  assert.deepEqual(prompts, []);
});

test('spawn rechecks a commitment closed while a worker session opens', async t => {
  const opening = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { dir, children, prompts } = await commitmentWorkers(t, { async open() { opening.resolve(); await release.promise; } });
  const item = addCommitment(dir, { text: 'Do the work', source: '0' });
  const spawn = children.start([{ task: 'first', commitmentId: item.id }], dir);
  let dropped;
  try {
    await Promise.race([opening.promise, spawn]);
    dropped = updateCommitment(dir, { id: item.id, status: 'dropped', evidence: 'operator: "drop this task"' }, Date.now(), () => true);
  } finally { release.resolve(); }
  await assert.rejects(spawn, /already dropped/);
  assert.deepEqual(readCommitments(dir), [dropped]);
  assert.deepEqual(prompts, []);
});

test('a quota-queued spawn is linked at acceptance and blocks a duplicate', async t => {
  const { dir, children, prompts } = await commitmentWorkers(t, { quotaBlock: () => Date.now() + 60_000 });
  const item = addCommitment(dir, { text: 'Do the work', source: '0' });
  const [id] = await children.spawn([{ task: 'queued', commitmentId: item.id }], dir);
  assert.equal(children.info(id)?.parked?.queued, true);
  assert.deepEqual(readCommitments(dir)[0].links?.runs, [id]);
  await assert.rejects(children.spawn([{ task: 'duplicate', commitmentId: item.id }], dir), new RegExp(`tell ${id}\\b`));
  assert.deepEqual(prompts, []);
});

test('concurrent spawns in distinct Git worktrees reserve one run per commitment', async t => {
  const opening = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { dir, children, prompts } = await commitmentWorkers(t, { async open(cwd) {
    if (cwd === first) { opening.resolve(); await release.promise; }
  } });
  const repo = join(dir, 'repo'), first = join(dir, 'first'), second = join(dir, 'second');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  mkdirSync(repo);
  git('init');
  const tree = git('write-tree').toString().trim();
  const commit = git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', 'fixture').toString().trim();
  git('update-ref', 'HEAD', commit);
  git('worktree', 'add', '--detach', first);
  git('worktree', 'add', '--detach', second);
  const linked = addCommitment(dir, { text: 'One run', source: '0' });
  const contract = 'Goal: Implement the work.\nAcceptance: Correct behavior.\nEvidence: A test.\nAuthority: The test worktree.';
  const unlock = await holdProfile(storeFor(dir), dir, 'fixture', 'first runtime', () => {});
  try {
    const one = children.spawn([{ task: contract, cwd: first, kind: 'code', commitmentId: linked.id }], dir);
    let duplicate: unknown;
    try {
      await Promise.race([opening.promise, one]);
      await assert.rejects(holdProfile(storeFor(dir), dir, 'fixture', 'second runtime', () => {}),
        error => error instanceof ProfileBusyError && error.owner === 'first runtime');
      duplicate = await children.spawn([{ task: contract, cwd: second, kind: 'code', commitmentId: linked.id }], dir).catch((error: unknown) => error);
    } finally { release.resolve(); }
    const [id] = await one;
    await until(() => !children.active);
    assert.equal(prompts.length, 1, `both worktrees launched: ${JSON.stringify(duplicate)}`);
    assert.ok(duplicate instanceof Error);
    assert.match(duplicate.message, new RegExp(`tell ${id}\\b`));
    assert.deepEqual(readCommitments(dir)[0].links?.runs, [id]);
  } finally { await unlock(); }
});

test('by default (Group subagent reports off), real SDK children stream, deliver independently, acknowledge steering, stop, and retain profile-local history/usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-agents-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const usage = new UsageLedger(dir), reports: string[] = [], warnings: string[] = [];
  const releases = new Map<string, () => void>();
  const timings: AgentTiming[] = [];
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const initial = textContent(context.messages.find(m => m.role === 'user')?.content);
      const task = initial.split('Your task:\n').at(-1) ?? '';
      const guided = context.messages.some(m => m.role === 'user' && textContent(m.content) === 'Please include tests.');
      const report = context.messages.findLast(m => m.role === 'user' && textContent(m.content).startsWith('['));
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: report ? `${task} incorporated: ${textContent(report.content)}` : guided ? 'Guidance received.' : `Working on ${task}` }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop',
        usage: { ...emptyUsage(), input: 100, output: 10, cacheRead: 50, totalTokens: 160, cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 } } };
      void (async () => {
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: textContent(message.content), partial: message });
        if (!guided && !report) await new Promise<void>(resolve => {
          const release = () => { options?.signal?.removeEventListener('abort', release); resolve(); };
          releases.set(task, release); options?.signal?.addEventListener('abort', release, { once: true });
          if (options?.signal?.aborted) release();
        });
        if (options?.signal?.aborted) { message.stopReason = 'aborted'; stream.push({ type: 'error', reason: 'aborted', error: message }); }
        else stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
      })();
      return stream;
    },
  });
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async text => { reports.push(text); }, text => warnings.push(text), dir,
    { settings: nested, usage, parentSession: 'parent-session', onTiming: event => timings.push(event), createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  try {
    const [slow, fast, stopped] = await children.spawn([{ task: 'slow' }, { task: 'fast' }, { task: 'stop-me' }], dir);
    await until(() => releases.size === 3);
    await until(() => !!children.live(slow)?.streaming);
    assert.ok(JSON.stringify(children.messages(slow)).includes('Working on slow'));
    assert.match(runTranscript(children.transcript(slow) ?? []), /^user\|Your task:\nslow\ntalk\|Working on slow$/, 'a running child\'s chat so far');
    assert.equal(children.transcript('gone0000'), undefined);
    assert.equal(children.transcript(slow, fast), undefined, 'a child cannot read a sibling\'s chat');
    await children.tell(slow, 'Please include tests.');
    assert.equal(children.history.records.get(slow)?.guidance[0].state, 'queued');
    releases.get('fast')!();
    await until(() => reports.length === 1);
    assert.match(reports[0], new RegExp(`^\\[${fast}\\]`));
    assert.ok(reports[0].endsWith(`\n\nFull chat: zoom("${fast}")`), 'the report says how to read the whole chat');
    assert.equal(children.history.records.get(slow)?.state, 'running', 'fast must report before slow finishes');
    await children.tell(stopped, 'This should remain undelivered.');
    await children.stop(stopped);
    await until(() => children.history.records.get(stopped)?.state === 'stopped');
    assert.equal(children.history.records.get(stopped)?.guidance[0].state, 'undelivered');
    releases.get('slow')!();
    await until(() => !children.active);
    assert.equal(reports.length, 3);
    assert.ok(timings.some(e => e.phase === 'settle' && e.durationMs! >= 0));
    assert.ok(timings.some(e => e.phase === 'view' && e.promptChars! >= 0));
    assert.deepEqual(timings.filter(e => e.runId === fast).map(e => e.phase), ['open', 'prompt', 'first_activity', 'finished', 'delivered']);
    assert.ok(timings.every((e, i) => !i || e.atMs >= timings[i - 1].atMs));
    assert.ok(!JSON.stringify(timings).includes('Working on'), 'timings contain no task or response content');
    assert.equal(children.history.records.get(slow)?.guidance[0].state, 'delivered');
    assert.match(children.history.records.get(slow)?.report ?? '', /Guidance received/);
    assert.ok(usage.select('This session', 'parent-session').length >= 3);
    const before = usage.entries.length;
    const restored = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '', async () => {}, text => warnings.push(text), dir, { settings: nested, usage, parentSession: 'new-parent' });
    assert.equal(usage.entries.length, before, 'reloading saved children must not double count usage');
    assert.ok(restored.messages(slow).some(m => m.role === 'user' && textContent(m.content) === 'Please include tests.'));
    assert.equal(restored.history.records.get(fast)?.state, 'completed');
    assert.equal(new RunHistory(join(dir, 'other-profile')).list().length, 0);
    await restored.close();

    const [root] = await children.spawn([{ task: 'tree-root' }], dir);
    await until(() => releases.has('tree-root'));
    const [grandchild] = await children.spawn([{ task: 'grandchild' }], dir, undefined, root);
    const [great] = await children.spawn([{ task: 'great-grandchild' }], dir, undefined, grandchild);
    await until(() => releases.has('great-grandchild'));
    assert.equal(children.history.records.get(great)?.depth, 3);
    assert.ok(children.live(root)?.session.getActiveToolNames().includes('spawn'));
    assert.ok(!children.live(great)?.session.getActiveToolNames().includes('spawn'));
    await assert.rejects(children.spawn([{ task: 'too-deep' }], dir, undefined, great), /depth limit/);
    await assert.rejects(children.spawn(Array.from({ length: 6 }, () => ({ task: 'too-many' })), dir), /8 active agents/);
    releases.get('tree-root')!(); releases.get('grandchild')!();
    await until(() => children.history.records.get(root)?.state === 'waiting' && children.history.records.get(grandchild)?.state === 'waiting');
    assert.equal(await children.fromOperator(root, 'Please include tests.'), true);
    await until(() => children.history.records.get(root)?.guidance[0].state === 'delivered');
    assert.equal(children.history.records.get(great)?.state, 'running', 'guidance must wake an idle parent before its descendant completes');
    assert.ok(memory.root.some(entry => entry.kind === 'user' && entry.text.includes(`Direct guidance to subagent [${root}]: [Slack] Please include tests.`)));
    releases.get('great-grandchild')!();
    await until(() => !children.active);
    assert.equal(await children.fromOperator(root, 'More.'), false, 'a job that ended goes through Jarvis');
    assert.equal(reports.length, 4, 'descendants report only to their immediate parent, not directly to the manager');
    assert.match(reports[3], /tree-root incorporated: .*grandchild incorporated: .*great-grandchild/);
    const tree = children.history.list().map(r => r.id), rootIndex = tree.indexOf(root);
    assert.deepEqual(tree.slice(rootIndex, rootIndex + 3), [root, grandchild, great]);

    const [stopRoot] = await children.spawn([{ task: 'stop-root' }], dir);
    const [stopChild] = await children.spawn([{ task: 'stop-child' }], dir, undefined, stopRoot);
    const [stopLeaf] = await children.spawn([{ task: 'stop-leaf' }], dir, undefined, stopChild);
    await until(() => releases.has('stop-leaf'));
    await children.stop(stopRoot);
    await until(() => !children.active);
    for (const id of [stopRoot, stopChild, stopLeaf]) assert.equal(children.history.records.get(id)?.state, 'stopped');
    assert.deepEqual(warnings, []);
  } finally { for (const release of releases.values()) release(); await children.close(); await memory.close(); removeDir(dir); }
});

test('zoom(agent) pages a complete child tool result from its persisted session after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-child-output-'));
  const agentDir = mkdtempSync(join(tmpdir(), 'optchat-child-agentdir-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const output = `HEAD-${'m'.repeat(PAGE)}MIDDLE-${'x'.repeat(PAGE)}TAIL`;
  mkdirSync(join(agentDir, 'extensions'), { recursive: true });
  writeFileSync(join(agentDir, 'extensions', 'large-output.js'), `export default pi => pi.registerTool({ name: 'large_output', label: 'Large output', description: 'Return a large fixture.', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [{ type: 'text', text: ${JSON.stringify(output)} }], details: {} }) });\n`);
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context) {
      const hasResult = context.messages.some(message => message.role === 'toolResult' && message.toolCallId === 'large-call');
      const message: AssistantMessage = { role: 'assistant', content: hasResult ? [{ type: 'text', text: 'done' }]
        : [{ type: 'toolCall', id: 'large-call', name: 'large_output', arguments: {} }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: hasResult ? 'stop' : 'toolUse', usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'done', reason: hasResult ? 'stop' : 'toolUse', message }); stream.end(); });
      return stream;
    },
  });
  const options = { settings: nested, createSession: (opts: Parameters<typeof createAgentSession>[0]) => createAgentSession({ ...opts, modelRuntime: runtime }) };
  const createChildren = () => new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async () => {}, () => {}, dir, options);
  let children = createChildren();
  const zoom = memoryTools(() => memory, id => children.transcript(id))[0];
  const text = async (args: Parameters<typeof zoom.execute>[1]) => (await zoom.execute('call', args)).content.flatMap(c => c.type === 'text' ? [c.text] : []).join('');
  const recover = async (id: string) => {
    let recovered = '', offset = 0, total: number | undefined;
    while (total === undefined || offset < total) {
      const page = await text({ agent: id, offset, limit: PAGE });
      const marker = /\n\[characters (\d+)-(\d+) of (\d+)(?:; go on with offset \d+)?\]$/.exec(page);
      assert.ok(marker, `zoom page ${offset} provides paging bounds`);
      assert.equal(Number(marker[1]), offset);
      total = Number(marker[3]);
      recovered += page.slice(0, marker.index);
      offset = Number(marker[2]);
    }
    return recovered;
  };
  try {
    const [id] = await children.spawn([{ task: 'capture the fixture output' }], dir);
    await until(() => children.history.records.get(id)?.state === 'completed');
    const original = children.transcript(id);
    assert.ok(original);
    assert.ok(original.some(message => message.role === 'assistant' && message.content.some(block => block.type === 'toolCall' && block.id === 'large-call')));
    assert.ok(original.some(message => message.role === 'toolResult' && message.toolCallId === 'large-call'));
    const preview = await text({ agent: id });
    assert.ok(preview.length < PAGE + 200, 'the default zoom response stays page-bounded');
    assert.match(preview, /go on with offset \d+\]$/);
    const transcript = runTranscript(original);
    assert.ok(transcript.includes(`echo|large_output: ${output}`), 'child transcript retains the full output before paging');
    assert.equal(await recover(id), transcript, 'head, middle, and tail are recoverable through zoom(agent)');

    await children.close();
    children = createChildren();
    const restored = children.transcript(id);
    assert.ok(restored, 'completed child messages are loaded from the saved session');
    assert.ok(restored.some(message => message.role === 'toolResult' && textContent(message.content).includes('MIDDLE-')));
    assert.equal(await recover(id), runTranscript(restored), 'restart does not lose tool output or paging');
  } finally {
    await children.close(); await memory.close();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    removeDir(agentDir); removeDir(dir);
  }
});

test('one spawn\'s reports arrive together once its last child finishes, also to a parent subagent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-group-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const reports: string[] = [], counts: (number | undefined)[] = [], held: string[][] = [], releases = new Map<string, () => void>();
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const task = textContent(context.messages.find(m => m.role === 'user')?.content).split('Your task:\n').at(-1) ?? '';
      const last = context.messages.at(-1), first = !context.messages.some(m => m.role === 'assistant');
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: first ? `${task} done` : `${task} heard: ${textContent(last && 'content' in last ? last.content : '')}` }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      void (async () => {

        if (first) await new Promise<void>(resolve => {
          releases.set(task, resolve); options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          if (options?.signal?.aborted) resolve();
        });
        stream.push({ type: 'done', reason: 'stop', message }); stream.end();
      })();
      return stream;
    },
  });

  const settings: Partial<Settings> = { ...nested(), groupReports: true };
  let opening = () => { settings.groupReports = false; };
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async (text, options) => { reports.push(withoutFullChat(text)); counts.push(options?.count); }, () => {}, dir, { settings: () => settings, hold: (_batch, texts) => held.push(texts.map(withoutFullChat)), createSession: options => {
      opening(); opening = () => {};
      return createAgentSession({ ...options, modelRuntime: runtime });
    } });
  const state = (id: string) => children.history.records.get(id)?.state;
  try {
    const answer = await children.start([{ task: 'a' }, { task: 'b' }, { task: 'stopped' }], dir);
    settings.groupReports = true;
    await until(() => releases.size === 3);
    assert.match(answer, /arrive together/, 'the answer describes the mode the spawn started with');
    const [a, b, stopped] = /^Started: (.+?)\./.exec(answer)![1].split(', ');
    await children.stop(stopped);
    releases.get('a')!();
    await until(() => state(a) === 'completed' && state(stopped) === 'stopped');
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(reports, [], 'nothing is delivered while a sibling still runs');
    const stopReport = `[${stopped}] Stopped by the user. They ended it on purpose, so it did not fail: do not redo or delegate this task again unless they ask. Its chat is kept, so tell resumes it where it stopped.\n\nIts last message before the stop:\nstopped done`;
    assert.deepEqual(held.at(-1), [`[${a}] a done`, stopReport], 'finished reports are journaled at once, so a crash cannot lose them');
    releases.get('b')!();
    await until(() => !children.active);
    assert.deepEqual(reports, [`[${a}] a done\n\n[${b}] b done\n\n${stopReport}`], 'one message, in spawn order');
    assert.deepEqual(counts, [3]);
    assert.deepEqual(held.at(-1), [], 'delivered, the held reports leave the journal');
    const journaled = held.length;

    const [boss] = await children.spawn([{ task: 'boss' }], dir);
    const [x, y] = await children.spawn([{ task: 'x' }, { task: 'y' }], dir, undefined, boss);
    await until(() => releases.has('boss') && releases.has('x') && releases.has('y'));
    releases.get('boss')!();
    await until(() => state(boss) === 'waiting');
    releases.get('x')!();
    await until(() => state(x) === 'completed');
    releases.get('y')!();
    await until(() => !children.active);
    assert.ok(children.transcript(x, boss)?.length, 'a parent reads its child\'s chat');
    assert.equal(children.transcript(boss, x), undefined, 'a child cannot read its parent\'s chat');
    assert.equal(reports.at(-1), `[${boss}] boss heard: [${x}] x done\n\n[${y}] y done`, 'the parent is woken once, with both reports');
    assert.equal(held.length, journaled, 'a parent subagent holds its children\'s reports itself; they would not outlive it');
  } finally { for (const release of releases.values()) release(); await children.close(); await memory.close(); removeDir(dir); }
});

test('a subagent whose turn ends in an error still waits for its children and reads their reports', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-errored-parent-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const reports: string[] = [], releases = new Map<string, () => void>();
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const task = textContent(context.messages.find(m => m.role === 'user')?.content).split('Your task:\n').at(-1) ?? '';
      const last = context.messages.at(-1), first = !context.messages.some(m => m.role === 'assistant');
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: first ? `${task} done` : `${task} heard: ${textContent(last && 'content' in last ? last.content : '')}` }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      void (async () => {
        if (first) await new Promise<void>(resolve => {
          releases.set(task, resolve); options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          if (options?.signal?.aborted) resolve();
        });
        if (options?.signal?.aborted) { message.stopReason = 'aborted'; stream.push({ type: 'error', reason: 'aborted', error: message }); }
        else if (first && task === 'boss') { message.stopReason = 'error'; message.errorMessage = 'invalid request (400)'; stream.push({ type: 'error', reason: 'error', error: message }); }
        else stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
      })();
      return stream;
    },
  });
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async text => { reports.push(withoutFullChat(text)); }, () => {}, dir, { settings: nested, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  const state = (id: string) => children.history.records.get(id)?.state;
  try {
    const [boss] = await children.spawn([{ task: 'boss' }], dir);
    const [worker] = await children.spawn([{ task: 'worker' }], dir, undefined, boss);
    await until(() => releases.has('boss') && releases.has('worker'));
    releases.get('boss')!();
    await until(() => state(boss) !== 'running');
    await new Promise(r => setTimeout(r, 50));
    assert.equal(state(worker), 'running', 'the error ends the parent\'s turn, not its child');
    assert.deepEqual(reports, []);
    releases.get('worker')!();
    await until(() => !children.active);
    assert.equal(state(boss), 'completed');
    assert.deepEqual(reports, [`[${boss}] boss heard: [${worker}] worker done`], 'the parent reads its child\'s report and answers it');
  } finally { for (const release of releases.values()) release(); await children.close(); await memory.close(); removeDir(dir); }
});

test('children get the main agent\'s extensions, AGENTS.md files and skills, but never another copy of OptChat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-extensions-'));
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? '';
  const tool = (name: string) => `export default (pi) => pi.registerTool({ name: '${name}', label: '${name}', description: '${name}', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }) });\n`;
  mkdirSync(join(agentDir, 'extensions'), { recursive: true });
  writeFileSync(join(agentDir, 'extensions', 'web.js'), tool('installed_web'));
  const copy = join(dir, 'optchat-copy');
  mkdirSync(join(copy, 'src'), { recursive: true });
  writeFileSync(join(copy, 'package.json'), JSON.stringify({ name: 'pi-optchat', type: 'module', pi: { extensions: ['./src/index.js'] } }));
  writeFileSync(join(copy, 'src', 'index.js'), tool('optchat_copy'));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ packages: [copy] }));
  writeFileSync(join(dir, 'AGENTS.md'), 'REPO_RULES');
  writeFileSync(join(agentDir, 'AGENTS.md'), 'GLOBAL_RULES');
  mkdirSync(join(agentDir, 'skills', 'demo-skill'), { recursive: true });
  writeFileSync(join(agentDir, 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill.\n---\nBody');
  let system = '';
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple: (model, context) => {
      const head = context.messages.find(m => m.role === 'system');
      system = Object.values(head && 'sections' in head ? head.sections ?? {} : {}).join('\n');
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp: Date.now(), usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  const children = new Children(new Memory(dir, async input => input.source.slice(0, 100), () => {}), new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => 'PROFILE_RULES',
    async () => {}, () => {}, dir, { settings: nested, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  try {
    const [id] = await children.spawn([{ task: 'inspect tools' }], dir);
    const names = children.live(id)?.session.getAllTools().map(t => t.name) ?? [];
    assert.ok(names.includes('installed_web'), 'installed extensions reach the child');
    assert.ok(!names.includes('optchat_copy'), 'OptChat must not load inside its own children');
    await until(() => !children.active);
    assert.ok(system.includes('demo-skill'), 'skills are listed like in the main agent');
    assert.match(system, /Never block in a single command for more than about 60 seconds/);
    assert.match(system, /shell_start.*notify: "end".*completion notice.*do other work or end your turn/i);
    assert.match(system, /Do not poll or sleep/i);
    assert.doesNotMatch(system, /sleep 30|poll in short/i);
    const order = ['GLOBAL_RULES', 'REPO_RULES', 'PROFILE_RULES'].map(rule => system.lastIndexOf(rule));
    assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), 'global, then repo AGENTS.md, then profile instructions last');
  } finally { removeDir(dir); rmSync(join(agentDir, 'settings.json'), { force: true }); rmSync(join(agentDir, 'AGENTS.md'), { force: true }); removeDir(join(agentDir, 'extensions')); removeDir(join(agentDir, 'skills')); }
});

test('children can message their parent mid-run: the main agent, an idle parent, or a busy one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-tell-parent-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const reports: string[] = [], quiet: string[] = [], warnings: string[] = [], releases = new Map<string, () => void>();
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const task = textContent(context.messages.find(m => m.role === 'user')?.content).split('Your task:\n').at(-1) ?? '';
      const last = context.messages.at(-1), lastText = textContent(last && 'content' in last ? last.content : '');
      const first = context.messages.filter(m => m.role === 'assistant').length === 0;
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: last?.role === 'toolResult' ? 'asked' : first ? `${task} working` : `${task} heard: ${lastText}` }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      if (first && task.startsWith('asker')) {
        message.content = [{ type: 'toolCall', id: `ask-${task}`, name: 'tell_parent', arguments: { message: `question from ${task}` } }];
        message.stopReason = 'toolUse';
      }
      void (async () => {
        stream.push({ type: 'start', partial: message });


        const gate = first ? task : last?.role === 'toolResult' && task === 'asker-idle' ? 'asker-idle-after-ask' : undefined;
        if (gate) await new Promise<void>(resolve => {
          releases.set(gate, resolve); options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          if (options?.signal?.aborted) resolve();
        });
        stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message });
        stream.end();
      })();
      return stream;
    },
  });
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async (text, options) => { reports.push(withoutFullChat(text)); if (options?.quiet) quiet.push(withoutFullChat(text)); }, text => warnings.push(text), dir, { settings: nested, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  const heard = (id: string, from: string) => children.messages(id).some(m => m.role === 'assistant' && textContent(m.content).includes(`heard: [${from}] Message from subagent (still running): question from`));
  try {

    const [top] = await children.spawn([{ task: 'asker-top' }], dir);
    await until(() => releases.has('asker-top'));
    assert.ok(children.live(top)?.session.getActiveToolNames().includes('tell_parent'));
    releases.get('asker-top')!();
    await until(() => !children.active);
    assert.deepEqual(reports, [`[${top}] Message from subagent (still running): question from asker-top`, `[${top}] asked`]);
    assert.deepEqual(quiet, [`[${top}] Message from subagent (still running): question from asker-top`], 'the root worker progress is quiet; its final report still wakes the main agent');


    const [idle] = await children.spawn([{ task: 'boss-idle' }], dir);
    const [idleChild] = await children.spawn([{ task: 'asker-idle' }], dir, undefined, idle);
    await until(() => releases.has('boss-idle') && releases.has('asker-idle'));
    releases.get('boss-idle')!();
    await until(() => children.history.records.get(idle)?.state === 'waiting');
    releases.get('asker-idle')!();
    await until(() => heard(idle, idleChild));
    assert.equal(children.history.records.get(idleChild)?.state, 'running', 'the waiting parent was woken mid-run, not by the child finishing');
    assert.ok(releases.has('asker-idle-after-ask'));
    releases.get('asker-idle-after-ask')!();
    await until(() => !children.active);
    assert.equal(reports.length, 3, 'nested messages stay with the parent, not the main agent');
    assert.equal(quiet.length, 1, 'a message to a parent worker is never quiet: it still wakes or steers that parent');


    const [busy] = await children.spawn([{ task: 'boss-busy' }], dir);
    const [busyChild] = await children.spawn([{ task: 'asker-busy' }], dir, undefined, busy);
    await until(() => releases.has('boss-busy') && releases.has('asker-busy'));
    releases.get('asker-busy')!();
    await until(() => children.history.records.get(busyChild)?.state !== 'running');
    releases.get('boss-busy')!();
    await until(() => !children.active);
    assert.ok(heard(busy, busyChild), 'busy parent sees the message after its current turn');
    assert.equal(reports.length, 4);

    await children.spawn([{ task: 'asker-open "x"? Meanwhile I go on.' }], dir);
    await until(() => releases.has('asker-open "x"? Meanwhile I go on.'));
    releases.get('asker-open "x"? Meanwhile I go on.')!();
    await until(() => !children.active);
    assert.equal(reports.length, 6);
    assert.equal(quiet.length, 1, 'a question wakes the main agent also when the worker goes on to say what it does meanwhile');
    assert.deepEqual(warnings, []);
  } finally { for (const release of releases.values()) release(); await children.close(); await memory.close(); removeDir(dir); }
});

test('a child that fails to clean up still reports, is disposed, and frees its slot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-cleanup-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const reports: string[] = [], warnings: string[] = [], releases = new Map<string, () => void>();
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const task = textContent(context.messages.find(m => m.role === 'user')?.content).split('Your task:\n').at(-1) ?? '';
      const last = context.messages.at(-1);
      const first = context.messages.filter(m => m.role === 'assistant').length === 0;
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: first ? `${task} done` : `${task} heard: ${textContent(last && 'content' in last ? last.content : '')}` }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      void (async () => {
        stream.push({ type: 'start', partial: message });

        if (first) await new Promise<void>(resolve => {
          releases.set(task, resolve); options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          if (options?.signal?.aborted) resolve();
        });
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
      })();
      return stream;
    },
  });
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async text => { reports.push(withoutFullChat(text)); }, text => warnings.push(text), dir, { settings: nested, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  const breakDispose = (id: string) => {
    const session = children.live(id)!.session, dispose = session.dispose.bind(session);
    session.dispose = () => { dispose(); throw new Error('dispose failed'); };
  };
  try {

    const [hook, disposal] = await children.spawn([{ task: 'hook' }, { task: 'disposal' }], dir);
    await until(() => releases.has('hook') && releases.has('disposal'));
    const hookSession = children.live(hook)!.session, dispose = hookSession.dispose.bind(hookSession);
    let disposed = false;
    const emit = hookSession.extensionRunner.emit.bind(hookSession.extensionRunner);
    hookSession.extensionRunner.emit = (async (event: Parameters<typeof emit>[0]) => {
      if (event.type === 'session_shutdown') throw new Error('shutdown hook failed');
      return emit(event);
    }) as typeof emit;
    hookSession.dispose = () => { disposed = true; dispose(); };
    breakDispose(disposal);
    releases.get('hook')!(); releases.get('disposal')!();
    await until(() => !children.active);
    assert.ok(disposed, 'the child is disposed even when its shutdown hook throws');
    assert.deepEqual(reports.toSorted(), [`[${disposal}] disposal done`, `[${hook}] hook done`].toSorted());
    for (const id of [hook, disposal]) assert.equal(children.history.records.get(id)?.state, 'completed');
    assert.equal(children.live(disposal), undefined, 'a failed dispose still frees the agent slot');


    const [boss] = await children.spawn([{ task: 'boss' }], dir);
    const [worker] = await children.spawn([{ task: 'worker' }], dir, undefined, boss);
    await until(() => releases.has('boss') && releases.has('worker'));
    breakDispose(worker);
    releases.get('boss')!();
    await until(() => children.history.records.get(boss)?.state === 'waiting');
    releases.get('worker')!();
    await until(() => !children.active);
    assert.equal(reports.at(-1), `[${boss}] boss heard: [${worker}] worker done`);
    assert.equal(children.history.records.get(boss)?.state, 'completed');
    assert.deepEqual(warnings.toSorted(), [
      'Subagent cleanup failed: Error: dispose failed', 'Subagent cleanup failed: Error: dispose failed', 'Subagent cleanup failed: Error: shutdown hook failed',
    ]);
  } finally { for (const release of releases.values()) release(); await children.close(); await memory.close(); removeDir(dir); }
});

test('a batch that fails mid-launch rolls back every launched child even when their cleanup throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-rollback-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const warnings: string[] = [], disposed: string[] = [];
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple() { throw new Error('rolled-back children never run'); },
  });

  let created = 0;
  const createSession: typeof createAgentSession = async options => {
    const index = ++created;
    if (index % 3 === 0) throw new Error('session store unavailable');
    const made = await createAgentSession({ ...options, modelRuntime: runtime });
    const label = `session ${index}`, dispose = made.session.dispose.bind(made.session);
    made.session.dispose = () => { dispose(); disposed.push(label); throw new Error(`${label} dispose failed`); };
    return made;
  };
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async () => {}, text => warnings.push(text), dir, { settings: nested, createSession });
  try {
    await assert.rejects(children.spawn([{ task: 'one' }, { task: 'two' }, { task: 'three' }], dir), /session store unavailable/);
    assert.deepEqual(disposed.toSorted(), ['session 1', 'session 2'], 'a throwing dispose does not skip the remaining children');
    const records = [...children.history.records.values()];
    assert.equal(records.length, 2);
    assert.ok(records.every(r => ['one', 'two', 'three'].includes(r.task)));
    for (const record of records) {
      assert.equal(record.state, 'failed');
      assert.match(record.report ?? '', /^Launch failed: Error: session store unavailable/);
      assert.equal(children.live(record.id), undefined, 'a rolled-back child is no longer running');
    }
    assert.equal(children.active, false);
    assert.deepEqual(warnings.toSorted(), ['Subagent cleanup failed: Error: session 1 dispose failed', 'Subagent cleanup failed: Error: session 2 dispose failed']);

    created = 2;
    await assert.rejects(children.spawn(Array.from({ length: 8 }, (_, i) => ({ task: `again ${i}` })), dir), /session store unavailable/);
  } finally { await children.close(); await memory.close(); removeDir(dir); }
});

test('a child stopped before its first request ends stopped without running its task', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-early-stop-'));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const asked: string[] = [];
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple: (model, context) => {
      asked.push(textContent(context.messages.at(-1)?.content ?? '').split('Your task:\n').at(-1) ?? '');
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp: Date.now(), usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  const memory = new Memory(join(dir, 'profile'), async input => input.source.slice(0, 100), () => {});

  let stopped: Promise<void> | undefined;
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async () => {}, () => {}, join(dir, 'profile'), { createSession: async options => createAgentSession({ ...options, modelRuntime: runtime }) });
  const unsubscribe = children.subscribe(() => {
    const first = [...children.history.records.values()].find(r => r.task === 'first');
    if (first && first.state === 'running') { unsubscribe(); stopped = children.stop(first.id); }
  });
  try {
    await children.spawn([{ task: 'first' }, { task: 'second' }], dir);
    await stopped;
    await until(() => !children.active);
    const records = [...children.history.records.values()];
    assert.equal(records.find(r => r.task === 'first')?.state, 'stopped');
    assert.equal(records.find(r => r.task === 'second')?.state, 'completed');
    assert.deepEqual(asked, ['second'], 'the stopped child never sent its task to the model');
  } finally { unsubscribe(); await children.close(); await memory.close(); removeDir(dir); }
});


async function busyChildren(dir: string, reports: string[], options: { settings?: () => Partial<Settings>; onReport?: (text: string) => void } = {}) {
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const asked: string[][] = [];
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      const typed = context.messages.flatMap(m => m.role === 'user' ? [textContent(m.content)] : []).slice(1);
      asked.push(typed);
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: `Now doing: ${typed.at(-1)}` }], api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp: Date.now(), usage: emptyUsage() };
      void (async () => {
        stream.push({ type: 'start', partial: message });
        if (!typed.length) await new Promise<void>(resolve => {
          options?.signal?.addEventListener('abort', () => resolve(), { once: true }); if (options?.signal?.aborted) resolve();
        });
        if (options?.signal?.aborted) { message.stopReason = 'aborted'; stream.push({ type: 'error', reason: 'aborted', error: message }); }
        else stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
      })();
      return stream;
    },
  });
  const memory = new Memory(join(dir, 'profile'), async input => input.source.slice(0, 100), () => {});
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async text => { reports.push(withoutFullChat(text)); options.onReport?.(text); }, () => {}, join(dir, 'profile'), { settings: options.settings ?? nested, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  return { children, asked, memory };
}

test('interrupting a child aborts its step and continues with the queued messages; with none queued it waits for the next one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-interrupt-'));
  const reports: string[] = [];
  const { children, asked } = await busyChildren(dir, reports);
  try {
    const [guided, idle] = await children.spawn([{ task: 'guided' }, { task: 'idle' }], dir);
    await until(() => asked.length === 2);
    await children.tell(guided, 'Use the cache.', 'user');
    await children.tell(guided, 'Main agent note.');
    assert.equal(await children.interrupt(guided), 'continued');
    await until(() => reports.some(r => r.startsWith(`[${guided}]`)));
    assert.match(reports.find(r => r.startsWith(`[${guided}]`))!, /Now doing: Interrupted by the user:\n\nUse the cache\.\n\nMain agent note\./, 'the run went on with both messages');
    assert.deepEqual(asked.at(-1)?.filter(text => text.includes('Use the cache.')).length, 1, 'delivered once, not again as steering');
    const run = children.history.records.get(guided)!;
    assert.equal(run.state, 'completed');
    assert.deepEqual(run.guidance.map(g => g.state), ['delivered', 'delivered']);
    assert.equal(await children.interrupt(idle), 'paused');
    await until(() => children.history.records.get(idle)?.state === 'paused');
    await until(() => reports.some(r => r.startsWith(`[${idle}]`)));
    assert.deepEqual(reports.filter(r => r.startsWith(`[${idle}]`)), [`[${idle}] Interrupted by the user; it waits for their next message, so no report until then.`]);
    assert.ok(children.live(idle), 'still alive, not stopped');
    await children.tell(idle, 'Carry on.', 'user');
    await until(() => !children.active);
    assert.equal(children.history.records.get(idle)?.state, 'completed');
    assert.equal(reports.at(-1), `[${idle}] Now doing: Carry on.`, 'the next message resumes it');
  } finally { await children.close(); removeDir(dir); }
});

test('a message sent while an interrupt is still settling is not lost; a stop during that time wins', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-interrupt-race-'));
  const reports: string[] = [];
  const { children, asked } = await busyChildren(dir, reports);
  try {
    const [late, stopped] = await children.spawn([{ task: 'late' }, { task: 'stopped' }], dir);
    await until(() => asked.length === 2);
    const interrupting = children.interrupt(late);
    await children.tell(late, 'Late.', 'user');
    assert.equal(await interrupting, 'paused');
    await until(() => children.history.records.get(late)?.state === 'completed');
    assert.equal(reports.at(-1), `[${late}] Now doing: Late.`, 'the late message resumed it');

    await children.tell(stopped, 'Use the cache.', 'user');
    const session = children.live(stopped)!.session, clear = session.clearQueue.bind(session);
    session.clearQueue = () => { void children.stop(stopped); return clear(); };
    await children.interrupt(stopped);
    await until(() => children.history.records.get(stopped)?.state === 'stopped');
    assert.ok(!asked.flat().some(text => text.startsWith('Interrupted by the user:')), 'no turn starts after the stop');
    assert.equal(children.history.records.get(stopped)?.guidance[0].state, 'undelivered');
  } finally { await children.close(); removeDir(dir); }
});

test('a stopped agent\'s report says who stopped it and that tell resumes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-stop-report-'));
  const reports: string[] = [];
  const { children, asked, memory } = await busyChildren(dir, reports);
  const report = (id: string) => reports.findLast(r => r.startsWith(`[${id}]`));
  try {
    const [busy, idle] = await children.spawn([{ task: 'busy' }, { task: 'idle' }], dir);
    const [boss] = await children.spawn([{ task: 'boss' }], dir);
    const [worker] = await children.spawn([{ task: 'worker' }], dir, undefined, boss);
    await until(() => asked.length === 4);
    await children.stop(busy);
    await until(() => report(busy) !== undefined);
    assert.match(report(busy)!, new RegExp(`^\\[${busy}\\] Stopped by the user\\. .*do not redo or delegate this task again unless they ask\\. .*tell resumes it`), 'Ctrl+X reads as the user\'s choice, not a failure');
    assert.match(await children.tell(busy, 'Carry on.'), /resumed it/);
    await until(() => report(busy) === `[${busy}] Now doing: Carry on.`);

    await children.stop(boss);
    await until(() => report(boss) !== undefined && children.history.records.get(worker)?.state === 'stopped');
    assert.match(report(boss)!, /Stopped by the user\./);
    assert.match(children.history.records.get(worker)?.report ?? '', /^Stopped because the agent that started it stopped or ended\./, 'a descendant records why it stopped');

    assert.equal(await children.interrupt(idle), 'paused');
    await until(() => children.history.records.get(idle)?.state === 'paused');
    await children.close();
    const closed = memory.root.filter(e => e.kind === 'work' && e.text.startsWith(`[${idle}]`)).map(e => withoutFullChat(e.text));
    assert.equal(closed.length, 1);
    assert.match(closed[0], /^\[\w+\] Stopped because Pi closed or reloaded while it waited for the user\. It is not resumed on its own; .*tell resumes it/, 'a paused run Pi stops on close says so, since it is not resumed on its own');
  } finally { await children.close(); removeDir(dir); }
});

test('a child still at work when its parent\'s run throws is stopped, and its report says its parent ended', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-stop-parent-'));
  const reports: string[] = [];
  const { children, asked } = await busyChildren(dir, reports);
  try {
    const [boss] = await children.spawn([{ task: 'boss' }], dir);
    const [worker] = await children.spawn([{ task: 'worker' }], dir, undefined, boss);
    await until(() => asked.length === 2);
    children.live(boss)!.session.prompt = async () => { throw new Error('boom'); };
    await children.tell(boss, 'Go on.', 'user');
    assert.equal(await children.interrupt(boss), 'continued');
    await until(() => !children.active);
    assert.equal(children.history.records.get(boss)?.state, 'failed');
    assert.equal(children.history.records.get(worker)?.state, 'stopped');
    assert.match(children.history.records.get(worker)?.report ?? '', /^Stopped because the agent that started it stopped or ended\./, 'not taken for a user stop');
  } finally { await children.close(); removeDir(dir); }
});

test('a run stopped while its next request throws still reports its last message under the stop text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-stop-throw-'));
  const reports: string[] = [];
  const { children, asked } = await busyChildren(dir, reports);
  try {
    const [id] = await children.spawn([{ task: 'busy' }], dir);
    await until(() => asked.length === 1);
    const session = children.live(id)!.session;
    let before: string | undefined;
    session.prompt = async () => { before = session.getLastAssistantText(); await children.stop(id); throw new Error('boom'); };
    await children.tell(id, 'Go on.', 'user');
    assert.equal(await children.interrupt(id), 'continued');
    await until(() => !children.active);
    assert.equal(children.history.records.get(id)?.state, 'stopped');
    assert.ok(before);
    assert.equal(reports.at(-1), `[${id}] Stopped by the user. They ended it on purpose, so it did not fail: do not redo or delegate this task again unless they ask. Its chat is kept, so tell resumes it where it stopped.\n\nIts last message before the stop:\n${before}`);
  } finally { await children.close(); removeDir(dir); }
});

test('the user can take their newest queued message back; the rest stays queued in order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-withdraw-'));
  const { children, asked } = await busyChildren(dir, []);
  try {
    const [id] = await children.spawn([{ task: 'busy' }], dir);
    await until(() => asked.length === 1);
    await children.tell(id, 'First.', 'user');
    await children.tell(id, 'Second.', 'user');
    await children.tell(id, 'Main agent note.');
    assert.equal(children.withdraw(id), 'Second.', "the user's newest, never the main agent's");
    assert.deepEqual(children.history.records.get(id)?.guidance.map(g => g.text), ['First.', 'Main agent note.']);
    const session = children.live(id)!.session;
    await until(() => session.getSteeringMessages().length === 2);
    assert.deepEqual(session.getSteeringMessages(), ['First.', 'Main agent note.']);
  } finally { await children.close(); removeDir(dir); }
});

test('taking back a message whose text is queued twice keeps the queue and its records in the same order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-withdraw-twice-'));
  const { children, asked } = await busyChildren(dir, []);
  try {
    const [id] = await children.spawn([{ task: 'busy' }], dir);
    await until(() => asked.length === 1);
    await children.tell(id, 'Run tests.', 'user');
    await children.tell(id, 'Update code first.');
    await children.tell(id, 'Run tests.');
    assert.equal(children.withdraw(id), 'Run tests.');
    const session = children.live(id)!.session;
    await until(() => session.getSteeringMessages().length === 2);
    assert.deepEqual(children.history.records.get(id)?.guidance.map(g => g.text), [...session.getSteeringMessages()]);
  } finally { await children.close(); removeDir(dir); }
});

test('an interrupt right after taking a message back delivers each remaining message once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-withdraw-interrupt-'));
  const reports: string[] = [];
  const { children, asked } = await busyChildren(dir, reports);
  try {
    const [id] = await children.spawn([{ task: 'busy' }], dir);
    await until(() => asked.length === 1);
    for (const text of ['A.', 'B.', 'C.']) await children.tell(id, text, 'user');
    assert.equal(children.withdraw(id), 'C.');
    assert.equal(await children.interrupt(id), 'continued');
    await until(() => reports.length === 1);
    assert.match(reports[0], /Now doing: Interrupted by the user:\n\nA\.\n\nB\.$/);
    assert.deepEqual(asked.at(-1)?.filter(text => text.includes('B.')).length, 1, 'B arrives once, not also as steering');
  } finally { await children.close(); removeDir(dir); }
});

test('deleting a running agent stops it and the agents it started, delivers its report, then removes their files for good', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-delete-'));
  const reports: string[] = [];
  const { children, asked, memory } = await busyChildren(dir, reports);
  const deleted = () => memory.root.filter(e => e.kind === 'work' && e.text.endsWith('deleted by the user')).map(e => e.text);
  try {
    const [boss, done] = await children.spawn([{ task: 'boss' }, { task: 'done' }], dir);
    const [worker] = await children.spawn([{ task: 'worker' }], dir, undefined, boss);
    await until(() => asked.length === 3);
    const files = (id: string) => [join(dir, 'profile', 'runs', `${id}.optchat.json`), children.history.records.get(id)!.sessionFile!];
    const doomed = [...files(boss), ...files(worker)];
    assert.ok(doomed.every(file => existsSync(file)));
    await children.remove(boss);
    assert.ok(!children.live(boss) && !children.live(worker), 'both stopped');
    assert.deepEqual(reports, [`[${boss}] Deleted by the user while it was working. The user dropped this task on purpose: do not redo it or delegate it again unless they ask.`],
      'the report still reached the main agent, and says the task was dropped on purpose');
    assert.ok(!children.history.records.has(boss) && !children.history.records.has(worker));
    assert.deepEqual(deleted(), [], 'its report says so: nothing more is logged');
    assert.ok(doomed.every(file => !existsSync(file)), 'metadata and transcripts are gone');
    await assert.rejects(children.tell(boss, 'Come back.'), /No running subagent/);

    await children.stop(done);
    await until(() => !children.active);
    const finished = files(done);
    await children.remove(done);
    assert.ok(finished.every(file => !existsSync(file)));
    assert.equal(reports.length, 2, 'a finished run is deleted without another report');
    assert.deepEqual(deleted(), [`[${done}] deleted by the user`], 'so memory hears of it right away, without a turn');


    const [again] = await children.spawn([{ task: 'again' }], dir);
    await until(() => asked.length === 4);
    await children.stop(again);
    await until(() => !children.active);
    const resumed = children.tell(again, 'One more thing.');
    await children.remove(again);
    await resumed.catch(() => {});
    assert.match(reports.at(-1) ?? '', new RegExp(`^\\[${again}\\] Deleted by the user while it was working`));
    assert.deepEqual(deleted(), [`[${done}] deleted by the user`], 'not logged a second time');
    assert.equal(new RunHistory(join(dir, 'profile')).records.size, 0, 'nothing comes back at the next start');
  } finally { await children.close(); removeDir(dir); }
});

test('deleting a parent while its child is still being deleted finishes both deletes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-delete-overlap-'));
  const { children, asked } = await busyChildren(dir, []);
  try {
    const [boss] = await children.spawn([{ task: 'boss' }], dir);
    const [worker] = await children.spawn([{ task: 'worker' }], dir, undefined, boss);
    await until(() => asked.length === 2);

    const stop = children.stop.bind(children);
    let release = () => {}, stalled = false;
    children.stop = async id => { if (id === worker && !stalled) { stalled = true; await new Promise<void>(resolve => { release = resolve; }); } return stop(id); };
    const first = children.remove(worker);
    await until(() => stalled);
    await children.remove(boss);
    await assert.rejects(children.tell(worker, 'Come back.'), /being deleted/, 'the child stays marked while its own delete runs');
    release();
    await first;
    assert.equal(children.history.records.size, 0);
  } finally { await children.close(); removeDir(dir); }
});

test('a tell that arrives while an agent is being deleted does not resume it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-delete-tell-'));
  let told: Promise<string> | undefined;
  const { children, asked } = await busyChildren(dir, [], { onReport: text => { told ??= children.tell(text.slice(1, 9), 'One more thing.'); } });
  try {
    const [id] = await children.spawn([{ task: 'busy' }], dir);
    await until(() => asked.length === 1);
    await children.remove(id);
    assert.ok(told, 'the main agent answered the stop report while the deletion waited for it');
    await assert.rejects(told, /being deleted/);
    assert.ok(!children.active && !children.history.records.has(id));
    assert.equal(asked.length, 1, 'the run never started another turn');
  } finally { await children.close(); removeDir(dir); }
});

test('with grouped reports, deleting one child of a spawn still lets its siblings report together', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-delete-group-'));
  const reports: string[] = [];
  const { children, asked } = await busyChildren(dir, reports, { settings: () => ({ ...nested(), groupReports: true }) });
  try {
    const [a, b] = /^Started: (.+?)\./.exec(await children.start([{ task: 'a' }, { task: 'b' }], dir))![1].split(', ');
    await until(() => asked.length === 2);
    await children.remove(a);
    assert.deepEqual(reports, [], 'held until the sibling finishes');
    await children.tell(b, 'Wrap up.', 'user');
    assert.equal(await children.interrupt(b), 'continued');
    await until(() => !children.active);
    assert.equal(reports.length, 1);
    assert.match(reports[0], new RegExp(`^\\[${a}\\] .*\\n\\n\\[${b}\\] `, 's'), 'the deleted child\'s stop report is in the batch');
  } finally { await children.close(); removeDir(dir); }
});

test('with grouped reports, a child the user pauses lets its siblings report together, and reports on its own later', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-pause-group-'));
  const reports: string[] = [];
  const { children, asked } = await busyChildren(dir, reports, { settings: () => ({ ...nested(), groupReports: true }) });
  try {
    const [a, b] = /^Started: (.+?)\./.exec(await children.start([{ task: 'a' }, { task: 'b' }], dir))![1].split(', ');
    await until(() => asked.length === 2);
    assert.equal(await children.interrupt(a), 'paused');
    await until(() => children.history.records.get(a)?.state === 'paused');
    await children.tell(b, 'Wrap up.', 'user');
    assert.equal(await children.interrupt(b), 'continued');
    await until(() => reports.length > 0);
    assert.deepEqual(reports, [`[${a}] Interrupted by the user; it waits for their next message, so no report until then.\n\n[${b}] Now doing: Interrupted by the user:\n\nWrap up.`],
      'the paused child\'s note takes its place in the batch, so its sibling\'s report is not held');
    await children.tell(a, 'Carry on.', 'user');
    await until(() => !children.active);
    assert.deepEqual(reports.slice(1), [`[${a}] Now doing: Carry on.`], 'resumed by the user, it reports on its own');


    const [boss] = await children.spawn([{ task: 'boss' }], dir);
    await until(() => asked.length === 5);
    const [x, y] = await children.spawn([{ task: 'x' }, { task: 'y' }], dir, undefined, boss);
    await until(() => asked.length === 7);
    await children.tell(boss, 'Wait for them.', 'user');
    assert.equal(await children.interrupt(boss), 'continued');
    await children.tell(y, 'Wrap up.', 'user');
    assert.equal(await children.interrupt(y), 'continued');
    await until(() => children.history.records.get(y)?.state === 'completed' && children.history.records.get(boss)?.state === 'waiting');
    assert.equal(await children.interrupt(x), 'paused');
    await until(() => asked.some(typed => typed.at(-1)?.startsWith(`[${x}] Interrupted by the user`)));
    assert.match(asked.at(-1)!.at(-1)!, new RegExp(`^\\[${x}\\] Interrupted by the user.*\\n\\n\\[${y}\\] Now doing: `, 's'));
  } finally { await children.close(); removeDir(dir); }
});

test('a connected run whose handoff has not been delivered is kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-delete-handoff-'));
  const { children } = await busyChildren(dir, []);
  try {
    children.history.save({ id: 'window', task: 'talk', cwd: dir, model: 'test', thinking: 'high', parentSession: '', depth: 1, started: 1, ended: 2,
      state: 'interrupted', connected: true, handoff: { reason: 'disconnected' }, guidance: [] });
    await assert.rejects(children.remove('window'), /handoff has not reached the main agent/);
    assert.ok(existsSync(join(dir, 'profile', 'runs', 'window.optchat.json')));
  } finally { await children.close(); removeDir(dir); }
});

async function quickChildren(dir: string, memory = new Memory(join(dir, 'profile'), async input => input.source.slice(0, 100), () => {}), extra: { report?: (text: string) => Promise<void>; settings?: () => Partial<Settings> } = {}) {
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple: model => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp: Date.now(), usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  return new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    extra.report ?? (async () => {}), () => {}, join(dir, 'profile'), { settings: extra.settings ?? nested, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
}

test('router mode refuses an oversized dispatch and gives the main agent a bounded report; without it both are unchanged', { timeout: 60_000 }, async () => {
  const reports: string[] = [];
  const routerDir = mkdtempSync(join(tmpdir(), 'optchat-router-'));
  const router = await quickChildren(routerDir, undefined, { report: async text => { reports.push(text); }, settings: () => ({ routerMode: true, subagentLevels: 1, maxAgents: 8 }) });
  try {
    await assert.rejects(router.spawn([{ task: 'x'.repeat(HANDOFF_MAX_BYTES + 1) }], routerDir), HandoffTooLarge);
    await router.spawn([{ task: 'quick' }], routerDir);
    await until(() => reports.length > 0);
    assert.match(reports[0], /^\[handoff /);
    assert.match(reports[0], /summary:\ndone/);
    assert.match(reports[0], /pointers:\n- run: /);
    assert.ok(Buffer.byteLength(reports[0]) <= HANDOFF_MAX_BYTES, 'the report stays within the handoff cap');
  } finally { await router.close(); removeDir(routerDir); }
  const plainDir = mkdtempSync(join(tmpdir(), 'optchat-plain-'));
  const plain = await quickChildren(plainDir, undefined, { report: async text => { reports.push(text); } });
  try {
    const ids = await plain.spawn([{ task: 'x'.repeat(HANDOFF_MAX_BYTES + 1) }], plainDir);
    assert.equal(ids.length, 1, 'outside router mode the same long task is started, as before');
    await until(() => reports.length > 1);
    assert.doesNotMatch(reports[1], /^\[handoff /);
  } finally { await plain.close(); removeDir(plainDir); }
});

test('close() does not wait for a spawn that is still waiting for memory to be summarized', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-close-settling-'));

  const memory = new Memory(join(dir, 'profile'), (_, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('closed')))), () => {});
  const children = await quickChildren(dir, memory);
  try {
    memory.append('user', 'large message '.repeat(100));
    const refused = assert.rejects(children.spawn([{ task: 'quick' }], dir), /Memory wait cancelled/);
    await until(() => children.active);
    const closed = await Promise.race([children.close().then(() => true), new Promise<boolean>(resolve => { setTimeout(resolve, 2000, false).unref(); })]);
    assert.ok(closed, 'close() is still waiting for the spawn');
    await memory.close();
    await refused;
  } finally { await memory.close(); await children.close(); removeDir(dir); }
});

test('a task cwd may start with ~ or be relative to the spawning agent; a missing one is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-cwd-'));
  // external: Node os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
  const sandboxHome = join(dir, 'home'), saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  mkdirSync(join(sandboxHome, 'project'), { recursive: true });
  mkdirSync(join(dir, 'main', 'sub'), { recursive: true });
  const children = await quickChildren(dir);
  try {
    process.env.HOME = process.env.USERPROFILE = sandboxHome;
    const [home, relative] = await children.spawn([{ task: 'home', cwd: '~/project' }, { task: 'relative', cwd: 'sub' }], join(dir, 'main'));
    assert.equal(children.live(home)?.info.cwd, join(sandboxHome, 'project'));
    assert.equal(children.live(relative)?.info.cwd, join(dir, 'main', 'sub'));
    await assert.rejects(children.spawn([{ task: 'typo', cwd: '~/projcet' }], join(dir, 'main')), /No such directory/);
    await until(() => !children.active);
  } finally {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await children.close(); removeDir(dir);
  }
});

test('a broken package.json above an installed extension does not block spawning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-manifest-'));
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? '';
  mkdirSync(join(agentDir, 'extensions'), { recursive: true });
  writeFileSync(join(agentDir, 'extensions', 'web.js'), `export default (pi) => pi.registerTool({ name: 'installed_web', label: 'w', description: 'w', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }) });\n`);
  writeFileSync(join(agentDir, 'package.json'), '{ "name": "half-written",');
  const children = await quickChildren(dir);
  try {
    const [id] = await children.spawn([{ task: 'inspect tools' }], dir);
    assert.ok(children.live(id)?.session.getAllTools().some(t => t.name === 'installed_web'));
    await until(() => !children.active);
  } finally {
    await children.close(); removeDir(dir);
    rmSync(join(agentDir, 'package.json'), { force: true }); removeDir(join(agentDir, 'extensions'));
  }
});

test('a child on a model priced higher past a prompt size gets the focused history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-tier-'));
  const memory = new Memory(join(dir, 'profile'), async input => input.source.slice(0, 100), () => {});
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const cost = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 }, firstPrompt = new Map<string, string>();
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [
      { id: 'flat', name: 'Flat price', reasoning: false, input: ['text'], cost, contextWindow: 1_000_000, maxTokens: 1000 },
      { id: 'tiered', name: 'Tiered price', reasoning: false, input: ['text'], cost: { ...cost, tiers: [{ inputTokensAbove: 100_000, input: 5, output: 10, cacheRead: 0.5, cacheWrite: 5 }] }, contextWindow: 1_000_000, maxTokens: 1000 },
    ],
    streamSimple: (model, context) => {
      firstPrompt.set(model.id, textContent(context.messages.find(m => m.role === 'user')?.content));
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp: Date.now(), usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  let model = 'flat';
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model, thinking: 'minimal' }), () => '',
    async () => {}, () => {}, join(dir, 'profile'), { settings: nested, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  try {
    for (let i = 0; i < 60; i++) memory.append('user', `history line ${i} `.repeat(30));
    await children.spawn([{ task: 'flat' }], dir);
    await until(() => firstPrompt.has('flat'));
    model = 'tiered';
    await children.spawn([{ task: 'tiered' }], dir);
    await until(() => firstPrompt.has('tiered'));
    assert.ok(!firstPrompt.get('flat')!.includes('[Focused child history'), 'a flat-priced child keeps the full view');
    assert.match(firstPrompt.get('tiered')!, /^\[Focused child history: \d+ older lines omitted/, 'a tiered child gets the focused view');
    assert.ok(firstPrompt.get('flat')!.length > 20_000 && firstPrompt.get('tiered')!.length < 25_000, 'the focused view fits its 24 KB budget');
    await until(() => !children.active);
  } finally { await children.close(); await memory.close(); removeDir(dir); }
});

test('a tier that lies past the child budget leaves the child on the full history; a binding tier compacts at its budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-tier-'));
  const memory = new Memory(join(dir, 'profile'), async input => input.source.slice(0, 100), () => {});
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const cost = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 }, firstPrompt = new Map<string, string>(), reserve = new Map<string, number>();
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [

      { id: 'haiku-like', name: 'Haiku-like', reasoning: false, input: ['text'], cost: { ...cost, tiers: [{ inputTokensAbove: 100_000, input: 5, output: 10, cacheRead: 0.5, cacheWrite: 5 }] }, contextWindow: 1_000_000, maxTokens: 128_000 },

      { id: 'luna-like', name: 'Luna-like', reasoning: false, input: ['text'], cost: { ...cost, tiers: [{ inputTokensAbove: 272_000, input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite: 0.5 }] }, contextWindow: 272_000, maxTokens: 128_000 },
    ],
    streamSimple: (model, context) => {
      firstPrompt.set(model.id, textContent(context.messages.find(m => m.role === 'user')?.content));
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp: Date.now(), usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  let model = 'haiku-like';
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model, thinking: 'minimal' }), () => '',
    async () => {}, () => {}, join(dir, 'profile'), { settings: () => ({ ...nested(), refreshAt: 0.3 }),
      createSession: options => {
        const { model: created, settingsManager } = options ?? {};
        if (created && settingsManager) reserve.set(created.id, settingsManager.getCompactionReserveTokens(created));
        return createAgentSession({ ...options, modelRuntime: runtime });
      } });
  try {
    for (let i = 0; i < 60; i++) memory.append('user', `history line ${i} `.repeat(30));
    await children.spawn([{ task: 'haiku' }], dir);
    await until(() => firstPrompt.has('haiku-like'));
    model = 'luna-like';
    await children.spawn([{ task: 'luna' }], dir);
    await until(() => firstPrompt.has('luna-like'));
    assert.match(firstPrompt.get('haiku-like')!, /^\[Focused child history: \d+ older lines omitted/, 'the Haiku-like child gets the focused view');
    assert.ok(!firstPrompt.get('luna-like')!.includes('[Focused child history') && firstPrompt.get('luna-like')!.length > 20_000, 'the gpt-6-luna-like child keeps the full view');
    assert.equal(1_000_000 - reserve.get('haiku-like')!, 90_000, 'the Haiku-like child compacts at 90,000 tokens');
    assert.equal(272_000 - reserve.get('luna-like')!, 129_600, 'the gpt-6-luna-like child compacts at 129,600 tokens with refreshAt 0.3');
    await until(() => !children.active);
  } finally { await children.close(); await memory.close(); removeDir(dir); }
});

test('a ~\\ task cwd is the home directory on Windows only', () => {
  assert.equal(taskDirectory('/base', '~\\project', true), resolve('/base', `${homedir()}\\project`));
  assert.equal(taskDirectory('/base', '~\\project', false), resolve('/base', '~\\project'), 'a POSIX backslash is a literal character');
  assert.equal(taskDirectory('/base', '~/project', false), join(homedir(), 'project'));
});

test('batch launch opens child sessions concurrently up to BATCH_OPEN_CONCURRENCY and records per-child open timings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-concurrent-open-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple: (model) => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp: Date.now(), usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  let inFlight = 0, peakInFlight = 0;
  const openDelayMs = 80;
  const timings: AgentTiming[] = [];
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async () => {}, () => {}, dir, {
      settings: nested,
      onTiming: event => timings.push(event),
      createSession: async options => {
        inFlight++;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        try {
          await new Promise(resolve => setTimeout(resolve, openDelayMs));
          return await createAgentSession({ ...options, modelRuntime: runtime });
        } finally { inFlight--; }
      },
    });
  try {
    const tasks = Array.from({ length: 8 }, (_, i) => ({ task: `worker ${i}` }));
    const started = performance.now();
    const ids = await children.spawn(tasks, dir);
    const elapsed = performance.now() - started;
    assert.equal(ids.length, 8);
    assert.equal(peakInFlight, BATCH_OPEN_CONCURRENCY, 'concurrency reaches and stays bounded at BATCH_OPEN_CONCURRENCY');
    assert.ok(elapsed < openDelayMs * 6, `expected concurrent batch open (${elapsed.toFixed(0)}ms) to be faster than serial (${openDelayMs * 8}ms)`);
    const openEvents = timings.filter(event => event.phase === 'open');
    assert.equal(openEvents.length, 8);
    assert.deepEqual(openEvents.map(event => event.runId).toSorted(), ids.toSorted());
    for (const event of openEvents) assert.ok((event.durationMs ?? 0) >= openDelayMs * 0.8, 'each child records its own open duration');
    await until(() => !children.active);
  } finally { await children.close(); await memory.close(); removeDir(dir); }
});

test('batch launch preserves input task order even when later children finish opening first', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-concurrent-order-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const asked: string[] = [];
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [
      { id: 'm0', name: 'Model 0', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 },
      { id: 'm1', name: 'Model 1', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 },
      { id: 'm2', name: 'Model 2', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 },
      { id: 'm3', name: 'Model 3', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 },
    ],
    streamSimple: (model, context) => {
      asked.push(`${model.id}:${textContent(context.messages.at(-1)?.content ?? '').split('Your task:\n').at(-1) ?? ''}`);
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp: Date.now(), usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  const delays: Record<string, number> = { m0: 120, m1: 80, m2: 40, m3: 0 };
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'm0', thinking: 'minimal' }), () => '',
    async () => {}, () => {}, dir, {
      settings: nested,
      createSession: async options => {
        const delay = delays[options?.model?.id ?? 'm0'] ?? 0;
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        return createAgentSession({ ...options, modelRuntime: runtime });
      },
    });
  try {
    let launchedIds: string[] = [];
    const answer = await children.start([
      { task: 'first', model: 'optchat-test/m0' },
      { task: 'second', model: 'optchat-test/m1' },
      { task: 'third', model: 'optchat-test/m2' },
      { task: 'fourth', model: 'optchat-test/m3' },
    ], dir, undefined, undefined, ids => { launchedIds = ids; });
    await until(() => !children.active);
    assert.equal(launchedIds.length, 4);
    assert.deepEqual(launchedIds.map(id => children.history.records.get(id)?.task), ['first', 'second', 'third', 'fourth']);
    assert.match(answer, new RegExp(`Models: ${launchedIds[0]} on optchat-test/m0, ${launchedIds[1]} on optchat-test/m1, ${launchedIds[2]} on optchat-test/m2, ${launchedIds[3]} on optchat-test/m3\\.`));
    assert.deepEqual(asked, ['m0:first', 'm1:second', 'm2:third', 'm3:fourth']);
  } finally { await children.close(); await memory.close(); removeDir(dir); }
});

test('batch launch validates unattended paid-model grants before opening any child session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-prevalidate-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('openrouter', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'paid-model', name: 'Paid model', reasoning: false, input: ['text'], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple() { throw new Error('must never run'); },
  });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple() { throw new Error('must never run'); },
  });
  let opened = 0;
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async () => {}, () => {}, dir, {
      settings: nested,
      unattendedWake: () => true,
      createSession: async options => { opened++; return createAgentSession({ ...options, modelRuntime: runtime }); },
    });
  try {
    await assert.rejects(
      children.spawn([{ task: 'allowed' }, { task: 'blocked', model: 'openrouter/paid-model' }], dir),
      /Unattended wake: a model outside the plan needs an operator grant/,
    );
    assert.equal(opened, 0, 'no sibling session opens when validation fails');
    assert.equal(children.active, false);
    assert.equal(children.history.records.size, 0);
  } finally { await children.close(); await memory.close(); removeDir(dir); }
});

test('batch launch stops dispatching queued opens on failure or abort and rolls back in-flight sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-concurrent-abort-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple() { throw new Error('aborted batch never executes'); },
  });
  let calls = 0, disposed = 0;
  const controller = new AbortController();
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async () => {}, () => {}, dir, {
      settings: nested,
      createSession: async options => {
        const current = ++calls;
        await new Promise(resolve => setTimeout(resolve, current === 1 ? 20 : 80));
        if (current === 1) controller.abort(new Error('caller cancelled'));
        const made = await createAgentSession({ ...options, modelRuntime: runtime });
        const origDispose = made.session.dispose.bind(made.session);
        made.session.dispose = () => { disposed++; origDispose(); };
        return made;
      },
    });
  try {
    const tasks = Array.from({ length: 8 }, (_, i) => ({ task: `queued-${i}` }));
    await assert.rejects(children.spawn(tasks, dir, controller.signal), /caller cancelled/);
    assert.ok(calls <= BATCH_OPEN_CONCURRENCY, `queued opens beyond the initial pool were not dispatched (got ${calls})`);
    assert.equal(disposed, calls, 'every in-flight session settled and was disposed during rollback');
    assert.equal(children.active, false);
    for (const record of children.history.records.values()) assert.equal(record.state, 'failed');
  } finally { await children.close(); await memory.close(); removeDir(dir); }
});
