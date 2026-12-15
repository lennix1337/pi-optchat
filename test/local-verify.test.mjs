import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(new URL('../scripts/local-verify.mjs', import.meta.url));
const command = code => [process.execPath, '-e', `process.exit(${code})`];

function fixture(t, pkg, { homeInRepo = false, aliasRepo = false, platform = process.platform, accountLookupFails = false, unreadableExecutable = false } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'lv-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = homeInRepo ? repo : join(root, 'home');
  const recipes = join(home, '.pi', 'agent', 'local-verify-recipes.json');
  const receipts = join(root, 'receipts');
  mkdirSync(repo);
  if (aliasRepo) symlinkSync(repo, home, 'junction');
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_COUNT: '0' };
  delete gitEnv.GIT_CONFIG_PARAMETERS;
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', env: gitEnv }).trim();
  git('init', '-q');
  writeFileSync(join(repo, 'Cargo.toml'), '[workspace]\n');
  if (pkg) writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg));
  git('add', '.');
  git('commit', '-qm', 'init');
  const sha = git('rev-parse', 'HEAD');
  const mock = join(root, 'mock-account.mjs');
  writeFileSync(mock, `import os from 'node:os';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
if (${aliasRepo}) {
  const realpath = fs.realpathSync;
  fs.realpathSync = path => path === ${JSON.stringify(recipes)} ? path : realpath(path);
}
if (${unreadableExecutable}) {
  const stat = fs.statSync;
  fs.statSync = (path, options) => {
    if (path === ${JSON.stringify(realpathSync(process.execPath))}) throw new Error('permission denied');
    return stat(path, options);
  };
}
os.userInfo = () => {
  if (${accountLookupFails}) throw new Error('account not found');
  return { homedir: ${JSON.stringify(home)} };
};
Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
syncBuiltinESMExports();
`);
  const run = (args = [repo], env = {}) => spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, script, ...args], {
    encoding: 'utf8',
    env: { ...gitEnv, PI_LOCAL_VERIFY_DIR: receipts, PI_LOCAL_VERIFY_RECIPES: undefined, ...env },
  });
  const repoKey = realpathSync(repo);
  const setRecipe = (entry, file = recipes) => {
    const config = JSON.stringify({ [repoKey]: entry });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, config);
  };
  return { repo, home, git, recipes, receipts, receipt: join(receipts, `${sha}.json`), sha, run, setRecipe };
}

function externalFixture(t, pkg, options) {
  return fixture(t, pkg, { ...options, platform: 'linux' });
}

test('a repo without package.json needs an entry in the external recipes file', t => {
  const { run, recipes, receipt } = externalFixture(t);
  for (const withFile of [false, true]) {
    if (withFile) {
      mkdirSync(dirname(recipes), { recursive: true });
      writeFileSync(recipes, JSON.stringify({ [join(dirname(recipes), 'other-repo')]: command(0) }));
    }
    const refused = run();
    assert.equal(refused.status, 2, refused.stderr);
    assert.ok(refused.stderr.includes(recipes), refused.stderr);
    assert.equal(existsSync(receipt), false);
  }
});

test('an external recipe leaves a receipt only when it passes', t => {
  const { run, setRecipe, sha, receipt } = externalFixture(t);
  setRecipe(command(7));
  const failed = run();
  assert.equal(failed.status, 7, failed.stderr);
  assert.equal(existsSync(receipt), false);
  setRecipe(command(0));
  const passed = run();
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, new RegExp(`local_verify_rc=0 sha=${sha}`));
  assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).command, [realpathSync(process.execPath), ...command(0).slice(1)].join(' '));
});

test('the package.json test script wins over an external recipe', t => {
  const { run, setRecipe, receipt } = fixture(t, { scripts: { test: 'node -e "process.exit(8)"' } });
  setRecipe(command(0));
  const failed = run();
  assert.equal(failed.status, 8, failed.stderr);
  assert.equal(existsSync(receipt), false);
});

