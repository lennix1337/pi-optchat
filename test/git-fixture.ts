import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after } from 'node:test';
import { removeDir, tempDir } from './support.ts';

export const IDENTITY = { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@test.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@test.invalid' };

export function git(cwd: string, args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

const templates = new Map<string, ReturnType<typeof tempDir>>();
after(() => { for (const { close } of templates.values()) close(); });

/** Fills `dir` with what `build` made once for this test file, so git runs once and not once per test. A clone in it points at the copy of its origin. */
export function fromTemplate(name: string, dir: string, build: (dir: string) => void) {
  let made = templates.get(name);
  if (!made) {
    templates.set(name, made = tempDir('git-template-'));
    build(made.dir);
  }
  for (const entry of readdirSync(made.dir)) {
    cpSync(join(made.dir, entry), join(dir, entry), { recursive: true });
    const config = join(dir, entry, '.git', 'config');
    if (existsSync(config)) writeFileSync(config, readFileSync(config, 'utf8').replace(/^(\s*url = ).*?([^\\/\n]+)$/m, (_line, key: string, origin: string) => `${key}${join(dir, origin).replaceAll('\\', '/')}`));
  }
}

/** `origin.git` with one commit on main, and `work`, its clone on `branch`. */
export function clonedRepo(dir: string, branch: string) {
  fromTemplate(`clone ${branch}`, dir, root => {
    const seed = join(root, 'seed'), origin = join(root, 'origin.git'), work = join(root, 'work');
    git(root, ['init', '-q', '-b', 'main', seed]);
    writeFileSync(join(seed, 'README.md'), 'seed\n');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'seed']);
    git(root, ['init', '-q', '--bare', '-b', 'main', origin]);
    git(seed, ['push', '-q', origin, 'main']);
    git(root, ['clone', '-q', origin, work]);
    if (branch !== 'main') git(work, ['switch', '-q', '-c', branch]);
    removeDir(seed);
  });
  return { origin: join(dir, 'origin.git'), work: join(dir, 'work') };
}
