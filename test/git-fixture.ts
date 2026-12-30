import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after } from 'node:test';
import { tempDir } from './support.ts';

export const IDENTITY = { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@test.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@test.invalid' };

export function git(cwd: string, args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

const templates = new Map<string, ReturnType<typeof tempDir>>();
after(() => { for (const { close } of templates.values()) close(); });

function template(branch: string) {
  const known = templates.get(branch);
  if (known) return known.dir;
  const made = tempDir('git-template-'), { dir } = made, seed = join(dir, 'seed'), origin = join(dir, 'origin.git'), work = join(dir, 'work');
  templates.set(branch, made);
  git(dir, ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'README.md'), 'seed\n');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-q', '-m', 'seed']);
  git(dir, ['init', '-q', '--bare', '-b', 'main', origin]);
  git(seed, ['push', '-q', origin, 'main']);
  git(dir, ['clone', '-q', origin, work]);
  if (branch !== 'main') git(work, ['switch', '-q', '-c', branch]);
  return dir;
}

/** `origin.git` with one commit on main and `work`, its clone on `branch`, copied into `dir` from one template per file: git runs once, not once per test. */
export function clonedRepo(dir: string, branch: string) {
  const from = template(branch), origin = join(dir, 'origin.git'), work = join(dir, 'work'), config = join(work, '.git', 'config');
  for (const name of ['origin.git', 'work']) cpSync(join(from, name), join(dir, name), { recursive: true });
  writeFileSync(config, readFileSync(config, 'utf8').replace(/^(\s*url = ).*$/m, (_line, key: string) => key + origin.replaceAll('\\', '/')));
  return { origin, work };
}
