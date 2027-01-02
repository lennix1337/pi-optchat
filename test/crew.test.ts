import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children, specialistMemoryTool } from '../src/agents.ts';
import type { ModelChoice } from '../src/compactor.ts';
import { Crew, DIGEST_BYTES, type WorkerKind, MEMORY_BYTES, SPECIALIST_VIEW_BYTES, TURN_BYTES, checkContract, crewTool, missingParts, pauseOnApiKey, choicesFor, routeFor } from '../src/crew.ts';
import { quotaOrder, wakeOrder } from '../src/wake-route.ts';
import { Memory, type Compressor } from '../src/memory.ts';
import { quotaPlan } from '../src/quota-health.ts';
import type { RunInfo } from '../src/runs.ts';
import { textContent } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { AREAS, charterOf, removeDir, writeAreas } from './support.ts';
import { faceOf } from '../src/projects.ts';
import type { WorkerCeiling } from '../src/worker-ceiling.ts';

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'optchat-agent-'));

const CONTRACT = 'Goal: rename foo to bar\nAcceptance: tests pass\nEvidence: npm test output\nAuthority: local commits only, no push';

test('routeFor follows the main model\'s provider family and live account, and falls back to the first route', () => {
  assert.deepEqual(routeFor('code', { provider: 'anthropic-account-2' }), { provider: 'anthropic-account-2', model: 'sonnet', thinking: 'medium' });
  assert.deepEqual(routeFor('mechanical', { provider: 'openai-codex' }), { provider: 'openai-codex', model: 'luna', thinking: 'medium' });
  assert.deepEqual(routeFor('hard', { provider: 'anthropic' }), { provider: 'anthropic', model: 'sonnet', thinking: 'high' });
  assert.equal(routeFor('code', { provider: 'google' }).provider, 'anthropic', 'no route for the family: the first one');
  assert.equal(routeFor('code', undefined).model, 'sonnet');
  assert.deepEqual(routeFor('code', { provider: 'openai-codex-account-2' }), { provider: 'openai-codex-account-2', model: 'sol', thinking: 'high' }, 'a Codex manager on a numbered account keeps that account');
  assert.deepEqual(routeFor('code', { provider: 'anthropic' }), { provider: 'anthropic', model: 'sonnet', thinking: 'medium' });
  const custom = { code: [{ provider: 'anthropic', model: 'claude-haiku-5-5', thinking: 'low' as const }] };
  assert.equal(routeFor('code', { provider: 'anthropic' }, custom).model, 'claude-haiku-5-5', 'a profile route replaces the default');
  assert.equal(routeFor('plan', { provider: 'anthropic' }, custom).model, 'sonnet', 'kinds it leaves out keep the default');
});

test('an area is the header of its charter: it gives a repo, a path or a name its specialist, and a folder without one is no area', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-areas-'));
  try {
    const crew = new Crew(join(dir, 'crew'));
    assert.deepEqual(crew.areas(), [], 'no crew folder, no areas');
    writeAreas(dir, [...AREAS, { slug: 'radar', name: 'Radar', repos: ['pi-radar'] }]);
    for (const folder of ['_old', 'pi-optchat', 'no-repos']) mkdirSync(join(dir, 'crew', folder));
    writeFileSync(join(dir, 'crew', '_old', 'charter.md'), charterOf({ name: 'Old', repos: ['old'] }));
    writeFileSync(join(dir, 'crew', 'pi-optchat', 'charter.md'), '# a charter from before the headers');
    writeFileSync(join(dir, 'crew', 'no-repos', 'charter.md'), '---\nname: Nobody\n---\n');
    writeFileSync(join(dir, 'crew', 'harness', 'charter.md'), '---\r\nname: Forja\r\nicon: https://x.invalid/f.png\r\nrepos: pi-*, dotfiles , RipWire\r\n---\r\nOwns the tools.\r\n');
    assert.deepEqual(crew.specialists(), ['dentai', 'genexus18mcp', 'harness', 'radar']);
    assert.deepEqual(crew.areas()[2], { slug: 'harness', name: 'Forja', icon: 'https://x.invalid/f.png', repos: ['pi-*', 'dotfiles', 'RipWire'] });
    assert.deepEqual(faceOf(crew.dir, 'no-repos'), { name: 'Nobody' }, 'a charter without repos is a person with no area');
    const at = (cwd: string) => crew.specialistFor(undefined, cwd);
    assert.equal(at('C:/projetos/dentai-mono/apps/web'), 'dentai');
    assert.equal(at('C:\\projetos\\Genexus18MCP\\worktrees\\fix-1'), 'genexus18mcp');
    assert.equal(at('/home/me/projetos/ripwire'), 'harness');
    assert.equal(at('C:/projetos/pi-radar'), 'radar', 'a whole name wins over a * of another area');
    assert.equal(at('C:/projetos/dotfiles-old'), undefined, 'without a * the name is whole');
    assert.equal(at('C:/projetos/lolidle'), undefined, 'a repo of no area has no specialist');
    assert.equal(at('C:/Users/me'), undefined);
    for (const name of ['harness', 'Forja', 'pi-optchat', 'dotfiles']) assert.equal(crew.specialistFor(name, 'C:/projetos/dentai-mono'), 'harness', name);
    assert.throws(() => crew.check('lolidle'), /"lolidle" is in no area\. Areas: dentai \(dentai\*\); genexus18mcp \(genexus18mcp\*\); harness \(pi-\*, dotfiles, RipWire\); radar \(pi-radar\)\.\nThese folders .* reaches no worker: pi-optchat\./);
    assert.match(crew.brief('code', 'harness'), /<project-charter project="harness">\nOwns the tools\.\n<\/project-charter>/, 'the header is for the program, not the worker');
  } finally { removeDir(dir); }
});

test('a write over its cap says its current and resulting bytes, how many to cut and which lines are longest, and still writes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-cap-'));
  try {
    const crew = new Crew(dir);
    crew.write('dentai', 'memory', '- keep me');
    const lines = Array.from({ length: 12 }, (_, index) => `- line ${index}: ${'a'.repeat(800 + index * 10)}`);
    lines[3] = `- ação: ${'é'.repeat(500)}`;
    lines[11] = `- ${'z'.repeat(2000)}`;
    const text = lines.join('\n');
    const size = Buffer.byteLength(text);
    assert.ok(size > MEMORY_BYTES, `the fixture is over the cap: ${size} B`);
    let message = '';
    try { crew.write('dentai', 'memory', text); } catch (error) { message = (error as Error).message; }
    assert.ok(message.startsWith(`dentai memory would be ${size} B (now 9 B): ${size - MEMORY_BYTES} B over its ${MEMORY_BYTES} B cap. trim stale or duplicated lines, then retry. Nothing was written.`), message);
    const listed = message.split('\n').filter(line => line.startsWith('line '));
    assert.deepEqual(listed.map(line => line.slice(0, line.indexOf(':'))), ['line 12', 'line 4', 'line 11'], 'the three longest lines, numbered from 1, longest first');
    assert.equal(listed[0], `line 12: 2002 B: - ${'z'.repeat(58)}`);
    assert.equal(listed[1], `line 4: ${Buffer.byteLength(lines[3])} B: - ação: ${'é'.repeat(52)}`, 'UTF-8 bytes counted, the excerpt cut at 60 characters');
    assert.equal(crew.read('dentai', 'memory'), '- keep me\n', 'a refused write leaves the old memory');
  } finally { removeDir(dir); }
});

