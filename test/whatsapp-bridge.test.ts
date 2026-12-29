import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { BOT_MARK, WHATSAPP_PREFIX, WhatsAppBridge, chunkWhatsAppText, readWhatsAppConfig, registerWhatsAppBridge, validateOutboundFile, type WhatsAppConfig } from '../src/whatsapp-bridge.ts';
import type { CommandState } from '../src/remote-commands.ts';
import { RemoteLoginManager, type OAuthProviderDriver, type StoredCredential } from '../src/remote-login.ts';
import { SlackBridge } from '../src/slack-bridge.ts';

const ME = '5511999990000@s.whatsapp.net', OTHER = '5511888880000@s.whatsapp.net';
const NOW = Date.UTC(2026, 10, 1, 18, 0);
const STATE: CommandState = {
  model: () => 'anthropic-account-2/claude-sonnet-5-5', activity: () => 'Livre', now: () => NOW, failover: () => ({}),
  models: () => [{ provider: 'anthropic-account-2', id: 'claude-sonnet-5-5' }, { provider: 'openai-codex', id: 'gpt-6.1-sol' }], select: async () => true,
};
const at = (s: number) => new Date(NOW + s * 1000).toISOString();

function fixture(config: Partial<WhatsAppConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-bridge-'));
  const agent: string[] = [], calls: string[][] = [];
  let messages: object[] = [];
  const bridge = new WhatsAppBridge({ sendUserMessage: ((text: string) => { agent.push(text); }) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self', ...config }, () => dir, () => STATE, {
      now: () => NOW,
      run: async (_file, args) => {
        calls.push([...args]);
        if (args.includes('list')) { const after = args[args.indexOf('--after') + 1]!; return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } }); }
        return JSON.stringify({ success: true, data: { sent: true, id: 'X' } });
      },
    });
  return {
    dir,
    agent,
    calls,
    bridge,
    set: (list: object[]) => { messages = list; },
    sends: () => calls.filter(c => c.includes('send') && (c.includes('text') || c.includes('file'))),
    reacts: () => calls.filter(c => c.includes('send') && c.includes('react')),
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('the first pass only sets the cursor: old history never reaches the agent', async () => {
  const f = fixture();
  try {
    f.set([{ MsgID: 'old', ChatJID: ME, FromMe: true, Text: 'antigo', Timestamp: at(-60) }]);
    assert.equal(await f.bridge.poll(), 0);
    assert.equal(await f.bridge.poll(), 0);
    assert.deepEqual(f.agent, []);
  } finally { f.close(); }
});

test('self chat: the operator\'s messages reach the agent once, his reply goes back; bot replies and other chats are ignored', async () => {
  const f = fixture();
  try {
    await f.bridge.poll();
    f.set([
      { MsgID: 'a', ChatJID: ME, FromMe: true, Text: 'como ta o CI?', Timestamp: at(1) },
      { MsgID: 'b', ChatJID: ME, FromMe: true, Text: `${BOT_MARK}resposta antiga`, Timestamp: at(2) },
      { MsgID: 'c', ChatJID: OTHER, FromMe: false, SenderJID: OTHER, Text: 'oi, sou outra pessoa', Timestamp: at(3) },
    ]);
    assert.equal(await f.bridge.poll(), 1);
    assert.equal(await f.bridge.poll(), 0, 'the cursor keeps a message from arriving twice');
    assert.deepEqual(f.agent, [`${WHATSAPP_PREFIX}como ta o CI?`]);
    assert.ok(f.calls.filter(c => c.includes('list')).every(c => c.includes('--read-only')), 'reads never write the store');
    f.bridge.sawUserMessage(`${WHATSAPP_PREFIX}como ta o CI?`);
    await f.bridge.runEnded([{ role: 'assistant', content: [{ type: 'text', text: 'Tudo verde.' }] } as unknown as AgentMessage]);
    const [send] = f.sends();
    assert.deepEqual(send!.slice(send!.indexOf('--to'), send!.indexOf('--to') + 2), ['--to', ME], 'only ever to the configured chat');
    assert.ok(send!.includes(`${BOT_MARK}Tudo verde.`));
    assert.ok(send!.includes('--allow-self'));
  } finally { f.close(); }
});

test('a bot-number chat accepts only the operator\'s JID, and commands are answered without the agent', async () => {
  const f = fixture({ chat: ME, operator: ME });
  try {
    await f.bridge.poll();
    f.set([
      { MsgID: 'x', ChatJID: ME, FromMe: true, Text: 'eco do bot', Timestamp: at(1) },
      { MsgID: 'y', ChatJID: ME, FromMe: false, SenderJID: OTHER, Text: 'status', Timestamp: at(2) },
      { MsgID: 'z', ChatJID: ME, FromMe: false, SenderJID: ME, Text: 'cota', Timestamp: at(3) },
      { MsgID: 'w', ChatJID: ME, FromMe: false, SenderJID: ME, Text: 'modelo gpt', Timestamp: at(4) },
    ]);
    assert.equal(await f.bridge.poll(), 2);
    assert.deepEqual(f.agent, []);
    const texts = f.sends().map(c => c[c.indexOf('--message') + 1]);
    assert.match(texts[0]!, /Cota/);
    assert.match(texts[1]!, /pelo WhatsApp não troco/, 'an account switch is never approved from WhatsApp');
    assert.ok(!f.sends()[0]!.includes('--allow-self'));
  } finally { f.close(); }
});

test('config: missing or malformed file keeps the bridge off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-config-'));
  try {
    assert.equal(readWhatsAppConfig(join(dir, 'none.json')), undefined);
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ wacli: 'w', chat: 'not a jid', operator: 'self' }));
    assert.equal(readWhatsAppConfig(join(dir, 'bad.json')), undefined);
    writeFileSync(join(dir, 'ok.json'), JSON.stringify({ wacli: 'w', chat: ME, operator: 'self', account: 'pessoal' }));
    assert.deepEqual(readWhatsAppConfig(join(dir, 'ok.json')), { wacli: 'w', chat: ME, operator: 'self', account: 'pessoal' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a command reply whose send failed is never sent again on the next pass', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-bridge-'));
  const sends: string[][] = [];
  let messages: object[] = [];
  const bridge = new WhatsAppBridge({ sendUserMessage: (() => {}) as never }, { wacli: 'wacli.exe', chat: ME, operator: 'self' }, () => dir, () => STATE, {
    now: () => NOW, warn: () => {},
    run: async (_file, args) => {
      if (args.includes('list')) { const after = args[args.indexOf('--after') + 1]!; return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } }); }
      if (args.includes('react')) return JSON.stringify({ success: true });
      sends.push([...args]); throw new Error('send timed out');
    },
  });
  try {
    await bridge.poll();
    messages = [{ MsgID: 'c1', ChatJID: ME, FromMe: true, Text: 'status', Timestamp: at(5) }];
    await bridge.poll().catch(() => {});
    await bridge.poll().catch(() => {});
    assert.equal(sends.length, 1, 'WhatsApp may already have the first send');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('WhatsApp copy-code OAuth login uses chat-accurate copy, consumes code locally, activates provider, and never leaks code to sendUserMessage', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-login-'));
  const agentDir = mkdtempSync(join(tmpdir(), 'wa-login-agent-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'oauth', access: 'expired', refresh: 'old-ref', expires: NOW - 10_000 },
  }));

  let receivedCode = '';
  const fakeAnthropic: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'auth_url', url: 'https://claude.ai/oauth/authorize?code=true&state=wa-1' });
      receivedCode = await interaction.prompt({ type: 'manual_code', message: 'paste' });
      return { type: 'oauth', access: 'wa-fresh-access', refresh: 'wa-fresh-refresh', expires: NOW + 3_600_000 };
    },
  };
  const remoteLogin = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    oauthDriver: family => family === 'anthropic' ? fakeAnthropic : undefined,
  });
  t.after(() => remoteLogin.stop());

  let currentModel = 'google/gemini-4-neon';
  const selected: string[] = [];
  const agent: string[] = [];
  const sentTexts: string[] = [];
  let messages: object[] = [];

  const slack = new SlackBridge(
    { sendUserMessage: (() => {}) as never },
    () => ({ dir, name: 'swlucas05' }),
    {
      now: () => NOW,
      model: () => currentModel,
      failover: () => ({}),
      models: () => [
        { provider: 'google', id: 'gemini-4-neon' },
        { provider: 'anthropic-account-2', id: 'claude-opus-5-5' },
      ],
      select: async m => {
        currentModel = `${m.provider}/${m.id}`;
        selected.push(currentModel);
        return true;
      },
      remoteLogin,
      schedule: () => {},
      request: async () => ({ parts: 1, ts: '1.1', channel: 'D1' }),
    },
  );

  const bridge = new WhatsAppBridge(
    { sendUserMessage: ((text: string) => { agent.push(text); }) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => slack.commandState('whatsapp'),
    {
      now: () => NOW,
      remoteLogin,
      run: async (_file, args) => {
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        if (args.includes('react')) return JSON.stringify({ success: true });
        sentTexts.push(args[args.indexOf('--message') + 1]!);
        return JSON.stringify({ success: true, data: { sent: true, id: 'X' } });
      },
    },
  );

  await bridge.poll();
  messages = [{ MsgID: 'l1', ChatJID: ME, FromMe: true, Text: 'login claude 2', Timestamp: at(1) }];
  await bridge.poll();
  assert.equal(agent.length, 0);
  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0]!, /https:\/\/claude\.ai\/oauth\/authorize\?code=true&state=wa-1/);
  assert.match(sentTexts[0]!, /cole aqui neste chat/i);
  assert.doesNotMatch(sentTexts[0]!, /\bDM\b/);

  const secretCode = 'waCodeSecret1234567890#waStateSecret1234567890';
  messages = [...messages, { MsgID: 'l2', ChatJID: ME, FromMe: true, Text: secretCode, Timestamp: at(2) }];
  await bridge.poll();
  assert.equal(receivedCode, secretCode);
  assert.equal(agent.length, 0, 'OAuth code must never reach sendUserMessage');
  assert.deepEqual(selected, ['anthropic-account-2/claude-opus-5-5']);
  assert.equal(currentModel, 'anthropic-account-2/claude-opus-5-5');
  assert.equal(sentTexts.length, 2);
  assert.match(sentTexts[1]!, /Login concluído em Claude conta 2/);
  assert.match(sentTexts[1]!, /Cérebro ativo em \*anthropic-account-2\/claude-opus-5-5\*/);
  assert.equal(sentTexts[1]!.includes(secretCode), false);
  const savedAuth = JSON.parse(readFileSync(join(agentDir, 'auth.json'), 'utf8'));
  assert.equal(savedAuth['anthropic-account-2'].access, 'wa-fresh-access');
});