test('the package.json in a requested monorepo package wins over a passing root script', t => {
  const { run, repo, git, receipts } = fixture(t, { scripts: { test: 'node --version' } });
  const subpackage = join(repo, 'package');
  mkdirSync(subpackage);
  writeFileSync(join(subpackage, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(9)"' } }));
  git('add', '.');
  git('commit', '-qm', 'add package');
  const failed = run([subpackage]);
  assert.equal(failed.status, 9, failed.stderr);
  assert.equal(existsSync(receipts), false);
});

test('a subdirectory without a verification script uses the root script before the fallback', t => {
  const { run, repo, setRecipe, receipt } = fixture(t, { scripts: { test: 'node -e "process.exit(11)"' } });
  const subdir = join(repo, 'docs');
  mkdirSync(subdir);
  setRecipe(command(0));
  const failed = run([subdir]);
  assert.equal(failed.status, 11, failed.stderr);
  assert.equal(existsSync(receipt), false);
});

test('a package.json outside HEAD or stored as a symlink cannot supply a recipe', t => {
  const { run, repo, git, receipts } = fixture(t);
  const subdir = join(repo, 'docs');
  const manifest = join(repo, 'package.json');
  mkdirSync(subdir);
  const content = JSON.stringify({ scripts: { test: 'node --version' } });
  writeFileSync(manifest, content);
  const check = () => {
    for (const dir of [repo, subdir]) {
      const refused = run([dir]);
      assert.equal(refused.status, 2, refused.stderr);
      assert.match(refused.stderr, /package.json must be a regular file tracked in HEAD/);
      assert.equal(existsSync(receipts), false);
    }
  };
  check();
  if (process.platform !== 'win32') {
    rmSync(manifest);
    const target = join(dirname(repo), 'external.json');
    writeFileSync(target, content);
    symlinkSync(target, manifest);
    git('add', 'package.json');
    git('commit', '-qm', 'add manifest symlink');
    check();
  }
});

test('a sparse checkout cannot skip a package.json tracked in HEAD', t => {
  const { run, repo, git, setRecipe, receipt } = externalFixture(t, { scripts: { test: 'node --version' } });
  git('sparse-checkout', 'set', '--no-cone', '/Cargo.toml');
  assert.equal(existsSync(join(repo, 'package.json')), false);
  setRecipe(command(0));
  const refused = run();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /package.json.*missing from the checkout/);
  assert.equal(existsSync(receipt), false);
});

test('a repo with no eligible package.json script can use the default recipes file', t => {
  const { run, setRecipe, receipt } = externalFixture(t, { scripts: { build: 'node --version' } });
  setRecipe(command(0));
  const passed = run();
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(existsSync(receipt), true);
});

test('the old CLI override is refused even when the external recipe would pass', t => {
  const { run, repo, setRecipe, receipt } = fixture(t);
  setRecipe(command(0));
  const refused = run([repo, '--', ...command(0)]);
  assert.equal(refused.status, 2, refused.stderr);
  assert.equal(existsSync(receipt), false);
});

test('the fixed recipes file must be outside the repository even when called from a subdirectory', t => {
  const { run, repo, setRecipe, receipt } = externalFixture(t, undefined, { homeInRepo: true });
  setRecipe(command(0));
  const subdir = join(repo, 'subdir');
  mkdirSync(subdir);
  const refused = run([subdir]);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /outside the repository/);
  assert.equal(existsSync(receipt), false);
});

test('the fixed recipes file cannot link back into the repository', t => {
  const { run, repo, recipes, setRecipe, receipt } = externalFixture(t);
  mkdirSync(dirname(dirname(recipes)), { recursive: true });
  symlinkSync(repo, dirname(recipes), 'junction');
  setRecipe(command(0), join(repo, basename(recipes)));
  const refused = run();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /outside the repository/);
  assert.equal(existsSync(receipt), false);
});

test('an alias of the repository root cannot hide a checkout-local recipes file', t => {
  const { run, setRecipe, receipt } = externalFixture(t, undefined, { aliasRepo: true });
  setRecipe(command(0));
  const refused = run();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /outside the repository/);
  assert.equal(existsSync(receipt), false);
});

test('an external recipe cannot select its executable by searching PATH', t => {
  const { run, repo, setRecipe, receipt } = externalFixture(t);
  setRecipe([basename(process.execPath), ...command(0).slice(1)]);
  const refused = run([repo], { PATH: dirname(process.execPath) + (process.platform === 'win32' ? ';' : ':') + process.env.PATH });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /absolute executable path/);
  assert.equal(existsSync(receipt), false);
});

test('failure to check an external executable refuses without minting a receipt', t => {
  const { run, setRecipe, receipt } = externalFixture(t, undefined, { unreadableExecutable: true });
  setRecipe(command(0));
  const refused = run();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /cannot verify external recipe executable.*permission denied/);
  assert.equal(existsSync(receipt), false);
});

test('an external recipe preserves the configured invocation name', t => {
  const { run, setRecipe, receipt } = externalFixture(t);
  const configured = `${dirname(process.execPath)}${sep}.${sep}${basename(process.execPath)}`;
  setRecipe([configured, '-e', 'process.exit(process.argv0 === process.argv[1] ? 0 : 13)', configured]);
  const passed = run();
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(existsSync(receipt), true);
});

test('an external recipe runs without verification options inherited from the caller', t => {
  const { run, repo, setRecipe, receipt } = externalFixture(t);
  setRecipe([process.execPath, '-e', 'process.exit(process.env.VERIFIER_OPTIONS === "list-only" ? 0 : 12)']);
  const failed = run([repo], { VERIFIER_OPTIONS: 'list-only' });
  assert.equal(failed.status, 12, failed.stderr);
  assert.equal(existsSync(receipt), false);
});

