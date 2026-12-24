import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';
import { tempDir } from './support.ts';

const SHIP = fileURLToPath(new URL('../scripts/ship.mjs', import.meta.url));
const FAKE_GH = fileURLToPath(new URL('./fixtures/fake-gh.mjs', import.meta.url));
export const FAKE_REVISOR = fileURLToPath(new URL('./fixtures/fake-revisor.mjs', import.meta.url));
export const REVISOR_DAY = fileURLToPath(new URL('../scripts/revisor-day.mjs', import.meta.url));
const IDENTITY = { GIT_AUTHOR_NAME: 'Ship Test', GIT_AUTHOR_EMAIL: 'ship@test.invalid', GIT_COMMITTER_NAME: 'Ship Test', GIT_COMMITTER_EMAIL: 'ship@test.invalid' };
export const BODY = ['-b', 'Problema: a.txt faltava. Mudança: cria a.txt. Evidência: teste.'];
export const PENDING_CI = [{ __typename: 'CheckRun', name: 'ci', status: 'IN_PROGRESS', conclusion: null }];

export type Fixture = { dir: string; work: string; origin: string; bin: string; statePath: string; logPath: string; setGh(patch: Record<string, unknown>): void; ghCalls(): string[][]; close(): void };
type Ship = { code: number | null; out: Record<string, string>; raw: string; err: string };

export function git(cwd: string, args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

let template: ReturnType<typeof tempDir> | undefined;
after(() => template?.close());
function seedOrigin() {
  if (template) return join(template.dir, 'origin.git');
  const { dir } = template = tempDir('ship-template-');
  const seed = join(dir, 'seed'), origin = join(dir, 'origin.git');
  git(dir, ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'README.md'), 'seed\n');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-q', '-m', 'seed']);
  git(dir, ['init', '-q', '--bare', '-b', 'main', origin]);
  git(seed, ['push', '-q', origin, 'main']);
  return origin;
}

export function fixture(): Fixture {
  const { dir, close } = tempDir('ship-');
  const origin = join(dir, 'origin.git'), work = join(dir, 'work'), bin = join(dir, 'bin');
  cpSync(seedOrigin(), origin, { recursive: true });
  git(dir, ['clone', '-q', origin, work]);
  git(work, ['switch', '-q', '-c', 'feat/x']);

  mkdirSync(bin);
  const shim = `${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_GH)}`;
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nexec ${shim} "$@"\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  writeFileSync(join(bin, 'gh.cmd'), `@${shim.replace(/\//g, '\\')} %*\r\n`);

  const statePath = join(dir, 'gh-state.json'), logPath = join(dir, 'gh.log');
  const state = { prs: [], defaults: { mergeStateStatus: 'BLOCKED', checks: PENDING_CI }, autoMerge: 'queue' };
  writeFileSync(statePath, JSON.stringify(state));
  return {
    dir, work, origin, bin, statePath, logPath,
    setGh(patch) { writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), ...patch })); },
    ghCalls() { return existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]) : []; },
    close,
  };
}

export function envFor(fx: Fixture, extra: Record<string, string> = {}) {
  const env: Record<string, string> = { ...process.env, ...IDENTITY, FAKE_GH_STATE: fx.statePath, FAKE_GH_LOG: fx.logPath, PI_GITWATCH_DIR: join(fx.dir, 'gitwatch'), OPTCHAT_HOME: join(fx.dir, 'optchat'), OPTCHAT_PROFILE: 'ship-test', SHIP_REVIEW_LEDGER: join(fx.dir, 'reviews'), SHIP_REVIEW_SCRIPT: FAKE_REVISOR, SHIP_REVIEW_WORKER: FAKE_REVISOR, ...extra } as Record<string, string>;
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = fx.bin + delimiter + (env[pathKey] ?? '');
  return env;
}

export function ship(fx: Fixture, args: string[], extra: Record<string, string> = {}, cwd = fx.work): Ship {
  const r = spawnSync(process.execPath, [SHIP, ...args], { cwd, encoding: 'utf8', env: envFor(fx, extra), timeout: 120_000 });
  const out = Object.fromEntries(r.stdout.trim().split('\n').filter(Boolean).map(line => { const i = line.indexOf(': '); return [line.slice(0, i), line.slice(i + 2)]; }));
  return { code: r.status, out, raw: r.stdout, err: r.stderr };
}

export const commitFile = (fx: Fixture, name: string, text = `${name}\n`) => { writeFileSync(join(fx.work, name), text); };
export const remoteSha = (fx: Fixture, branch: string) => git(fx.work, ['ls-remote', 'origin', `refs/heads/${branch}`]).split(/\s/)[0];
export const localSha = (fx: Fixture) => git(fx.work, ['rev-parse', 'HEAD']);

export const CTA = '<a href="/oferta">Ver oferta</a>\n';

export function reviewModelSection(model: string) {
  assert.ok(model);
  return `<!-- ship:revisor:start -->\n## Revisor\n\nRodada do Revisor: 1 de 3\nModelo do Revisor: ${model}\n<!-- ship:revisor:end -->`;
}

export const historicalValue = ['fixture', 'private', 'value', '42'].join('-');
export const syntheticPassword = `password: ${historicalValue}`;

export function openFixturePr(fx: Fixture, extra: Record<string, unknown> = {}) {
  return { number: 7, state: 'OPEN', url: 'https://github.com/acme/app/pull/7', headRefOid: localSha(fx), title: 'Revisado', body: 'Descrição neutra', mergeStateStatus: 'BLOCKED', ...extra };
}

export function readReviewPrompt(log: string) {
  const prompt = readFileSync(log, 'utf8');
  return { prompt, payload: JSON.parse(prompt.split('\n').at(-1)!) };
}

export const OFFER_DIFF = `diff --git a/offer.html b/offer.html\n--- /dev/null\n+++ b/offer.html\n@@ -0,0 +1 @@\n+${CTA}`;
