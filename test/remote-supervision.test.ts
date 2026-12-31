import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { remoteCommand, type CommandState } from '../src/remote-commands.ts';
import { createRemoteSupervision, type SupervisionChildren } from '../src/remote-supervision.ts';
import type { RunInfo } from '../src/runs.ts';
import { ShellJobs } from '../src/shells.ts';
import { SlackBridge } from '../src/slack-bridge.ts';
import { WhatsAppBridge } from '../src/whatsapp-bridge.ts';

const NOW = Date.UTC(2026, 11, 22, 18, 0, 0);

function makeRun(over: Partial<RunInfo> & { id: string }): RunInfo {
  return {
    task: 'Implementar feature',
    cwd: '/work/pi-optchat',
    model: 'anthropic/claude-sonnet-5-5',
    thinking: 'medium',
    parentSession: 'sess-1',
    started: NOW - 120_000,
    depth: 1,
    state: 'running',
    guidance: [],
    ...over,
  };
}

function fakeChildren(
  runs: RunInfo[],
  options: {
    live?: Record<string, { lastTool?: { name: string; args: unknown }; toolCalls?: number }>;
    messages?: Record<string, AgentMessage[]>;
    onStop?: (id: string) => void;
  } = {},
): SupervisionChildren {
  const stopped: string[] = [];
  const isLive = (run: RunInfo) => run.state === 'running' || run.state === 'waiting' || run.state === 'stopping';
  const descendants = (id: string): RunInfo[] => {
    const out: RunInfo[] = [];
    const visit = (parent: string) => {
      for (const run of runs) {
        if (run.parentId === parent) {
          out.push(run);
          visit(run.id);
        }
      }
    };
    visit(id);
    return out;
  };
  return {
    runs: () => runs,
    info: id => runs.find(r => r.id === id),
    live: id => {
      const run = runs.find(r => r.id === id);
      if (!run || !isLive(run)) return undefined;
      return { info: run, ...options.live?.[id] };
    },
    descendants,
    messages: id => options.messages?.[id] ?? [],
    stop: async id => {
      stopped.push(id);
      options.onStop?.(id);
      const target = runs.find(r => r.id === id);
      if (target) target.state = 'stopped';
      for (const child of descendants(id)) child.state = 'stopped';
    },
  };
}

function makeState(over: Partial<CommandState> = {}): CommandState {
  return {
    model: () => 'anthropic-account-2/claude-sonnet-5-5',
    activity: () => '🟢 *Livre*.',
    failover: () => ({}),
    now: () => NOW,
    models: () => [],
    select: async () => true,
    ...over,
  };
}

test('remoteCommand parses multi-token supervision commands and rejects natural sentences', () => {
  const accepted: [string, string, string][] = [
    ['agentes', 'agentes', ''],
    ['/subagents list', 'agentes', 'list'],
    ['agentes info a1b2c3d4', 'agentes', 'info a1b2c3d4'],
    ['agentes log a1b2c3d4 15 tools', 'agentes', 'log a1b2c3d4 15 tools'],
    ['agentes log a1b2c3d4 tools', 'agentes', 'log a1b2c3d4 tools'],
    ['agentes parar a1b2c3d4', 'agentes', 'parar a1b2c3d4'],
    ['agentes a1b2c3d4', 'agentes', 'a1b2c3d4'],
    ['shells', 'shells', ''],
    ['shells list', 'shells', 'list'],
    ['shells log 9f8e7d6c 30', 'shells', 'log 9f8e7d6c 30'],
    ['shells parar 9f8e7d6c', 'shells', 'parar 9f8e7d6c'],
    ['!poll', 'shells', ''],
    ['!poll 9f8e7d6c', 'shells', '9f8e7d6c'],
    ['parar', 'parar', ''],
    ['!stop', 'parar', ''],
    ['!stop a1b2c3d4', 'parar', 'a1b2c3d4'],
    ['parar agente a1b2c3d4', 'parar', 'agente a1b2c3d4'],
    ['parar shell 9f8e7d6c', 'parar', 'shell 9f8e7d6c'],
    ['parar shell', 'parar', 'shell'],
    ['agentes log', 'agentes', 'log'],
    ['shells log 9F8E7D6C-1234', 'shells', 'log 9F8E7D6C-1234'],
    ['parar abcd', 'parar', 'abcd'],
  ];
  for (const [input, name, arg] of accepted) {
    const parsed = remoteCommand(input, makeState());
    assert.ok(parsed, input);
    assert.equal(parsed.command.name, name, input);
    assert.equal(parsed.arg, arg, input);
  }
  const rejected = [
    'pare agora',
    'parar tudo',
    'agente dentai',
    'shell agora',
    'parar agente agora',
    'agentes info dentai',
    'shells log agora 10',
    'parar abc',
    'parar ----',
    'agentes trabalhando no deploy',
    'agentes list agora',
    'shells abertos hoje',
    'parar de rodar testes',
    'parar o servidor agora',
    'agentes?',
    'shells?',
    'parar?',
    'agentes log a1b2c3d4 10 tools extra',
  ];
  for (const input of rejected) {
    assert.equal(remoteCommand(input, makeState()), undefined, input);
  }
});

