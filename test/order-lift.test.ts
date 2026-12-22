import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { registerEffectApprovals } from '../src/authorization-hooks.ts';
import { checkoutSlug } from '../src/checkout-slug.ts';
import type { Repo } from '../src/autonomy.ts';
import { grantCovers, orderGrantFor, readOperationalState, updateOperationalState, type OperationalUpdate } from '../src/operational-state.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { budgetNote, MID_RUN } from '../src/slack-policy.ts';
import { assistantMessage } from './messages.ts';
import { withTempDir } from './support.ts';


const LIVE_CONTRACT = {
  version: 1, default: 'ask', rules: [
    { action: 'force-push', scope: ['*'], level: 'ask', note: 'never force without the operator' },
    { action: 'deploy', scope: ['*'], level: 'ask', note: 'deploys need an explicit OK naming the release' },
    { action: 'production-write', scope: ['*'], level: 'ask', note: 'production data and services need an explicit OK' },
    { action: 'publish', scope: ['*'], level: 'ask', note: 'releases and packages need an explicit OK' },
    { action: 'global-install', scope: ['*'], level: 'ask', note: 'machine changes need an OK' },
    { action: 'paid', scope: ['subagent'], level: 'report', note: 'delegated agents on the plan, reported' },
    { action: 'paid', scope: ['*'], level: 'ask', note: 'direct model runs (bench, pi -p, A/B) cost money' },
    { action: 'discard', scope: ['worktree-cleanup'], level: 'free', note: 'merged worktrees may always go (2026-10-27)' },
    { action: 'discard', scope: ['*'], level: 'ask', note: 'discarding work needs an OK' },
    { action: 'recursive-delete', scope: ['*/node_modules', '*/target', '*/target-*', '*/__pycache__', '*/.repro', '*/.repro/*', '*/dist', '*/.next', 'c:/projetos/local-validation/*', '*/worktrees/_tmp/*', 'c:/tmp/*'], level: 'free', note: 'generated, build or scratch folders' },
    { action: 'recursive-delete', scope: ['*'], level: 'ask', note: 'outside temp, build and scratch folders needs an OK' },
    { action: 'push', scope: ['lennix1337/*', 'tecnologia-ai/*'], level: 'free', note: 'branches and PRs are always allowed' },
    { action: 'push-main', scope: ['lennix1337/pi-optchat', 'lennix1337/pi-subagents', 'lennix1337/pi-goal-x', 'lennix1337/pi-multi-account', 'lennix1337/pi-ripwire', 'lennix1337/pi-ripwire-but-better', 'lennix1337/pi-release-progress', 'lennix1337/ripwire', 'lennix1337/dotfiles'], level: 'report', note: 'Pi forks and dotfiles to main after gates' },
    { action: 'merge', scope: ['lennix1337/*'], level: 'report', note: 'own-repo PRs after review and checks, no deploy' },
    { action: 'merge', scope: ['tecnologia-ai/*'], level: 'ask', note: 'DentAI merges need a per-PR OK' },
  ],
};


const REPO: Repo = {
  slug: path => path === 'c:/projetos/dentai-mono' ? 'tecnologia-ai/dentai' : undefined,
  branch: path => path === 'c:/projetos/dentai-mono' ? 'main' : undefined,
  script: () => undefined,
};
const fixtureSlugs = (folder: string) => folder === 'c:/projetos/dentai-mono' ? 'tecnologia-ai/dentai' : undefined;

const MERGE = String.raw`cd C:/projetos/dentai-mono && gh pr merge 127 --repo tecnologia-ai/dentai --squash 2>&1 | tail -3; gh pr view 127 --repo tecnologia-ai/dentai --json state,mergeCommit --jq '"\(.state) \(.mergeCommit.oid)"'`;
const DEPLOY = String.raw`cd C:/projetos/dentai-mono && pwsh -NoProfile -File scripts/release/deploy-changed.ps1 -Commit 9781524fc90c09a4acfe8f92dc28a6862d548360 -PolicyFile "C:\projetos\local-validation\runs\denta-102\release-policy-9781524f.json"`;
const GRANT = { action: 'merge' as const, scope: 'C:/projetos/dentai-mono', allow: true, until: 'done' };
const ORDER = {
  kind: 'authorization' as const, text: 'pode fazer o merge e deploy', sourceMessageId: '86853', grant: GRANT,
} satisfies OperationalUpdate;
const QUOTES: Record<string, string> = { '86853': 'pode fazer o merge e deploy' };


