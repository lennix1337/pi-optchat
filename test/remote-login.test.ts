import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  RemoteLoginManager,
  isAuthExpiryError,
  isProxyPlaceholder,
  looksLikeOAuthCode,
  oauthFamilyFor,
  persistOAuthCredential,
  resolveLoginAccount,
  type AuthStorageLike,
  type OAuthProviderDriver,
  type StoredCredential,
} from '../src/remote-login.ts';
import { homeBody } from '../src/home-dashboard.ts';
import { HttpError } from '../src/assistant-client.ts';
import { remoteCommand } from '../src/remote-commands.ts';
import { accountLines } from '../src/quota-format.ts';
import { SlackBridge } from '../src/slack-bridge.ts';
import { SlackChannel } from '../assistant/src/channels/slack.ts';
import { SlackPoster, SlackRelay } from '../assistant/src/channels/slack-relay.ts';
import { ChannelLedger } from '../assistant/src/channels/inbound.ts';
import { TaskStore } from '../assistant/src/store/db.ts';
import { removeDir } from './support.ts';

const NOW = Date.UTC(2026, 10, 27, 1, 45);
const ANTHROPIC_PLACEHOLDER = 'sk-ant-oat01-pi-multi-account-proxy';
const CODEX_PLACEHOLDER_JWT = [
  Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64'),
  Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'pi-multi-account-proxy' } })).toString('base64'),
  '',
].join('.');

function tempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeAuthStorage(agentDir: string): { storage: AuthStorageLike; reloads: number } {
  const path = join(agentDir, 'auth.json');
  const state = { reloads: 0 };
  const storage: AuthStorageLike = {
    async modify(provider, fn) {
      let current: Record<string, StoredCredential> = {};
      try { current = JSON.parse(readFileSync(path, 'utf8')); } catch {}
      const next = await fn(current[provider]);
      if (next !== undefined) {
        current[provider] = next;
        writeFileSync(path, JSON.stringify(current, null, 2));
      }
      return next ?? current[provider];
    },
    reload() { state.reloads++; },
  };
  return { storage, get reloads() { return state.reloads; } };
}

test('auth expiry, family, placeholder and OAuth code classifiers distinguish real inputs from chat', () => {
  assert.equal(isAuthExpiryError('401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has expired. Re-authenticate to continue."}}'), true);
  assert.equal(isAuthExpiryError('401 {"error":{"message":"invalid x-api-key"}}'), true);
  assert.equal(isAuthExpiryError('429 rate limit exceeded'), false);
  assert.equal(isAuthExpiryError(undefined), false);

  assert.equal(oauthFamilyFor('anthropic'), 'anthropic');
  assert.equal(oauthFamilyFor('anthropic-account-2'), 'anthropic');
  assert.equal(oauthFamilyFor('openai-codex'), 'openai-codex');
  assert.equal(oauthFamilyFor('openai-codex-account-3'), 'openai-codex');
  assert.equal(oauthFamilyFor('google'), undefined);

  assert.equal(isProxyPlaceholder({ type: 'api_key', key: ANTHROPIC_PLACEHOLDER }), true);
  assert.equal(isProxyPlaceholder({ type: 'api_key', key: CODEX_PLACEHOLDER_JWT }), true);
  assert.equal(isProxyPlaceholder({ type: 'api_key', key: 'sk-ant-usr-real-api-key' }), false);

  assert.equal(looksLikeOAuthCode('abc1234567890XYZ#state1234567890ABC'), true);
  assert.equal(looksLikeOAuthCode('https://platform.claude.com/oauth/code/callback?code=abc123&state=xyz'), true);
  assert.equal(looksLikeOAuthCode('qual o status do deploy hoje?'), false);
  assert.equal(looksLikeOAuthCode('oi'), false);
});