test('subagent list, info, log, prefix disambiguation, and targeted stop work without touching other runs', async () => {
  const runs = [
    makeRun({ id: 'abc01111-0000-0000-0000-000000000001', task: 'Corrigir build do servidor', cwd: '/work/pi-optchat' }),
    makeRun({ id: 'abc02222-0000-0000-0000-000000000002', task: 'Auditar testes de login', cwd: '/work/site' }),
    makeRun({ id: 'child333-0000-0000-0000-000000000003', parentId: 'abc01111-0000-0000-0000-000000000001', depth: 2, task: 'Rodar vitest' }),
    makeRun({ id: 'done4444-0000-0000-0000-000000000004', state: 'completed', ended: NOW - 30_000, task: 'Atualizar docs', report: 'Docs atualizados.' }),
  ];
  const stopped: string[] = [];
  const messages: Record<string, AgentMessage[]> = {
    'abc01111-0000-0000-0000-000000000001': [
      { role: 'user', content: 'Investigue o erro de build', timestamp: NOW - 110_000 },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '\u001b[32mVerificando\u001b[0m logs com token ghp_123456789012345678901234567890123456' },
          { type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'npm test' } },
        ],
        api: 'anthropic-messages',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: NOW - 100_000,
      },
      { role: 'toolResult', toolCallId: 'tc1', toolName: 'bash', content: [{ type: 'text', text: '\u001b[31mFAIL\u001b[0m test suite' }], isError: true, timestamp: NOW - 95_000 },
    ],
  };
  const children = fakeChildren(runs, {
    live: { 'abc01111-0000-0000-0000-000000000001': { lastTool: { name: 'bash', args: { command: 'npm test' } }, toolCalls: 3 } },
    messages,
    onStop: id => stopped.push(id),
  });
  const supervision = createRemoteSupervision({ children: () => children, shells: () => new ShellJobs(), now: () => NOW });
  const s = makeState({ supervision });
  const exec = async (text: string) => { const c = remoteCommand(text, s)!; return (await c.command.run(s, c.arg)).text; };

  const list = await exec('agentes');
  assert.match(list, /Subagentes ativos \(3\)/);
  assert.match(list, /`abc01111`/);
  assert.match(list, /`abc02222`/);
  assert.match(list, /Recentes \(1\)/);
  assert.match(list, /`done4444`/);

  const ambiguous = await exec('agentes info abc0');
  assert.match(ambiguous, /corresponde a 2 subagentes/);
  assert.match(ambiguous, /`abc01111`/);
  assert.match(ambiguous, /`abc02222`/);

  const unknown = await exec('agentes info dead');
  assert.match(unknown, /Nenhum subagente encontrado/);
  assert.match(unknown, /\*agentes\*/);

  const info = await exec('agentes info abc01');
  assert.match(info, /Subagente `abc01111`/);
  assert.match(info, /pi-optchat/);
  assert.match(info, /Filhos:\* 1 \(1 ativos\)/);
  assert.match(info, /Chamadas de tool:\* 3/);

  const logNoTools = await exec('agentes log abc01');
  assert.doesNotMatch(logNoTools, /\u001b\[/);
  assert.doesNotMatch(logNoTools, /ghp_1234567890/);
  assert.match(logNoTools, /Verificando logs/);
  assert.doesNotMatch(logNoTools, /Tool `bash`/);

  const logWithTools = await exec('agentes log abc01 10 tools');
  assert.match(logWithTools, /com tools/);
  assert.match(logWithTools, /\*Tool `bash` \(erro\):\* FAIL test suite/);

  const stopReply = await exec('agentes parar abc01');
  assert.match(stopReply, /Parei o subagente `abc01111` e 1 filho/);
  assert.deepEqual(stopped, ['abc01111-0000-0000-0000-000000000001']);
  assert.equal(runs[0]!.state, 'stopped');
  assert.equal(runs[2]!.state, 'stopped');
  assert.equal(runs[1]!.state, 'running', 'other subagents remain untouched');
  assert.equal(runs.length, 4, 'history is never deleted on remote stop');
});

