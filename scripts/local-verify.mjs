#!/usr/bin/env node



import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';


const localVerifyDir = () => process.env.PI_LOCAL_VERIFY_DIR ?? join(homedir(), '.pi', 'agent', 'local-verify');

function packageRecipe(dir, atRoot = false) {
  const file = join(dir, 'package.json');
  const entry = git('ls-tree', ...(atRoot ? ['--full-tree'] : []), 'HEAD', '--', 'package.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    if (entry) refuse(`${file}: package.json is tracked in HEAD but missing from the checkout.`);
    return undefined;
  }
  if (!stat.isFile() || !/^100(?:644|755) blob /.test(entry)) {
    refuse(`${file}: package.json must be a regular file tracked in HEAD.`);
  }
  const scripts = JSON.parse(readFileSync(file, 'utf8'))?.scripts ?? {};
  const name = ['verify', 'verify:fast', 'test'].find(script => typeof scripts[script] === 'string');
  return name ? [existsSync(join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm', 'run', name] : undefined;
}

function refuse(reason) {
  console.error(`local_verify_rc=2 ${reason}`);
  process.exit(2);
}

function hasRepoAncestor(dir, file) {
  const root = statSync(dir, { bigint: true });
  for (let path = file; ; path = dirname(path)) {
    const stat = statSync(path, { bigint: true });
    if (stat.dev === root.dev && stat.ino === root.ino) return true;
    if (path === dirname(path)) return false;
  }
}

function insideRepo(dir, file, canonical = false) {
  const path = relative(dir, file);
  return (!isAbsolute(path) && path.split(sep, 1)[0] !== '..') || (canonical && hasRepoAncestor(dir, file));
}

function externalExecutable(dir, file, command) {
  if (!isAbsolute(command)) refuse(`invalid recipes file ${file}: set an absolute executable path for ${dir}.`);
  if (insideRepo(dir, command)) refuse(`external recipe executable ${command} must be outside the repository (${dir}).`);
  try {
    const executable = realpathSync(command);
    if (insideRepo(dir, executable, true)) refuse(`external recipe executable ${executable} must be outside the repository (${dir}).`);
    return executable;
  } catch (error) {
    refuse(`cannot verify external recipe executable ${command} from ${file}: ${error.message}`);
  }
}

function externalEnv(home, configured, file) {
  if (configured !== undefined && (!configured || typeof configured !== 'object' || Array.isArray(configured)
    || !Object.entries(configured).every(([name, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
      && typeof value === 'string' && !value.includes('\0')))) {
    refuse(`invalid recipes file ${file}: expected env to map environment variable names to strings without NUL bytes.`);
  }
  return { __proto__: null, PATH: '/usr/bin:/bin', HOME: home, ...configured };
}

function externalRecipe(dir) {
  if (process.platform === 'win32') refuse('external recipes are not supported on Windows; a package.json verification script is required.');
  let home;
  try {
    home = userInfo().homedir;
  } catch (error) {
    refuse(`cannot locate the OS account home directory for local-verify-recipes.json: ${error.message}`);
  }
  if (!isAbsolute(home)) refuse('the OS account has no absolute home directory for local-verify-recipes.json.');
  const file = join(home, '.pi', 'agent', 'local-verify-recipes.json');
  const missing = () => refuse(`no verify, verify:fast or test script in package.json and no recipe for ${dir} in ${file}.`);
  const outsideRepo = (path, canonical) => {
    if (insideRepo(dir, path, canonical)) refuse(`recipes file ${file} must be outside the repository (${dir}).`);
  };
  outsideRepo(file);
  let recipes;
  try {
    const target = realpathSync(file);
    outsideRepo(target, true);
    recipes = JSON.parse(readFileSync(target, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') missing();
    refuse(`invalid recipes file ${file}: ${error.message}`);
  }
  if (!recipes || typeof recipes !== 'object' || Array.isArray(recipes)) {
    refuse(`invalid recipes file ${file}: expected an object keyed by the real path of each repository root.`);
  }
  if (!Object.hasOwn(recipes, dir)) missing();
  const entry = recipes[dir];
  const argv = Array.isArray(entry) ? entry : entry?.argv;
  if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === 'string' && !arg.includes('\0'))) {
    refuse(`invalid recipes file ${file}: expected a non-empty command argv for ${dir}.`);
  }
  const env = externalEnv(home, entry.env, file);
  const [command, ...args] = argv;
  return { argv: [externalExecutable(dir, file, command), ...args], argv0: command, env };
}

const args = process.argv.slice(2);
if (args.length > 1 || args[0]?.startsWith('-')) refuse('usage: local-verify.mjs [repo-dir]');
const dir = resolve(args[0] ?? '.');
const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const sha = git('rev-parse', 'HEAD');
const dirty = git('status', '--porcelain', '--untracked-files=no');
if (dirty) { console.error(`local_verify_rc=3 ${dir} has uncommitted changes; the receipt must describe ${sha.slice(0, 8)} exactly.`); process.exit(3); }
let cwd = dir;
let fromPackage = packageRecipe(dir);
if (!fromPackage) {
  cwd = realpathSync(git('rev-parse', '--show-toplevel'));
  if (cwd !== dir) fromPackage = packageRecipe(cwd, true);
}
const { argv: recipe, argv0, env } = fromPackage ? { argv: fromPackage, env: process.env } : externalRecipe(cwd);
console.log(`running ${recipe.join(' ')} on ${sha.slice(0, 8)} in ${cwd}`);
const run = spawnSync(recipe[0], recipe.slice(1), {
  cwd,
  argv0,
  stdio: 'inherit',
  shell: process.platform === 'win32' && !!fromPackage,
  env,
});
const rc = run.status ?? 1;
if (rc === 0 && git('rev-parse', 'HEAD') === sha && !git('status', '--porcelain', '--untracked-files=no')) {
  mkdirSync(localVerifyDir(), { recursive: true });
  writeFileSync(join(localVerifyDir(), `${sha}.json`), JSON.stringify({ sha, dir: cwd, command: recipe.join(' '), at: new Date().toISOString() }) + '\n');
}
console.log(`local_verify_rc=${rc} sha=${sha}`);
process.exit(rc);