test('WhatsApp cancel handling aborts pending login without triggering a model turn and guards OAuth-like strings during active device login', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-cancel-'));
  const agentDir = mkdtempSync(join(tmpdir(), 'wa-cancel-agent-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'oauth', access: 'expired', refresh: 'old-ref', expires: NOW - 10_000 },
    'openai-codex': { type: 'oauth', access: 'expired', refresh: 'old-ref', expires: NOW - 10_000 },
  }));

  const fakeAnthropic: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'auth_url', url: 'https://claude.ai/oauth/authorize?code=true&state=wa-cancel' });
      await interaction.prompt({ type: 'manual_code', message: 'paste' });
      return { type: 'oauth', access: 'unused', refresh: 'unused', expires: NOW + 3_600_000 };
    },
  };
  const fakeCodex: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'device_code', verificationUri: 'https://auth.openai.com/codex/device', userCode: 'DEV-1234' });
      return new Promise<StoredCredential>(() => {});
    },
  };
  const remoteLogin = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    oauthDriver: family => family === 'anthropic' ? fakeAnthropic : family === 'openai-codex' ? fakeCodex : undefined,
  });
  t.after(() => remoteLogin.stop());

  const agent: string[] = [];
  const sentTexts: string[] = [];
  let messages: object[] = [];
  const slack = new SlackBridge(
    { sendUserMessage: (() => {}) as never },
    () => ({ dir, name: 'swlucas05' }),
    {
      now: () => NOW,
      model: () => 'anthropic-account-2/claude-sonnet-5-5',
      failover: () => ({}),
      models: () => [{ provider: 'anthropic-account-2', id: 'claude-sonnet-5-5' }, { provider: 'openai-codex', id: 'gpt-6.1-sol' }],
      remoteLogin,
      schedule: () => {},
      request: async () => ({ parts: 1, ts: '1.1', channel: 'D1' }),
    },
  );
  const bridge = new WhatsAppBridge(
    { sendUserMessage: ((text: string) => { agent.push(text); }) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => slack.commandState('whatsapp'),
    {
      now: () => NOW,
      remoteLogin,
      run: async (_file, args) => {
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        if (args.includes('react')) return JSON.stringify({ success: true });
        sentTexts.push(args[args.indexOf('--message') + 1]!);
        return JSON.stringify({ success: true, data: { sent: true, id: 'X' } });
      },
    },
  );

  await bridge.poll();
  messages = [
    { MsgID: 'c1', ChatJID: ME, FromMe: true, Text: 'login claude 2', Timestamp: at(1) },
    { MsgID: 'c2', ChatJID: ME, FromMe: true, Text: 'cancelar', Timestamp: at(2) },
  ];
  await bridge.poll();
  assert.equal(agent.length, 0);
  assert.equal(remoteLogin.activeProvider, undefined);
  assert.match(sentTexts[1]!, /Login de \*Claude conta 2\* cancelado/);

  messages = [
    ...messages,
    { MsgID: 'c3', ChatJID: ME, FromMe: true, Text: 'login codex', Timestamp: at(3) },
    { MsgID: 'c4', ChatJID: ME, FromMe: true, Text: 'accidentalCode1234567890#state1234567890', Timestamp: at(4) },
  ];
  await bridge.poll();
  assert.equal(agent.length, 0, 'OAuth-like string during active device login must not reach sendUserMessage');
  assert.match(sentTexts.at(-1)!, /aguarda autorização no navegador/i);
});