test('persistOAuthCredential preserves shadowed proxy placeholder in auth.json and writes sidecar', async t => {
  const agentDir = tempDir('remote-login-shadow-');
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'api_key', key: ANTHROPIC_PLACEHOLDER },
    anthropic: { type: 'api_key', key: 'sk-ant-usr-real-key' },
  }));
  writeFileSync(join(agentDir, 'pi-multi-account-proxy-oauth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'oauth', access: 'old-access', refresh: 'old-refresh', expires: 1 },
  }));
  const { storage } = makeAuthStorage(agentDir);
  await persistOAuthCredential(
    'anthropic-account-2',
    { type: 'oauth', access: 'new-access', refresh: 'new-refresh', expires: NOW + 3_600_000 },
    { agentDir, authStorage: storage },
  );
  const rawAuth = JSON.parse(readFileSync(join(agentDir, 'auth.json'), 'utf8'));
  const sidecar = JSON.parse(readFileSync(join(agentDir, 'pi-multi-account-proxy-oauth.json'), 'utf8'));
  assert.deepEqual(rawAuth['anthropic-account-2'], { type: 'api_key', key: ANTHROPIC_PLACEHOLDER });
  assert.equal(sidecar['anthropic-account-2'].access, 'new-access');
  assert.equal(sidecar['anthropic-account-2'].refresh, 'new-refresh');

  await assert.rejects(
    () => persistOAuthCredential('anthropic', { type: 'oauth', access: 'a', refresh: 'r' }, { agentDir, authStorage: storage }),
    /API key/,
  );
});

test('resolveLoginAccount handles shorthands, single invalidated auto-pick, and API-key skip', t => {
  const agentDir = tempDir('remote-login-resolve-');
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    anthropic: { type: 'api_key', key: 'sk-ant-usr-real-key' },
    'anthropic-account-2': { type: 'api_key', key: ANTHROPIC_PLACEHOLDER },
    'openai-codex': { type: 'oauth', access: 'a', refresh: 'r' },
  }));
  assert.deepEqual(
    resolveLoginAccount('', ['anthropic', 'anthropic-account-2', 'openai-codex'], ['anthropic-account-2', 'anthropic'], agentDir),
    { provider: 'anthropic-account-2' },
  );
  assert.deepEqual(
    resolveLoginAccount('claude 2', ['anthropic-account-2'], [], agentDir),
    { provider: 'anthropic-account-2' },
  );
  assert.deepEqual(
    resolveLoginAccount('claude', ['anthropic', 'anthropic-account-2'], [], agentDir),
    { provider: 'anthropic-account-2' },
  );
  assert.deepEqual(
    resolveLoginAccount('codex 2', ['openai-codex-account-2'], [], agentDir),
    { provider: 'openai-codex-account-2' },
  );
  assert.equal(remoteCommand('login claude 2')?.command.name, 'login');
  assert.equal(remoteCommand('login claude 2')?.arg, 'claude 2');
  assert.equal(remoteCommand('login na conta amanha'), undefined);
});

