import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_HEARTBEAT, wakeTask } from '../src/heartbeat.ts';
import { afterRetry, MORE_WAKE_RETRY, silentWake, wakeRetry } from '../src/heartbeat-report.ts';
import { creditResults, hasOpenTask, missionFile, missionGrants, missionNote, missionRetry, missionWakeText, parseMission, parseTasks, readMission, readNumbers } from '../src/mission.ts';
import type { OperationalState } from '../src/operational-state.ts';

const NOW = Date.parse('2026-12-22T15:00:00Z');
const FILE = `# Mission
Goal: Pay for the next invoice with sales
Until: 2026-12-31
Orders up to: #900
Scope: /srv/shop
Numbers: \`cat numbers.txt\`

## Standing orders
- Never use audience_network (#700)
- Ads stay paused until he says so (#880)

## Tasks
- [x] Publish the page
- [ ] Shorten the checkout; done when the live form asks 2 fields
- [ ] New ad for the second offer; done when it is in review
- [!] Own domain (waits for his card)

## Results
- 21/12 20:10 page live, 13 carts → read again 22/12
`;
const profile = (text = FILE) => { const dir = mkdtempSync(join(tmpdir(), 'mission-')); writeFileSync(missionFile(dir), text); return dir; };
const grant = (id: string, action: string, scope: string, text: string, extra: object = {}) => ({ id, kind: 'authorization', text, sourceMessageId: id, createdAt: '2026-12-22T00:00:00Z', grant: { action, scope, allow: true, until: 'done', ...extra } });

test('a wake with a mission leads with the goal, his orders, the numbers and the next task, not with a hunt for work', () => {
  const mission = parseMission(FILE)!;
  const text = missionWakeText({ path: '/p/mission.md', mission, idleMinutes: 10, plan: DEFAULT_HEARTBEAT, numbers: '0 sales, 13 carts', signals: 'harness: #9 merged' });
  assert.equal(wakeTask(text), '', 'it is still read as a wake');
  for (const part of ['Pay for the next invoice', '0 sales, 13 carts', 'audience_network (#700)', '21/12 20:10 page live', 'Own domain', 'harness: #9 merged', '/p/mission.md']) assert.ok(text.includes(part), part);
  assert.ok(text.indexOf('Shorten the checkout') < text.indexOf('New ad for the second offer'));
  assert.doesNotMatch(text, /Publish the page/, 'a finished task does not come back');
  assert.match(text, /complete up to message 900: an earlier order about this mission that is not here .* does not hold you back/);
  assert.match(text, /commit or a PR is a step on the way, not the result/);
  assert.match(text, /Never, except where a grant or a standing order above allows it/);
});

test('a wake the cheap check asked for says why, next to the mission', () => {
  const text = missionWakeText({ path: '/p/mission.md', mission: parseMission(FILE)!, idleMinutes: 10, plan: DEFAULT_HEARTBEAT, check: { model: 'cheap/model', suggests: 'resume the export he asked for' } });
  assert.equal(wakeTask(text), 'resume the export he asked for', 'read back like any suggestion, so a refusal of it is remembered');
});

test('readNumbers executes config.json argv arrays without a shell and refuses raw mission.md strings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mission-numbers-'));
  const canary = join(dir, 'canary.txt');
  try {
    assert.equal(await readNumbers([process.execPath, '-e', 'console.log(process.argv[1])', '13 carts; echo pwned']), '13 carts; echo pwned');
    assert.match(await readNumbers([process.execPath, '-e', 'process.exit(3)']), /^Numbers unavailable: /);
    assert.match(await readNumbers([]), /^Numbers unavailable: /);
    const legacy = await readNumbers(`node -e "require('fs').writeFileSync(${JSON.stringify(canary)}, 'pwned')"`);
    assert.match(legacy, /^Numbers unavailable: .*config\.json/);
    assert.equal(existsSync(canary), false, 'raw mission.md Numbers strings must never execute');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only live grants of the mission folder are quoted, with his words', () => {
  const state = { version: 1, entries: [
    grant('810', 'paid', '/srv/shop', '[Slack] pode começar com 50 dia\n\n(Responda em até 100 palavras)'),
    grant('811', 'deploy', '/srv/clinic', 'pode subir'),
    grant('812', 'publish', '/srv/shop', 'publica hoje', { until: '2026-12-20T00:00:00Z' }),
    grant('813', 'delete', '/srv/shop', 'não apaga nada', { allow: false }),
  ] } as unknown as OperationalState;
  assert.deepEqual(missionGrants(state, '/srv/shop', NOW), ['allowed: paid in /srv/shop ("pode começar com 50 dia", message 810)', 'forbidden: delete in /srv/shop ("não apaga nada", message 813)']);
  assert.deepEqual(missionGrants(state, undefined, NOW), []);
});