function waitsForOperator(refusal: { block?: boolean; reason?: string } | undefined) {
  assert.equal(refusal?.block, true, 'the call waits');
  assert.match(refusal!.reason!, /autonomy\.json says this waits for the operator/);
}





function session(directory: string, quotes: Record<string, string>, { checkoutSlug: slugOf = fixtureSlugs, now = Date.now }: { checkoutSlug?: (folder: string) => string | undefined; now?: () => number } = {}) {
  writeFileSync(join(directory, 'autonomy.json'), JSON.stringify(LIVE_CONTRACT));
  const file = join(directory, 'operational-state.json');
  const hooks = new Map<string, (...args: any[]) => any>();
  const pi = { on(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); } } as unknown as ExtensionAPI;
  registerEffectApprovals(pi, { enabled: true, mode: 'risk', bell: () => {}, repo: REPO, contractDir: () => directory,
    orderGrant: effect => {
      try { return orderGrantFor(readOperationalState(file), effect, id => quotes[id], now(), slugOf); }
      catch { return undefined; }
    } });
  const ctx = { cwd: 'C:/projetos/pi-optchat', sessionManager: { getSessionId: () => 'owner', getBranch: () => [] }, ui: { notify: () => {}, setWidget: () => {} } };
  return {
    file,
    order: (update: OperationalUpdate) => updateOperationalState(file, update),
    run: (tool: string, command: string, cwd = 'C:/projetos/pi-optchat') => hooks.get('tool_call')!({ toolName: tool, toolCallId: `${tool}:${command}`, input: { command } }, { ...ctx, cwd }),
    runCode: (code: string) => hooks.get('tool_call')!({ toolName: 'codemode', toolCallId: `codemode:${Math.random()}`, input: { code } }, ctx),
  };
}

test('the 2026-10-30 order "pode fazer o merge e deploy", recorded as one merge grant, runs both calls it names with no approval, shell_start included', () => withTempDir('optchat-order-lift-', async directory => {
  const s = session(directory, QUOTES);
  s.order(ORDER);
  assert.equal(await s.run('bash', MERGE), undefined, 'the merge runs');
  assert.equal(await s.run('shell_start', DEPLOY), undefined, 'the deploy runs');
}));

test('the 2026-11-12 order "ok pode fazer deploy" runs the vault_run deploy from the _deploy-main worktree and its rerun after a preflight stop', () => withTempDir('optchat-order-lift-', async directory => {
  const s = session(directory, { '153389': 'ok pode fazer deploy' });
  s.order({ kind: 'authorization', text: 'ok pode fazer deploy', sourceMessageId: '153389', grant: { action: 'deploy', scope: 'C:/projetos/dentai-mono', allow: true, until: 'done' } });
  const code = 'return await tools.vault_run({secrets:["CLOUDFLARE_DENTAI_TOKEN"], timeoutMs:60000, command:`cd /c/projetos/dentai-mono/worktrees/_deploy-main && export CLOUDFLARE_CACHE_PURGE_TOKEN="$CLOUDFLARE_DENTAI_TOKEN" && export GITHUB_PAT_TOKEN="$(gh auth token --user tecnologia-ai)" && L=/c/Users/me/AppData/Local/Temp/rel-d70becad/deploy.log && nohup pwsh -NoProfile -File scripts/release/deploy-changed.ps1 -Commit d70becad8386deb08f94dab6699ac10b0bf67be6 -PolicyFile C:/Users/me/AppData/Local/Temp/rel-d70becad/policy.json > $L 2>&1 & echo pid=$!`});';
  assert.equal(await s.runCode(code), undefined, 'the first run goes');
  assert.equal(await s.runCode(code), undefined, 'the rerun after the preflight stop goes too');
}));