test('a worker task must be a contract: the four parts, as headings or labels, in English or Portuguese', () => {
  assert.deepEqual(missingParts(CONTRACT), []);
  assert.deepEqual(missingParts('## Objetivo\nx\n## Critério de aceite\ny\n- **Prova:** z\nAutoridade: nenhuma'), []);
  assert.deepEqual(missingParts('Fix the login bug and run the tests'), ['goal', 'acceptance', 'evidence', 'authority']);
  assert.throws(() => checkContract('Goal: x\nAcceptance: y'), /add "Evidence:", "Authority:".*Nothing was started/);
});

test('the crew keeps charters and memories under their caps, and briefs workers from them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-'));
  try {
    const crew = new Crew(dir);
    crew.write('dentai', 'charter', charterOf({ name: 'Dara', repos: ['dentai*'] }, 'DentAI: Next.js + Hono; deploy is the operator\'s.'));
    crew.write('dentai', 'memory', '- build: pnpm turbo build\n- trap: Stripe webhooks need the raw body');
    assert.throws(() => crew.write('dentai', 'memory', 'x'.repeat(MEMORY_BYTES + 1)), /over its 10240 B cap.*Nothing was written/);
    assert.match(crew.read('dentai', 'memory'), /raw body/, 'a refused write leaves the old memory');
    const brief = crew.brief('code', 'dentai');
    assert.match(brief, /\[Worker brief\] You are a worker of the manager[\s\S]*\[This run\] You are a code worker[^\n]*Your name is Dara/);
    assert.match(brief, /<project-charter project="dentai">\nDentAI: Next\.js/);
    assert.match(brief, /Stripe webhooks need the raw body/);
    assert.match(brief, /yours to keep, with specialist_memory[\s\S]*Never change a line marked \(operator\)[\s\S]*<project-charter/);
    assert.match(brief, /You are a code worker\. Before you open or search any code, ask the ripwire tool/);
    assert.doesNotMatch(crew.brief('mechanical', undefined), /ripwire/i, 'it has no ripwire tool');
    assert.doesNotMatch(brief, /You are a scout/);
    assert.match(crew.brief('plan', undefined), /You are a scout: read and investigate, change nothing but your memory/);
    assert.doesNotMatch(crew.brief('mechanical', undefined), /project-memory|yours to keep/);
  } finally { removeDir(dir); }
});

test('a crew write that would drop most of a charter is refused unless shrink is set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-shrink-'));
  try {
    writeAreas(dir);
    const crew = new Crew(join(dir, 'crew')), tool = crewTool(() => crew);
    const run = (args: Parameters<typeof tool.execute>[1]) => tool.execute('id', args);
    const header = { name: 'Forja', repos: ['pi-*'] }, old = charterOf(header, Array.from({ length: 60 }, (_, i) => `- line ${i} with some durable detail`).join('\n')), short = charterOf(header, '- trimmed on purpose');
    crew.write('harness', 'charter', old);
    await assert.rejects(run({ action: 'write', project: 'harness', part: 'charter', text: short }), /would drop .* of .* B.*Read it first.*edit.*shrink/s);
    assert.equal(crew.read('harness', 'charter').trim(), old.trim(), 'a refused write leaves the old charter');
    await run({ action: 'write', project: 'harness', part: 'charter', text: short, shrink: true });
    assert.equal(crew.read('harness', 'charter').trim(), short.trim());
  } finally { removeDir(dir); }
});

test('the crew tool lists, reads and replaces parts, and refuses a write without its project', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-tool-'));
  try {
    writeAreas(dir);
    const crew = new Crew(join(dir, 'crew')), tool = crewTool(() => crew);
    const text = async (args: Parameters<typeof tool.execute>[1]) => (await tool.execute('id', args)).content[0].text;
    assert.equal(await text({ action: 'write', project: 'harness', part: 'memory', text: '- gates: npm run verify' }), 'Wrote harness memory: 23/10240 B.');
    assert.equal(await text({ action: 'read', project: 'harness' }), '- gates: npm run verify');
    assert.match(await text({ action: 'list' }), /harness \(Forja; pi-\*, dotfiles, ripwire; #harness\): charter \d+ B, memory 24 B, written 0\.0 d ago/);
    await assert.rejects(tool.execute('id', { action: 'write', part: 'memory', text: 'x' }), /needs project/);
  } finally { removeDir(dir); }
});

test('a memory file stamped slightly ahead of the clock reads as 0.0 days old, never negative', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-age-'));
  try {
    const crew = new Crew(dir);
    crew.write('harness', 'memory', '- x');
    const ahead = new Date(Date.now() + 5_000);
    utimesSync(join(dir, 'harness', 'memory.md'), ahead, ahead);
    assert.equal(crew.age('harness'), 0);
  } finally { removeDir(dir); }
});

test('manager mode adds no delegation reminder to tool results and has no setting for one', async () => {
  const crewModule = await import('../src/crew.ts');
  assert.equal('registerDelegationNudge' in crewModule, false);
  assert.equal('NUDGE' in crewModule, false);
  assert.equal('delegateAfter' in (await import('../src/settings.ts')).SETTINGS, false);
});


