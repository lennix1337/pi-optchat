import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { removeDir, tempDir } from './support.ts';

const MODULE = pathToFileURL(fileURLToPath(new URL('../src/team-actions.ts', import.meta.url))).href;
const teams = await import('../src/team-actions.ts');

const CHILD = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const [moduleFile, dir, sink, mode, name] = process.argv.slice(1);
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const { openTeamActions } = await import(moduleFile);
const store = openTeamActions({ dir });
const intent = { action: 'deploy', target: 'prod.example/app', intentId: 'intent-1' };
writeFileSync(dir + '/ready-' + name, '');
while (!existsSync(dir + '/go')) wait(5);
const dispatch = () => { appendFileSync(sink, name + '\\n'); wait(300); };
if (mode === 'unguarded') { dispatch(); process.exit(0); }
const result = store.reserve(intent, { team: 'dentai', origin: name });
if (result.status !== 'reserved') { console.log('blocked:' + result.status); process.exit(0); }
store.settle(result.claim, 'dispatching');
if (mode === 'hang') { console.log('dispatching'); setInterval(() => {}, 1000); }
else { dispatch(); store.settle(result.claim, 'confirmed'); console.log('dispatched'); }
`;

const roots: string[] = [];
function root() { const { dir } = tempDir('team-actions-'); roots.push(dir); return dir; }
afterEach(() => { while (roots.length) removeDir(roots.pop()!); });

function child(dir: string, sink: string, mode: string, name: string) {
  const proc = spawn(process.execPath, [...process.execArgv, '--input-type=module', '-e', CHILD, MODULE, dir, sink, mode, name], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  proc.stdout.on('data', (chunk) => { out += chunk; });
  proc.stderr.on('data', (chunk) => { err += chunk; });
  const done = new Promise<{ out: string; err: string; code: number | null }>((resolve) => proc.on('close', (code) => resolve({ out, err, code })));
  return { proc, done, output: () => out };
}

async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 4000; i++) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error(`timeout: ${label}`);
}

async function race(mode: string) {
  const dir = root();
  const sink = join(dir, 'sink.log');
  const kids = [child(dir, sink, mode, 'a'), child(dir, sink, mode, 'b')];
  await until(() => existsSync(join(dir, 'ready-a')) && existsSync(join(dir, 'ready-b')), 'children ready');
  writeFileSync(join(dir, 'go'), '');
  const results = await Promise.all(kids.map((kid) => kid.done));
  for (const result of results) assert.equal(result.code, 0, result.err);
  const sinkLines = existsSync(sink) ? readFileSync(sink, 'utf8').trim().split('\n').filter(Boolean) : [];
  return { dir, sinkLines, results };
}

const intent = { action: 'deploy', target: 'prod.example/app', intentId: 'intent-1' };
const me = { team: 'dentai', origin: 'jarvis' };

describe('team actions: two processes, one effect', () => {
  it('without the guard both processes reach the sink (the failure the guard prevents)', async () => {
    const { sinkLines } = await race('unguarded');
    assert.equal(sinkLines.length, 2);
  });

  it('with the guard at most one process dispatches; the other sees the claim', async () => {
    const { sinkLines, results, dir } = await race('guarded');
    assert.equal(sinkLines.length, 1);
    const outcomes = results.map((result) => result.out.trim()).sort();
    assert.equal(outcomes[1], 'dispatched');
    assert.match(outcomes[0], /^blocked:(in_flight|confirmed)$/);
    const store = teams.openTeamActions({ dir });
    assert.equal(store.reserve(intent, me).status, 'confirmed');
    store.close();
  });

  it('a process killed after the claim and before the response leaves uncertain, never a free claim', async () => {
    const dir = root();
    const sink = join(dir, 'sink.log');
    const kid = child(dir, sink, 'hang', 'a');
    await until(() => existsSync(join(dir, 'ready-a')), 'child ready');
    writeFileSync(join(dir, 'go'), '');
    await until(() => kid.output().includes('dispatching'), 'child dispatching');
    kid.proc.kill('SIGKILL');
    await kid.done;
    const store = teams.openTeamActions({ dir });
    const looked = store.lookup(intent, me);
    assert.equal(looked.status, 'ok');
    assert.equal(looked.status === 'ok' && looked.effect?.state, 'uncertain');
    assert.equal(store.reserve(intent, me).status, 'uncertain');
    assert.equal(store.reserve(intent, me).status, 'uncertain');
    store.close();
    const reopened = teams.openTeamActions({ dir });
    assert.equal(reopened.reserve(intent, me).status, 'uncertain');
    reopened.close();
  });
});

describe('team actions: states', () => {
  it('walks reserved → dispatching → confirmed and keeps confirmed forever', () => {
    const store = teams.openTeamActions({ dir: root() });
    const first = store.reserve(intent, me);
    assert.equal(first.status, 'reserved');
    if (first.status !== 'reserved') return;
    assert.equal(store.reserve(intent, { team: 'dentai', origin: 'other' }).status, 'in_flight');
    assert.deepEqual(store.settle(first.claim, 'confirmed'), { status: 'invalid_transition', state: 'reserved' });
    assert.deepEqual(store.settle(first.claim, 'dispatching'), { status: 'ok', state: 'dispatching' });
    assert.equal(store.reserve(intent, me).status, 'in_flight');
    assert.deepEqual(store.settle(first.claim, 'confirmed'), { status: 'ok', state: 'confirmed' });
    assert.equal(store.reserve(intent, me).status, 'confirmed');
    store.close();
  });

  it('proven refusal before the effect frees a new claim; a doubtful outcome does not', () => {
    const store = teams.openTeamActions({ dir: root() });
    const first = store.reserve(intent, me);
    assert.equal(first.status, 'reserved');
    if (first.status !== 'reserved') return;
    store.settle(first.claim, 'dispatching');
    store.settle(first.claim, 'not_executed');
    const again = store.reserve(intent, me);
    assert.equal(again.status, 'reserved');
    if (again.status !== 'reserved') return;
    store.settle(again.claim, 'dispatching');
    store.settle(again.claim, 'uncertain');
    assert.equal(store.reserve(intent, me).status, 'uncertain');
    store.close();
  });

  it('only a settle with the right claim changes the row', () => {
    const store = teams.openTeamActions({ dir: root() });
    const first = store.reserve(intent, me);
    assert.equal(first.status, 'reserved');
    if (first.status !== 'reserved') return;
    assert.equal(store.settle({ ...first.claim, token: 'forged' }, 'dispatching').status, 'stale');
    assert.equal(store.settle({ ...first.claim, effectKey: 'f'.repeat(64) }, 'dispatching').status, 'stale');
    store.close();
  });

  it('observe reconciles an uncertain effect from an independent read, and only then', () => {
    const store = teams.openTeamActions({ dir: root() });
    const first = store.reserve(intent, me);
    assert.equal(first.status, 'reserved');
    if (first.status !== 'reserved') return;
    store.settle(first.claim, 'dispatching');
    assert.equal(store.observe(intent, 'confirmed', 'gh-read').status, 'in_flight');
    store.settle(first.claim, 'uncertain');
    assert.equal(store.observe(intent, 'not_executed', 'bad source with spaces').status, 'invalid');
    assert.deepEqual(store.observe(intent, 'confirmed', 'gh-read'), { status: 'ok', state: 'confirmed' });
    assert.equal(store.reserve(intent, me).status, 'confirmed');
    assert.equal(store.observe({ ...intent, intentId: 'never-seen' }, 'confirmed', 'gh-read').status, 'unknown');
    store.close();
  });

  it('a distinct intent on the same target passes and warns about the target', () => {
    const store = teams.openTeamActions({ dir: root() });
    const first = store.reserve(intent, me);
    assert.equal(first.status, 'reserved');
    const second = store.reserve({ ...intent, intentId: 'intent-2' }, { team: 'dentai', origin: 'other' });
    assert.equal(second.status, 'reserved');
    if (second.status !== 'reserved') return;
    assert.equal(second.sameTarget.length, 1);
    assert.equal(second.sameTarget[0].origin, 'jarvis');
    const third = store.reserve({ action: 'deploy', target: 'staging.example/app', intentId: 'intent-1' }, me);
    assert.equal(third.status, 'reserved');
    if (third.status === 'reserved') assert.equal(third.sameTarget.length, 0);
    store.close();
  });

  it('a claim held past its lease turns uncertain even when its pid still looks alive, and never frees the intent', () => {
    let now = Date.UTC(2026, 0, 1);
    const store = teams.openTeamActions({ dir: root(), now: () => now });
    const first = store.reserve(intent, me);
    assert.equal(first.status, 'reserved');
    now += teams.LEASE_MS - 1;
    assert.equal(store.reserve(intent, me).status, 'in_flight');
    now += 2;
    assert.equal(store.reserve(intent, me).status, 'uncertain');
    store.close();
  });

  it('the target warning is bounded by a 30-day window', () => {
    let now = Date.UTC(2026, 0, 1);
    const store = teams.openTeamActions({ dir: root(), now: () => now });
    const first = store.reserve(intent, me);
    if (first.status === 'reserved') { store.settle(first.claim, 'dispatching'); store.settle(first.claim, 'confirmed'); }
    now += 31 * 86_400_000;
    const later = store.reserve({ ...intent, intentId: 'intent-2' }, me);
    assert.equal(later.status === 'reserved' && later.sameTarget.length, 0);
    store.close();
  });

  it('a viewer outside the team sees the equivalent effect and when, without the origin', () => {
    const store = teams.openTeamActions({ dir: root(), now: () => 1_700_000_000_000 });
    const first = store.reserve(intent, me);
    assert.equal(first.status, 'reserved');
    const inside = store.lookup(intent, { team: 'dentai' });
    const outside = store.lookup(intent, { team: 'elsewhere' });
    assert.equal(inside.status === 'ok' && inside.effect?.origin, 'jarvis');
    assert.equal(outside.status === 'ok' && outside.effect?.origin, undefined);
    assert.equal(outside.status === 'ok' && outside.effect?.at, 1_700_000_000_000);
    const sibling = { ...intent, intentId: 'intent-2' };
    const near = store.lookup(sibling, { team: 'elsewhere' });
    assert.equal(near.status === 'ok' && near.sameTarget.length, 1);
    assert.equal(near.status === 'ok' && near.sameTarget[0].origin, undefined);
    const mine = store.lookup(sibling, { team: 'dentai' });
    assert.equal(mine.status === 'ok' && mine.sameTarget[0].origin, 'jarvis');
    const blocked = store.reserve(intent, { team: 'elsewhere', origin: 'spy' });
    assert.equal(blocked.status, 'in_flight');
    assert.equal('origin' in blocked, false);
    store.close();
  });

  it('keeps no raw target, intent id or secret in the database', () => {
    const dir = root();
    const secret = 'hunter2-credential-value';
    const store = teams.openTeamActions({ dir });
    const claim = store.reserve({ action: 'send_message', target: `mailto:ana@example.com?${secret}`, intentId: `body ${secret}` }, me);
    assert.equal(claim.status, 'reserved');
    if (claim.status === 'reserved') { store.settle(claim.claim, 'dispatching'); store.settle(claim.claim, 'confirmed'); }
    store.close();
    const db = new DatabaseSync(join(dir, 'team-actions.db'), { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    const dump = tables.map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all())).join('\n');
    db.close();
    for (const forbidden of [secret, 'ana@example.com', 'mailto', 'body ']) assert.ok(!dump.includes(forbidden), forbidden);
    assert.ok(dump.includes('send_message'));
  });

  it('fails closed when the state store cannot open', () => {
    const dir = root();
    const blocker = join(dir, 'file');
    writeFileSync(blocker, 'x');
    const store = teams.openTeamActions({ dir: join(blocker, 'nested') });
    assert.deepEqual(store.reserve(intent, me), { status: 'unavailable' });
    assert.deepEqual(store.lookup(intent, me), { status: 'unavailable' });
    assert.deepEqual(store.observe(intent, 'confirmed', 'gh-read'), { status: 'unavailable' });
    assert.deepEqual(store.settle({ effectKey: 'a', targetKey: 'b', token: 'c' }, 'dispatching'), { status: 'unavailable' });
    const inProfile = teams.openTeamActions({ dir: join(root(), 'profiles', 'x', 'team') });
    assert.deepEqual(inProfile.reserve(intent, me), { status: 'unavailable' });
  });

  it('rejects malformed intents instead of guessing', () => {
    const store = teams.openTeamActions({ dir: root() });
    assert.equal(store.reserve({ ...intent, action: 'Deploy Now!' }, me).status, 'invalid');
    assert.equal(store.reserve({ ...intent, intentId: '' }, me).status, 'invalid');
    assert.equal(store.reserve(intent, { team: 'a b', origin: 'x' }).status, 'invalid');
    store.close();
  });
});

describe('team actions: runtime', () => {
  it('imports and reserves under the plain Node runtime that scripts/ship.mjs uses, with no flags or install', () => {
    const dir = root();
    mkdirSync(dir, { recursive: true });
    const script = `const { openTeamActions } = await import(${JSON.stringify(MODULE)}); const s = openTeamActions({ dir: ${JSON.stringify(dir)} }); console.log(s.reserve({ action: 'push', target: 't', intentId: 'i' }, { team: 'x', origin: 'y' }).status); s.close();`;
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const run = spawnSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', script], { encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), 'reserved');
  });
});