test('device-code background completions and failures route to originating bridge (WhatsApp vs Slack)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-bg-'));
  const agentDir = mkdtempSync(join(tmpdir(), 'wa-bg-agent-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'openai-codex': { type: 'oauth', access: 'old', refresh: 'old-ref', expires: NOW - 10_000 },
  }));

  let resolveDevice!: (cred: StoredCredential) => void;
  let rejectDevice!: (error: Error) => void;
  const fakeCodex: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'device_code', verificationUri: 'https://auth.openai.com/codex/device', userCode: 'ROUT-4242' });
      return new Promise<StoredCredential>((resolve, reject) => {
        resolveDevice = resolve;
        rejectDevice = reject;
      });
    },
  };

  let whatsapp!: WhatsAppBridge;
  let slack!: SlackBridge;
  const remoteLogin = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    oauthDriver: family => family === 'openai-codex' ? fakeCodex : undefined,
    onBackgroundComplete: event => {
      if (event.channel === 'whatsapp') void whatsapp.handleBackgroundLogin(event);
      else void slack.handleBackgroundLogin(event);
    },
  });
  t.after(() => remoteLogin.stop());

  let currentModel = 'google/gemini-4-neon';
  const slackSends: string[] = [];
  const waSends: string[] = [];
  let messages: object[] = [];

  slack = new SlackBridge(
    { sendUserMessage: (() => {}) as never },
    () => ({ dir, name: 'swlucas05' }),
    {
      now: () => NOW,
      model: () => currentModel,
      failover: () => ({}),
      models: () => [
        { provider: 'google', id: 'gemini-4-neon' },
        { provider: 'openai-codex', id: 'gpt-6.1-sol' },
      ],
      select: async m => { currentModel = `${m.provider}/${m.id}`; return true; },
      remoteLogin,
      schedule: () => {},
      request: async (_owner, path, body) => {
        if (path === '/v1/slack/send') slackSends.push((body as { text: string }).text);
        return { parts: 1, ts: '1.1', channel: 'D1' };
      },
    },
  );
  whatsapp = new WhatsAppBridge(
    { sendUserMessage: (() => {}) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => slack.commandState('whatsapp'),
    {
      now: () => NOW,
      remoteLogin,
      run: async (_file, args) => {
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        if (args.includes('react')) return JSON.stringify({ success: true });
        waSends.push(args[args.indexOf('--message') + 1]!);
        return JSON.stringify({ success: true, data: { sent: true, id: 'X' } });
      },
    },
  );

  await whatsapp.poll();
  messages = [{ MsgID: 'd1', ChatJID: ME, FromMe: true, Text: 'login codex', Timestamp: at(1) }];
  await whatsapp.poll();
  assert.equal(waSends.length, 1);
  assert.match(waSends[0]!, /ROUT-4242/);
  assert.equal(slackSends.length, 0);

  resolveDevice({ type: 'oauth', access: 'codex-wa-ok', refresh: 'ref', expires: NOW + 3_600_000 });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(waSends.length, 2, 'WhatsApp receives background device-code completion');
  assert.match(waSends[1]!, /Login concluído em Codex conta 1/);
  assert.match(waSends[1]!, /Cérebro ativo em \*openai-codex\/gpt-6\.1-sol\*/);
  assert.equal(slackSends.length, 0, 'Slack does not receive WhatsApp-originated background completion');

  messages = [...messages, { MsgID: 'd2', ChatJID: ME, FromMe: true, Text: 'login codex', Timestamp: at(2) }];
  await whatsapp.poll();
  rejectDevice(new Error('expired_token'));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(waSends.length, 4, 'WhatsApp receives background device-code failure');
  assert.match(waSends[3]!, /falhou ou expirou/i);
  assert.equal(slackSends.length, 0);

  await slack.commandState('slack').login!('codex');
  resolveDevice({ type: 'oauth', access: 'codex-slack-ok', refresh: 'ref', expires: NOW + 3_600_000 });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(slackSends.length, 1, 'Slack receives Slack-originated background completion');
  assert.match(slackSends[0]!, /Login concluído em Codex conta 1/);
  assert.equal(waSends.length, 4, 'WhatsApp does not receive Slack-originated background completion');
});

test('WhatsAppBridge.send splits a 9000-char reply into ordered BOT_MARK chunks with (i/N) headers and preserves full text', async () => {
  const f = fixture();
  try {
    const paragraphs = Array.from({ length: 30 }, (_, i) => `Paragrafo ${String(i + 1).padStart(2, '0')}: ${'texto detalhado '.repeat(18)}fim-${i + 1}.`);
    const reply = paragraphs.join('\n\n');
    assert.ok(reply.length >= 9000, `expected >= 9000 chars, got ${reply.length}`);

    await f.bridge.send(reply);
    const sent = f.sends().map(c => c[c.indexOf('--message') + 1]!);
    assert.equal(sent.length, 3);
    for (let i = 0; i < sent.length; i++) {
      const msg = sent[i]!;
      assert.ok(msg.startsWith(`${BOT_MARK}(${i + 1}/${sent.length})\n`), `chunk ${i + 1} missing BOT_MARK and (${i + 1}/${sent.length}) header`);
      assert.ok(msg.length <= 4000, `chunk ${i + 1} exceeded 4000 chars (${msg.length})`);
    }
    const reconstructed = sent.map((msg, i) => msg.slice(`${BOT_MARK}(${i + 1}/${sent.length})\n`.length)).join('\n\n');
    assert.equal(reconstructed, reply, 'all paragraphs must be preserved in order');
  } finally { f.close(); }
});

test('WhatsAppBridge.send caps extreme replies at 5 chunks and appends a clear truncation notice within 4000 chars', async () => {
  const f = fixture();
  try {
    const extreme = Array.from({ length: 120 }, (_, i) => `Linha ${i + 1}: ${'palavra '.repeat(30)}`).join('\n');
    assert.ok(extreme.length > 25_000);

    await f.bridge.send(extreme);
    const sent = f.sends().map(c => c[c.indexOf('--message') + 1]!);
    assert.equal(sent.length, 5);
    for (let i = 0; i < sent.length; i++) {
      const msg = sent[i]!;
      assert.ok(msg.startsWith(`${BOT_MARK}(${i + 1}/5)\n`));
      assert.ok(msg.length <= 4000, `chunk ${i + 1} exceeded 4000 chars (${msg.length})`);
    }
    assert.match(sent.at(-1)!, /resposta truncada por limite do WhatsApp/);

    const single = chunkWhatsAppText('curto');
    assert.deepEqual(single, [`${BOT_MARK}curto`]);
  } finally { f.close(); }
});

test('inbound voice note without caption is downloaded to whatsapp-files/, transcribed, and delivered to sendUserMessage', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-voice-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agent: string[] = [];
  const calls: string[][] = [];
  const transcribedPaths: string[] = [];
  let messages: object[] = [];

  const bridge = new WhatsAppBridge(
    { sendUserMessage: ((text: string) => { agent.push(text); }) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => STATE,
    {
      now: () => NOW,
      transcribe: async audioPath => {
        transcribedPaths.push(audioPath);
        return 'rodar os testes do backend agora';
      },
      run: async (_file, args) => {
        calls.push([...args]);
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        if (args.includes('download')) {
          const output = args[args.indexOf('--output') + 1]!;
          writeFileSync(output, Buffer.from('OggS-fake-voice-note'));
          return JSON.stringify({ success: true, data: { path: output, mime_type: 'audio/ogg; codecs=opus' } });
        }
        return JSON.stringify({ success: true, data: { sent: true, id: 'X' } });
      },
    },
  );

  await bridge.poll();
  messages = [{ MsgID: 'voice-1', ChatJID: ME, FromMe: true, Text: '', MediaType: 'ptt', Timestamp: at(1) }];
  assert.equal(await bridge.poll(), 1);
  assert.equal(agent.length, 1);
  assert.equal(transcribedPaths.length, 1);
  assert.ok(transcribedPaths[0]!.startsWith(join(dir, 'whatsapp-files')));
  assert.ok(existsSync(transcribedPaths[0]!));
  assert.match(agent[0]!, /^\[WhatsApp\] \(sem texto: só anexo\)/);
  assert.match(agent[0]!, /audio\/ogg; codecs=opus/);
  assert.match(agent[0]!, /Transcrição: "rodar os testes do backend agora"/);
  const downloadCall = calls.find(c => c.includes('download'));
  assert.ok(downloadCall);
  assert.ok(!downloadCall!.includes('--read-only'));
  assert.equal(downloadCall![downloadCall!.indexOf('--chat') + 1], ME);
  assert.equal(downloadCall![downloadCall!.indexOf('--id') + 1], 'voice-1');
});