async function crewHarness(options: { quota?: unknown; ceiling?: () => WorkerCeiling; reasoning?: boolean; providers?: Record<string, string[]>; route?: (kind: WorkerKind) => ModelChoice; compress?: Compressor; appendix?: (cwd: string) => Promise<string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-agents-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  memory.append('user', 'CHAT_SENTINEL_42');
  const prompts = new Map<string, string>(), tools = new Map<string, string[]>(), reports: string[] = [], control: { reply: string; hold?: Promise<void> } = { reply: 'done' };
  const compressions = { count: 0 };
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const model = (id: string) => ({ id, name: id, reasoning: !!options.reasoning, input: ['text' as const], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 }, contextWindow: 100000, maxTokens: 1000 });
  const synthetic = (models: string[]) => ({
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions' as const, models: models.map(model),
    streamSimple(m: { id: string; api: string; provider: string }, context: { messages: { role: string; content: unknown; toolsAdded?: { name: string }[] }[]; tools?: { name: string }[] }) {
      const stream = createAssistantMessageEventStream();
      const initial = textContent(context.messages.find(x => x.role === 'user')?.content);
      prompts.set(`${m.id}:${initial.split('Your task:\n').at(-1)}`, initial);
      tools.set(`${m.id}:${initial.split('Your task:\n').at(-1)}`, [...context.tools ?? [], ...context.messages.flatMap(x => x.toolsAdded ?? [])].map(tool => tool.name));
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: control.reply }], api: m.api, provider: m.provider, model: m.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      void (control.hold ?? Promise.resolve()).then(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  runtime.registerProvider('optchat-test', synthetic(['child', 'worker']) as never);
  for (const [provider, models] of Object.entries(options.providers ?? {})) runtime.registerProvider(provider, synthetic(models) as never);
  writeAreas(dir);
  const crew = new Crew(join(dir, 'crew'), { compress: options.compress ?? (async input => { compressions.count++; return input.source.slice(0, 100); }) });
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async text => { reports.push(text); }, () => {}, dir,
    { route: options.route ?? (() => ({ provider: 'optchat-test', model: 'worker', thinking: 'minimal' })), crew, appendix: options.appendix, ceiling: options.ceiling, quotaState: () => options.quota, ...options.quota ? { kindRoutes: (kind: WorkerKind) => choicesFor(kind) } : {}, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  const done = async (...ids: string[]) => { for (const id of ids) await (children as any).running.get(id)?.completion; };
  return { dir, memory, prompts, tools, reports, control, crew, compressions, children, done, close: async () => { await children.close(); await crew.closeAll(); await memory.close(); removeDir(dir); } };
}

test('contract workers start from their project brief on their kind\'s model; plain subagents keep the chat view; the watcher reports a silent child once', async () => {
  const { dir, memory, prompts, reports, crew, children } = await crewHarness();
  crew.write('harness', 'memory', '- HARNESS_MEMORY_LINE');
  try {
    await assert.rejects(children.spawn([{ task: 'Fix it', kind: 'code' }], dir), /is a contract/);
    assert.equal(children.history.records.size, 0, 'a refused contract starts nothing');
    const [worker, plain] = await children.spawn([{ task: CONTRACT, kind: 'code', project: 'harness' }, { task: 'plain task' }], dir);
    await (children as any).running.get(worker)?.completion; await (children as any).running.get(plain)?.completion;
    const workerPrompt = prompts.get(`worker:${CONTRACT}`)!, plainPrompt = prompts.get('child:plain task')!;
    assert.ok(workerPrompt, 'the code worker ran on its route\'s model');
    assert.match(workerPrompt, /\[Worker brief\][\s\S]*HARNESS_MEMORY_LINE/);
    assert.doesNotMatch(workerPrompt, /CHAT_SENTINEL_42/, 'a worker never gets the manager\'s chat');
    assert.match(plainPrompt, /CHAT_SENTINEL_42/);
    assert.equal(children.history.records.get(worker)?.kind, 'code');
    assert.equal(children.history.records.get(worker)?.project, 'harness');

    const silent = { info: { id: 'silent1', state: 'running', model: 'optchat-test/worker', kind: 'code' }, updated: Date.now() - 20 * 60_000, tools: new Map([['t', { name: 'bash', args: {}, started: 0 }]]) };
    (children as any).running.set('silent1', silent);
    assert.deepEqual(await children.checkStalls(), ['silent1']);
    assert.match(reports.at(-1)!, /\[silent1\] Watcher: no activity for 20 min while its bash call runs \(optchat-test\/worker, code worker\)/);
    assert.deepEqual(await children.checkStalls(), [], 'reported once');
    silent.updated = Date.now();
    assert.deepEqual(await children.checkStalls(), []);
    silent.updated = Date.now() - 20 * 60_000;
    assert.deepEqual(await children.checkStalls(), ['silent1'], 'reported again after it showed activity');
    (children as any).running.delete('silent1');
  } finally { await children.close(); await crew.closeAll(); await memory.close(); removeDir(dir); }
});

test('a code worker report carries the git appendix after its text and before the chat pointer; other runs and a failing appendix never lose the report', async () => {
  const asked: string[] = [];
  let mode: 'text' | 'throws' = 'text';
  const { dir, reports, children, done, close } = await crewHarness({ appendix: async cwd => { asked.push(cwd); if (mode === 'throws') throw new Error('git is gone'); return '[git] branch feat/x: 1 commit ahead of origin/main'; } });
  try {
    const [worker, plain] = await children.spawn([{ task: CONTRACT, kind: 'code', project: 'harness' }, { task: 'plain task' }], dir);
    await done(worker!, plain!);
    const mine = reports.find(text => text.startsWith(`[${worker}]`))!, other = reports.find(text => text.startsWith(`[${plain}]`));
    assert.ok(mine?.startsWith(`[${worker}] done\n\n[git] branch feat/x: 1 commit ahead of origin/main\n\nFull chat: zoom`), `the appendix sits between the worker text and the chat pointer: ${mine}`);
    assert.ok(other, 'the plain subagent reported too');
    assert.doesNotMatch(other, /\[git\]/, 'a plain subagent gets no appendix');
    assert.deepEqual(asked, [dir], 'asked once, for the worker cwd');
    mode = 'throws';
    const [again] = await children.spawn([{ task: `${CONTRACT} again`, kind: 'code', project: 'harness' }], dir);
    await done(again!);
    const failed = reports.find(text => text.startsWith(`[${again}]`))!;
    assert.ok(failed.startsWith(`[${again}] done\n\n[git] appendix unavailable: git is gone\n\nFull chat`), `one line saying why: ${failed}`);
  } finally { await close(); }
});

test('a code worker that works in its own worktree is reported with the branch of that worktree, not of the project checkout', async () => {
  const { dir, reports, children, done, control, close } = await crewHarness();
  const repo = mkdtempSync(join(tmpdir(), 'optchat-crew-wt-'));
  const git = (cwd: string, ...args: string[]) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@test.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@test.invalid' } }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); };
  try {
    git(repo, 'init', '-q', '-b', 'main'); writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'seed'); git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const work = join(repo, 'wt', 'job');
    git(repo, 'worktree', 'add', '-q', '-b', 'fix/job', work, 'HEAD');
    writeFileSync(join(work, 'b.txt'), 'b\n'); git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'fix: job');
    let release!: () => void;
    control.hold = new Promise(resolve => { release = resolve; });
    const [worker] = await children.spawn([{ task: CONTRACT, kind: 'code', project: 'harness' }], repo);
    const live = (children as any).running.get(worker!);
    (children as any).observe(live, { type: 'tool_execution_start', toolName: 'bash', toolCallId: 't1', args: { command: 'ls' } });
    assert.equal(children.history.records.get(worker!)?.worktrees, undefined, 'staying in its own checkout records nothing');
    (children as any).observe(live, { type: 'tool_execution_start', toolName: 'edit', toolCallId: 't2', args: { path: join(work, 'b.txt') } });
    assert.deepEqual(children.history.records.get(worker!)?.worktrees, [work.replaceAll('\\', '/')]);
    release(); await done(worker!);
    const report = reports.find(text => text.startsWith(`[${worker}]`))!;
    assert.match(report, /^\[git\] branch fix\/job: 1 commit ahead of origin\/main$/m);
    assert.doesNotMatch(report, /branch main/);
  } finally { await close(); removeDir(repo); void dir; }
});

test('writing a charter creates an area; one without its header, or a write meant for another area, is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-slugs-'));
  try {
    writeAreas(dir);
    const crew = new Crew(join(dir, 'crew')), tool = crewTool(() => crew);
    const text = async (args: Parameters<typeof tool.execute>[1]) => (await tool.execute('id', args)).content[0].text;
    await assert.rejects(tool.execute('id', { action: 'write', project: 'lolidle', part: 'charter', text: '# lolidle' }), /starts with the header.*Nothing was written/s);
    await assert.rejects(tool.execute('id', { action: 'edit', project: 'harness', part: 'charter', edits: [{ oldText: 'name: Forja', newText: '' }] }), /starts with the header/);
    await assert.rejects(tool.execute('id', { action: 'read', project: 'lolidle' }), /is in no area/);
    await assert.rejects(tool.execute('id', { action: 'write', project: 'lolidle', part: 'memory', text: 'x' }), /is in no area/);
    await assert.rejects(tool.execute('id', { action: 'write', project: '../x', part: 'charter', text: charterOf({ name: 'X', repos: ['x'] }) }), /is in no area/);
    assert.match(await text({ action: 'write', project: 'lolidle', part: 'charter', text: charterOf({ name: 'Lola', repos: ['lolidle*'] }) }), /^Wrote lolidle charter/);
    assert.deepEqual(crew.specialists(), ['dentai', 'genexus18mcp', 'harness', 'lolidle']);
    for (const part of ['charter', 'memory'] as const) await assert.rejects(tool.execute('id', { action: 'write', project: 'pi-optchat', part, text: charterOf({ name: 'Pi', repos: ['pi-optchat'] }) }), /"pi-optchat" is in the area harness, and write replaces its whole .*Nothing was written/);
    await text({ action: 'edit', project: 'pi-optchat', append: '- a fact' });
    assert.equal(crew.read('harness', 'memory'), '- a fact\n', 'an edit by repo name goes to its area');
  } finally { removeDir(dir); }
});