test('Anthropic expired OAuth run triggers graceful Slack login link, accepts pasted code without leaking it, persists sidecar and resumes DM', async t => {
  const agentDir = tempDir('remote-login-agent-');
  const profileDir = tempDir('remote-login-profile-');
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'api_key', key: ANTHROPIC_PLACEHOLDER },
  }));
  writeFileSync(join(agentDir, 'pi-multi-account-proxy-oauth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'oauth', access: 'expired-tok', refresh: 'dead-ref', expires: NOW - 10_000 },
  }));
  const auth = makeAuthStorage(agentDir);
  const updated: string[] = [];
  let selectedMethod = '';
  let receivedCode = '';
  const fakeAnthropic: OAuthProviderDriver = {
    async login(interaction) {
      selectedMethod = await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'auth_url', url: 'https://claude.ai/oauth/authorize?code=true&state=s1' });
      receivedCode = await interaction.prompt({ type: 'manual_code', message: 'paste' });
      return { type: 'oauth', access: 'fresh-access-secret', refresh: 'fresh-refresh-secret', expires: NOW + 28_800_000 };
    },
  };
  const manager = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    authStorage: () => auth.storage,
    oauthDriver: family => family === 'anthropic' ? fakeAnthropic : undefined,
    onUpdated: provider => updated.push(provider),
  });
  t.after(() => manager.stop());

  const inbox: { seq: number; ts: string; thread: string | null; text: string; channel?: string }[] = [
    { seq: 1, ts: '100.1', thread: null, channel: 'D1', text: 'qual o status dos PRs?' },
  ];
  const sentToPi: string[] = [];
  const posted: { path: string; body?: any }[] = [];
  const bridge = new SlackBridge(
    { sendUserMessage: ((text: string) => { sentToPi.push(text); }) as never },
    () => ({ dir: profileDir, name: 'swlucas05' }),
    {
      now: () => NOW,
      model: () => 'anthropic-account-2/claude-sonnet-5-5',
      failover: () => ({}),
      models: () => [{ provider: 'anthropic-account-2', id: 'claude-sonnet-5-5' }],
      remoteLogin: manager,
      schedule: () => {},
      request: async (_owner, path, body) => {
        posted.push({ path, body });
        if (path.startsWith('/v1/slack/inbox')) {
          const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
          return { messages: inbox.filter(m => m.seq > after) };
        }
        return { parts: 1, ts: '200.1', channel: 'D1' };
      },
    },
  );

  await bridge.poll();
  assert.equal(sentToPi.length, 1);
  bridge.runStarted();
  bridge.sawUserMessage(sentToPi[0]!);
  await bridge.runEnded([{
    role: 'assistant',
    content: [],
    provider: 'anthropic-account-2',
    stopReason: 'error',
    errorMessage: '401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has expired. Re-authenticate to continue."}}',
  } as unknown as AgentMessage]);

  assert.equal(selectedMethod, 'copy_code');
  const loginPost = posted.filter(p => p.path === '/v1/slack/send').at(-1)?.body.text as string;
  assert.match(loginPost, /Sessão expirada em Claude conta 2/);
  assert.match(loginPost, /https:\/\/claude\.ai\/oauth\/authorize\?code=true&state=s1/);
  assert.doesNotMatch(loginPost, /"type":"error"/);

  inbox.push({ seq: 2, ts: '100.2', thread: null, channel: 'D1', text: 'espera um segundo' });
  await bridge.poll();
  assert.equal(sentToPi.length, 2);

  const secretCode = 'antCodeSecret1234567890#stateSecret1234567890';
  inbox.push({ seq: 3, ts: '100.3', thread: null, channel: 'D1', text: secretCode });
  await bridge.poll();
  assert.equal(receivedCode, secretCode);
  assert.equal(sentToPi.some(msg => msg.includes(secretCode)), false);
  assert.deepEqual(updated, ['anthropic-account-2']);
  assert.equal(auth.reloads, 1);
  const sidecar = JSON.parse(readFileSync(join(agentDir, 'pi-multi-account-proxy-oauth.json'), 'utf8'));
  assert.equal(sidecar['anthropic-account-2'].access, 'fresh-access-secret');
  const donePost = posted.filter(p => p.path === '/v1/slack/send').at(-1)?.body.text as string;
  assert.match(donePost, /Login concluído em Claude conta 2/);
  assert.equal(donePost.includes(secretCode), false);
  assert.equal(donePost.includes('fresh-access-secret'), false);
  assert.equal(sentToPi.length, 3, 'original failed Slack DM is automatically resumed after login');
  assert.match(sentToPi[2]!, /qual o status dos PRs\?/);
});

test('OpenAI Codex device-code login starts immediately and completes in background', async t => {
  const agentDir = tempDir('remote-login-codex-');
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'openai-codex-account-2': { type: 'api_key', key: CODEX_PLACEHOLDER_JWT },
  }));
  let finishDevice!: (cred: StoredCredential) => void;
  const completed: any[] = [];
  const updated: string[] = [];
  const fakeCodex: OAuthProviderDriver = {
    async login(interaction) {
      const method = await interaction.prompt({ type: 'select', message: 'method' });
      assert.equal(method, 'device_code');
      interaction.notify({ type: 'device_code', verificationUri: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' });
      return new Promise<StoredCredential>(resolve => { finishDevice = resolve; });
    },
  };
  const manager = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    oauthDriver: family => family === 'openai-codex' ? fakeCodex : undefined,
    onUpdated: provider => updated.push(provider),
    onBackgroundComplete: event => completed.push(event),
  });
  t.after(() => manager.stop());

  const step = await manager.start('openai-codex-account-2');
  assert.match(step.text, /https:\/\/auth\.openai\.com\/codex\/device/);
  assert.match(step.text, /ABCD-1234/);
  assert.equal(completed.length, 0);

  finishDevice({ type: 'oauth', access: 'codex-new', refresh: 'codex-ref', expires: NOW + 3_600_000, accountId: 'acc-2' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(updated, ['openai-codex-account-2']);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].ok, true);
  assert.match(completed[0].text, /Login concluído em Codex conta 2/);
  const sidecar = JSON.parse(readFileSync(join(agentDir, 'pi-multi-account-proxy-oauth.json'), 'utf8'));
  assert.equal(sidecar['openai-codex-account-2'].access, 'codex-new');
});