test('no file, no goal or a past last day means no mission', () => {
  assert.equal(readMission(mkdtempSync(join(tmpdir(), 'mission-')), NOW), undefined);
  assert.equal(readMission(profile('# Mission\n## Tasks\n- [ ] x\n'), NOW), undefined);
  const dir = profile();
  assert.equal(hasOpenTask(dir, NOW), true);
  assert.equal(readMission(dir, Date.parse('2027-01-01T02:59:00Z'))?.open.length, 2, 'the last day ends at midnight in Brasília');
  assert.equal(readMission(dir, Date.parse('2027-01-01T03:01:00Z')), undefined);
  assert.equal(hasOpenTask(profile(FILE.replaceAll('- [ ]', '- [x]')), NOW), false);
});

test('a new result line is a delivery even without a commit, and the nudge names the next task', () => {
  const before = parseMission(FILE)!.results, after = [...before, '22/12 12:05 checkout live with 2 fields'];
  const summary = { reply: 'Checkout no ar.', tools: 9, commits: [], deliveries: 0 };
  assert.equal(silentWake(summary), true);
  const credited = creditResults(summary, before, after);
  assert.equal(silentWake(credited), false, 'the operator reads it');
  assert.equal(wakeRetry(credited), MORE_WAKE_RETRY);
  assert.equal(wakeRetry(credited, afterRetry({}, MORE_WAKE_RETRY, credited)), undefined, 'the same line does not count twice');
  assert.equal(creditResults(summary, before, before), summary);
  assert.match(missionRetry(parseMission(FILE)!, '/p/mission.md', true), /goes on in this same wake.*\s*Next open task: Shorten the checkout/);
  assert.match(missionRetry(parseMission(FILE.replaceAll('- [ ]', '- [x]'))!, '/p/mission.md', false), /Nothing has changed for him.*no open task: read the numbers/);
});

test('an old result line updated or shortened is not a delivery, a new one is', () => {
  const summary = { reply: 'Reli os números.', tools: 3, commits: [], deliveries: 0 };
  const before = ['20/12 09:00 ad live, 10 clicks', '21/12 20:10 page live', '21/12 21:00 pixel on.'];
  assert.equal(creditResults(summary, before, ['20/12 09:00 ad live, 10 clicks (13 carts)', '21/12 20:10 page live.', '21/12 21:00 pixel on']), summary);
  assert.deepEqual(creditResults(summary, before, ['21/12 20:10 page live, 13 carts', '22/12 12:05 checkout live']).commits, ['result 22/12 12:05 checkout live']);
});

test('every turn knows the mission and where an objective said in chat is written, and task edits keep the text the same', () => {
  const dir = profile(), text = missionNote(dir, NOW);
  assert.match(text, /Pay for the next invoice/); assert.ok(text.includes(missionFile(dir)));
  assert.doesNotMatch(text, /Numbers:/, 'missionNote must not instruct the agent to write executable Numbers commands into mission.md');
  writeFileSync(missionFile(dir), FILE.replace('- [ ] Shorten', '- [x] Shorten'));
  assert.equal(missionNote(dir, NOW), text);
  assert.match(missionNote(mkdtempSync(join(tmpdir(), 'mission-')), NOW), /You have no mission.*states an objective/);
});

test('the task list is a markdown checklist a person can edit: [ ] open, [x] done, [!] blocked', () => {
  assert.deepEqual(parseTasks(`Notes it ignores.
- [x] shipped thing
- [!] needs the prod password
* [ ] second job
- [ ]   first open job  
- [X] also done
- not a checkbox`), [
    { text: 'shipped thing', state: 'done' }, { text: 'needs the prod password', state: 'blocked' },
    { text: 'second job', state: 'open' }, { text: 'first open job', state: 'open' }, { text: 'also done', state: 'done' }]);
});

test('an open task annotated as blocked instead of marked [!] is not taken', () => {
  const open = parseTasks(['- [ ] deploy the site (blocked: needs approval)', '- [ ] publish — blocked: no token', '- [ ] wait [blocked] on review',
    '- [ ] Blocked: waiting for the vendor', '- [ ] fix the PRs that are blocked by CI'].join('\n')).filter(task => task.state === 'open');
  assert.deepEqual(open.map(task => task.text), ['fix the PRs that are blocked by CI'], 'a plain mention of the word does not block a task');
});