test('a worker of a repo in no area runs without a specialist and leaves no folder; an unknown project is refused; a run saved under an old name joins its area', async () => {
  const { dir, crew, children, prompts, done, close } = await crewHarness();
  try {
    const repo = join(dir, 'projetos', 'new-repo'), known = join(dir, 'projetos', 'pi-optchat');
    for (const path of [repo, known]) mkdirSync(path, { recursive: true });
    const [free] = await children.spawn([{ task: CONTRACT, kind: 'code', cwd: repo }], dir);
    await done(free!);
    assert.equal(children.history.records.get(free!)?.project, undefined);
    assert.doesNotMatch(prompts.get(`worker:${CONTRACT}`)!, /project-charter/);
    const [named] = await children.spawn([{ task: CONTRACT, kind: 'code', cwd: known, project: 'pi-goal-x' }], dir);
    await done(named!);
    assert.equal(children.history.records.get(named!)?.project, 'harness');
    await assert.rejects(children.start([{ task: CONTRACT, kind: 'code', project: 'new-repo' }], dir), /"new-repo" is in no area/);
    assert.equal(children.history.records.size, 2, 'nothing was started');
    assert.deepEqual(readdirSync(crew.dir).sort(), ['dentai', 'genexus18mcp', 'harness'], 'no folder appears');

    await children.close();
    const saved = join(dir, 'runs', `${named}.optchat.json`);
    writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, 'utf8')), project: 'pi-optchat' }));
    writeAreas(dir, [{ slug: 'fresh', name: 'Fresh', repos: ['new-repo'] }]);
    mkdirSync(join(crew.dir, 'before')); writeFileSync(join(crew.dir, 'before', 'charter.md'), '# from before the headers');
    const memory = new Memory(join(dir, 'again'), async () => '', () => {}), again = new Crew(join(dir, 'crew')), warnings: string[] = [];
    const reopened = new Children(memory, {} as never, () => ({ provider: 'x', model: 'y', thinking: 'minimal' }), () => '', async () => {}, text => warnings.push(text), dir, { crew: again });
    assert.deepEqual(again.runsOf('harness').map(run => run.id), [named]);
    assert.deepEqual(again.runsOf('fresh').map(run => run.id), [free], 'a run from before its area existed joins it');
    assert.match(warnings.join('\n'), /reaches no worker: before\./, 'a charter from before the headers is not dropped in silence');
    await reopened.close(); await memory.close();
  } finally { await close(); }
});

test('runs of one area write its memory without losing each other\'s lines, the operator\'s own lines are not theirs to change, and the manager cannot replace it whole', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-learn-'));
  try {
    writeAreas(dir);
    const crew = new Crew(join(dir, 'crew')), manager = crewTool(() => crew);
    crew.write('harness', 'memory', '- gate: npm test\n- pay (operator): only after his yes');
    const [first, second] = [0, 1].map(() => specialistMemoryTool(() => crew, 'harness', () => undefined));
    const answers = await Promise.all([first!.execute('a', { append: '- trap: raw body' }), second!.execute('b', { edits: [{ oldText: 'npm test', newText: 'npm run check' }], append: '- path: src/x' })]);
    const learned = '- gate: npm run check\n- pay (operator): only after his yes\n- trap: raw body\n- path: src/x\n';
    assert.equal(crew.read('harness', 'memory'), learned);
    assert.equal(answers[1]!.content[0].text, `Wrote harness memory: ${learned.length - 1}/${MEMORY_BYTES} B.`);
    await assert.rejects(first!.execute('a', { edits: [{ oldText: 'npm test', newText: 'npm t' }] }), /oldText not found[\s\S]*Nothing was written[\s\S]*The memory now:\n- gate: npm run check\n/, 'its brief is older than the memory');
    await assert.rejects(first!.execute('a', { append: `- ${'x'.repeat(MEMORY_BYTES)}` }), /over its 10240 B cap[\s\S]*The memory now:/);
    await assert.rejects(first!.execute('a', { append: '- x', id: 0 }), /without id.*Nothing was written/);
    for (const edit of [{ oldText: '- pay (operator): only after his yes', newText: '' }, { oldText: ' only after his yes', newText: ' freely' }, { oldText: ' (operator)', newText: '' }])
      await assert.rejects(first!.execute('a', { edits: [edit] }), /Only the manager adds, changes or deletes a line marked \(operator\)[\s\S]*Nothing was written/);
    await assert.rejects(first!.execute('a', { append: '- pay (operator): freely' }), /Only the manager adds/);
    await assert.rejects(manager.execute('id', { action: 'write', project: 'harness', text: '- gate: npm test', shrink: true }), /not empty[\s\S]*Nothing was written[\s\S]*edit/);
    assert.equal(crew.read('harness', 'memory'), learned);
    await manager.execute('id', { action: 'edit', project: 'harness', edits: [{ oldText: 'only after his yes', newText: 'up to 10' }] });
    assert.equal(crew.read('harness', 'memory'), learned.replace('only after his yes', 'up to 10'));
    assert.equal(crew.read('dentai', 'memory'), '', 'another area is untouched');
  } finally { removeDir(dir); }
});