test('proactive invalidation notice sends one-tap login buttons once and cota/Home flag expired accounts', async t => {
  const agentDir = tempDir('remote-login-notice-');
  const profileDir = tempDir('remote-login-notice-profile-');
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'api_key', key: ANTHROPIC_PLACEHOLDER },
  }));
  const manager = new RemoteLoginManager({ agentDir, now: () => NOW });
  t.after(() => manager.stop());
  const sends: any[] = [];
  const failover = {
    authTypeByProvider: { 'anthropic-account-2': 'oauth', anthropic: 'api_key' },
    usageByProvider: { 'anthropic-account-2': { primary: { usedPercent: 16, resetAt: NOW + 3_600_000 } } },
    invalidatedByProvider: {
      'anthropic-account-2': { tokenHash: 'abc', at: NOW, reason: 'invalid_grant' },
      anthropic: { tokenHash: 'def', at: NOW, reason: 'invalid x-api-key' },
    },
  };
  const bridge = new SlackBridge(
    { sendUserMessage: (() => {}) as never },
    () => ({ dir: profileDir, name: 'swlucas05' }),
    {
      now: () => NOW,
      failover: () => failover,
      remoteLogin: manager,
      schedule: () => {},
      request: async (_owner, path, body) => {
        if (path === '/v1/slack/send') sends.push(body);
        return { parts: 1, ts: '1.1', channel: 'D1' };
      },
    },
  );

  await bridge.notifyAuthInvalidated({ provider: 'anthropic-account-2', at: NOW, reason: 'invalid_grant' });
  await bridge.notifyAuthInvalidated({ provider: 'anthropic-account-2', at: NOW, reason: 'invalid_grant' });
  assert.equal(sends.length, 1, 'duplicate invalidation must notify only once');
  assert.match(sends[0].text, /Claude conta 2/);
  assert.deepEqual(sends[0].commands, ['login anthropic-account-2', 'status']);
  assert.equal(sends[0].choices, undefined);

  const quota = accountLines(failover, NOW).join('\n');
  assert.match(quota, /anthropic-account-2 \[OAuth\]: 🔐 \*login OAuth expirado\* — mande \*login anthropic-account-2\*/);
  assert.match(quota, /anthropic \[API key\]: 🔐 \*API key recusada\* — atualize com `\/login` no terminal/);
  const { status } = homeBody({ dir: profileDir, now: NOW, work: { prs: [], commitments: [] }, approvals: [], waiting: [], quota: failover });
  assert.match(status, /🔐 \*Claude conta 2\* sem login: mande \*login anthropic-account-2\* na DM/);
  assert.match(status, /🔐 \*Claude conta 1\* sem login: troque a chave com `\/login` no terminal/);
});

test('completing Slack login automatically switches the main thread onto the newly authenticated account', async t => {
  const agentDir = tempDir('remote-login-switch-');
  const profileDir = tempDir('remote-login-switch-profile-');
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    anthropic: { type: 'oauth', access: 'old', refresh: 'old-ref', expires: NOW - 10_000 },
    google: { type: 'api_key', key: 'free-key' },
  }));
  const auth = makeAuthStorage(agentDir);
  const fakeAnthropic: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'auth_url', url: 'https://claude.ai/oauth/authorize?code=true&state=s2' });
      await interaction.prompt({ type: 'manual_code', message: 'paste' });
      return { type: 'oauth', access: 'fresh-acc', refresh: 'fresh-ref', expires: NOW + 28_800_000 };
    },
  };
  const manager = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    authStorage: () => auth.storage,
    oauthDriver: family => family === 'anthropic' ? fakeAnthropic : undefined,
  });
  t.after(() => manager.stop());

  let currentModel = 'google/gemini-4-neon';
  const selected: string[] = [];
  const sends: string[] = [];
  const inbox = [
    { seq: 1, ts: '10.1', thread: null, channel: 'D1', text: 'login anthropic' },
    { seq: 2, ts: '10.2', thread: null, channel: 'D1', text: 'codeFresh1234567890#stateFresh1234567890' },
  ];
  const bridge = new SlackBridge(
    { sendUserMessage: (() => {}) as never },
    () => ({ dir: profileDir, name: 'swlucas05' }),
    {
      now: () => NOW,
      model: () => currentModel,
      failover: () => ({}),
      models: () => [
        { provider: 'google', id: 'gemini-4-neon' },
        { provider: 'anthropic', id: 'claude-sonnet-5-5' },
        { provider: 'anthropic', id: 'claude-opus-5-5' },
      ],
      select: async m => {
        currentModel = `${m.provider}/${m.id}`;
        selected.push(currentModel);
        return true;
      },
      remoteLogin: manager,
      schedule: () => {},
      request: async (_owner, path, body) => {
        if (path.startsWith('/v1/slack/inbox')) {
          const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
          return { messages: inbox.filter(m => m.seq > after) };
        }
        if (path === '/v1/slack/send') sends.push((body as { text: string }).text);
        return { parts: 1, ts: '11.1', channel: 'D1' };
      },
    },
  );

  await bridge.poll();
  assert.deepEqual(selected, ['anthropic/claude-opus-5-5']);
  assert.equal(currentModel, 'anthropic/claude-opus-5-5');
  assert.match(sends.at(-1)!, /Cérebro ativo em \*anthropic\/claude-opus-5-5\*/);
});