test('inbound images, videos, stickers, and PDF documents without caption reach sendUserMessage with local path, MIME type, and inspection hints', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-media-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agent: string[] = [];
  let messages: object[] = [];

  const bridge = new WhatsAppBridge(
    { sendUserMessage: ((text: string) => { agent.push(text); }) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => STATE,
    {
      now: () => NOW,
      run: async (_file, args) => {
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        if (args.includes('download')) {
          const output = args[args.indexOf('--output') + 1]!;
          writeFileSync(output, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
          return JSON.stringify({ success: true, data: { path: output } });
        }
        return JSON.stringify({ success: true });
      },
    },
  );

  await bridge.poll();
  messages = [
    { MsgID: 'img-1', ChatJID: ME, FromMe: true, Text: '', MediaType: 'image', MimeType: 'image/png', Filename: 'erro.png', Timestamp: at(1) },
    { MsgID: 'vid-1', ChatJID: ME, FromMe: true, Text: '', MediaType: 'video', MimeType: 'video/mp4', Timestamp: at(2) },
    { MsgID: 'stk-1', ChatJID: ME, FromMe: true, Text: '', MediaType: 'sticker', Timestamp: at(3) },
    { MsgID: 'doc-1', ChatJID: ME, FromMe: true, MediaCaption: 'confere esse PDF', MediaType: 'document', MimeType: 'application/pdf', Filename: 'fatura.pdf', Timestamp: at(4) },
    { MsgID: 'echo-1', ChatJID: ME, FromMe: true, MediaCaption: `${BOT_MARK}grafico.png`, MediaType: 'image', MimeType: 'image/png', Timestamp: at(5) },
  ];

  assert.equal(await bridge.poll(), 4, 'bot media caption echo must be ignored while operator media is accepted');
  assert.equal(agent.length, 4);
  assert.match(agent[0]!, /erro\.png \[image\/png\]: .*whatsapp-files.* \(veja com read\)/);
  assert.doesNotMatch(agent[0]!, /data:image\//);
  assert.match(agent[1]!, /video\.mp4 \[video\/mp4\]: .*whatsapp-files.* \(vídeo: transcreva o áudio dele\)/);
  assert.match(agent[2]!, /sticker\.webp \[image\/webp\]: .*whatsapp-files.* \(veja com read\)/);
  assert.match(agent[3]!, /^\[WhatsApp\] confere esse PDF\n\nAnexos:\n- fatura\.pdf \[application\/pdf\]: .*whatsapp-files.* \(documento: leia com read\)/);
});

test('failed media download and failed transcription forward visible error notes instead of dropping messages', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agent: string[] = [];
  let messages: object[] = [];

  const bridge = new WhatsAppBridge(
    { sendUserMessage: ((text: string) => { agent.push(text); }) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => STATE,
    {
      now: () => NOW,
      maxMediaBytes: 1024,
      transcribe: async () => { throw new Error('whisper model missing'); },
      run: async (_file, args) => {
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        if (args.includes('download')) {
          const id = args[args.indexOf('--id') + 1]!;
          const output = args[args.indexOf('--output') + 1]!;
          if (id === 'dl-fail') return JSON.stringify({ success: false, error: 'media expired on server' });
          if (id === 'too-big') {
            writeFileSync(output, Buffer.alloc(2048, 0x41));
            return JSON.stringify({ success: true, data: { path: output } });
          }
          writeFileSync(output, Buffer.from('fake-audio'));
          return JSON.stringify({ success: true, data: { path: output } });
        }
        return JSON.stringify({ success: true });
      },
    },
  );

  await bridge.poll();
  messages = [
    { MsgID: 'dl-fail', ChatJID: ME, FromMe: true, Text: '', MediaType: 'image', Filename: 'print.png', Timestamp: at(1) },
    { MsgID: 'tx-fail', ChatJID: ME, FromMe: true, Text: '', MediaType: 'audio', Filename: 'nota.ogg', Timestamp: at(2) },
    { MsgID: 'too-big', ChatJID: ME, FromMe: true, Text: '', MediaType: 'document', Filename: 'huge.bin', Timestamp: at(3) },
  ];

  assert.equal(await bridge.poll(), 3);
  assert.equal(agent.length, 3);
  assert.match(agent[0]!, /print\.png \[image\/jpeg\]: não baixou \(wacli: media expired on server\)/);
  assert.match(agent[1]!, /nota\.ogg \[audio\/ogg\]: .* \(transcrição local falhou: whisper model missing\)/);
  assert.match(agent[2]!, /huge\.bin \[application\/octet-stream\]: não baixou \(file_too_large \(2048 bytes\)\)/);
});

test('registerWhatsAppBridge registers deferred whatsapp_send, delivers valid files with BOT_MARK and --allow-self, and suppresses duplicate runEnded reply', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-send-'));
  const workDir = mkdtempSync(join(tmpdir(), 'wa-out-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });
  const chartPath = join(workDir, 'chart.png');
  const reportPath = join(workDir, 'report.txt');
  writeFileSync(chartPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeFileSync(reportPath, 'Resumo limpo do deploy sem segredos.');

  const calls: string[][] = [];
  const tools = new Map<string, { exposure?: string; defaultActive?: boolean; execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; details: unknown }> }>();
  const handlers = new Map<string, ((event: any, ctx?: any) => any)[]>();
  const pi = {
    sendUserMessage: () => {},
    on: (name: string, fn: (event: any, ctx?: any) => any) => {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
    registerTool: (def: any) => { tools.set(def.name, def); },
  } as unknown as ExtensionAPI;

  const bridge = registerWhatsAppBridge(
    pi,
    () => dir,
    () => STATE,
    () => true,
    undefined,
    {
      config: { wacli: 'wacli.exe', chat: ME, operator: 'self', account: 'pessoal' },
      run: async (_file, args) => {
        calls.push([...args]);
        return JSON.stringify({ success: true, data: { sent: true, id: 'S1' } });
      },
    },
  );
  assert.ok(bridge);
  const sendTool = tools.get('whatsapp_send');
  assert.ok(sendTool, 'whatsapp_send tool must be registered');
  assert.equal(sendTool!.exposure, 'deferred');
  assert.equal(sendTool!.defaultActive, false);

  await bridge!.poll();
  const prompt = `${WHATSAPP_PREFIX}manda o grafico`;
  (bridge as any).pending.add(prompt);
  bridge!.sawUserMessage(prompt);

  const res = await sendTool!.execute('call-1', { text: 'Segue o gráfico e o relatório.', files: [chartPath, reportPath] });
  assert.match(res.content[0]!.text, /Sent to the operator's WhatsApp with 2 file\(s\)/);
  assert.equal(calls.length, 2);
  const fileSends = calls.filter(c => c.includes('file'));
  assert.equal(fileSends.length, 2);
  assert.equal(fileSends[0]![fileSends[0]!.indexOf('--account') + 1], 'pessoal');
  assert.equal(fileSends[0]![fileSends[0]!.indexOf('--to') + 1], ME);
  assert.equal(fileSends[0]![fileSends[0]!.indexOf('--caption') + 1], `${BOT_MARK}Segue o gráfico e o relatório.`);
  assert.ok(fileSends[0]!.includes('--allow-self'));
  assert.equal(fileSends[1]![fileSends[1]!.indexOf('--caption') + 1], `${BOT_MARK}${basename(reportPath)}`);
  assert.ok(fileSends[1]!.includes('--allow-self'));

  await bridge!.runEnded([{ role: 'assistant', content: [{ type: 'text', text: 'Resposta final que não deve duplicar.' }] } as unknown as AgentMessage]);
  assert.equal(calls.filter(c => c.includes('send')).length, 2, 'runEnded must not send a duplicate reply after whatsapp_send');
});

test('WhatsAppBridge.sendMessage omits --allow-self for non-self operator and chunks long text before attaching files', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-nonself-'));
  const workDir = mkdtempSync(join(tmpdir(), 'wa-out2-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });
  const docPath = join(workDir, 'summary.txt');
  writeFileSync(docPath, 'Conteúdo seguro.');
  const calls: string[][] = [];

  const bridge = new WhatsAppBridge(
    { sendUserMessage: (() => {}) as never },
    { wacli: 'wacli.exe', chat: ME, operator: ME },
    () => dir,
    () => STATE,
    {
      run: async (_file, args) => {
        calls.push([...args]);
        return JSON.stringify({ success: true });
      },
    },
  );

  const longText = 'Detalhes do relatório. '.repeat(80);
  await bridge.sendMessage(longText, [docPath]);
  assert.equal(calls.length, 2);
  assert.ok(calls[0]!.includes('text'));
  assert.ok(!calls[0]!.includes('--allow-self'));
  assert.ok(calls[1]!.includes('file'));
  assert.ok(!calls[1]!.includes('--allow-self'));
  assert.equal(calls[1]![calls[1]!.indexOf('--caption') + 1], `${BOT_MARK}summary.txt`);
});

test('outbound file validation refuses credentials, detected secrets, disallowed directories, empty/non-regular/oversized files before invoking wacli', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-sec-'));
  const allowedDir = mkdtempSync(join(tmpdir(), 'wa-allowed-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'wa-outside-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(allowedDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  const envFile = join(allowedDir, '.env');
  const authFile = join(allowedDir, 'auth.json');
  const secretFile = join(allowedDir, 'notes.txt');
  const emptyFile = join(allowedDir, 'empty.txt');
  const bigFile = join(allowedDir, 'big.txt');
  const subDir = join(allowedDir, 'subdir');
  const outsideFile = join(outsideDir, 'report.txt');

  writeFileSync(envFile, 'NORMAL_VAR=hello');
  writeFileSync(authFile, '{"ok":true}');
  writeFileSync(secretFile, 'token=ghp_1234567890abcdefghij1234567890');
  writeFileSync(emptyFile, '');
  writeFileSync(bigFile, Buffer.alloc(2048, 0x61));
  mkdirSync(subDir);
  writeFileSync(outsideFile, 'safe content outside allowed roots');

  const calls: string[][] = [];
  const bridge = new WhatsAppBridge(
    { sendUserMessage: (() => {}) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => STATE,
    {
      maxMediaBytes: 1024,
      allowedRoots: [allowedDir],
      run: async (_file, args) => {
        calls.push([...args]);
        return JSON.stringify({ success: true });
      },
    },
  );

  await assert.rejects(() => bridge.sendMessage('env', [envFile]), /file_is_credential/);
  await assert.rejects(() => bridge.sendMessage('auth', [authFile]), /file_is_credential/);
  await assert.rejects(() => bridge.sendMessage('secret', [secretFile]), /file_has_secret/);
  await assert.rejects(() => bridge.sendMessage('outside', [outsideFile]), /file_outside_generated_folders/);
  await assert.rejects(() => bridge.sendMessage('relative', ['relative.txt']), /file_path_not_absolute/);
  await assert.rejects(() => bridge.sendMessage('missing', [join(allowedDir, 'nope.txt')]), /file_not_found/);
  await assert.rejects(() => bridge.sendMessage('empty', [emptyFile]), /file_size_not_allowed/);
  await assert.rejects(() => bridge.sendMessage('big', [bigFile]), /file_size_not_allowed/);
  await assert.rejects(() => bridge.sendMessage('dir', [subDir]), /file_not_regular/);
  assert.equal(calls.length, 0, 'wacli must never be invoked when any outbound file fails validation');

  const okFile = join(allowedDir, 'clean.txt');
  writeFileSync(okFile, 'clean report');
  const validated = await validateOutboundFile(okFile, { allowedRoots: [allowedDir], maxBytes: 1024 });
  assert.equal(validated.name, 'clean.txt');
  assert.equal(validated.bytes, 12);
});

test('inbound quoted-reply fields (snake_case, camelCase, PascalCase) include quoted context in steered prompts', async () => {
  const f = fixture();
  try {
    await f.bridge.poll();
    f.set([
      {
        MsgID: 'q1',
        ChatJID: ME,
        FromMe: true,
        Text: 'qual commit foi esse?',
        quoted_sender_name: 'Rika',
        quoted_text: 'Deploy da API concluído em produção.',
        Timestamp: at(1),
      },
      {
        MsgID: 'q2',
        ChatJID: ME,
        FromMe: true,
        Text: 'pode reverter',
        quotedSenderName: 'Jonas',
        quotedText: 'Migração 042 aplicada',
        Timestamp: at(2),
      },
      {
        MsgID: 'q3',
        ChatJID: ME,
        FromMe: true,
        Text: 'investiga',
        QuotedSenderName: 'CI Bot',
        QuotedText: 'Build falhou na etapa de lint',
        Timestamp: at(3),
      },
      {
        MsgID: 'q4',
        ChatJID: ME,
        FromMe: true,
        Text: 'ok',
        quoted_text: 'Sem remetente explícito',
        Timestamp: at(4),
      },
    ]);
    assert.equal(await f.bridge.poll(), 4);
    assert.equal(f.agent.length, 4);
    assert.equal(f.agent[0], `${WHATSAPP_PREFIX}[Respondendo a Rika: "Deploy da API concluído em produção."]\nqual commit foi esse?`);
    assert.equal(f.agent[1], `${WHATSAPP_PREFIX}[Respondendo a Jonas: "Migração 042 aplicada"]\npode reverter`);
    assert.equal(f.agent[2], `${WHATSAPP_PREFIX}[Respondendo a CI Bot: "Build falhou na etapa de lint"]\ninvestiga`);
    assert.equal(f.agent[3], `${WHATSAPP_PREFIX}[Respondendo: "Sem remetente explícito"]\nok`);
  } finally { f.close(); }
});

test('WhatsAppBridge sends eyes ack reaction on receipt, swaps to checkmark on reply/command completion, and swaps to cross on failed or empty runs', async () => {
  const f = fixture();
  try {
    await f.bridge.poll();
    f.set([
      { MsgID: 'm-ok', ChatJID: ME, FromMe: true, Text: 'como está o deploy?', Timestamp: at(1) },
      { MsgID: 'm-cmd', ChatJID: ME, FromMe: true, Text: 'status', Timestamp: at(2) },
      { MsgID: 'm-err', ChatJID: ME, FromMe: true, Text: 'roda o script', Timestamp: at(3) },
      { MsgID: 'm-empty', ChatJID: ME, FromMe: true, Text: 'verifica logs', Timestamp: at(4) },
    ]);
    assert.equal(await f.bridge.poll(), 4);

    const reactPairs = () => f.reacts().map(c => [c[c.indexOf('--id') + 1], c[c.indexOf('--emoji') + 1]]);
    assert.ok(reactPairs().some(([id, emoji]) => id === 'm-ok' && emoji === '👀'));
    assert.ok(reactPairs().some(([id, emoji]) => id === 'm-cmd' && emoji === '👀'));
    assert.ok(reactPairs().some(([id, emoji]) => id === 'm-cmd' && emoji === '✅'));

    const cmdSend = f.sends()[0]!;
    assert.equal(cmdSend[cmdSend.indexOf('--reply-to') + 1], 'm-cmd');

    f.bridge.sawUserMessage(`${WHATSAPP_PREFIX}como está o deploy?`);
    await f.bridge.runEnded([{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Deploy verde.' }] } as unknown as AgentMessage]);
    assert.ok(reactPairs().some(([id, emoji]) => id === 'm-ok' && emoji === '✅'));
    const okSend = f.sends().find(c => c[c.indexOf('--message') + 1] === `${BOT_MARK}Deploy verde.`)!;
    assert.equal(okSend[okSend.indexOf('--reply-to') + 1], 'm-ok');

    f.bridge.sawUserMessage(`${WHATSAPP_PREFIX}roda o script`);
    await f.bridge.runEnded([{ role: 'assistant', stopReason: 'error', errorMessage: 'provider overloaded', content: [] } as unknown as AgentMessage]);
    assert.ok(reactPairs().some(([id, emoji]) => id === 'm-err' && emoji === '❌'));
    const errSend = f.sends().find(c => c[c.indexOf('--reply-to') + 1] === 'm-err')!;
    assert.match(errSend[errSend.indexOf('--message') + 1]!, /provider overloaded/);

    f.bridge.sawUserMessage(`${WHATSAPP_PREFIX}verifica logs`);
    await f.bridge.runEnded([{ role: 'assistant', stopReason: 'stop', content: [] } as unknown as AgentMessage]);
    assert.ok(reactPairs().some(([id, emoji]) => id === 'm-empty' && emoji === '❌'));
    const emptySend = f.sends().find(c => c[c.indexOf('--reply-to') + 1] === 'm-empty')!;
    assert.match(emptySend[emptySend.indexOf('--message') + 1]!, /sem resposta em texto/);
  } finally { f.close(); }
});

test('send() and sendMessage() pass --reply-to only on the first outbound chunk/message and fall back once if wacli rejects quoting', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-quote-'));
  const workDir = mkdtempSync(join(tmpdir(), 'wa-quote-out-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });
  const file1 = join(workDir, 'a.txt');
  const file2 = join(workDir, 'b.txt');
  writeFileSync(file1, 'conteudo a');
  writeFileSync(file2, 'conteudo b');

  const calls: string[][] = [];
  let rejectReplyTo = false;
  const bridge = new WhatsAppBridge(
    { sendUserMessage: (() => {}) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => STATE,
    {
      now: () => NOW,
      run: async (_file, args) => {
        calls.push([...args]);
        if (rejectReplyTo && args.includes('--reply-to')) {
          return JSON.stringify({ success: false, error: 'unknown flag: --reply-to' });
        }
        return JSON.stringify({ success: true, data: { sent: true, id: 'S1' } });
      },
    },
  );

  const longReply = Array.from({ length: 25 }, (_, i) => `Paragrafo ${i + 1}: ${'detalhe '.repeat(25)}`).join('\n\n');
  await bridge.send(longReply, { replyTo: 'msg-multi' });
  const textCalls = calls.filter(c => c.includes('text'));
  assert.ok(textCalls.length >= 2);
  assert.equal(textCalls[0]![textCalls[0]!.indexOf('--reply-to') + 1], 'msg-multi');
  assert.ok(textCalls.slice(1).every(c => !c.includes('--reply-to')), 'only first chunk passes --reply-to');
  assert.ok(calls.some(c => c.includes('react') && c.includes('msg-multi') && c.includes('✅')));

  calls.length = 0;
  rejectReplyTo = true;
  await bridge.send('resposta com fallback', { replyTo: 'msg-fb' });
  const fbTextCalls = calls.filter(c => c.includes('text'));
  assert.equal(fbTextCalls.length, 2, 'must retry once without --reply-to');
  assert.ok(fbTextCalls[0]!.includes('--reply-to'));
  assert.ok(!fbTextCalls[1]!.includes('--reply-to'));
  assert.ok(calls.some(c => c.includes('react') && c.includes('msg-fb') && c.includes('✅')));

  calls.length = 0;
  rejectReplyTo = true;
  await bridge.sendMessage('legenda curta', [file1, file2], { replyTo: 'msg-files' });
  const fileCalls = calls.filter(c => c.includes('file'));
  assert.equal(fileCalls.length, 3, 'first file retries once without --reply-to, second file sends directly');
  assert.equal(fileCalls[0]![fileCalls[0]!.indexOf('--reply-to') + 1], 'msg-files');
  assert.ok(!fileCalls[1]!.includes('--reply-to'));
  assert.ok(!fileCalls[2]!.includes('--reply-to'));
  assert.ok(calls.some(c => c.includes('react') && c.includes('msg-files') && c.includes('✅')));
});

test('pre-dispatch handle() failure leaves cursor uncommitted for retry, reacts with cross, and notifies the chat', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-predispatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls: string[][] = [];
  const warnings: string[] = [];
  const agent: string[] = [];
  let messages: object[] = [];
  let failSendUserMessage = true;

  const bridge = new WhatsAppBridge(
    {
      sendUserMessage: ((text: string) => {
        if (failSendUserMessage) throw new Error('pi queue unavailable');
        agent.push(text);
      }) as never,
    },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => STATE,
    {
      now: () => NOW,
      warn: text => warnings.push(text),
      run: async (_file, args) => {
        calls.push([...args]);
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        return JSON.stringify({ success: true, data: { sent: true, id: 'N1' } });
      },
    },
  );

  await bridge.poll();
  messages = [
    { MsgID: 'p1', ChatJID: ME, FromMe: true, Text: 'primeira pergunta', Timestamp: at(1) },
    { MsgID: 'p2', ChatJID: ME, FromMe: true, Text: 'segunda pergunta', Timestamp: at(2) },
  ];

  assert.equal(await bridge.poll(), 0, 'failed pre-dispatch message is not counted as handled');
  assert.equal(agent.length, 0);
  assert.ok(warnings.some(w => /pi queue unavailable/.test(w)), 'local warning must still be logged');
  assert.ok(calls.some(c => c.includes('react') && c.includes('p1') && c.includes('❌')), 'failed message gets cross reaction');
  const noticeCall = calls.find(c => c.includes('text') && c.includes('p1'));
  assert.ok(noticeCall, 'operator receives a concise error notice in chat');
  assert.match(noticeCall![noticeCall!.indexOf('--message') + 1]!, /pi queue unavailable/);
  const cursorAfterFail = JSON.parse(readFileSync(join(dir, 'whatsapp-cursor.json'), 'utf8'));
  assert.ok(!cursorAfterFail.seen.includes('p1'), 'cursor must not mark failed pre-dispatch message as seen');
  assert.ok(!cursorAfterFail.seen.includes('p2'), 'later messages must not advance cursor past failed p1');

  failSendUserMessage = false;
  assert.equal(await bridge.poll(), 2, 'retry processes both p1 and p2 in order once dispatch recovers');
  assert.deepEqual(agent, [`${WHATSAPP_PREFIX}primeira pergunta`, `${WHATSAPP_PREFIX}segunda pergunta`]);
});

test('reaction errors never block message handling, command replies, or runEnded delivery', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-react-err-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agent: string[] = [];
  const textSends: string[][] = [];
  let messages: object[] = [];

  const bridge = new WhatsAppBridge(
    { sendUserMessage: ((text: string) => { agent.push(text); }) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => STATE,
    {
      now: () => NOW,
      run: async (_file, args) => {
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        if (args.includes('react')) throw new Error('react not supported');
        textSends.push([...args]);
        return JSON.stringify({ success: true, data: { sent: true, id: 'OK' } });
      },
    },
  );

  await bridge.poll();
  messages = [
    { MsgID: 'r1', ChatJID: ME, FromMe: true, Text: 'status', Timestamp: at(1) },
    { MsgID: 'r2', ChatJID: ME, FromMe: true, Text: 'oi', Timestamp: at(2) },
  ];
  assert.equal(await bridge.poll(), 2);
  assert.equal(textSends.length, 1, 'command reply still delivered despite react error');
  assert.deepEqual(agent, [`${WHATSAPP_PREFIX}oi`]);

  bridge.sawUserMessage(`${WHATSAPP_PREFIX}oi`);
  await bridge.runEnded([{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Tudo certo!' }] } as unknown as AgentMessage]);
  assert.equal(textSends.length, 2, 'runEnded reply still delivered despite react error');
  assert.equal(textSends[1]![textSends[1]!.indexOf('--message') + 1], `${BOT_MARK}Tudo certo!`);
});

test('sendMessage() quotes the active WhatsApp turn MsgID on the first outbound message and swaps ack reaction to checkmark', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-turn-sendmsg-'));
  const workDir = mkdtempSync(join(tmpdir(), 'wa-turn-out-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });
  const docPath = join(workDir, 'summary.txt');
  writeFileSync(docPath, 'Conteúdo seguro do resumo.');

  const calls: string[][] = [];
  const agent: string[] = [];
  let messages: object[] = [];
  const bridge = new WhatsAppBridge(
    { sendUserMessage: ((text: string) => { agent.push(text); }) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => STATE,
    {
      now: () => NOW,
      run: async (_file, args) => {
        calls.push([...args]);
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        return JSON.stringify({ success: true, data: { sent: true, id: 'F1' } });
      },
    },
  );

  await bridge.poll();
  messages = [{ MsgID: 'turn-1', ChatJID: ME, FromMe: true, Text: 'manda o resumo', Timestamp: at(1) }];
  assert.equal(await bridge.poll(), 1);
  bridge.sawUserMessage(agent[0]!);

  const longText = 'Detalhes completos. '.repeat(80);
  await bridge.sendMessage(longText, [docPath]);
  bridge.answered();

  const textCall = calls.find(c => c.includes('text'))!;
  const fileCall = calls.find(c => c.includes('file'))!;
  assert.equal(textCall[textCall.indexOf('--reply-to') + 1], 'turn-1', 'first outbound text chunk quotes the operator message');
  assert.ok(!fileCall.includes('--reply-to'), 'subsequent file send does not repeat --reply-to');
  assert.ok(calls.some(c => c.includes('react') && c.includes('turn-1') && c.includes('👀')));
  assert.ok(calls.some(c => c.includes('react') && c.includes('turn-1') && c.includes('✅')));
});

test('runEnded on expired OAuth token starts WhatsApp copy-code login and resumes the interrupted prompt after login completes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-auth-resume-'));
  const agentDir = mkdtempSync(join(tmpdir(), 'wa-auth-resume-agent-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'oauth', access: 'expired', refresh: 'old-ref', expires: NOW - 10_000 },
  }));

  const fakeAnthropic: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'auth_url', url: 'https://claude.ai/oauth/authorize?code=true&state=wa-resume-1' });
      await interaction.prompt({ type: 'manual_code', message: 'paste' });
      return { type: 'oauth', access: 'wa-resumed-access', refresh: 'wa-resumed-refresh', expires: NOW + 3_600_000 };
    },
  };
  const remoteLogin = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    oauthDriver: family => family === 'anthropic' ? fakeAnthropic : undefined,
  });
  t.after(() => remoteLogin.stop());

  let currentModel = 'google/gemini-4-neon';
  const agent: string[] = [];
  const sentTexts: string[] = [];
  let messages: object[] = [];
  const state: CommandState = {
    model: () => currentModel,
    activity: () => 'Livre',
    now: () => NOW,
    failover: () => ({}),
    models: () => [
      { provider: 'google', id: 'gemini-4-neon' },
      { provider: 'anthropic-account-2', id: 'claude-opus-5-5' },
    ],
    select: async m => { currentModel = `${m.provider}/${m.id}`; return true; },
  };
  const bridge = new WhatsAppBridge(
    { sendUserMessage: ((text: string) => { agent.push(text); }) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => state,
    {
      now: () => NOW,
      remoteLogin,
      run: async (_file, args) => {
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        if (args.includes('react')) return JSON.stringify({ success: true });
        sentTexts.push(args[args.indexOf('--message') + 1]!);
        return JSON.stringify({ success: true, data: { sent: true, id: 'X' } });
      },
    },
  );

  await bridge.poll();
  messages = [{ MsgID: 'p1', ChatJID: ME, FromMe: true, Text: 'resuma o status do deploy', Timestamp: at(1) }];
  await bridge.poll();
  assert.deepEqual(agent, [`${WHATSAPP_PREFIX}resuma o status do deploy`]);
  bridge.sawUserMessage(agent[0]!);

  await bridge.runEnded([{
    role: 'assistant',
    content: [],
    provider: 'anthropic-account-2',
    stopReason: 'error',
    errorMessage: '401 authentication_error: OAuth access token has expired',
  } as unknown as AgentMessage]);

  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0]!, /https:\/\/claude\.ai\/oauth\/authorize\?code=true&state=wa-resume-1/);
  assert.match(sentTexts[0]!, /aqui neste chat/i);
  assert.doesNotMatch(sentTexts[0]!, /\bDM\b/);
  assert.doesNotMatch(sentTexts[0]!, /terminou sem resposta em texto/);

  messages = [...messages, { MsgID: 'p2', ChatJID: ME, FromMe: true, Text: 'codeResumed123456#stateResumed123456', Timestamp: at(2) }];
  await bridge.poll();
  assert.equal(currentModel, 'anthropic-account-2/claude-opus-5-5');
  assert.equal(sentTexts.length, 2);
  assert.match(sentTexts[1]!, /Login concluído em Claude conta 2/);
  assert.match(sentTexts[1]!, /Retomando sua última mensagem/);
  assert.deepEqual(agent, [
    `${WHATSAPP_PREFIX}resuma o status do deploy`,
    `${WHATSAPP_PREFIX}resuma o status do deploy`,
  ], 'interrupted WhatsApp prompt must be re-queued after copy-code login');

  bridge.sawUserMessage(agent[1]!);
  await bridge.runEnded([{ role: 'assistant', content: [{ type: 'text', text: 'Deploy concluído com sucesso.' }] } as unknown as AgentMessage]);
  assert.equal(sentTexts.length, 3);
  assert.match(sentTexts[2]!, /Deploy concluído com sucesso\./);
});

test('runEnded on expired OAuth token with device-code login resumes the interrupted WhatsApp prompt on background completion', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-bg-resume-'));
  const agentDir = mkdtempSync(join(tmpdir(), 'wa-bg-resume-agent-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'openai-codex': { type: 'oauth', access: 'expired', refresh: 'old-ref', expires: NOW - 10_000 },
  }));

  let resolveDevice!: (cred: StoredCredential) => void;
  const fakeCodex: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'device_code', verificationUri: 'https://auth.openai.com/codex/device', userCode: 'WA-9999' });
      return new Promise<StoredCredential>(resolve => { resolveDevice = resolve; });
    },
  };

  let bridge!: WhatsAppBridge;
  const remoteLogin = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    oauthDriver: family => family === 'openai-codex' ? fakeCodex : undefined,
    onBackgroundComplete: event => { void bridge.handleBackgroundLogin(event); },
  });
  t.after(() => remoteLogin.stop());

  let currentModel = 'google/gemini-4-neon';
  const agent: string[] = [];
  const sentTexts: string[] = [];
  let messages: object[] = [];
  const state: CommandState = {
    model: () => currentModel,
    activity: () => 'Livre',
    now: () => NOW,
    failover: () => ({}),
    models: () => [
      { provider: 'google', id: 'gemini-4-neon' },
      { provider: 'openai-codex', id: 'gpt-6.1-sol' },
    ],
    select: async m => { currentModel = `${m.provider}/${m.id}`; return true; },
  };
  bridge = new WhatsAppBridge(
    { sendUserMessage: ((text: string) => { agent.push(text); }) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => state,
    {
      now: () => NOW,
      remoteLogin,
      run: async (_file, args) => {
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        if (args.includes('react')) return JSON.stringify({ success: true });
        sentTexts.push(args[args.indexOf('--message') + 1]!);
        return JSON.stringify({ success: true, data: { sent: true, id: 'X' } });
      },
    },
  );

  await bridge.poll();
  messages = [{ MsgID: 'd1', ChatJID: ME, FromMe: true, Text: 'rode os testes de integração', Timestamp: at(1) }];
  await bridge.poll();
  bridge.sawUserMessage(agent[0]!);

  await bridge.runEnded([{
    role: 'assistant',
    content: [],
    provider: 'openai-codex',
    stopReason: 'error',
    errorMessage: '401 invalid_grant: token expired',
  } as unknown as AgentMessage]);

  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0]!, /WA-9999/);
  assert.doesNotMatch(sentTexts[0]!, /\bDM\b/);

  resolveDevice({ type: 'oauth', access: 'codex-resumed', refresh: 'ref', expires: NOW + 3_600_000 });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(currentModel, 'openai-codex/gpt-6.1-sol');
  assert.equal(sentTexts.length, 2);
  assert.match(sentTexts[1]!, /Login concluído em Codex conta 1/);
  assert.deepEqual(agent, [
    `${WHATSAPP_PREFIX}rode os testes de integração`,
    `${WHATSAPP_PREFIX}rode os testes de integração`,
  ], 'interrupted WhatsApp prompt must be re-queued after background device-code login');
});

