import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProfile, loadConfig, profilePath } from '../src/profiles.ts';
import { syncBotTools } from '../src/router-mode.ts';
import { memoryDirectory } from '../src/import/job.ts';
import { Memory } from '../src/memory.ts';
import { refreshTokens } from '../src/transcript.ts';

const bots = { atlas: { channels: ['CATLAS'], tools: { allow: ['read', 'zoom'], deny: ['bash', 'powershell', 'write', 'edit', 'codemode', 'shell_start'] }, mcp: false as const, refreshTokens: 23000 }, beryl: { channels: ['CBERYL'], mcp: ['docs'] } };

function profiles(t: { after: (fn: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), 'optbots-'));
  const old = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = home;
  t.after(() => { if (old === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = old; rmSync(home, { recursive: true, force: true }); });
  createProfile('coordinator');
  const dir = profilePath('coordinator');
  const path = join(dir, 'config.json');
  const write = (value?: unknown) => writeFileSync(path, JSON.stringify({ ...loadConfig(dir), bots: value }));
  return { dir, home, write };
}

test('profile config validates bot ids, channel ownership, tool policies and refresh ceilings', t => {
  const { dir, write } = profiles(t);
  assert.equal(loadConfig(dir).bots, undefined);
  write(bots);
  assert.deepEqual(loadConfig(dir).bots, bots);
  const withEnv = { ...bots, atlas: { ...bots.atlas, envAllow: ['AWS_*', 'MY_PROXY'] } };
  write(withEnv);
  assert.deepEqual(loadConfig(dir).bots, withEnv);
  const base = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  for (const invalid of [null, { '../atlas': bots.atlas }, { coordinator: bots.atlas }, { atlas: bots.atlas, beryl: { channels: ['CATLAS'] } }, { atlas: { channels: ['DATLAS'] } }, { atlas: { ...bots.atlas, refreshTokens: 0 } }, { atlas: { ...bots.atlas, tools: { deny: ['read,bash'] } } }, { atlas: { ...bots.atlas, mcp: true } }, { atlas: { channels: ['CATLAS'], tools: { deny: ['bash'] } } }, { atlas: { ...bots.atlas, envAllow: ['SLACK_BOT_TOKEN'] } }, { atlas: { ...bots.atlas, envAllow: ['OPTCHAT_ASSISTANT_*'] } }, { atlas: { ...bots.atlas, envAllow: ['bad name'] } }, { atlas: { ...bots.atlas, envAllow: '*' } }]) {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...base, bots: invalid }));
    assert.throws(() => loadConfig(dir), /bots/);
  }
});

test('bot policy removes denied tools from Pi active set and deny wins over allow', () => {
  const allowed = ['read', 'zoom', ...bots.atlas.tools.deny];
  let active = [...allowed];
  const pi = { getActiveTools: () => active, setActiveTools: (tools: string[]) => { active = tools; } };
  const policy = { allow: ['read', 'bash'], deny: bots.atlas.tools.deny };
  syncBotTools(pi, policy);
  assert.deepEqual(active, ['read']);
});