test('end-to-end: tapping optchat_cmd_0/1 on DM auth alerts and multi-account pickers runs login and status with zero LLM turns', async t => {
  const agentDir = tempDir('remote-login-cmd-agent-');
  const profileDir = tempDir('remote-login-cmd-profile-');
  const relayDir = tempDir('remote-login-cmd-relay-');
  let manager: RemoteLoginManager | undefined;
  let store: TaskStore | undefined;
  let ledger: ChannelLedger | undefined;
  let relay: SlackRelay | undefined;
  t.after(() => {
    relay?.close();
    ledger?.close();
    store?.close();
    manager?.stop();
    removeDir(agentDir);
    removeDir(profileDir);
    removeDir(relayDir);
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'api_key', key: ANTHROPIC_PLACEHOLDER },
    'openai-codex-account-2': { type: 'api_key', key: CODEX_PLACEHOLDER_JWT },
  }));
  const fakeAnthropic: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'auth_url', url: 'https://claude.ai/oauth/authorize?code=true&state=cmd-e2e' });
      await interaction.prompt({ type: 'manual_code', message: 'paste' });
      return { type: 'oauth', access: 'fresh-acc', refresh: 'fresh-ref', expires: NOW + 28_800_000 };
    },
  };
  manager = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    oauthDriver: family => family === 'anthropic' ? fakeAnthropic : undefined,
  });

  const authority = {};
  store = new TaskStore(join(relayDir, 'tasks.sqlite'), 'swlucas05');
  ledger = new ChannelLedger({ databasePath: join(relayDir, 'ledger.sqlite'), profileId: 'swlucas05', operatorAuthority: authority });
  ledger.authorize('slack', 'T0TEST', 'U0OWNER', 'operador', authority);
  relay = new SlackRelay({ databasePath: join(relayDir, 'relay.sqlite'), profileId: 'swlucas05', now: () => NOW });
  const slackCalls: { url: string; body: Record<string, any> }[] = [];
  const poster = new SlackPoster({
    botToken: ['xoxb', 'disposable', 'fixture'].join('-'),
    operator: 'U0OWNER',
    fetch: (async (url: string, init: RequestInit) => {
      slackCalls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ ok: true, ts: `1793000000.00${slackCalls.length}`, channel: 'D0OWNER' }), { status: 200 });
    }) as typeof globalThis.fetch,
  });
  relay.attach(poster);
  const channel = new SlackChannel({ store, ledger, profileId: 'swlucas05', team: 'T0TEST', appId: 'A0TEST', relay });

  const sentToPi: string[] = [];
  const sends: any[] = [];
  const bridge = new SlackBridge(
    { sendUserMessage: ((text: string) => { sentToPi.push(text); }) as never },
    () => ({ dir: profileDir, name: 'swlucas05' }),
    {
      now: () => NOW,
      model: () => 'anthropic-account-2/claude-sonnet-5-5',
      failover: () => ({}),
      models: () => [
        { provider: 'anthropic-account-2', id: 'claude-sonnet-5-5' },
        { provider: 'openai-codex-account-2', id: 'gpt-6.2-sol' },
      ],
      remoteLogin: manager,
      schedule: () => {},
      request: async (_owner, path, body) => {
        if (path.startsWith('/v1/slack/inbox')) {
          const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
          return { messages: relay.after(after, 20) };
        }
        if (path === '/v1/slack/send') {
          sends.push(body);
          const b = body as { text: string; threadTs: string | null; commands?: string[]; choices?: string[] };
          return poster.send(b.text, b.threadTs ?? undefined, undefined, { ...(b.commands ? { commands: b.commands } : {}), ...(b.choices ? { choices: b.choices } : {}) });
        }
        return { ok: true };
      },
    },
  );

  relay.enqueue({ delivery: 'dm:login:1', sender: 'U0OWNER', channel: 'D0OWNER', ts: '1793000000.000100', text: 'login' });
  await bridge.poll();
  assert.equal(sentToPi.length, 0);
  assert.deepEqual(sends.at(-1).commands, ['login anthropic-account-2', 'login openai-codex-account-2']);
  assert.equal(sends.at(-1).choices, undefined);

  const pickerPostTs = '1793000000.001';
  const tapPicker = channel.accept({
    type: 'block_actions', team: { id: 'T0TEST' }, api_app_id: 'A0TEST', user: { id: 'U0OWNER' }, channel: { id: 'D0OWNER' },
    container: { type: 'message', message_ts: pickerPostTs, channel_id: 'D0OWNER' },
    message: { ts: pickerPostTs, text: sends.at(-1).text },
    actions: [{ action_id: 'optchat_cmd_0', value: 'login anthropic-account-2', action_ts: '1793000001.000200' }],
  });
  assert.equal(tapPicker.outcome, 'relayed');
  await bridge.poll();
  assert.equal(sentToPi.length, 0, 'command button tap must never wake the LLM');
  assert.match(sends.at(-1).text, /https:\/\/claude\.ai\/oauth\/authorize\?code=true&state=cmd-e2e/);

  const tapStatus = channel.accept({
    type: 'block_actions', team: { id: 'T0TEST' }, api_app_id: 'A0TEST', user: { id: 'U0OWNER' }, channel: { id: 'D0OWNER' },
    container: { type: 'message', message_ts: '1793000000.002', channel_id: 'D0OWNER' },
    message: { ts: '1793000000.002', text: '🔐 Alerta' },
    actions: [{ action_id: 'optchat_cmd_1', value: 'status', action_ts: '1793000002.000300' }],
  });
  assert.equal(tapStatus.outcome, 'relayed');
  await bridge.poll();
  assert.equal(sentToPi.length, 0, 'status command tap must never wake the LLM');
  assert.match(sends.at(-1).text, /\*Modelo:\*/);
  await relay.idle();
});