test('external recipes get the account HOME and only the environment from their entry', t => {
  const { run, repo, home, setRecipe, receipt } = externalFixture(t);
  const argv = [process.execPath, '-e', 'console.log(JSON.stringify(process.env))'];
  const caller = { HOME: join(repo, 'caller-home'), RECIPE_SETTING: 'caller', CALLER_ONLY: 'caller' };
  const verify = (entry, expected) => {
    setRecipe(entry);
    const passed = run([repo], caller);
    assert.equal(passed.status, 0, passed.stderr);
    assert.deepEqual(JSON.parse(passed.stdout.split(/\r?\n/)[1]), expected);
    assert.equal(existsSync(receipt), true);
    rmSync(receipt);
  };
  const defaults = { PATH: '/usr/bin:/bin', HOME: home };
  verify(argv, defaults);
  verify({ argv }, defaults);
  const configured = { PATH: '/tools:/usr/bin:/bin', RECIPE_SETTING: 'configured', ['__proto__']: 'ordinary value' };
  verify({ argv, env: configured }, { ...defaults, ...configured });
});

test('malformed external recipe environments are refused before the command runs', t => {
  const { run, setRecipe, recipes, receipt } = externalFixture(t);
  for (const env of [null, [], 'A=one', { A: 1 }, { '': 'value' }, { 'A=B': 'value' }, { 'A\0B': 'value' }, { A: 'bad\0value' }]) {
    setRecipe({ argv: command(0), env });
    const refused = run();
    assert.equal(refused.status, 2, refused.stderr);
    assert.ok(refused.stderr.includes(recipes), refused.stderr);
    assert.match(refused.stderr, /expected env/);
    assert.equal(existsSync(receipt), false);
  }
});

test('an external recipe cannot select an executable inside the checkout', t => {
  const { run, repo, setRecipe, receipt } = externalFixture(t);
  setRecipe([join(repo, basename(process.execPath))]);
  const refused = run();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /executable .*outside the repository/);
  assert.equal(existsSync(receipt), false);
});

test('malformed config or command argv are refused without a receipt', t => {
  const { run, recipes, setRecipe, receipt } = externalFixture(t);
  mkdirSync(dirname(recipes), { recursive: true });
  writeFileSync(recipes, '{');
  const invalidJson = run();
  assert.equal(invalidJson.status, 2, invalidJson.stderr);
  assert.ok(invalidJson.stderr.includes(recipes), invalidJson.stderr);
  for (const argv of [[], [process.execPath, 1], ['']]) {
    setRecipe(argv);
    const refused = run();
    assert.equal(refused.status, 2, refused.stderr);
    assert.ok(refused.stderr.includes(recipes), refused.stderr);
    assert.equal(existsSync(receipt), false);
  }
});

test('caller environment variables cannot redirect the recipes file', t => {
  const { run, repo, recipes, receipt } = externalFixture(t);
  const home = join(repo, '..', 'caller-home');
  const alternative = join(home, '.pi', 'agent', 'local-verify-recipes.json');
  mkdirSync(dirname(alternative), { recursive: true });
  writeFileSync(alternative, JSON.stringify({ [realpathSync(repo)]: command(0), [basename(repo)]: command(0) }));
  for (const env of [{ PI_LOCAL_VERIFY_RECIPES: alternative }, { HOME: home, USERPROFILE: home }]) {
    const refused = run([repo], env);
    assert.equal(refused.status, 2, refused.stderr);
    assert.ok(refused.stderr.includes(recipes), refused.stderr);
    assert.equal(existsSync(receipt), false);
  }
});

test('an unavailable system account home refuses without minting a receipt', t => {
  const { run, setRecipe, receipt } = externalFixture(t, undefined, { accountLookupFails: true });
  setRecipe(command(0));
  const refused = run();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /cannot locate the OS account home directory/);
  assert.equal(existsSync(receipt), false);
});

test('the Windows fallback refuses even a matching recipe without minting a receipt', t => {
  const { run, setRecipe, receipt } = fixture(t, undefined, { platform: 'win32' });
  setRecipe(command(0));
  const refused = run();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /external recipes are not supported on Windows/);
  assert.equal(existsSync(receipt), false);
});

test('an external recipe applies only to its repository, not another repo with the same folder name', t => {
  const { run, repo, setRecipe, receipts, receipt } = externalFixture(t);
  const other = fixture(t, { scripts: {} });
  assert.equal(basename(repo), basename(other.repo));
  setRecipe(command(0));
  const refused = run([other.repo]);
  assert.equal(refused.status, 2, refused.stderr);
  assert.equal(existsSync(join(receipts, `${other.sha}.json`)), false);
  const passed = run();
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(existsSync(receipt), true);
});
