import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { CreateAgentSessionOptions, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Memory } from '../src/memory.ts';
import { OutputContext } from '../src/output-context.ts';
import { OutputStore } from '../src/output-store.ts';
import {
  recordSideQuestionUsage,
  runSideQuestion,
  sideQuestionExposedTools,
  SideQuestionLimiter,
  sideQuestionToolVerdict,
  type SideQuestionSessionLike,
} from '../src/side-question.ts';
import { UsageLedger } from '../src/usage.ts';

function fakeAssistant(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: 'anthropic-messages',
    provider: 'anthropic-account-2',
    model: 'claude-sonnet-5-5',
    usage: {
      input: 120,
      output: 40,
      cacheRead: 10,
      cacheWrite: 0,
      totalTokens: 170,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
    ...overrides,
  };
}

function createFakeHarness(handlers: {
  onPrompt?: (prompt: string, fire: {
    beforeStart: (opts: { customPrompt?: string; sections: Record<string, string> }) => void;
    toolCall: (toolName: string, input: unknown) => { block?: boolean; reason?: string } | undefined;
    messageEnd: (message: AssistantMessage) => void;
  }) => Promise<void>;
}) {
  let capturedOptions: (CreateAgentSessionOptions & { extensionFactories: readonly ExtensionFactory[] }) | undefined;
  let activeTools: string[] = ['read', 'grep', 'find', 'ls', 'bash', 'write', 'edit', 'spawn', 'tell', 'slack_send', 'output_read', 'zoom', 'date', 'search', 'self_reload'];
  let aborted = false;
  let disposed = false;
  let shutdownEmitted = false;
  const listeners = new Map<string, ((event: any) => any)[]>();

  const createSession = async (opts: CreateAgentSessionOptions & { extensionFactories: readonly ExtensionFactory[] }) => {
    capturedOptions = opts;
    const pi = {
      on(event: string, fn: (e: any) => any) {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      registerProvider() {},
    };
    for (const factory of opts.extensionFactories) factory(pi as never);

    const session: SideQuestionSessionLike = {
      async bindExtensions() {},
      getActiveToolNames: () => [...activeTools],
      setActiveToolsByName(names: string[]) { activeTools = [...names]; },
      async prompt(text: string) {
        const fire = {
          beforeStart(systemPromptOptions: { customPrompt?: string; sections: Record<string, string> }) {
            for (const fn of listeners.get('before_agent_start') ?? []) fn({ systemPromptOptions });
          },
          toolCall(toolName: string, input: unknown) {
            for (const fn of listeners.get('tool_call') ?? []) {
              const res = fn({ toolName, input });
              if (res?.block) return res;
            }
            return undefined;
          },
          messageEnd(message: AssistantMessage) {
            for (const fn of listeners.get('message_end') ?? []) fn({ message });
          },
        };
        await handlers.onPrompt?.(text, fire);
      },
      async abort() { aborted = true; },
      dispose() { disposed = true; },
      extensionRunner: {
        async emit() { shutdownEmitted = true; },
      },
    };
    return { session };
  };

  return {
    createSession,
    get options() { return capturedOptions; },
    get activeTools() { return activeTools; },
    get aborted() { return aborted; },
    get disposed() { return disposed; },
    get shutdownEmitted() { return shutdownEmitted; },
  };
}

test('sideQuestionToolVerdict and sideQuestionExposedTools allow read-only tools and block mutating tools and bash commands', () => {
  for (const tool of ['read', 'grep', 'find', 'ls', 'output_read', 'zoom', 'date', 'search']) {
    assert.equal(sideQuestionToolVerdict(tool).allow, true, `${tool} should be allowed`);
  }
  for (const tool of ['write', 'edit', 'spawn', 'tell', 'crew', 'retarget', 'slack_send', 'slack_action', 'whatsapp_send', 'shell_start', 'shell_stop', 'commitments', 'operational_state', 'memory_write_page', 'self_reload', 'tell_parent', 'bot_handoff', 'hand_off', 'pass', 'unknown_tool']) {
    assert.equal(sideQuestionToolVerdict(tool).allow, false, `${tool} should be blocked`);
  }
  assert.equal(sideQuestionToolVerdict('bash', { command: 'git status' }).allow, false, 'side sessions never execute shell commands');

  const exposed = sideQuestionExposedTools(['read', 'write', 'edit', 'bash', 'spawn', 'slack_send', 'output_read', 'zoom', 'date', 'search', 'self_reload', 'tell_parent']);
  assert.deepEqual(exposed, ['read', 'output_read', 'zoom', 'date', 'search']);
});

test('runSideQuestion runs in memory, seeds snapshot, enforces read-only tool calls and step cap, scrubs secrets, and records usage without mutating Memory', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'side-question-'));
  const usage = new UsageLedger(dir, { sqlite: false });
  t.after(() => {
    usage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const memory = new Memory(dir, async () => '');
  memory.append('user', 'Decision: keep branch main protected.');
  const initialMemoryLen = memory.root.length;
  const outputs = new OutputContext(new OutputStore(dir, 'main-session'));

  let promptReceived = '';
  let systemPrompt: { customPrompt?: string; sections: Record<string, string> } | undefined;
  const toolChecks: Record<string, { block?: boolean; reason?: string } | undefined> = {};

  const harness = createFakeHarness({
    async onPrompt(prompt, fire) {
      promptReceived = prompt;
      systemPrompt = { sections: {} };
      fire.beforeStart(systemPrompt);
      toolChecks.readOk = fire.toolCall('read', { path: 'package.json' });
      toolChecks.writeBlocked = fire.toolCall('write', { path: 'a.txt', content: 'x' });
      toolChecks.editBlocked = fire.toolCall('edit', { path: 'a.txt' });
      toolChecks.spawnBlocked = fire.toolCall('spawn', { tasks: [] });
      toolChecks.pushBlocked = fire.toolCall('bash', { command: 'git push origin main' });
      toolChecks.grepOk = fire.toolCall('grep', { pattern: 'example' });
      toolChecks.stepCapBlocked = fire.toolCall('read', { path: 'README.md' });
      fire.messageEnd(fakeAssistant('Checked out branch `main`. Token ghp_1234567890abcdefghijklmnop1234567890 must stay hidden.'));
    },
  });

  const reply = await runSideQuestion({
    profileKey: dir,
    cwd: dir,
    question: 'Which branch is checked out right now?',
    instructions: 'Be concise and accurate.',
    view: '0: Decision: keep branch main protected.',
    working: 'Order: implement feature\n- read src/index.ts',
    memory: () => memory,
    outputs: () => outputs,
    maxToolSteps: 2,
    onUsage: msg => recordSideQuestionUsage(usage, 'main-session', 'btw-1', msg),
    createSession: harness.createSession,
  });

  assert.equal(harness.options?.sessionManager?.getSessionFile(), undefined, 'ephemeral session must be in-memory only');
  assert.deepEqual(harness.activeTools, ['read', 'grep', 'find', 'ls', 'output_read', 'zoom', 'date', 'search']);
  assert.ok(harness.options?.customTools?.some(tool => tool.name === 'output_read'));
  assert.ok(harness.options?.customTools?.some(tool => tool.name === 'zoom'));
  assert.ok(harness.options?.customTools?.some(tool => tool.name === 'date'));
  assert.ok(harness.options?.customTools?.some(tool => tool.name === 'search'));

  assert.equal(systemPrompt?.sections.instructions, 'Be concise and accurate.');
  assert.match(systemPrompt?.customPrompt ?? '', /read-only/i);
  assert.match(promptReceived, /Decision: keep branch main protected/);
  assert.match(promptReceived, /Order: implement feature/);
  assert.match(promptReceived, /Which branch is checked out right now\?/);

  assert.equal(toolChecks.readOk, undefined);
  assert.equal(toolChecks.grepOk, undefined);
  assert.equal(toolChecks.writeBlocked?.block, true);
  assert.match(toolChecks.writeBlocked?.reason ?? '', /read-only/i);
  assert.equal(toolChecks.editBlocked?.block, true);
  assert.equal(toolChecks.spawnBlocked?.block, true);
  assert.equal(toolChecks.pushBlocked?.block, true);
  assert.match(toolChecks.pushBlocked?.reason ?? '', /read-only/i);
  assert.equal(toolChecks.stepCapBlocked?.block, true);
  assert.match(toolChecks.stepCapBlocked?.reason ?? '', /tool limit/i);

  assert.match(reply, /Checked out branch `main`/);
  assert.doesNotMatch(reply, /ghp_1234567890/, 'secrets must be scrubbed before returning');

  assert.equal(memory.root.length, initialMemoryLen, 'side question must not append to active memory');
  assert.equal(usage.entries.length, 1, 'side question usage must be recorded in profile usage ledger');
  assert.equal(usage.entries[0]?.usage.totalTokens, 170);
  assert.equal(usage.entries[0]?.runId, 'btw-1');
  assert.equal(harness.shutdownEmitted, true);
  assert.equal(harness.disposed, true);
  assert.equal(readdirSync(dir).some(name => name.endsWith('.jsonl') && name !== 'usage.jsonl'), false, 'no session jsonl file written');
});