test('a bot process inherits only what Pi and its providers read, never other service variables', async t => {
  const { dir } = profiles(t);
  const { botLaunch, botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  const parent = { PATH: '/usr/bin', HOME: '/home/x', LANG: 'C', TMPDIR: '/tmp', NODE_OPTIONS: '--no-warnings', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_PACKAGE_DIR: '/code', PI_UNLISTED: 'x', ANTHROPIC_BASE_URL: 'u', ANTHROPIC_UNLISTED: 'x', OPENAI_ORG_ID: 'o', GEMINI_UNLISTED: 'x', LC_CTYPE: 'C', LC_UNLISTED: 'x', ANTHROPIC_API_KEY: 'k1', OPENAI_API_KEY: 'k2', GEMINI_API_KEY: 'k3', GOOGLE_CLOUD_PROJECT: 'p', AWS_SECRET_ACCESS_KEY: 'secret', AZURE_CLIENT_SECRET: 'secret', MISTRAL_API_KEY: 'k4', LC_ALL: 'C',
    SLACK_BOT_TOKEN: 'secret', SLACK_APP_TOKEN: 'secret', OPTCHAT_ASSISTANT_STOP_FILE: '/tmp/stop', OPTCHAT_ASSISTANT_TOKEN: 'secret', DATABASE_URL: 'secret', GITHUB_TOKEN: 'secret', SSH_AUTH_SOCK: '/s' };
  assert.deepEqual(Object.keys(botInheritedEnv(parent)).sort(), ['HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'PATH', 'PI_OFFLINE', 'PI_SKIP_VERSION_CHECK', 'TMPDIR'], 'only listed names pass: no PI_/ANTHROPIC_/OPENAI_/GEMINI_/LC_ name by prefix, no provider key, no NODE_OPTIONS (it can load code) unless the bot names it');
  assert.deepEqual(Object.keys(botInheritedEnv(parent, ['ANTHROPIC_API_KEY', 'MISTRAL_*', 'NODE_OPTIONS'])).sort(), ['ANTHROPIC_API_KEY', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'MISTRAL_API_KEY', 'NODE_OPTIONS', 'PATH', 'PI_OFFLINE', 'PI_SKIP_VERSION_CHECK', 'TMPDIR'], 'a named key or key prefix passes to that bot');
  const node = { NODE_ENV: 'production', NODE_EXTRA_CA_CERTS: '/ca.pem', NODE_NO_WARNINGS: '1', NODE_PATH: '/lib', NODE_OPTIONS: '--require x', NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_V8_COVERAGE: '/c' };
  assert.deepEqual(Object.keys(botInheritedEnv(node)).sort(), ['NODE_ENV', 'NODE_EXTRA_CA_CERTS', 'NODE_NO_WARNINGS'], 'only the listed NODE_ names pass by default');
  assert.deepEqual(Object.keys(botInheritedEnv(node, ['NODE_*'])).sort(), Object.keys(node).sort(), 'a bot that names the NODE_ prefix gets the rest');
  assert.deepEqual(Object.keys(botInheritedEnv(node, ['NODE_PATH'])).sort(), ['NODE_ENV', 'NODE_EXTRA_CA_CERTS', 'NODE_NO_WARNINGS', 'NODE_PATH']);
  const saved = { ...process.env };
  Object.assign(process.env, { SLACK_BOT_TOKEN: 'secret', OPTCHAT_ASSISTANT_STOP_FILE: '/tmp/stop', DATABASE_URL: 'secret' });
  t.after(() => { for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]; Object.assign(process.env, saved); });
  const env: NodeJS.ProcessEnv = botLaunch(dir, 'atlas', bots.atlas, { endpoint: 'http://127.0.0.1:12345', token: 'test-token' }).env;
  for (const name of ['SLACK_BOT_TOKEN', 'OPTCHAT_ASSISTANT_STOP_FILE', 'DATABASE_URL']) assert.equal(env[name], undefined, name);
  const pathKey = (names: string[]) => names.find(name => name.toUpperCase() === 'PATH');
  assert.equal(env[pathKey(Object.keys(env))!], process.env[pathKey(Object.keys(process.env))!], 'the bot gets the same PATH under whatever case the platform spells it');
  assert.equal(env.OPTCHAT_PROFILE, 'atlas');
});

test('a default variable whose value is a URL with a login reaches only the bot whose envAllow names it', async () => {
  const { botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  const parent = { HTTPS_PROXY: 'http://user:pass@proxy.test:3128', http_proxy: 'http://token@proxy.test:3128', HTTP_PROXY: 'http://proxy.test:3128', NO_PROXY: 'localhost,10.0.0.0/8', NODE_EXTRA_CA_CERTS: '/etc/ca.pem,https://user:pass@certs.test/ca.pem', SSL_CERT_DIR: '/certs https://u:p@h/', PATH: '/usr/bin' };
  assert.deepEqual(Object.keys(botInheritedEnv(parent)).sort(), ['HTTP_PROXY', 'NO_PROXY', 'PATH'], 'a URL without a login passes, one with a login does not, whatever the name');
  assert.deepEqual(Object.keys(botInheritedEnv(parent, ['HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS'])).sort(), ['HTTPS_PROXY', 'HTTP_PROXY', 'NODE_EXTRA_CA_CERTS', 'NO_PROXY', 'PATH'], 'the bot that names it gets it');
});

test('a proxy value with a login withholds the variable in every spelling, with or without a scheme, and leaves real paths alone', async () => {
  const { botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  const logins = ['user:pass@[::1]:3128', 'user@[2001:db8::1]', 'user:pass@proxy.test:3128', 'user@proxy.test', 'HTTP://USER:PASS@proxy.test', 'socks5h://u:p@10.0.0.1:1080', ' user:pass@proxy.test'];
  for (const value of logins) {
    for (const name of ['HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'NO_PROXY', 'no_proxy']) {
      assert.deepEqual(Object.keys(botInheritedEnv({ [name]: value, PATH: '/usr/bin' })), ['PATH'], `${name}=${value} is withheld`);
    }
  }
  const notLogins = ['@internal', 'name@', 'localhost,.corp.test,@internal', 'dir/node@20', 'proxy.test/a@b', 'user:pass@', '*.corp.test'];
  for (const value of notLogins) assert.deepEqual(Object.keys(botInheritedEnv({ NO_PROXY: value, HTTPS_PROXY: value })), ['NO_PROXY', 'HTTPS_PROXY'], `${value} carries no login, so it passes`);
  assert.deepEqual(Object.keys(botInheritedEnv({ NO_PROXY: 'localhost,user:pass@proxy.test:3128' })), [], 'a login item in a list is still withheld');
  const clean = { PATH: '/opt/homebrew/opt/node@20/bin:/usr/bin', HOME: '/home/dev@corp', HTTPS_PROXY: 'proxy.test:3128', http_proxy: 'http://proxy.test:3128', NO_PROXY: 'localhost,.corp.test' };
  assert.deepEqual(botInheritedEnv(clean), clean, 'an @ in a path, or a proxy without a login, still passes');
  assert.deepEqual(Object.keys(botInheritedEnv({ HTTPS_PROXY: 'user:pass@proxy.test:3128' }, ['HTTPS_PROXY'])), ['HTTPS_PROXY'], 'envAllow still grants it');
});

test('a proxy login is withheld exactly when a URL parser reads a login from it, so a password with a bare / ? or # carries none', async () => {
  const { botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  const parsedLogin = (value: string) => { try { const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`); return url.username !== '' || url.password !== ''; } catch { return false; } };
  const values = ['http://user:pa/ss@host:3128', 'http://user:pa?ss@host', 'http://user:pa#ss@host', 'user:pa/ss@host:3128', 'user:pa?ss@host', 'user:pa#ss@host',
    'http://user:pa%2Fss@host:3128', 'http://user:pa%3Fss@host', 'user:pa%2Fss@host:3128', 'user:pa%23ss@host', 'http://us%2Fer:pass@host', 'user:p@ss@host', 'http://user:p%40ss@host'];
  for (const value of values) {
    const withheld = !('HTTPS_PROXY' in botInheritedEnv({ HTTPS_PROXY: value }));
    assert.equal(withheld, parsedLogin(value), `${value}: a URL parser ${parsedLogin(value) ? 'reads a login' : 'reads none'}, and the variable is ${withheld ? 'withheld' : 'passed'}`);
  }
  assert.ok(values.some(parsedLogin) && values.some(value => !parsedLogin(value)), 'the sample holds both kinds');
});

test('a login written with fullwidth characters is withheld too, since a consumer that normalizes the value reads a login from it', async () => {
  const { botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  for (const [name, value] of [['HTTPS_PROXY', 'user:pass\uFF20proxy.test:3128'], ['HTTP_PROXY', 'http://user:pass\uFF20proxy.test'], ['ALL_PROXY', 'socks5://user\uFF1Apass@proxy.test'], ['NODE_EXTRA_CA_CERTS', 'https://user:pass\uFF20host/ca.pem']] as const) {
    assert.ok(!(name in botInheritedEnv({ [name]: value })), `${name}=${value} carries a login once normalized`);
    assert.equal(name in botInheritedEnv({ [name]: value }, [name]), true, 'envAllow still grants it');
  }
  assert.ok('HTTPS_PROXY' in botInheritedEnv({ HTTPS_PROXY: 'proxy.test:3128' }), 'a plain proxy stays');
});

test('a scheme-less login is withheld from every default variable, not only from the proxy ones', async () => {
  const { botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  for (const name of ['SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'LANGUAGE']) {
    assert.ok(!(name in botInheritedEnv({ [name]: 'user:pass@host.test:8080' })), `${name} carries a login`);
    assert.equal(name in botInheritedEnv({ [name]: 'user:pass@host.test:8080' }, [name]), true, 'envAllow still grants it');
  }
  const named = { PATH: 'foo@bar', HOME: 'user@host', TMPDIR: 'a@c', USERPROFILE: 'u@h', USER: 'me@corp' };
  assert.deepEqual(Object.keys(botInheritedEnv(named)).sort(), Object.keys(named).sort(), 'a path or account variable keeps a value shaped like a login: the bot needs it to start');
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'USER', 'SHELL']) assert.ok(!(name in botInheritedEnv({ [name]: 'user:pass@host.test' })), `${name} carries a password login`);
  for (const name of ['PATH', 'TMPDIR', 'HOME']) for (const login of ['/usr/bin:user:pass@host.test', '/usr/bin:user:pass＠host.test', '/usr/bin:user：pass＠host.test:3128', 'user:pass＠host.test', 'C:\\Windows;user:pass＠host.test']) {
    assert.ok(!(name in botInheritedEnv({ [name]: login })), `${name}=${login} carries a login, also behind a list separator or written with fullwidth characters`);
  }
  const paths = { PATH: '/usr/bin:/opt/node@20/bin', SSL_CERT_DIR: '/etc/ssl/certs:/opt/ca@2', HOME: '/home/user@corp', TEMP: 'C:\\Users\\a@b\\Temp' };
  assert.deepEqual(Object.keys(botInheritedEnv(paths)).sort(), Object.keys(paths).sort(), 'paths with an @ carry no login');
});

test('service variables never reach a bot, whatever the case and even when envAllow names them', async () => {
  const { botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  const parent = { PATH: '/usr/bin', slack_bot_token: 's', Slack_App_Token: 's', SLACK_SIGNING_SECRET: 's', optchat_assistant_token: 's', OPTCHAT_ASSISTANT_STOP_FILE: '/x' };
  assert.deepEqual(Object.keys(botInheritedEnv(parent)), ['PATH']);
  assert.deepEqual(Object.keys(botInheritedEnv(parent, ['slack_bot_token', 'Slack_App_Token', 'SLACK_*', 'OPTCHAT_ASSISTANT_*', 'optchat_assistant_token', 'OPTCHAT_ASSISTANT_STOP_FILE'])), ['PATH']);
});

test('a default variable withheld for its login is reported by name, never by value', async t => {
  const { botLaunch, botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  const dir = mkdtempSync(join(tmpdir(), 'optchat-withheld-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const names: string[] = [];
  botInheritedEnv({ HTTPS_PROXY: 'http://user:s3cret@proxy.test', NO_PROXY: 'localhost', PATH: '/usr/bin' }, [], process.platform, name => names.push(name));
  assert.deepEqual(names, ['HTTPS_PROXY'], 'only the withheld default is reported');
  const saved = process.env.HTTPS_PROXY; process.env.HTTPS_PROXY = 'http://user:s3cret@proxy.test'; t.after(() => { if (saved === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = saved; });
  const warnings: string[] = [];
  botLaunch(dir, 'atlas', { channels: ['C1'] }, { endpoint: 'http://127.0.0.1:12345', token: 'test-token' }, message => warnings.push(message));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /atlas.*HTTPS_PROXY.*envAllow/);
  assert.ok(!warnings[0]!.includes('s3cret'), 'the value never reaches the log');
});

test('the default bot environment is a closed list of names: none looks like a secret, a credential socket or a connection string', async () => {
  const { BOT_ENV_NAMES, botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  assert.deepEqual([...BOT_ENV_NAMES].filter(name => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|_URL$|DATABASE/i.test(name)), [], 'a default name that could carry a secret');
  const parent = Object.fromEntries([...BOT_ENV_NAMES].map(name => [name, 'v']));
  assert.deepEqual(Object.keys(botInheritedEnv({ ...parent, SSH_AUTH_SOCK: '/s', DATABASE_URL: 'u', GITHUB_PAT: 'p', X_API_KEY: 'k' })).sort(), [...BOT_ENV_NAMES].sort(), 'every listed name passes and nothing else does');
});

test('on Windows a bot inherits Path, SystemRoot and ComSpec whatever their case, and service variables never pass in any case', async () => {
  const { botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  const parent = { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', ComSpec: 'cmd.exe', Http_Proxy: 'p', Slack_Bot_Token: 'secret', Optchat_Assistant_Token: 'secret', Temp: 't', Unrelated: 'x' };
  assert.deepEqual(Object.keys(botInheritedEnv(parent, [], 'win32')).sort(), ['ComSpec', 'Http_Proxy', 'Path', 'SystemRoot', 'Temp']);
  assert.deepEqual(Object.keys(botInheritedEnv(parent, ['unrelated', 'slack_*'], 'win32')).sort(), ['ComSpec', 'Http_Proxy', 'Path', 'SystemRoot', 'Temp', 'Unrelated']);
  assert.deepEqual(Object.keys(botInheritedEnv(parent, [], 'linux')), [], 'on POSIX names stay case-sensitive');
});

test('envAllow adds names and prefixes to the default allowlist, and service secrets never pass', async t => {
  const { dir } = profiles(t);
  const { botLaunch, botInheritedEnv } = await import('../assistant/src/channels/slack-bots.ts');
  const parent = { PATH: '/usr/bin', AWS_PROFILE: 'p', AWS_REGION: 'r', AZURE_TENANT_ID: 't', MY_PROXY: 'x', MY_OTHER: 'y', SLACK_BOT_TOKEN: 'secret', OPTCHAT_ASSISTANT_TOKEN: 'secret' };
  assert.deepEqual(Object.keys(botInheritedEnv(parent)), ['PATH'], 'default stays closed');
  assert.deepEqual(Object.keys(botInheritedEnv(parent, ['AWS_*', 'MY_PROXY', 'SLACK_*', 'OPTCHAT_ASSISTANT_TOKEN'])).sort(), ['AWS_PROFILE', 'AWS_REGION', 'MY_PROXY', 'PATH']);
  const saved = { ...process.env };
  Object.assign(process.env, { AWS_PROFILE: 'p', MY_OTHER: 'y' });
  t.after(() => { for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]; Object.assign(process.env, saved); });
  const env: NodeJS.ProcessEnv = botLaunch(dir, 'atlas', { ...bots.atlas, envAllow: ['AWS_*'] }, { endpoint: 'http://127.0.0.1:12345', token: 'test-token' }).env;
  assert.equal(env.AWS_PROFILE, 'p');
  assert.equal(env.MY_OTHER, undefined);
});

test('a bot connection accepts only a loopback port that exists', async t => {
  const { assistantConfig } = await import('../src/assistant-client.ts');
  const saved = { ...process.env };
  t.after(() => { for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]; Object.assign(process.env, saved); });
  Object.assign(process.env, { OPTCHAT_BOT_CONFIG: '{}', OPTCHAT_PROFILE: 'atlas', OPTCHAT_BOT_TOKEN: 'a'.repeat(64) });
  const connect = (endpoint: string) => { process.env.OPTCHAT_BOT_ENDPOINT = endpoint; return assistantConfig({ dir: '/nowhere', name: 'atlas' }); };
  assert.equal(connect('http://127.0.0.1:65535').endpoint, 'http://127.0.0.1:65535');
  assert.equal(connect('http://127.0.0.1:1').endpoint, 'http://127.0.0.1:1');
  for (const endpoint of ['http://127.0.0.1:65536', 'http://127.0.0.1:99999', 'http://127.0.0.1:0', 'http://127.0.0.1:00080']) assert.throws(() => connect(endpoint), /Invalid bot assistant connection/, endpoint);
});

test('two bot profiles keep their own originals and undo boundaries', async t => {
  const { dir } = profiles(t);
  const { botLaunch } = await import('../assistant/src/channels/slack-bots.ts');
  const first = botLaunch(dir, 'atlas', bots.atlas, { endpoint: 'http://127.0.0.1:12345', token: 'test-token' });
  const second = botLaunch(dir, 'beryl', bots.beryl, { endpoint: 'http://127.0.0.1:12345', token: 'test-token' });
  assert.equal(first.env.OPTCHAT_PROFILE, 'atlas');
  assert.equal(second.env.OPTCHAT_PROFILE, 'beryl');
  assert.equal(first.env.OPTCHAT_HOME, second.env.OPTCHAT_HOME);
  assert.equal(first.env.PI_CODING_AGENT_DIR, second.env.PI_CODING_AGENT_DIR);
  const a = await Memory.open(memoryDirectory(profilePath('atlas')), async () => 'summary');
  const b = await Memory.open(memoryDirectory(profilePath('beryl')), async () => 'summary');
  a.append('user', 'atlas-only'); b.append('user', 'beryl-only');
  try {
    const zoom = (memory: Memory) => memory.zoom(0, 1);
    assert.match(zoom(a), /atlas-only/); assert.doesNotMatch(zoom(a), /beryl-only/);
    assert.match(zoom(b), /beryl-only/); assert.doesNotMatch(zoom(b), /atlas-only/);
    assert.ok(a.undo(1));
    assert.throws(() => zoom(a), /hidden messages/);
    assert.match(zoom(b), /beryl-only/);
  } finally { await Promise.all([a.close(), b.close()]); }
});

test('bot launches apply explicit and default caps to the existing refreshTokens path', async t => {
  const { dir } = profiles(t);
  const { botLaunch } = await import('../assistant/src/channels/slack-bots.ts');
  const service = { endpoint: 'http://127.0.0.1:12345', token: 'test-token' };
  assert.equal(refreshTokens(5, botLaunch(dir, 'atlas', bots.atlas, service).env.OPTCHAT_REFRESH_TOKENS), 23000);
  assert.equal(refreshTokens(5, botLaunch(dir, 'beryl', bots.beryl, service).env.OPTCHAT_REFRESH_TOKENS), 100000);
});


const warmupLimitMs = 80_000;
const bootBudgetMs = 18_000;
test('jiti compiles the extension once, so the timed boot test measures the boot and not a cold cache', { timeout: 90_000 }, async t => {
  const { dir, home } = profiles(t);
  const { botLaunch } = await import('../assistant/src/channels/slack-bots.ts');
  const agent = join(home, 'agent');
  mkdirSync(agent);
  const launch = botLaunch(dir, 'atlas', bots.atlas, { endpoint: 'http://127.0.0.1:1', token: 'test-token' });
  const child = spawn(process.execPath, [...launch.args, '--offline', '--no-extensions'], { cwd: launch.cwd, stdio: 'pipe',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, HOME: home, USERPROFILE: home,
      PI_CODING_AGENT_DIR: agent, OPTCHAT_HOME: home, OPTCHAT_PROFILE: 'atlas', OPTCHAT_BOT_CONFIG: launch.env.OPTCHAT_BOT_CONFIG,
      OPTCHAT_BOT_ENDPOINT: launch.env.OPTCHAT_BOT_ENDPOINT, OPTCHAT_BOT_TOKEN: launch.env.OPTCHAT_BOT_TOKEN } });
  const closed = once(child, 'close');
  const deadline = setTimeout(() => child.kill(), warmupLimitMs);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', value => { stderr += value; });
  child.stdout.resume();
  child.stdin.end();
  try {
    const [code, signal] = await closed;
    assert.deepEqual([code, signal], [0, null], `Pi warm-up failed (code=${code}, signal=${signal})\n${stderr}`);
  } finally { clearTimeout(deadline); }
});

test('Pi CLI boots the two generated RPC specs offline, in their own profiles', { timeout: 25_000 }, async t => {
  const { dir, home } = profiles(t);
  const { botLaunch } = await import('../assistant/src/channels/slack-bots.ts');
  const agent = join(home, 'agent');
  mkdirSync(agent);
  const boot = async (id: 'atlas' | 'beryl') => {
    const launch = botLaunch(dir, id, bots[id], { endpoint: 'http://127.0.0.1:1', token: 'test-token' });
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agent, OPTCHAT_HOME: home, OPTCHAT_PROFILE: id,
      OPTCHAT_REFRESH_TOKENS: launch.env.OPTCHAT_REFRESH_TOKENS, OPTCHAT_BOT_CONFIG: launch.env.OPTCHAT_BOT_CONFIG,
      OPTCHAT_BOT_ENDPOINT: launch.env.OPTCHAT_BOT_ENDPOINT, OPTCHAT_BOT_TOKEN: launch.env.OPTCHAT_BOT_TOKEN, PI_TIMING: '1' };
    const child = spawn(process.execPath, [...launch.args, '--offline', '--no-extensions'], { cwd: launch.cwd, env, stdio: 'pipe' });
    const started = Date.now();
    const closed = once(child, 'close');
    const deadline = setTimeout(() => child.kill(), bootBudgetMs);
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', value => { stderr += value; });
    const records: Record<string, unknown>[] = [];
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      if (!line.startsWith('{')) return;
      const event = JSON.parse(line) as Record<string, unknown>;
      records.push(event);
      if (event.command === 'get_state') child.stdin.end();
    });
    child.stdin.write(JSON.stringify({ type: 'get_state', id: 'hello' }) + '\n');
    try {
      const [code, signal] = await closed;
      const diagnosis = () => `${id}: code=${code} signal=${signal} after ${Date.now() - started} ms; events=${JSON.stringify(records.map(event => event.type ?? event.command))}\n${stderr}`;
      assert.equal(code, 0, diagnosis());
      assert.deepEqual(records.filter(event => event.type === 'extension_error'), []);
      assert.ok(records.some(event => event.command === 'get_state' && event.success === true), diagnosis());
      assert.match(readFileSync(join(launch.cwd, 'status.md'), 'utf8'), new RegExp(id));
      assert.match(readFileSync(join(launch.cwd, 'AGENTS.md'), 'utf8'), new RegExp(id), 'the bot Pi creates its own profile files on first start');
      assert.ok(loadConfig(launch.cwd), 'and its config loads');
    } finally { clearTimeout(deadline); lines.close(); }
  };
  await Promise.all([boot('atlas'), boot('beryl')]);
});