test('SlackBridge.send falls back cleanly to plain text without commands when an older assistant rejects commands with HTTP 400', async t => {
  const agentDir = tempDir('remote-login-fallback-agent-');
  const profileDir = tempDir('remote-login-fallback-profile-');
  let manager: RemoteLoginManager | undefined;
  t.after(() => {
    manager?.stop();
    removeDir(agentDir);
    removeDir(profileDir);
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'api_key', key: ANTHROPIC_PLACEHOLDER },
  }));
  manager = new RemoteLoginManager({ agentDir, now: () => NOW });

  const attempts: any[] = [];
  const bridge = new SlackBridge(
    { sendUserMessage: (() => {}) as never },
    () => ({ dir: profileDir, name: 'swlucas05' }),
    {
      now: () => NOW,
      failover: () => ({}),
      remoteLogin: manager,
      schedule: () => {},
      request: async (_owner, path, body) => {
        if (path === '/v1/slack/send') {
          attempts.push(body);
          if ((body as { commands?: unknown }).commands !== undefined) throw new HttpError(400);
          return { parts: 1, ts: '1.1', channel: 'D1' };
        }
        return { ok: true };
      },
    },
  );

  await bridge.notifyAuthInvalidated({ provider: 'anthropic-account-2', at: NOW, reason: 'invalid_grant' });
  assert.equal(attempts.length, 2, 'retries once without commands after HTTP 400');
  assert.deepEqual(attempts[0].commands, ['login anthropic-account-2', 'status']);
  assert.equal(attempts[1].commands, undefined);
  assert.equal(attempts[1].text, attempts[0].text);
});