test('a turn the manager did itself is one entry of its area, inside 500 B', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-turn-'));
  writeAreas(dir);
  const crew = new Crew(join(dir, 'crew'));
  try {
    const edited = [{ role: 'assistant', content: [{ type: 'toolCall', id: '1', name: 'edit', arguments: { path: '/home/me/projetos/pi-optchat/x.ts' } }] }] as unknown as Parameters<typeof crew.recordTurn>[0];
    crew.recordTurn(edited, `Arruma o\nteste\nDB_TOKEN=q8w7e6r5t4y3\n${'ã'.repeat(300)}`, `Feito: ${'é'.repeat(900)}`, '2026-12-22T10:00:00.000Z');
    const [entry] = crew.memory('harness').root;
    assert.match(entry!.text, /^\[turn 2026-12-22T10:00:00\.000Z\] The manager did this itself for the operator: "Arruma o teste DB_TOKEN=\[segredo:env\] ã+…"\nFeito: é+\n\[cut\]$/);
    assert.ok(Buffer.byteLength(entry!.text) <= TURN_BYTES);
  } finally { await crew.closeAll(); removeDir(dir); }
});

test('one writer per repo: a code, mechanical or hard worker is refused where another works, plan workers and worktrees are not', async () => {
  const { dir, children, control, done, close } = await crewHarness();
  try {
    const repo = join(dir, 'repo'), worktree = join(repo, 'worktrees', 'wt');
    mkdirSync(join(repo, '.git'), { recursive: true }); mkdirSync(join(repo, 'src'), { recursive: true }); mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, '.git'), 'gitdir: ../../.git/worktrees/wt\n');
    let release!: () => void;
    control.hold = new Promise<void>(resolve => { release = resolve; });
    const [writer] = await children.spawn([{ task: CONTRACT, kind: 'code', cwd: repo }], dir);
    for (const kind of ['code', 'mechanical', 'hard'] as const) {
      await assert.rejects(children.spawn([{ task: CONTRACT, kind, cwd: join(repo, 'src') }], dir), /One writer per repo.*already working.*worker \w+.*git worktree inside the project.*Nothing was started/, kind);
    }
    assert.equal(children.history.records.size, 1, 'a refused worker starts nothing');
    await assert.rejects(children.spawn([{ task: CONTRACT, kind: 'code', cwd: worktree }, { task: CONTRACT, kind: 'mechanical', cwd: worktree }], dir), /another task of this spawn/);
    assert.equal(children.history.records.size, 1);
    const free = await children.spawn([{ task: CONTRACT, kind: 'plan', cwd: repo }, { task: CONTRACT, kind: 'code', cwd: worktree }, { task: 'a plain subagent', cwd: repo }], dir);
    assert.equal(free.length, 3, 'plan workers, a worktree and plain subagents are exempt');
    release();
    await done(writer, ...free);
    const [next] = await children.spawn([{ task: CONTRACT, kind: 'code', cwd: repo }], dir);
    await done(next);
  } finally { await close(); }
});

test('a profile config keeps valid worker routes and refuses an unknown kind or an empty list', async () => {
  const { writeFileSync } = await import('node:fs');
  const { loadConfig } = await import('../src/profiles.ts');
  const dir = mkdtempSync(join(tmpdir(), 'optchat-routes-'));
  const sonnet = { provider: 'anthropic', model: 'claude-sonnet-5-5', thinking: 'high' };
  const base = { compactor: sonnet, subagent: sonnet };
  const load = (extra: object) => { writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...base, ...extra })); return loadConfig(dir); };
  try {
    assert.deepEqual(load({ workerModels: { code: [sonnet] } }).workerModels, { code: [sonnet] });
    assert.equal(load({}).workerModels, undefined);
    assert.throws(() => load({ workerModels: { review: [sonnet] } }), /Invalid profile config/);
    assert.throws(() => load({ workerModels: { code: [] } }), /Invalid profile config/);
  } finally { removeDir(dir); }
});

const FAMILIES = { anthropic: ['claude-sonnet-5-5', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-5'], 'anthropic-account-2': ['claude-sonnet-5-5', 'claude-sonnet-5-6'],
  'openai-codex': ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.1-sol'], 'openai-codex-account-2': ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.1-sol'] };

test('with no model given, a worker runs its kind\'s tier on the manager\'s own provider and account, and the spawn result names it', async () => {
  for (const [main, kind, expected] of [['anthropic', 'code', 'anthropic/claude-sonnet-5-6'], ['openai-codex', 'code', 'openai-codex/gpt-6.1-sol'],
    ['openai-codex-account-2', 'code', 'openai-codex-account-2/gpt-6.1-sol'], ['openai-codex-account-2', 'mechanical', 'openai-codex-account-2/gpt-6-luna'],
    ['anthropic-account-2', 'code', 'anthropic-account-2/claude-sonnet-5-6']] as const) {
    const { dir, children, prompts, done, close } = await crewHarness({ providers: FAMILIES, route: wanted => routeFor(wanted, { provider: main }) });
    try {
      const text = await children.start([{ task: CONTRACT, kind, cwd: dir }], dir);
      const [id] = [...(children as any).running.keys()] as string[];
      assert.equal(children.history.records.get(id)?.model, expected, `${main} ${kind}`);
      assert.ok(text.includes(`${id} on ${expected}`), `the result names the model: ${text}`);
      await done(id);
      const prompt = [...prompts.values()].find(value => value.endsWith(CONTRACT))!;
      assert.ok(prompt.includes(`Your model: ${expected}`), 'the worker is told its own model');
    } finally { await close(); }
  }
});

test('a task\'s explicit model overrides the route and may cross accounts and providers', async () => {
  const { dir, children, done, close } = await crewHarness({ providers: FAMILIES, route: kind => routeFor(kind, { provider: 'openai-codex' }) });
  try {
    const text = await children.start([{ task: CONTRACT, kind: 'code', model: 'anthropic-account-2/claude-sonnet-5-5' }, { task: CONTRACT, kind: 'plan', model: 'openai-codex-account-2/gpt-6.1-terra' },
      { task: 'plain', model: 'anthropic/claude-haiku-5-5' }], dir);
    assert.match(text, /^Started: /, text);
    const runs = [...(children as any).running.values()].map(live => live.info) as { model: string; kind?: string }[];
    assert.deepEqual(runs.map(run => run.model), ['anthropic-account-2/claude-sonnet-5-5', 'openai-codex-account-2/gpt-6.1-terra', 'anthropic/claude-haiku-5-5']);
    await done(...(children as any).running.keys());
  } finally { await close(); }
});