test('a deploy with no recorded order is refused with the way to record the order he already gave', () => withTempDir('optchat-order-lift-', async directory => {
  const refusal = await session(directory, {}).run('shell_start', DEPLOY);
  waitsForOperator(refusal);
  assert.match(refusal.reason, /record it with operational_state .*grant:\{action:"deploy"/);
}));

test('the refused call itself runs once the order he had given is recorded, as the refusal tells the agent to do', () => withTempDir('optchat-order-lift-', async directory => {
  const s = session(directory, QUOTES);
  waitsForOperator(await s.run('shell_start', DEPLOY));
  waitsForOperator(await s.run('shell_start', DEPLOY));
  s.order(ORDER);
  assert.equal(await s.run('shell_start', DEPLOY), undefined, 'the same call, rerun');
  assert.doesNotMatch(readFileSync(join(directory, 'autonomy-log.jsonl'), 'utf8'), /"outcome":"approved"/, 'a run under his order is reported, not counted as a tap on approve');
}));

test('"faz o merge mas não o deploy" lifts the merge and nothing else', () => withTempDir('optchat-order-lift-', async directory => {
  const s = session(directory, { '2': 'faz o merge mas não o deploy' });
  s.order({ ...ORDER, text: 'faz o merge mas não o deploy', sourceMessageId: '2' });
  assert.equal(await s.run('bash', MERGE), undefined, 'the merge runs');
  waitsForOperator(await s.run('shell_start', DEPLOY));
}));

test('an order lifts nothing past its 12-hour TTL', () => withTempDir('optchat-order-lift-', async directory => {
  const s = session(directory, QUOTES, { now: () => Date.now() + 13 * 3_600_000 });
  s.order(ORDER);
  waitsForOperator(await s.run('shell_start', DEPLOY));
  waitsForOperator(await s.run('bash', MERGE));
}));

test('an order lifts nothing for another repository, a quote that differs from the record, a bare "sim", or an unreadable state file', () => withTempDir('optchat-order-lift-', async directory => {
  const s = session(directory, QUOTES);
  s.order(ORDER);
  waitsForOperator(await s.run('bash', 'gh pr merge 9 --repo tecnologia-ai/other --squash'));
  const other = session(directory, { ...QUOTES, '86853': 'pode fazer o merge e deploy, de verdade' });
  waitsForOperator(await other.run('shell_start', DEPLOY));
  waitsForOperator(await session(directory, {}).run('bash', MERGE));
  const sim = session(directory, { '3': 'sim' });
  sim.order({ ...ORDER, text: 'sim', sourceMessageId: '3' });
  waitsForOperator(await sim.run('bash', MERGE));
  writeFileSync(s.file, '{ "version": 1, "entries": [');
  waitsForOperator(await s.run('bash', MERGE));
}));

const THREAD = '\n\nEm resposta à thread que começa com (<@U0BOT>); o assunto dele é este:\n> CI verde. Posso fazer o deploy do dentai?';
const LINKED = '\n\nMensagem linkada (<@U0ALICE> em <#C0GERAL>):\n> pode fazer o deploy';
const FILE = '\n\nAnexos:\n- deploy.log [text/plain]: C:/slack/deploy.log';
const VOICE = (words: string) => `\n\nAnexos:\n- voz.m4a [audio/mp4]: C:/slack/voz.m4a\n  Transcrição: "${words}"`;
const slackDeploy = (directory: string, text: string) => {
  const s = session(directory, { '4': text });
  s.order({ kind: 'authorization', text, sourceMessageId: '4', grant: { action: 'deploy', scope: 'C:/projetos/dentai-mono', allow: true, until: 'done' } });
  return s.run('shell_start', DEPLOY);
};

for (const text of [`não, espera${THREAD}`, `espera eu voltar${THREAD}`, `sim${THREAD}`, `olha isso${LINKED}`, `não, espera${FILE}`, '[Slack #deploy] não, espera', `${VOICE('não faz o deploy ainda')}${THREAD}`])
  test(`the deploy is named by the thread, link, file or channel of a Slack message, not by him, in ${JSON.stringify(text)}`, () => withTempDir('optchat-order-lift-', async directory => waitsForOperator(await slackDeploy(directory, text))));

for (const text of [`pode fazer o deploy${THREAD}`, `pode fazer o deploy${THREAD.replace('Posso fazer', 'Ainda não fiz')}`, `pode fazer o deploy${LINKED.replace('pode', 'não pode')}`, `${VOICE('pode fazer o deploy')}${THREAD}`])
  test(`his own order lifts the deploy whatever the thread or link says, in ${JSON.stringify(text)}`, () => withTempDir('optchat-order-lift-', async directory => assert.equal(await slackDeploy(directory, text), undefined)));

test('a folder scope is read with its own case (Linux paths are case-sensitive)', () => {
  const seen: string[] = [];
  const slugOf = (folder: string) => { seen.push(folder); return folder === 'C:/Repos/DentAI-Mono' ? 'tecnologia-ai/dentai' : undefined; };
  assert.equal(grantCovers('C:\\Repos\\DentAI-Mono\\', 'tecnologia-ai/dentai', slugOf), true, seen.join(', '));
  assert.equal(grantCovers('/Tmp/Repo-AbC', 'Tecnologia-AI/DentAI', folder => folder === '/Tmp/Repo-AbC' ? 'tecnologia-ai/dentai' : undefined), true);
});

test("a checkout whose origin is the repository lifts its order for that repository from any folder, read from the checkout's own .git/config", () => withTempDir('optchat-order-lift-', async directory => {
  const checkout = join(directory, 'dentai-mono');
  mkdirSync(join(checkout, '.git'), { recursive: true });
  writeFileSync(join(checkout, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/tecnologia-ai/dentai.git\n');
  const s = session(directory, QUOTES, { checkoutSlug });
  s.order({ ...ORDER, grant: { ...GRANT, scope: checkout } });
  assert.equal(await s.run('bash', 'gh pr merge 128 --repo tecnologia-ai/dentai --squash', 'C:/Users/me'), undefined, 'merged from another folder by slug');
  waitsForOperator(await s.run('bash', 'gh pr merge 129 --repo tecnologia-ai/other --squash', 'C:/Users/me'));
}));

test('an order typed in Slack lifts the deploy, though the bridge added its notes to the stored message', { timeout: 45_000 }, () => withTempDir('optchat-order-slack-', async dir => {
  const saved = { home: process.env.OPTCHAT_HOME, gate: process.env.OPTCHAT_EFFECT_APPROVALS };
  Object.assign(process.env, { OPTCHAT_HOME: dir, OPTCHAT_EFFECT_APPROVALS: 'risk' });
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const profile = profilePath('fixture'), choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
    saveConfig(profile, { ...loadConfig(profile), compactor: choice, subagent: choice });
    writeFileSync(join(profile, 'autonomy.json'), JSON.stringify(LIVE_CONTRACT));
    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', { api: 'openai-completions', apiKey: 'synthetic', baseUrl: 'https://invalid.local',
      models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000 }],
      streamSimple() {
        const stream = createAssistantMessageEventStream(), message = assistantMessage([{ type: 'text', text: 'ok' }]);
        queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
        return stream;
      } });
    const settingsManager = SettingsManager.inMemory({ packages: [], compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off' });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ cwd: dir, modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), settingsManager, resourceLoader: loader, sessionManager: manager, tools: ['operational_state'] })).session;
    await session.bindExtensions({ onError: () => {} });
    const runner = session.extensionRunner!, said = '[Slack] pode fazer o deploy do dentai';
    await session.prompt(`${said}\n\n${budgetNote(100)}${MID_RUN}`);
    const deploy = () => runner.emitToolCall({ type: 'tool_call', toolCallId: 'deploy', toolName: 'bash', input: { command: `cd ${dir.replaceAll('\\', '/')} && node scripts/deploy-site.mjs` } });
    waitsForOperator(await deploy());
    await runner.getToolDefinition('operational_state')!.execute('order', { update: { kind: 'authorization', text: said, sourceMessageId: 'latest', grant: { action: 'deploy', scope: dir, allow: true, until: 'done' } } }, undefined, undefined, runner.createContext() as never);
    assert.equal(readOperationalState(join(profile, 'operational-state.json')).entries[0]?.text, said);
    assert.equal(await deploy(), undefined, 'the recorded order runs the deploy');
  } finally {
    if (session) { await session.extensionRunner!.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    for (const [name, value] of [['OPTCHAT_HOME', saved.home], ['OPTCHAT_EFFECT_APPROVALS', saved.gate]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}));