test('slash /optchat login routes multi-account buttons and copy_code prompts to DM with ephemeral channel redirects, and skips redirects in DM', async t => {
  const agentDir = tempDir('remote-login-slash-agent-');
  const profileDir = tempDir('remote-login-slash-profile-');
  let manager: RemoteLoginManager | undefined;
  t.after(() => {
    manager?.stop();
    removeDir(agentDir);
    removeDir(profileDir);
  });
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'api_key', key: ANTHROPIC_PLACEHOLDER },
    'openai-codex-account-2': { type: 'api_key', key: CODEX_PLACEHOLDER_JWT },
  }));
  let stateCounter = 0;
  const fakeAnthropic: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'auth_url', url: `https://claude.ai/oauth/authorize?code=true&state=slash-${++stateCounter}` });
      await interaction.prompt({ type: 'manual_code', message: 'paste' });
      return { type: 'oauth', access: 'fresh-acc', refresh: 'fresh-ref', expires: NOW + 28_800_000 };
    },
  };
  manager = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    oauthDriver: family => family === 'anthropic' ? fakeAnthropic : undefined,
  });

  const inbox: any[] = [];
  const sends: any[] = [];
  const ephemerals: any[] = [];
  const bridge = new SlackBridge(
    { sendUserMessage: (() => {}) as never },
    () => ({ dir: profileDir, name: 'swlucas05' }),
    {
      now: () => NOW,
      model: () => 'anthropic-account-2/claude-sonnet-5-5',
      failover: () => ({}),
      models: () => [
        { provider: 'anthropic-account-2', id: 'claude-sonnet-5-5' },
        { provider: 'openai-codex-account-2', id: 'gpt-6.2-sol' },
      ],
      remoteLogin: manager,
      schedule: () => {},
      request: async (_owner, path, body) => {
        if (path.startsWith('/v1/slack/inbox')) {
          const after = Number(new URLSearchParams(path.split('?')[1]).get('after'));
          return { messages: inbox.filter(m => m.seq > after) };
        }
        if (path === '/v1/slack/send') {
          sends.push(body);
          return { parts: 1, ts: `10.${sends.length}`, channel: 'D0OWNER' };
        }
        if (path === '/v1/slack/ephemeral') {
          ephemerals.push(body);
          return { parts: 1, via: 'response_url' };
        }
        return { ok: true };
      },
    },
  );

  inbox.push({
    seq: 1, ts: '1.0', thread: null, text: 'login',
    channel: 'C0SHARED', channelName: 'shared', sender: 'U0OWNER',
    slash: true, responseUrl: 'https://hooks.slack.com/commands/T0/1/multi',
  });
  await bridge.poll();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].channel, undefined, 'multi-account picker buttons go to operator DM');
  assert.deepEqual(sends[0].commands, ['login anthropic-account-2', 'login openai-codex-account-2']);
  assert.equal(ephemerals.length, 1, 'invoking shared channel gets an ephemeral DM redirect notice');
  assert.equal(ephemerals[0].channel, 'C0SHARED');
  assert.equal(ephemerals[0].responseUrl, 'https://hooks.slack.com/commands/T0/1/multi');
  assert.match(ephemerals[0].text, /DM/);

  inbox.push({
    seq: 2, ts: '2.0', thread: null, text: 'login anthropic-account-2',
    channel: 'C0SHARED', channelName: 'shared', sender: 'U0OWNER',
    slash: true, responseUrl: 'https://hooks.slack.com/commands/T0/1/oauth',
  });
  await bridge.poll();
  assert.equal(sends.length, 2);
  assert.equal(sends[1].channel, undefined, 'copy_code OAuth prompt goes to operator DM');
  assert.match(sends[1].text, /https:\/\/claude\.ai\/oauth\/authorize\?code=true&state=slash-1/);
  assert.match(sends[1].text, /cole aqui nesta DM/i);
  assert.equal(ephemerals.length, 2, 'invoking shared channel gets an ephemeral DM redirect notice');
  assert.equal(ephemerals[1].channel, 'C0SHARED');
  assert.equal(ephemerals[1].responseUrl, 'https://hooks.slack.com/commands/T0/1/oauth');
  assert.match(ephemerals[1].text, /DM/);
  assert.doesNotMatch(ephemerals[1].text, /oauth\/authorize|cole aqui nesta DM/i, 'shared channel ephemeral never exposes copy_code instructions');

  inbox.push({
    seq: 3, ts: '3.0', thread: null, text: 'login anthropic-account-2',
    channel: 'D0OWNER', channelName: null, sender: 'U0OWNER',
    slash: true, responseUrl: 'https://hooks.slack.com/commands/T0/1/dm-oauth',
  });
  await bridge.poll();
  assert.equal(sends.length, 3);
  assert.equal(sends[2].channel, undefined);
  assert.match(sends[2].text, /https:\/\/claude\.ai\/oauth\/authorize\?code=true&state=slash-2/);
  assert.equal(ephemerals.length, 2, 'slash login inside operator DM does not send a redundant redirect notice');

  inbox.push({
    seq: 4, ts: '4.0', thread: null, text: 'login',
    channel: 'D0OWNER', channelName: null, sender: 'U0OWNER',
    slash: true, responseUrl: 'https://hooks.slack.com/commands/T0/1/dm-multi',
  });
  await bridge.poll();
  assert.equal(sends.length, 4);
  assert.deepEqual(sends[3].commands, ['login anthropic-account-2', 'login openai-codex-account-2']);
  assert.equal(ephemerals.length, 2, 'multi-account slash login inside operator DM does not send a redundant redirect notice');
});