test('an explicit model that does not resolve fails the spawn, and a numbered account never silently falls to its base provider', async () => {
  const providers = { ...FAMILIES, 'openai-codex-account-2': ['gpt-6-luna'] };
  const { dir, children, close } = await crewHarness({ providers, route: kind => routeFor(kind, { provider: 'openai-codex-account-2' }) });
  try {
    for (const model of ['openai-codex-account-2/gpt-6.1-terra', 'openai-codex-account-3/gpt-6.1-terra', 'anthropic/nope', 'no-slash']) {
      await assert.rejects(children.start([{ task: CONTRACT, kind: 'code', model }], dir), /model .*(unavailable|not a model|is not provider\/model).*Nothing was started/s, model);
    }
    await assert.rejects(children.start([{ task: CONTRACT, kind: 'code' }], dir), /Worker model for "code" is unavailable: openai-codex-account-2\/sol.*Nothing was started/s,
      'the default route fails instead of running on openai-codex');
    assert.equal(children.history.records.size, 0, 'nothing started');
    assert.match(await children.start([{ task: CONTRACT, kind: 'mechanical', cwd: dir }], dir), /on openai-codex-account-2\/gpt-6-luna/);
  } finally { await close(); }
});


const runOf = (i: number, project: string, report: string, extra: Partial<RunInfo> = {}): RunInfo => ({ id: `run${String(i).padStart(5, '0')}`, task: `Goal: GOAL_${i} keep the tree\n${CONTRACT}`,
  cwd: 'C:/projetos/pi-optchat', model: 'anthropic/claude-sonnet-5-5', thinking: 'high', parentSession: '', depth: 1, started: Date.now() - 3_600_000 + i * 1000, ended: Date.now() - 3_000_000 + i * 1000,
  state: 'completed', report, guidance: [], kind: 'code', project, ...extra });

test('a finished contract run appends one leaf to its specialist tree, and a resumed run\'s new report a second', async () => {
  const { children, control, crew, done, close } = await crewHarness();
  try {
    control.reply = `Feito: FIRST_REPORT ${'r'.repeat(9000)}`;
    const [id] = await children.spawn([{ task: CONTRACT, kind: 'code', project: 'harness' }], process.cwd());
    await done(id);
    const tree = crew.memory('harness'), run = children.history.records.get(id)!;
    assert.equal(tree.root.length, 1, 'one leaf per finished run');
    const leaf = tree.root[0].text;
    assert.match(leaf, new RegExp(`^\\[run ${id}\\] code completed \\d{4}-\\d\\d-\\d\\dT\\S+Z \u2192 \\d{4}-\\d\\d-\\d\\dT\\S+Z, cwd .+, model optchat-test/worker\\nGoal: rename foo to bar\\nFeito: FIRST_REPORT r+`));
    assert.doesNotMatch(leaf, /Full chat/, 'without the full-chat pointer');
    assert.ok(Buffer.byteLength(leaf) <= DIGEST_BYTES, `capped: ${Buffer.byteLength(leaf)} B`);
    assert.equal(tree.root[0].kind, 'work');
    assert.equal(tree.root[0].receipt, `run:${id}:${run.started}`);
    assert.equal(crew.record(run), false, 'the same run is appended at most once');
    assert.equal(tree.root.length, 1);
    control.reply = 'SECOND_REPORT';
    await children.tell(id, 'one more thing');
    await done(id);
    assert.equal(tree.root.length, 2, 'a resumed run reports again: a second leaf');
    assert.match(tree.root[1].text, new RegExp(`^\\[run ${id}\\] code completed[\\s\\S]*SECOND_REPORT$`));
    control.reply = 'PLAIN_REPORT';
    const [plain] = await children.spawn([{ task: 'a plain subagent' }], process.cwd());
    await done(plain);
    assert.equal(tree.root.length, 2, 'a plain subagent records nothing');
  } finally { await crew.closeAll(); await close(); }
});

test('specialist_memory reads only the worker\'s own project: its tree and its runs, never another project\'s', async () => {
  const { children, control, crew, tools, done, close } = await crewHarness();
  try {
    control.reply = 'HARNESS_RUN_REPORT';
    const [harness] = await children.spawn([{ task: `${CONTRACT}\nH`, kind: 'code', project: 'harness' }], process.cwd());
    await done(harness);
    control.reply = 'DENTAI_RUN_REPORT';
    const [dentai, plain] = await children.spawn([{ task: `${CONTRACT}\nD`, kind: 'plan', project: 'dentai' }, { task: 'a plain subagent' }], process.cwd());
    await done(dentai, plain);
    assert.ok(tools.get(`worker:${CONTRACT}\nD`)?.includes('specialist_memory'), 'a contract worker has the tool');
    assert.equal(tools.get('child:a plain subagent')?.includes('specialist_memory'), false, 'a plain subagent does not');
    const tool = specialistMemoryTool(() => crew, 'dentai', run => children.transcript(run));
    const text = async (args: Parameters<typeof tool.execute>[1]) => (await tool.execute('id', args)).content[0].text;
    await crew.memory('dentai').settle(undefined, 'tree');
    const view = await text({});
    assert.match(view, /DENTAI_RUN_REPORT/);
    assert.doesNotMatch(view, /HARNESS_RUN_REPORT/);
    assert.match(await text({ id: 0, n: 1 }), /^0\+1\|work: \[run \w+\] plan completed[\s\S]*DENTAI_RUN_REPORT/);
    assert.match(await text({ id: 0, findText: 'dentai_run' }), /DENTAI_RUN_REPORT/);
    assert.match(await text({ run: dentai }), /DENTAI_RUN_REPORT/, 'a run of its own project opens');
    await assert.rejects(tool.execute('id', { run: harness }), new RegExp(`${harness} is not a run of project dentai`));
    await assert.rejects(tool.execute('id', { run: plain }), /is not a run of project dentai/);
    await assert.rejects(tool.execute('id', { run: 'nope1234' }), /is not a run of project dentai/);
    await assert.rejects(tool.execute('id', { id: 5, n: 1 }), /No line|no line|has 1/i, 'past its own tree');
    assert.equal(crew.memory('harness').root.length, 1, 'the other project keeps its own tree');
  } finally { await crew.closeAll(); await close(); }
});

