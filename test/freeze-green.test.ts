import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freezeGreen, type Exec } from '../src/merge-ci-guard.ts';

const checks = (conclusion: string) => ({ statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion }], mergeStateStatus: 'CLEAN', state: 'OPEN' });
const gh = (value: unknown, code = 0): Exec => async () => ({ code, stdout: JSON.stringify(value), stderr: code ? 'no pull requests found' : '' });

test('green pushes are frozen; red, missing and unreadable PRs pass', async () => {
  assert.match((await freezeGreen('git push origin feature', '/repo', gh(checks('SUCCESS')))).reason!, /passed.*new PR/i);
  for (const mergeStateStatus of ['DIRTY', 'BEHIND']) {
    assert.equal((await freezeGreen('git push origin feature', '/repo', gh({ ...checks('SUCCESS'), mergeStateStatus }))).reason, undefined, mergeStateStatus);
  }
  assert.equal((await freezeGreen('git push origin feature', '/repo', gh(checks('FAILURE')))).reason, undefined);
  assert.equal((await freezeGreen('git push origin feature', '/repo', gh({ state: 'OPEN', statusCheckRollup: [{ name: 'ci', status: 'IN_PROGRESS' }] }))).reason, undefined);
  assert.match((await freezeGreen('git push -u origin HEAD:refs/heads/feature', '/repo', gh(checks('SUCCESS')))).reason!, /passed/i);
  assert.equal((await freezeGreen('git push origin feature', '/repo', gh({}, 1))).reason, undefined);
  const error: Exec = async () => { throw new Error('gh unavailable'); };
  const unavailable = await freezeGreen('git push origin feature', '/repo', error);
  assert.equal(unavailable.reason, undefined);
  assert.match(unavailable.note!, /could not read/i);
  assert.match((await freezeGreen('node scripts/ship.mjs -m test --all', '/repo', gh(checks('SUCCESS')))).reason!, /passed/i);
});

const revisor = (...findings: string[]) => ['<!-- ship:revisor:start -->', '## Revisor', '', ...findings, '<!-- ship:revisor:end -->'].join('\n');

test('a green PR with open Revisor majors accepts the fix push; minors only stay frozen', async () => {
  const push = (body: string) => freezeGreen('git push origin feature', '/repo', gh({ ...checks('SUCCESS'), body }));
  assert.equal((await push(revisor('- [model_review:major] a.ts:3: falha real'))).reason, undefined);
  assert.match((await push(revisor('- [model_review:minor] a.ts:3: detalhe'))).reason!, /passed/i);
  assert.match((await push('Sem bloco do Revisor.')).reason!, /passed/i);
  assert.match((await push(`- [model_review:major] a.ts:3: fora do bloco\n${revisor('- [model_review:minor] a.ts:3: detalhe')}`)).reason!, /passed/i);
  assert.match((await push('- [model_review:major] a.ts:3: sem bloco')).reason!, /passed/i);
  assert.match((await freezeGreen('git push origin feature', '/repo', gh({ ...checks('SUCCESS'), body: null }))).reason!, /passed/i);
  assert.match((await push(revisor('Revisão de modelo pulada: modelo indisponível'))).reason!, /passed/i);
});

test('the freeze reads the PR body to see the Revisor findings', async () => {
  let asked: string[] = [];
  const exec: Exec = async (_cmd, args) => { asked = args; return { code: 0, stdout: JSON.stringify(checks('SUCCESS')), stderr: '' }; };
  await freezeGreen('git push origin feature', '/repo', exec);
  assert.ok(asked.join(',').includes('body'), asked.join(' '));
});