test('shell list, sanitized bounded log, prefix disambiguation, and targeted stop work on ShellJobs', async () => {
  const jobs = new ShellJobs();
  const resolvers: Record<string, () => void> = {};
  const startFake = (id: string, command: string, label?: string) => jobs.start(command, '/work/pi-optchat', (signal, update) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ output: 'stopped', failed: true }), { once: true });
    resolvers[id] = () => resolve({ output: 'done', failed: false, exitCode: 0 });
    update('\u001b[33mstarting\u001b[0m\n');
  }), { id, label, started: NOW - 45_000 });

  startFake('fe001111-0000-0000-0000-000000000001', 'npm run build', 'build api');
  startFake('fe002222-0000-0000-0000-000000000002', 'npm run dev', 'dev server');
  await new Promise(resolve => setTimeout(resolve, 10));

  const longLines = Array.from({ length: 120 }, (_, i) => `\u001b[36mline ${i + 1}\u001b[0m ${'x'.repeat(60)}`).join('\n');
  jobs.update('fe001111-0000-0000-0000-000000000001', longLines);

  const supervision = createRemoteSupervision({ children: () => undefined, shells: () => jobs, now: () => NOW });
  const s = makeState({ supervision });
  const exec = async (text: string) => { const c = remoteCommand(text, s)!; return (await c.command.run(s, c.arg)).text; };

  try {
    const list = await exec('shells');
    assert.match(list, /Shells ativos \(2\)/);
    assert.match(list, /`fe001111`/);
    assert.match(list, /build api/);
    assert.match(list, /`fe002222`/);

    const ambiguous = await exec('shells log fe00');
    assert.match(ambiguous, /corresponde a 2 shells/);

    const log = await exec('shells log fe001 10');
    assert.doesNotMatch(log, /\u001b\[/);
    assert.match(log, /line 120/);
    assert.doesNotMatch(log, /line 10\b/);
    assert.ok(log.length <= 3_000, `shell log should fit message limits, got ${log.length}`);

    const unknown = await exec('shells parar beef');
    assert.match(unknown, /Nenhum shell encontrado/);

    const stopped = await exec('shells parar fe001');
    assert.match(stopped, /Parei o shell `fe001111`/);
    const sh1State = jobs.find('fe001111-0000-0000-0000-000000000001')?.state;
    assert.ok(sh1State === 'stopping' || sh1State === 'stopped', `expected stopping/stopped, got ${sh1State}`);
    assert.equal(jobs.find('fe002222-0000-0000-0000-000000000002')?.state, 'running');
  } finally {
    resolvers['fe002222-0000-0000-0000-000000000002']?.();
    await jobs.close();
  }
});

test('parar preserves main-turn abort without arg and disambiguates or stops targeted workers with arg', async () => {
  const runs = [makeRun({ id: 'aa001111-0000-0000-0000-000000000001', task: 'Worker A' })];
  const jobs = new ShellJobs();
  let resolveShell: (() => void) | undefined;
  jobs.start('sleep 10', '/work/pi-optchat', signal => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ output: '', failed: true }), { once: true });
    resolveShell = () => resolve({ output: '', failed: false, exitCode: 0 });
  }), { id: 'aa002222-0000-0000-0000-000000000002', label: 'Shell A', started: NOW - 10_000 });
  await new Promise(resolve => setTimeout(resolve, 10));

  let mainAborted = 0;
  const supervision = createRemoteSupervision({ children: () => fakeChildren(runs), shells: () => jobs, now: () => NOW });
  const s = makeState({ abort: () => { mainAborted++; return true; }, supervision });
  const exec = async (text: string) => { const c = remoteCommand(text, s)!; return (await c.command.run(s, c.arg)).text; };

  try {
    const mainStop = await exec('parar');
    assert.equal(mainAborted, 1);
    assert.match(mainStop, /Parei o trabalho em andamento/);
    assert.equal(runs[0]!.state, 'running');

    assert.match(await exec('parar shell'), /Informe o ID/);
    assert.equal(jobs.find('aa002222-0000-0000-0000-000000000002')?.state, 'running');

    const amb = await exec('parar aa00');
    assert.match(amb, /corresponde a mais de um item/);
    assert.match(amb, /\[agente\] `aa001111`/);
    assert.match(amb, /\[shell\] `aa002222`/);
    assert.equal(mainAborted, 1);

    const stopOnlyAgent = await exec('parar aa001');
    assert.match(stopOnlyAgent, /Parei o subagente `aa001111`/);
    assert.equal(runs[0]!.state, 'stopped');
    assert.equal(jobs.find('aa002222-0000-0000-0000-000000000002')?.state, 'running');

    const stopOnlyShell = await exec('parar shell aa002');
    assert.match(stopOnlyShell, /Parei o shell `aa002222`/);
    const shState = jobs.find('aa002222-0000-0000-0000-000000000002')?.state;
    assert.ok(shState === 'stopping' || shState === 'stopped', `expected stopping/stopped, got ${shState}`);
  } finally {
    resolveShell?.();
    await jobs.close();
  }
});