test('runSideQuestion enforces timeout and disposes the ephemeral session cleanly', async () => {
  const harness = createFakeHarness({
    async onPrompt() {
      await new Promise(() => {});
    },
  });

  const reply = await runSideQuestion({
    profileKey: 'profile-timeout',
    cwd: tmpdir(),
    question: 'Still working?',
    instructions: '',
    view: '',
    working: 'Idle',
    timeoutMs: 30,
    createSession: harness.createSession,
  });

  assert.match(reply, /Tempo esgotado/);
  assert.equal(harness.aborted, true);
  assert.equal(harness.shutdownEmitted, true);
  assert.equal(harness.disposed, true);
});

test('SideQuestionLimiter caps concurrent side questions per profile without blocking other profiles', async () => {
  const limiter = new SideQuestionLimiter(1);
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>(resolve => {
    void resolve;
  });
  let startedResolve!: () => void;
  const started = new Promise<void>(resolve => { startedResolve = resolve; });
  void firstStarted;

  const firstHarness = createFakeHarness({
    async onPrompt(_prompt, fire) {
      startedResolve();
      await new Promise<void>(resolve => { releaseFirst = resolve; });
      fire.messageEnd(fakeAssistant('first answer'));
    },
  });
  const otherHarness = createFakeHarness({
    async onPrompt(_prompt, fire) {
      fire.messageEnd(fakeAssistant('other profile answer'));
    },
  });

  const firstPromise = runSideQuestion({
    profileKey: 'profile-a',
    cwd: tmpdir(),
    question: 'first?',
    instructions: '',
    view: '',
    working: 'Idle',
    limiter,
    createSession: firstHarness.createSession,
  });

  await started;
  const blocked = await runSideQuestion({
    profileKey: 'profile-a',
    cwd: tmpdir(),
    question: 'second?',
    instructions: '',
    view: '',
    working: 'Idle',
    limiter,
    createSession: otherHarness.createSession,
  });
  assert.match(blocked, /Limite de perguntas paralelas/);

  const otherProfile = await runSideQuestion({
    profileKey: 'profile-b',
    cwd: tmpdir(),
    question: 'other?',
    instructions: '',
    view: '',
    working: 'Idle',
    limiter,
    createSession: otherHarness.createSession,
  });
  assert.equal(otherProfile, 'other profile answer');

  releaseFirst();
  assert.equal(await firstPromise, 'first answer');
  assert.equal(limiter.inFlight('profile-a'), 0);
});

test('recordSideQuestionUsage omits outcome when stopReason is outside usageOutcomes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'side-question-usage-'));
  const usage = new UsageLedger(dir, { sqlite: false });
  t.after(() => {
    usage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const message = fakeAssistant('answer', { stopReason: 'unexpected_reason' as AssistantMessage['stopReason'] });
  recordSideQuestionUsage(usage, 'main-session', 'btw-unknown', message);

  assert.equal(usage.entries.length, 1);
  assert.equal(usage.entries[0]?.outcome, undefined);
  assert.equal('outcome' in usage.entries[0]!, false);
  assert.equal(usage.entries[0]?.failed, undefined);
});