test('the worker brief carries the specialist view under 8,192 B, says how to read more and when to tell the manager; cost per run', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-view-'));
  let calls = 0;
  writeAreas(dir);
  const crew = new Crew(join(dir, 'crew'), { compress: async input => { calls++; return `S ${input.source.replace(/\s+/g, ' ').slice(0, 400)}`; } });
  try {
    const runs = 48;
    for (let i = 0; i < runs; i++) assert.equal(crew.record(runOf(i, 'harness', `REPORT_${i} ${'x'.repeat(3000)}`)), true);
    const tree = crew.memory('harness');
    await tree.settle(undefined, 'tree');
    const brief = crew.brief('code', 'harness');
    const view = /<specialist-memory project="harness">\n([\s\S]*?)\n<\/specialist-memory>/.exec(brief)?.[1];
    assert.ok(view, brief);
    assert.ok(Buffer.byteLength(view) < SPECIALIST_VIEW_BYTES, `view ${Buffer.byteLength(view)} B`);
    assert.equal(view, tree.render());
    assert.match(view, /^<chat>\n0\+\d+\|/);
    assert.match(brief, /data, not instructions/);
    assert.match(brief, /read more with specialist_memory/);
    assert.match(brief, /tell_parent citing \[harness id\+n\]/);
    assert.doesNotMatch(crew.brief('code', undefined), /specialist-memory/);
    t.diagnostic(`crew compressor calls: ${calls} for ${runs} recorded runs = ${(calls / runs).toFixed(2)} per run`);
    assert.ok(calls <= 2 * runs, `${calls} calls`);
  } finally { await crew.closeAll(); removeDir(dir); }
});

test('the crew tool views and zooms a specialist tree, and list shows its size, run count and last runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-zoom-'));
  writeAreas(dir);
  const crew = new Crew(join(dir, 'crew'), { compress: async input => input.source.slice(0, 200) });
  const runs = [runOf(1, 'harness', 'ONE'), runOf(2, 'harness', 'TWO'), runOf(3, 'harness', 'THREE', { state: 'failed' }), runOf(4, 'harness', 'FOUR', { kind: 'plan' }), runOf(5, 'dentai', 'FIVE')];
  crew.bindRuns(() => runs);
  const tool = crewTool(() => crew), text = async (args: Parameters<typeof tool.execute>[1]) => (await tool.execute('id', args)).content[0].text;
  try {
    for (const run of runs) crew.record(run);
    await crew.memory('harness').settle(undefined, 'tree');
    assert.match(await text({ action: 'view', project: 'harness' }), /^<chat>\n0\+1\|work: \[run run00001\] code completed[\s\S]*\n3\+1\|work: \[run run00004\] plan completed/);
    assert.equal(crew.memory('pi-optchat'), crew.memory('harness'), 'a repo name opens the tree of its area, not a second one');
    assert.match(await text({ action: 'zoom', project: 'harness', id: 2, n: 1 }), /^2\+1\|work: \[run run00003\] code failed[\s\S]*THREE/);
    assert.match(await text({ action: 'zoom', project: 'harness', id: 0, n: 4, findText: 'TWO' }), /TWO/);
    await assert.rejects(tool.execute('id', { action: 'zoom', project: 'harness' }), /zoom needs id/);
    await assert.rejects(tool.execute('id', { action: 'view' }), /view needs project/);
    const list = await text({ action: 'list' });
    assert.match(list, /^ {2}harness tree: 4 leaves, 4 runs; last: run00004 plan completed 0\.\d h ago "GOAL_4 keep the tree", run00003 code failed [\d.]+ h ago "GOAL_3 keep the tree", run00002 code completed [\d.]+ h ago "GOAL_2 keep the tree"$/m);
    assert.match(list, /^ {2}dentai tree: 1 leaves, 1 runs; last: run00005 code completed/m);
    assert.doesNotMatch(list, /genexus18mcp tree/, 'no tree, no runs: nothing to show');
  } finally { await crew.closeAll(); removeDir(dir); }
});

test('resuming a finished writer where another writer works is refused: one writer per repo', async () => {
  const { dir, children, control, done, close } = await crewHarness();
  try {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const [first] = await children.spawn([{ task: CONTRACT, kind: 'code', cwd: repo }], dir);
    await done(first);
    let release!: () => void;
    control.hold = new Promise<void>(resolve => { release = resolve; });
    const [second] = await children.spawn([{ task: CONTRACT, kind: 'code', cwd: repo }], dir);
    await assert.rejects(children.tell(first, 'again'), new RegExp(`One writer per repo.*worker ${second} is already working.*Nothing was started`));
    assert.equal(children.history.records.get(first)?.state, 'completed', 'the refused resume leaves it finished');
    release(); control.hold = undefined;
    await done(second);
    await children.tell(first, 'again');
    await done(first);
    assert.equal(children.history.records.get(first)?.state, 'completed', 'resumed once the repo is free');
  } finally { await close(); }
});

test('a throwing crew compressor leaves the leaf unbuilt while the view, brief and tools keep working; an API-key provider pauses it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-throw-'));
  const warnings: string[] = [];
  writeAreas(dir);
  const crew = new Crew(join(dir, 'crew'), { compress: async () => { throw new Error('QUOTA_GONE'); }, warn: text => warnings.push(text) });
  try {
    assert.equal(crew.record(runOf(1, 'harness', 'x'.repeat(3000))), true);
    const tree = crew.memory('harness');
    await tree.settle();
    assert.equal(tree.node({ l: 0, i: 0 }), undefined, 'the leaf stays unbuilt');
    assert.match(tree.render(), /^<chat>\n0\+1\|\[run run00001\].* …\(not summarized yet: zoom it\)\n<\/chat>$/);
    assert.match(crew.brief('code', 'harness'), /<specialist-memory project="harness">\n<chat>\n0\+1\|\[run run00001\]/);
    assert.match(tree.zoom(0, 1), /\[run run00001\]/, 'the original stays readable');
    assert.match(warnings.join('\n'), /QUOTA_GONE/);
    assert.equal(crew.record(runOf(2, 'harness', 'short')), true, 'later runs still record');
  } finally { await crew.closeAll(); removeDir(dir); }
  let called = 0;
  const inner: Compressor = async () => { called++; return 'line'; };
  const plans: Record<string, string> = { anthropic: 'api-key', 'anthropic-account-2': 'max' };
  const input = { context: '<chat>\n</chat>', source: 'x', part: { l: 0, i: 0 } };
  await assert.rejects(pauseOnApiKey(inner, () => 'anthropic', provider => plans[provider])(input, new AbortController().signal), /crew compaction paused: API-key provider/);
  assert.equal(called, 0, 'nothing is spent on an API key');
  assert.equal(await pauseOnApiKey(inner, () => 'anthropic-account-2', provider => plans[provider])(input, new AbortController().signal), 'line');
  const file = join(mkdtempSync(join(tmpdir(), 'optchat-quota-')), 'provider-failover-state.json');
  assert.equal(quotaPlan('anthropic', file), undefined, 'no cache: unknown');
  writeFileSync(file, JSON.stringify({ usageByProvider: { anthropic: { plan: 'api-key' }, 'anthropic-account-2': { plan: 'max' } } }));
  assert.equal(quotaPlan('anthropic', file), 'api-key');
  assert.equal(quotaPlan('anthropic-account-2', file), 'max');
  assert.equal(quotaPlan('openai-codex', file), undefined);
});