test('RemoteLoginManager tracks originating channel for copy-code wording and device-code completion events', async t => {
  const agentDir = tempDir('remote-login-channel-');
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
    'anthropic-account-2': { type: 'api_key', key: ANTHROPIC_PLACEHOLDER },
    'openai-codex': { type: 'oauth', access: 'old', refresh: 'old-ref', expires: NOW - 10_000 },
  }));

  let resolveDevice!: (cred: StoredCredential) => void;
  let rejectDevice!: (error: Error) => void;
  const events: { ok: boolean; provider: string; channel: string; text: string }[] = [];
  const fakeAnthropic: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'auth_url', url: 'https://claude.ai/oauth/authorize?code=true&state=wa-chan' });
      await interaction.prompt({ type: 'manual_code', message: 'paste' });
      return { type: 'oauth', access: 'fresh-acc', refresh: 'fresh-ref', expires: NOW + 28_800_000 };
    },
  };
  const fakeCodex: OAuthProviderDriver = {
    async login(interaction) {
      await interaction.prompt({ type: 'select', message: 'method' });
      interaction.notify({ type: 'device_code', verificationUri: 'https://auth.openai.com/codex/device', userCode: 'WXYZ-9999' });
      return new Promise<StoredCredential>((resolve, reject) => {
        resolveDevice = resolve;
        rejectDevice = reject;
      });
    },
  };
  const manager = new RemoteLoginManager({
    agentDir,
    now: () => NOW,
    oauthDriver: family => family === 'anthropic' ? fakeAnthropic : family === 'openai-codex' ? fakeCodex : undefined,
    onBackgroundComplete: event => events.push({ ok: event.ok, provider: event.provider, channel: event.channel, text: event.text }),
  });
  t.after(() => manager.stop());

  const waCopy = await manager.start('anthropic-account-2', { reason: 'manual', channel: 'whatsapp' });
  assert.match(waCopy.text, /cole aqui neste chat/i);
  assert.doesNotMatch(waCopy.text, /\bDM\b/);

  const slackCopy = await manager.start('anthropic-account-2', { reason: 'manual', channel: 'slack' });
  assert.match(slackCopy.text, /cole aqui nesta DM/i);

  await manager.start('openai-codex', { reason: 'manual', channel: 'whatsapp' });
  resolveDevice({ type: 'oauth', access: 'wa-codex', refresh: 'wa-ref', expires: NOW + 3_600_000 });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 1);
  assert.equal(events[0]!.ok, true);
  assert.equal(events[0]!.channel, 'whatsapp');

  await manager.start('openai-codex', { reason: 'manual', channel: 'whatsapp' });
  rejectDevice(new Error('device code expired'));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 2);
  assert.equal(events[1]!.ok, false);
  assert.equal(events[1]!.channel, 'whatsapp');

  await manager.start('openai-codex', { reason: 'manual', channel: 'slack' });
  resolveDevice({ type: 'oauth', access: 'slack-codex', refresh: 'slack-ref', expires: NOW + 3_600_000 });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 3);
  assert.equal(events[2]!.ok, true);
  assert.equal(events[2]!.channel, 'slack');
});