test('runEnded classifies quota cooldown, scrubbed API/abort errors, self-restart, and auth fallback without remoteLogin', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-classify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let failoverState: unknown = {};
  let quotaBackAt: number | undefined;
  let isRestarting = false;
  const sentTexts: string[] = [];
  const state: CommandState = {
    ...STATE,
    failover: () => failoverState,
  };
  const bridge = new WhatsAppBridge(
    { sendUserMessage: (() => {}) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => state,
    {
      now: () => NOW,
      quotaBack: () => quotaBackAt,
      restarting: () => isRestarting,
      run: async (_file, args) => {
        if (args.includes('react')) return JSON.stringify({ success: true });
        sentTexts.push(args[args.indexOf('--message') + 1]!);
        return JSON.stringify({ success: true, data: { sent: true, id: 'X' } });
      },
    },
  );

  const runWith = async (msg: Record<string, unknown>) => {
    const prompt = `${WHATSAPP_PREFIX}teste`;
    (bridge as any).pending.add(prompt);
    bridge.sawUserMessage(prompt);
    await bridge.runEnded([msg as unknown as AgentMessage]);
  };

  failoverState = { pendingOwner: `${process.pid}:1:abc`, pendingReason: 'all accounts exhausted: 429' };
  quotaBackAt = NOW + 2 * 3_600_000;
  await runWith({ role: 'assistant', content: [], stopReason: 'error', errorMessage: '429 rate limit exceeded' });
  assert.match(sentTexts.at(-1)!, /As contas de IA bateram no limite\. Volto sozinho por volta das 17h00/);

  failoverState = {};
  quotaBackAt = undefined;
  const leakedToken = ['ghp_', '1234567890abcdefghij1234567890'].join('');
  await runWith({ role: 'assistant', content: [], stopReason: 'error', errorMessage: `upstream 502 with ${leakedToken}` });
  assert.match(sentTexts.at(-1)!, /A execução parou sem resposta \(error\): upstream 502/);
  assert.equal(sentTexts.at(-1)!.includes(leakedToken), false, 'API error reply must scrub secrets');

  await runWith({ role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'cancelled by operator' });
  assert.match(sentTexts.at(-1)!, /A execução parou sem resposta \(aborted\): cancelled by operator/);

  isRestarting = true;
  await runWith({ role: 'assistant', content: [], stopReason: 'aborted' });
  assert.match(sentTexts.at(-1)!, /Reiniciando o Pi, como pedido/);
  isRestarting = false;

  await runWith({ role: 'assistant', content: [], provider: 'anthropic-account-2', stopReason: 'error', errorMessage: '401 token has expired' });
  assert.match(sentTexts.at(-1)!, /Sessão expirada em \*Claude conta 2\*/);
  assert.match(sentTexts.at(-1)!, /aqui neste chat/);
  assert.doesNotMatch(sentTexts.at(-1)!, /\bDM\b/);
});