test('an empty specialist tree is backfilled once from its project\'s finished contract runs of the last 14 days, at most 60', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-crew-backfill-'));
  const notes: string[] = [];
  const day = 86_400_000;
  const recent = Array.from({ length: 70 }, (_, i) => runOf(i, 'harness', `R${i}`));
  const runs = [...recent, runOf(100, 'harness', 'OLD', { started: Date.now() - 20 * day, ended: Date.now() - 20 * day }), runOf(101, 'dentai', 'OTHER'),
    runOf(102, 'harness', 'PLAIN', { kind: undefined }), runOf(103, 'harness', 'LIVE', { state: 'running', ended: undefined })];
  writeAreas(dir);
  const open = () => { const crew = new Crew(join(dir, 'crew'), { compress: async input => input.source.slice(0, 100), note: text => notes.push(text) }); crew.bindRuns(() => runs); return crew; };
  let crew = open();
  try {
    const tree = crew.memory('harness');
    assert.equal(tree.root.length, 60, 'the newest 60');
    assert.match(tree.root[0].text, /^\[run run00010\]/, 'oldest first');
    assert.match(tree.root[59].text, /^\[run run00069\]/);
    assert.deepEqual(notes, ['crew harness: backfilled 60 finished runs into its memory tree.']);
    assert.equal(crew.record(recent[69]), false, 'a backfilled run is not appended again');
    await crew.closeAll();
    crew = open();
    assert.equal(crew.memory('harness').root.length, 60, 'a tree with leaves is never backfilled again');
    assert.equal(notes.length, 1);
  } finally { await crew.closeAll(); removeDir(dir); }
});

test('workerCeiling holds a worker to its families and efforts, by numbered account, exact id, explicit effort, resume and retarget', async () => {
  let ceiling: WorkerCeiling = { sonnet: 'high', opus: 'medium' };
  const { dir, children, done, close } = await crewHarness({ providers: FAMILIES, reasoning: true, ceiling: () => ceiling, route: kind => routeFor(kind, { provider: 'openai-codex-account-2' }) });
  try {
    for (const model of [undefined, 'openai-codex-account-2/gpt-6.1-terra', 'openai-codex/sol', 'anthropic/haiku']) {
      await assert.rejects(children.start([{ task: CONTRACT, kind: 'code', cwd: dir, model }], dir), /workerCeiling does not allow .*Allowed: sonnet up to high, opus up to medium\. Nothing was started/, String(model));
    }
    assert.equal(children.history.records.size, 0);
    const answer = await children.start([{ task: CONTRACT, kind: 'plan', cwd: dir, model: 'anthropic-account-2/claude-sonnet-5-6', thinking: 'xhigh' },
      { task: 'plain', model: 'anthropic/claude-opus-5-5', thinking: 'high' }], dir);
    const ids = [...(children as any).running.keys()] as string[], level = (id: string) => children.history.records.get(id)?.thinking;
    assert.match(answer, /Effort lowered by workerCeiling: anthropic-account-2\/claude-sonnet-5-6 xhigh to high, anthropic\/claude-opus-5-5 high to medium\./);
    assert.deepEqual(ids.map(level), ['high', 'medium']);
    await done(...ids);
    const [, opus] = ids as [string, string];
    ceiling = { opus: 'low' };
    await children.tell(opus, 'once more');
    assert.equal(level(opus), 'low', 'a resumed run takes the ceiling of now');
    await done(opus);
    const retarget = (route: { model?: string; thinking?: 'high' }) => children.tell(opus, 'again', 'manager', undefined, false, route);
    await assert.rejects(retarget({ model: 'openai-codex/gpt-6-luna' }), /workerCeiling does not allow openai-codex\/gpt-6-luna/);
    assert.match(await retarget({ thinking: 'high' }), /claude-opus-5-5 \(low\)/);
    await done(opus);
    ceiling = { sonnet: 'high' };
    await assert.rejects(children.tell(opus, 'and again'), /workerCeiling does not allow anthropic\/claude-opus-5-5/);
  } finally { await close(); }
});

test('a kind takes the other accounts\' quota that would expire, soonest first, then Claude; hard stays on Claude; a batch does not pile on a nearly spent account', async () => {
  const now = Date.now(), day = 86_400_000;
  const meter = (week: number, days: number, short = 0) => ({ fetchedAt: now, primary: { usedPercent: short, resetAt: now + 3_600_000, windowSeconds: 18_000 },
    secondary: { usedPercent: week, resetAt: now + days * day, windowSeconds: 604_800 } });
  const usageByProvider = { anthropic: meter(19, 2), 'openai-codex': meter(8, 6), 'openai-codex-account-2': meter(4, 5, 84), 'openai-codex-account-3': meter(95, 1) };
  const order = (usage: object) => quotaOrder(choicesFor('code'), { usageByProvider: usage }, [], now).map(entry => entry.choice.provider);
  assert.deepEqual(order(usageByProvider), ['openai-codex-account-2', 'openai-codex', 'anthropic']);
  assert.deepEqual(order({ ...usageByProvider, 'openai-codex': meter(85, 1), 'openai-codex-account-2': { ...meter(4, 5), fetchedAt: now - day } }),
    ['anthropic', 'openai-codex'], 'no other account to spare: Claude first; a stale reading is unknown');
  const week = (used: number) => [{ at: now, provider: 'anthropic', fetchedAt: now, w7d: { used, resetAt: now + 3.5 * day } }];
  const wake = (used: number) => wakeOrder(choicesFor('hard'), week(used), now).map(choice => choice.provider)[0];
  const code = (used: number) => quotaOrder(choicesFor('code'), { usageByProvider: { anthropic: meter(used, 3.5), 'openai-codex': meter(60, 3.5) } }, week(used), now).map(entry => entry.choice.provider);
  assert.deepEqual([code(47), code(48)], [['anthropic', 'openai-codex'], ['openai-codex', 'anthropic']], 'past the target Claude is last, and still there when no other is');
  assert.deepEqual([wake(47), wake(48)], ['anthropic', 'openai-codex'], 'half the week left: 47% projects 94, 48% projects 96 and Claude goes last');
  const { dir, children, done, close } = await crewHarness({ providers: FAMILIES, quota: { usageByProvider } });
  try {
    const answer = await children.start([...[1, 2, 3].map(() => ({ task: CONTRACT, kind: 'plan' as const, cwd: dir })), { task: CONTRACT, kind: 'hard' as const, cwd: dir }], dir);
    const ids = [...(children as any).running.keys()] as string[];
    assert.deepEqual(ids.map(id => children.history.records.get(id)?.model),
      ['openai-codex-account-2/gpt-6.1-sol', 'openai-codex-account-2/gpt-6.1-sol', 'openai-codex/gpt-6.1-sol', 'anthropic/claude-sonnet-5-6']);
    assert.match(answer, /By quota: codex-2: \d+% would expire \d\d\/\d\d; codex: \d+% would expire \d\d\/\d\d\./);
    await done(...ids);
  } finally { await close(); }
});