test('Slack DM, Slack slash commands, and WhatsApp share identical zero-cost supervision behavior', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-sup-'));
  const runs = [makeRun({ id: 'ff111111-0000-0000-0000-000000000001', task: 'Revisar PR 42' })];
  const jobs = new ShellJobs();
  let resolveShell: (() => void) | undefined;
  jobs.start('npm run test', '/work/pi-optchat', signal => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ output: '', failed: true }), { once: true });
    resolveShell = () => resolve({ output: '', failed: false, exitCode: 0 });
  }), { id: 'ee222222-0000-0000-0000-000000000002', label: 'suite lenta', started: NOW - 20_000 });
  await new Promise(resolve => setTimeout(resolve, 10));

  const supervision = createRemoteSupervision({ children: () => fakeChildren(runs), shells: () => jobs, now: () => NOW });
  const agentPrompts: string[] = [];
  const slackPosts: { path: string; body: any }[] = [];
  const inbox: { seq: number; ts: string; thread: string | null; text: string; channel?: string; channelName?: string; sender?: string; slash?: boolean; responseUrl?: string }[] = [
    { seq: 1, ts: '1.0', thread: null, text: 'agentes' },
    { seq: 2, ts: '2.0', thread: null, text: 'shells', channel: 'C0PROJ', channelName: 'proj', sender: 'U0OWNER', slash: true, responseUrl: 'https://hooks.slack.com/commands/T0/1/x' },
  ];
  const slack = new SlackBridge({ sendUserMessage: ((t: string) => { agentPrompts.push(t); }) as never }, () => ({ dir, name: 'p' }), {
    now: () => NOW,
    supervision,
    schedule: () => {},
    items: () => ({
      prs: [],
      commitments: [],
      workers: [
        ...runs.filter(r => r.state === 'running').map(r => ({ id: r.id, started: r.started, repo: 'pi-optchat', label: r.task })),
        ...jobs.list().filter(j => j.state === 'running').map(j => ({ id: j.id, started: j.started, shell: true as const, label: j.label ?? j.command })),
      ],
    }),
    request: async (_o, path, body) => {
      slackPosts.push({ path, body });
      if (path.startsWith('/v1/slack/inbox')) {
        const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
        return { messages: inbox.filter(m => m.seq > after) };
      }
      return { ok: true, parts: 1, ts: '9.1', channel: 'D1' };
    },
  });

  const waSent: string[] = [];
  const wa = new WhatsAppBridge(
    { sendUserMessage: ((t: string) => { agentPrompts.push(t); }) as never },
    { wacli: 'wacli', chat: '5511999@s.whatsapp.net', operator: 'self' },
    () => dir,
    () => slack.commandState('whatsapp'),
    {
      now: () => NOW,
      run: async (_bin, args) => {
        if (args.includes('list')) {
          return JSON.stringify({
            success: true,
            data: {
              messages: [{
                MsgID: 'm1',
                ChatJID: '5511999@s.whatsapp.net',
                FromMe: true,
                Text: 'parar ff11',
                Timestamp: new Date(NOW + 1000).toISOString(),
              }],
            },
          });
        }
        if (args.includes('send')) {
          const msgIdx = args.indexOf('--message');
          if (msgIdx >= 0) waSent.push(args[msgIdx + 1]!);
          return JSON.stringify({ success: true });
        }
        return JSON.stringify({ success: true });
      },
    },
  );

  try {
    await slack.poll();
    assert.deepEqual(agentPrompts, [], 'Slack DM and slash supervision commands never trigger a model turn');
    assert.ok(slackPosts.some(p => p.path === '/v1/slack/send' && /`ff111111`/.test(p.body.text)));
    assert.ok(slackPosts.some(p => p.path === '/v1/slack/ephemeral' && /`ee222222`/.test(p.body.text)));

    await wa.poll();
    await wa.poll();
    assert.deepEqual(agentPrompts, [], 'WhatsApp supervision command never triggers a model turn');
    assert.equal(waSent.length, 1);
    assert.match(waSent[0]!, /Parei o subagente `ff111111`/);
    assert.equal(runs[0]!.state, 'stopped');
    assert.equal(jobs.find('ee222222-0000-0000-0000-000000000002')?.state, 'running');

    const homeCountBefore = slackPosts.filter(p => p.path === '/v1/slack/home').length;
    inbox.push({ seq: 3, ts: '3.0', thread: null, channel: 'home', text: 'shells parar ee222222' });
    await slack.poll();
    await new Promise(resolve => setTimeout(resolve, 20));
    const homesAfter = slackPosts.filter(p => p.path === '/v1/slack/home');
    assert.ok(homesAfter.length > homeCountBefore, 'App Home refreshes immediately after a remote stop');
    assert.equal(homesAfter.at(-1)?.body.workers, undefined, 'stopped shell disappears from refreshed App Home');
  } finally {
    resolveShell?.();
    await jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