test('thrown exceptions inside command execution or login input send a scrubbed error reply to WhatsApp instead of silence', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-cmd-err-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const leakedCmdSecret = ['sk-ant-', 'api03-abcdefghijklmnopqrstuvwx123456'].join('');
  const leakedLoginSecret = ['ghp_', '9876543210zyxwvutsrq9876543210'].join('');
  const sentTexts: string[] = [];
  const warnings: string[] = [];
  let messages: object[] = [];
  const brokenState: CommandState = {
    ...STATE,
    activity: () => { throw new Error(`store unavailable (${leakedCmdSecret})`); },
  };
  const brokenLogin = {
    tryConsumeInput: async () => { throw new Error(`keyring locked (${leakedLoginSecret})`); },
  } as unknown as RemoteLoginManager;

  const bridge = new WhatsAppBridge(
    { sendUserMessage: (() => {}) as never },
    { wacli: 'wacli.exe', chat: ME, operator: 'self' },
    () => dir,
    () => brokenState,
    {
      now: () => NOW,
      warn: text => warnings.push(text),
      remoteLogin: brokenLogin,
      run: async (_file, args) => {
        if (args.includes('list')) {
          const after = args[args.indexOf('--after') + 1]!;
          return JSON.stringify({ success: true, data: { messages: messages.filter((m: any) => m.Timestamp > after) } });
        }
        if (args.includes('react')) return JSON.stringify({ success: true });
        sentTexts.push(args[args.indexOf('--message') + 1]!);
        return JSON.stringify({ success: true, data: { sent: true, id: 'X' } });
      },
    },
  );

  await bridge.poll();
  messages = [
    { MsgID: 'e1', ChatJID: ME, FromMe: true, Text: 'status', Timestamp: at(1) },
    { MsgID: 'e2', ChatJID: ME, FromMe: true, Text: 'oi tudo bem', Timestamp: at(2) },
  ];
  assert.equal(await bridge.poll(), 2);
  assert.equal(sentTexts.length, 2);
  assert.equal(warnings.length, 0);

  assert.match(sentTexts[0]!, /Não consegui executar o comando \*status\*/);
  assert.match(sentTexts[0]!, /store unavailable/);
  assert.match(sentTexts[0]!, /Tente novamente/);
  assert.equal(sentTexts[0]!.includes(leakedCmdSecret), false, 'command error reply must scrub secrets');

  assert.match(sentTexts[1]!, /Não consegui executar o login/);
  assert.match(sentTexts[1]!, /keyring locked/);
  assert.match(sentTexts[1]!, /Tente novamente/);
  assert.equal(sentTexts[1]!.includes(leakedLoginSecret), false, 'login input error reply must scrub secrets');
});
