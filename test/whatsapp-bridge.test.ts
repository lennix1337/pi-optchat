import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { BOT_MARK, WHATSAPP_PREFIX, WhatsAppBridge, chunkWhatsAppText, readWhatsAppConfig, type WhatsAppConfig } from '../src/whatsapp-bridge.ts';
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
  return { dir, agent, calls, bridge, set: (list: object[]) => { messages = list; }, sends: () => calls.filter(c => c.includes('send')), close: () => rmSync(dir, { recursive: true, force: true }) };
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
    assert.ok(f.calls[1]!.includes('--read-only'), 'reads never write the store');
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
