import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { addCommitment } from '../src/commitments.ts';
import { tallySession } from '../src/turn-share.ts';
import { areaChanged, areaOfRun, areaOfWork } from '../src/projects.ts';
import { AREAS, writeAreas } from './support.ts';
import { BackgroundFailures, composeSummary, DailySummary, logSent, prChange, PrWatch, readDay, sessionShares } from '../src/slack-reports.ts';
import { wakeYield } from '../src/wake-yield.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'slack-reports-'));
type Posted = { text: string; channel: string | null; topic?: string; choices?: readonly string[] };
const full = (dir: string) => readFileSync(join(dir, 'morning-full.md'), 'utf8');
const recorder = () => { const posts: Posted[] = []; return { posts, post: async (text: string, channel: string | null, topic?: string, choices?: readonly string[]) => { posts.push({ text, channel, topic, ...choices ? { choices } : {} }); return { parts: 1, ts: '1793.1' }; } }; };

test('the area of a work comes from its projetos/<repo> paths, most mentioned first', () => {
  const projectOf = (text: string) => areaOfWork(AREAS, text)?.slug;
  assert.equal(projectOf('cd C:/projetos/dentai-mono && pnpm test'), 'dentai');
  assert.equal(projectOf('C:\\projetos\\Genexus18MCP'), 'genexus18mcp');
  assert.equal(projectOf('cd C:/projetos/pi-optchat; cat C:/projetos/dotfiles/x; C:/projetos/dentai-mono'), 'harness');
  assert.equal(projectOf('C:/projetos/other-thing'), undefined);
  const shop = 'cd ~/projetos/shop && npm test; ls ~/projetos/shop; cat ~/projetos/pi-optchat/x';
  assert.equal(projectOf(shop), undefined, 'a passing mention does not name the work');
  assert.equal(areaOfWork([...AREAS, { slug: 'shops', name: 'Shops', repos: ['shop'], channel: 'stores' }], shop)?.channel, 'stores');
  const run = [{ role: 'assistant', content: [
    { type: 'toolCall', name: 'read', arguments: { path: 'C:/projetos/dentai-mono/a.ts' } },
    { type: 'toolCall', name: 'read', arguments: { path: 'C:/projetos/dentai-mono/b.ts' } },
    { type: 'toolCall', name: 'edit', arguments: { path: 'C:/projetos/pi-optchat/src/x.ts' } }] }] as unknown as AgentMessage[];
  assert.equal(areaOfRun(AREAS, run)?.slug, 'harness', 'where it delivered wins over where it read');

  const edits = (...paths: string[]) => [{ role: 'assistant', content: paths.map((path, id) => ({ type: 'toolCall', id: String(id), name: 'edit', arguments: { path } })) }];
  const changed = (messages: object[]) => areaChanged(AREAS, messages as unknown as AgentMessage[])?.slug;
  const tools = 'C:/projetos/pi-optchat/x.ts', shopFile = 'C:/projetos/shop/x.ts', app = 'C:/projetos/dentai-mono/x.ts';
  assert.equal(changed(run), 'harness', 'reading another area changes nothing there');
  assert.equal(changed(edits(tools, 'C:/projetos/dotfiles/y', 'C:/tmp/body.md')), 'harness', 'two repos of one area, and a draft in none');
  for (const [why, messages] of Object.entries({ 'two areas': edits(tools, app), 'an area and a repo of none': edits(tools, shopFile), 'no area': edits(shopFile), 'no repo': edits('C:/tmp/body.md'), 'no change': [] }))
    assert.equal(changed(messages), undefined, why);
  assert.equal(changed([...edits(tools, app), { role: 'toolResult', toolCallId: '1', isError: true, content: [] }]), 'harness', 'a refused edit changed nothing');
});

test('PR changes: CI green/red, merged, closed, and only freshly opened PRs announce themselves', () => {
  const now = 10 * 3_600_000;
  assert.equal(prChange('OPEN:PENDING', { state: 'OPEN', ci: 'SUCCESS', createdAt: 0 }, now), '✅ CI verde');
  assert.equal(prChange('OPEN:SUCCESS', { state: 'OPEN', ci: 'FAILURE', createdAt: 0 }, now), '❌ CI vermelho');
  assert.equal(prChange('OPEN:SUCCESS', { state: 'OPEN', ci: 'PENDING', createdAt: 0 }, now), undefined);
  assert.equal(prChange('OPEN:SUCCESS', { state: 'MERGED', ci: 'SUCCESS', createdAt: 0 }, now), '🟣 Mergeado');
  assert.equal(prChange('OPEN:SUCCESS', { state: 'CLOSED', ci: 'SUCCESS', createdAt: 0 }, now), '⚪ Fechado sem merge');
  assert.equal(prChange(undefined, { state: 'OPEN', ci: 'PENDING', createdAt: now - 3_600_000 }, now), '🆕 PR aberto');
  assert.equal(prChange(undefined, { state: 'OPEN', ci: 'SUCCESS', createdAt: 0 }, now), undefined, 'an old PR seen for the first time is not news');
  assert.equal(prChange('OPEN:SUCCESS', { state: 'OPEN', ci: 'SUCCESS', createdAt: 0 }, now), undefined);
});

test('a profile without the assistant never asks GitHub: nothing could be posted', async () => {
  const dir = temp();
  try {
    const calls: string[][] = [];
    const watch = new PrWatch(() => ({ dir, name: 'p' }), recorder().post, async args => { calls.push(args); return '{}'; });
    assert.equal(await watch.poll(), 0);
    assert.deepEqual(calls, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the PR watch records silently on its first pass, then posts changes in each PR thread', async () => {
  const dir = temp();
  writeAreas(dir, [...AREAS, { slug: 'shops', name: 'Shops', repos: ['elsewhere'], channel: 'stores', prs: 'off' }]);
  writeFileSync(join(dir, 'assistant.json'), '{}');
  try {
    const node = (state: string, ci: string, repo = 'pi-optchat') => ({ number: 13, title: 'Inbox', url: `https://github.com/lennix1337/${repo}/pull/13`, state, isDraft: false, createdAt: '2020-01-01T00:00:00Z',
      repository: { name: repo, nameWithOwner: `lennix1337/${repo}` }, commits: { nodes: [{ commit: { statusCheckRollup: { state: ci } } }] } });
    let nodes = [node('OPEN', 'PENDING'), node('OPEN', 'PENDING', 'elsewhere')];
    const calls: string[][] = [];
    const r = recorder();
    const watch = new PrWatch(() => ({ dir, name: 'p' }), r.post, async args => { calls.push(args); return JSON.stringify({ data: { search: { nodes } } }); }, () => Date.parse('2026-10-29T12:00:00Z'));
    assert.equal(await watch.poll(), 0);
    assert.match(calls[0]!.join(' '), /q=is:pr author:@me is:open/);
    assert.match(calls[1]!.join(' '), /q=is:pr author:@me updated:>=2026-10-27/);
    nodes = [node('OPEN', 'FAILURE'), node('OPEN', 'FAILURE', 'elsewhere')];
    assert.equal(await watch.poll(), 1, 'an area with its PR notices off stays silent');
    assert.deepEqual(r.posts[0], { text: '❌ CI vermelho · <https://github.com/lennix1337/pi-optchat/pull/13|pi-optchat#13> Inbox', channel: 'harness', topic: 'pr:lennix1337/pi-optchat#13' });
    assert.equal(await watch.poll(), 0, 'no change, no post');
    nodes = [node('MERGED', 'SUCCESS')];
    assert.equal(await watch.poll(), 1);
    assert.match(r.posts[1]!.text, /^🟣 Mergeado/);
    assert.deepEqual(watch.open(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PR watch: CI that GitHub never started is not a red CI; one real failure among the checks is', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-reports-'));
  try {
    writeAreas(dir);
    writeFileSync(join(dir, 'assistant.json'), '{}');
    writeFileSync(join(dir, 'pr-watch.json'), '{}');
    const pr = { number: 13, title: 'Inbox', url: 'https://github.com/lennix1337/pi-optchat/pull/13', state: 'OPEN', isDraft: false, createdAt: '2020-01-01T00:00:00Z', repository: { name: 'pi-optchat', nameWithOwner: 'lennix1337/pi-optchat' }, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] } };
    const check = (conclusion: string, steps: number) => ({ __typename: 'CheckRun', conclusion, steps: { totalCount: steps } });
    const sigWith = async (checks: object[] | Error) => {
      await new PrWatch(() => ({ dir, name: 'p' }), recorder().post, async args => {
        if (!args.some(arg => arg.includes('statusCheckRollup{contexts'))) return JSON.stringify({ data: { search: { nodes: [pr] } } });
        if (checks instanceof Error) throw checks;
        return JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] } } } } });
      }).poll();
      return JSON.parse(readFileSync(join(dir, 'pr-watch.json'), 'utf8'))['lennix1337/pi-optchat#13'].sig;
    };
    assert.equal(await sigWith([check('FAILURE', 0), check('SKIPPED', 0)]), 'OPEN:NOT_RUN');
    assert.equal(await sigWith([check('FAILURE', 0), check('FAILURE', 9)]), 'OPEN:FAILURE');
    assert.equal(await sigWith([check('FAILURE', 0), { __typename: 'StatusContext' }]), 'OPEN:FAILURE', 'a check that is not an Actions job proves nothing');
    assert.equal(await sigWith(new Error('HTTP 502')), 'OPEN:FAILURE', 'what could not be read stays red');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an open PR merged out of sight leaves the open list, and GitHub activity is kept for the stall check', async () => {
  const dir = temp();
  writeAreas(dir);
  writeFileSync(join(dir, 'assistant.json'), '{}');
  try {
    const node = (n: number, updatedAt: string) => ({ number: n, title: `T${n}`, url: `https://github.com/lennix1337/pi-optchat/pull/${n}`, state: 'OPEN', isDraft: false, createdAt: '2020-01-01T00:00:00Z', updatedAt,
      repository: { name: 'pi-optchat', nameWithOwner: 'lennix1337/pi-optchat' }, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } });
    let nodes = [node(1, '2026-10-29T11:00:00Z'), node(2, '2026-10-20T00:00:00Z')];
    const watch = new PrWatch(() => ({ dir, name: 'p' }), recorder().post, async () => JSON.stringify({ data: { search: { nodes } } }), () => Date.parse('2026-10-29T12:00:00Z'));
    await watch.poll();
    assert.equal(watch.open(dir).find(p => p.title === 'T1')?.updated, Date.parse('2026-10-29T11:00:00Z'));
    nodes = [node(1, '2026-10-29T11:00:00Z')];
    await watch.poll();
    assert.deepEqual(watch.open(dir).map(p => p.title), ['T1']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the morning brief posts once a day between 07:00 and noon; work done, what waits and the agenda go to the full summary', async () => {
  const dir = temp();
  try {
    let now = new Date(2026, 9, 29, 6, 59).getTime();
    logSent(dir, 'harness', '*Wake* · Corrigi o EPERM do teste', now - 3_600_000);
    logSent(dir, null, '⏸ *Aprovação pendente* · push', now - 3_600_000);
    logSent(dir, 'dentai', 'muito antigo', now - 2 * 86_400_000);
    assert.deepEqual(readDay(dir, now - 86_400_000).map(e => e.line), ['Corrigi o EPERM do teste']);
    const r = recorder();
    const paths: string[] = [];
    let early: string | undefined;
    writeFileSync(join(dir, 'morning-full.md'), '# 2026-10-28\n\nontem');
    const request = async (_o: unknown, path: string, body?: unknown) => {
      early ??= full(dir);
      paths.push(`${path}${body ? ' POST' : ''}`);
      if (path === '/v1/briefing') return { localDate: body ? '2026-10-29' : '2026-10-28', sources: [{ sourceId: 'pessoal:mail', state: 'partial' }],
        items: [{ section: 'agenda', title: 'Reunião 10h', urgency: 'normal' }, { section: 'messages', title: 'VISITA 30/10', urgency: 'urgent' }, { section: 'messages', title: 'newsletter', urgency: 'low' }] };
      return { tasks: [{ status: 'needs_input', title: 'Qual conta usar?' }, { status: 'working', title: 'x' }] };
    };
    const prs = new PrWatch(() => ({ dir, name: 'p' }), r.post, async () => '{}');
    const daily = new DailySummary(() => ({ dir, name: 'p' }), r.post, prs, () => 1, { now: () => now, canPost: () => true, request, interventionScoreboard: async () => 'Intervenções: fixture', gh: async () => { throw new Error('gh: not logged in'); } });
    assert.equal(await daily.maybePost(), false, 'before 07:00');
    writeFileSync(join(dir, 'pr-watch.json'), JSON.stringify({ 'o/pi-optchat#9': { sig: 'OPEN:FAILURE', seen: now, since: now - 5 * 3_600_000, title: 'Quebrado', url: 'https://github.com/o/pi-optchat/pull/9', channel: 'harness' } }));
    writeFileSync(join(dir, 'pc-health.json'), JSON.stringify({ 'PC: disco C:': { failures: 0, down: false, since: now, ms: 0, detail: '122 GB livres de 1023 GB' } }));
    now += 2 * 60_000;
    assert.equal(await daily.maybePost(), true);
    assert.equal(await daily.maybePost(), false, 'once a day');
    const record = JSON.parse(readFileSync(join(dir, 'slack-daily.json'), 'utf8')) as { date: string; sentAt?: number; ts?: string };
    assert.equal(record.sentAt, now, 'the file records the delivery, not only the attempt');
    assert.equal(record.ts, '1793.1', "and Slack's message id");
    assert.deepEqual(paths, ['/v1/briefing', '/v1/briefing POST', '/v1/tasks?limit=50'], "yesterday's briefing is refreshed first");
    assert.deepEqual(r.posts, [{ text: '☀️ Bom dia.\n• Nas últimas 24 horas: 1 esperando você\nNão consegui resumir a noite agora: manda *resumo* que eu mostro.', channel: null, topic: 'brief:2026-10-29' }], 'he gets the short text, with no tick for what is fine');
    assert.equal(early, `# 2026-10-29\n\nThe brief he got:\n\n${r.posts[0]!.text}\n`, 'he may answer before the slow sources are read');
    const text = full(dir);
    assert.ok(text.startsWith(early.trimEnd()), 'the file opens with what he read');
    for (const part of ['#harness (1)', 'Corrigi o EPERM do teste', '1 aprovação(ões) pendente(s)', 'Pergunta minha: Qual conta usar?', 'Reunião 10h', 'VISITA 30/10', 'pessoal:mail partial', '*Pode dar problema hoje*', '*Este PC*\n\u2022 \u2705 PC: disco C: \u00b7 122 GB livres de 1023 GB', '❌ CI vermelha há 5 h: <https://github.com/o/pi-optchat/pull/9|pi-optchat#9> Quebrado'])
      assert.ok(text.includes(part), `missing ${part}`);
    assert.ok(!text.includes('newsletter') && !text.includes('Aprovação pendente'));
    now = new Date(2026, 9, 30, 12, 30).getTime();
    assert.equal(await daily.maybePost(), false, 'a start after noon skips the day');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the full summary reports the 24h Opus machine share only when complete session data is available', async () => {
  const dir = temp(), sessionsDir = join(dir, 'sessions');
  const now = new Date(2026, 9, 29, 7, 1).getTime();
  try {
    mkdirSync(join(sessionsDir, 'project'), { recursive: true });
    const event = (type: string, message: object, at = now - 1000) => ({ type, timestamp: new Date(at).toISOString(), message });
    const lines = [
      event('message', { role: 'user', content: 'oi' }),
      event('message', { role: 'assistant', model: 'claude-opus-4' }),
      { type: 'custom_message', customType: 'gitwatch', content: 'update' },
      event('message', { role: 'assistant', model: 'claude-opus-4' }),
      event('message', { role: 'assistant', model: 'claude-opus-4' }, now - 86_400_001),
      event('message', { role: 'assistant', model: 'other' }),
      event('message', { role: 'assistant', model: 'claude-opus-4' }, now + 1),
    ];
    const file = join(sessionsDir, 'project', 'session.jsonl');
    const writeWithMtime = (path: string, content: string) => {
      writeFileSync(path, content);
      utimesSync(path, new Date(now), new Date(now));
    };
    writeWithMtime(file, lines.map(e => JSON.stringify(e)).join('\n'));
    const post = async () => {
      rmSync(join(dir, 'slack-daily.json'), { force: true });
      const r = recorder(), prs = new PrWatch(() => ({ dir, name: 'p' }), r.post);
      const options = { now: () => now, canPost: () => true, sessionsDir, interventionScoreboard: async () => 'Intervenções: fixture', request: async () => { throw new Error('offline'); }, gh: async () => { throw new Error('offline'); } };
      await new DailySummary(() => ({ dir, name: 'p' }), r.post, prs, () => 0, options).maybePost();
      return full(dir);
    };
    const message = await post();
    assert.match(message, /Intervenções: fixture/);
    assert.match(message, /Opus em avisos de máquina: 1\/2 \(50%\) — meta: perto de 0 depois do #447/);
    writeWithMtime(file, '');
    assert.doesNotMatch(await post(), /Opus em avisos de máquina/);
    writeWithMtime(file, '{invalid');
    assert.doesNotMatch(await post(), /Opus em avisos de máquina/);
    rmSync(sessionsDir, { recursive: true });
    assert.doesNotMatch(await post(), /Opus em avisos de máquina/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the full summary reports wakes without delivery across sessions only for a complete scan', async () => {
  const dir = temp(), sessionsDir = join(dir, 'sessions');
  const now = new Date(2026, 9, 29, 7, 1).getTime();
  const heartbeat = { type: 'custom_message', timestamp: new Date(now - 1000).toISOString(), content: '[OptChat heartbeat] check' };
  const delivery = [{ role: 'assistant', content: [{ type: 'toolCall', id: '1', name: 'bash', arguments: { command: 'git commit -m x' } }] }, { role: 'toolResult', toolCallId: '1', isError: false }].map(message => ({ type: 'message', timestamp: new Date(now - 500).toISOString(), message }));
  const jsonl = (...events: object[]) => events.flat().map(e => JSON.stringify(e)).join('\n');
  const writeWithMtime = (path: string, content: string) => {
    writeFileSync(path, content);
    utimesSync(path, new Date(now), new Date(now));
  };
  try {
    mkdirSync(join(sessionsDir, 'project'), { recursive: true });
    const a = join(sessionsDir, 'project', 'a.jsonl'), b = join(sessionsDir, 'project', 'b.jsonl');
    writeWithMtime(a, jsonl(heartbeat, delivery, heartbeat));
    writeWithMtime(b, jsonl(heartbeat, delivery));
    const post = async () => {
      rmSync(join(dir, 'slack-daily.json'), { force: true });
      const r = recorder(), prs = new PrWatch(() => ({ dir, name: 'p' }), r.post);
      await new DailySummary(() => ({ dir, name: 'p' }), r.post, prs, () => 0, { now: () => now, canPost: () => true, sessionsDir, interventionScoreboard: async () => 'Intervenções: fixture', request: async () => { throw new Error('offline'); }, gh: async () => { throw new Error('offline'); } }).maybePost();
      return full(dir);
    };
    assert.match(await post(), /Wakes sem entrega: 1\/3 \(33%\) — um wake sem PR\/commit conta como vazio/);
    writeWithMtime(b, '{invalid');
    assert.doesNotMatch(await post(), /Wakes sem entrega/);
    writeWithMtime(a, ''); writeWithMtime(b, '');
    assert.doesNotMatch(await post(), /Wakes sem entrega/);
    rmSync(sessionsDir, { recursive: true });
    assert.doesNotMatch(await post(), /Wakes sem entrega/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the Feito list keeps the latest post of each PR, not one line per state change', () => {
  const pr = (n: number, what: string) => ({ at: n, channel: 'harness', line: `${what} · <https://github.com/lennix1337/pi-optchat/pull/84|pi-optchat#84> relay` });
  const day = [pr(1, '🆕 PR aberto'), pr(2, '✅ CI verde'), pr(3, '🟣 Mergeado'), { at: 4, channel: 'harness', line: 'Corrigi o EPERM' }];
  const text = composeSummary({ day, waiting: [], prs: [], approvals: 0 });
  assert.match(text, /#harness \(2\):/);
  assert.match(text, /Mergeado/);
  assert.doesNotMatch(text, /PR aberto|CI verde/);
  assert.match(text, /Corrigi o EPERM/);
});

test('an empty day still says so', () => {
  const text = composeSummary({ day: [], waiting: [], prs: [], approvals: 0 });
  assert.match(text, /Nada reportado nos canais/);
  assert.match(text, /Precisa de você hoje\*\n• Nada\./);
  assert.match(text, /Briefing do Google indisponível/);
});

test('the two PR searches of a pass run at the same time, not one after the other', async () => {
  const dir = temp();
  writeAreas(dir);
  writeFileSync(join(dir, 'assistant.json'), '{}');
  try {
    const node = (number: number) => ({ number, title: 'Inbox', url: `https://github.com/lennix1337/pi-optchat/pull/${number}`, state: 'OPEN', isDraft: false, createdAt: '2020-01-01T00:00:00Z',
      repository: { name: 'pi-optchat', nameWithOwner: 'lennix1337/pi-optchat' }, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] } });
    let inFlight = 0, peak = 0;
    const gh = async (args: string[]) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 30));
      inFlight--;
      return JSON.stringify({ data: { search: { nodes: [node(args.some(a => a.startsWith('q=') && a.includes('updated:>=')) ? 2 : 1)] } } });
    };
    const watch = new PrWatch(() => ({ dir, name: 'p' }), recorder().post, gh, () => Date.parse('2026-10-29T12:00:00Z'));
    assert.equal(await watch.poll(), 0);
    assert.equal(peak, 2, 'both GitHub searches were in flight together');
    assert.deepEqual(watch.open(dir).map(p => p.url).sort(), [1, 2].map(n => `https://github.com/lennix1337/pi-optchat/pull/${n}`));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a failing background report reaches the agent once, hidden, and never prints over the terminal UI', async () => {
  const dir = temp(), printed: unknown[] = [], original = console.error;
  console.error = (...args: unknown[]) => { printed.push(args); };
  try {
    const failures = new BackgroundFailures(() => dir);
    const fail = failures.pass('PR watch', async () => { throw new Error('Command failed: gh api graphql\nPost "https://api.github.com/graphql": dial tcp 4.228.31.149:443: connectex: A connection attempt failed'); });
    fail(); fail();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(printed, [], 'nothing is written to the terminal');
    const note = failures.take();
    assert.ok(note?.message.content.includes('PR watch') && note.message.content.includes('connectex'), 'the agent learns which job failed and why');
    assert.equal(note?.message.display, false, 'the operator does not see it');
    assert.equal(failures.take(), undefined, 'one notice per job per session');
    assert.equal(readFileSync(join(dir, 'exec-log.jsonl'), 'utf8').trim().split('\n').length, 2, 'every failure still goes to the exec log');
  } finally { console.error = original; rmSync(dir, { recursive: true, force: true }); }
});

test('a dropped GitHub connection is retried once by the PR watch instead of surfacing as a failure notice', async () => {
  const dir = temp();
  writeFileSync(join(dir, 'assistant.json'), '{}');
  try {
    let calls = 0;
    const gh = async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('Command failed'), { stderr: 'Post "https://api.github.com/graphql": dial tcp 4.228.31.149:443: connectex: A connection attempt failed' });
      return JSON.stringify({ data: { search: { nodes: [] } } });
    };
    const watch = new PrWatch(() => ({ dir, name: 'p' }), recorder().post, gh, () => Date.parse('2026-10-29T12:00:00Z'));
    assert.equal(await watch.poll(), 0);
    assert.equal(calls, 3, 'one failed read retried, plus the second search');
    const hard = new PrWatch(() => ({ dir, name: 'p' }), recorder().post, async () => { throw Object.assign(new Error('Command failed'), { stderr: 'HTTP 401: Bad credentials' }); });
    await assert.rejects(hard.poll(), /Command failed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sessionShares counts recent events in a file whose mtime is older than 24h', async () => {
  const dir = temp(), sessionsDir = join(dir, 'sessions');
  const now = new Date(2026, 9, 29, 7, 1).getTime();
  try {
    mkdirSync(join(sessionsDir, 'project'), { recursive: true });
    const restored = join(sessionsDir, 'project', 'restored.jsonl');
    const lines = [
      { type: 'custom_message', customType: 'gitwatch', content: 'update' },
      { type: 'message', timestamp: new Date(now - 3_600_000).toISOString(), message: { role: 'assistant', model: 'claude-opus-4' } },
      { type: 'custom_message', timestamp: new Date(now - 3_500_000).toISOString(), content: '[OptChat heartbeat] check' },
    ];
    writeFileSync(restored, lines.map(e => JSON.stringify(e)).join('\n'));
    const oldTime = new Date(now - 2 * 86_400_000);
    utimesSync(restored, oldTime, oldTime);

    const result = await sessionShares(sessionsDir, now);
    assert.equal(result.opusMachineShare, 'Opus em avisos de máquina: 1/1 (100%) — meta: perto de 0 depois do #447');
    assert.equal(result.wakeWithoutDelivery, 'Wakes sem entrega: 1/1 (100%) — um wake sem PR/commit conta como vazio');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sessionShares keeps a record intact when a lone CR sits inside it', async () => {
  const dir = temp(), sessionsDir = join(dir, 'sessions');
  const now = new Date(2026, 9, 29, 7, 1).getTime();
  try {
    mkdirSync(join(sessionsDir, 'project'), { recursive: true });
    const lines = [
      JSON.stringify({ type: 'custom_message', customType: 'gitwatch', content: 'update' }).replace('"type":', '"type":\r'),
      JSON.stringify({ type: 'message', timestamp: new Date(now - 1000).toISOString(), message: { role: 'assistant', model: 'claude-opus-4' } }),
      JSON.stringify({ type: 'custom_message', timestamp: new Date(now - 900).toISOString(), content: '[OptChat heartbeat] check' }),
    ];
    writeFileSync(join(sessionsDir, 'project', 'cr.jsonl'), lines.join('\r\n'));

    const result = await sessionShares(sessionsDir, now);
    assert.equal(result.opusMachineShare, 'Opus em avisos de máquina: 1/1 (100%) — meta: perto de 0 depois do #447');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sessionShares streams asynchronously so a 10ms timer fires during a large scan', async () => {
  const dir = temp(), sessionsDir = join(dir, 'sessions');
  const now = new Date(2026, 9, 29, 7, 1).getTime();
  try {
    mkdirSync(join(sessionsDir, 'project'), { recursive: true });
    const payload = 'x'.repeat(2048);
    const line = JSON.stringify({ type: 'message', timestamp: new Date(now - 1000).toISOString(), message: { role: 'user', content: payload } });
    const chunk = Array.from({ length: 5000 }, () => line).join('\n') + '\n';
    for (let i = 0; i < 3; i++) {
      const file = join(sessionsDir, 'project', `big-${i}.jsonl`);
      writeFileSync(file, chunk);
      utimesSync(file, new Date(now - 500), new Date(now - 500));
    }

    let timerFiredDuringScan = false;
    let scanDone = false;
    const timer = setTimeout(() => {
      if (!scanDone) timerFiredDuringScan = true;
    }, 10);
    await sessionShares(sessionsDir, now);
    scanDone = true;
    clearTimeout(timer);
    assert.equal(timerFiredDuringScan, true, '10ms setTimeout should fire while sessionShares streams large files');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DailySummary.maybePost skips scanning and posting when assistant.json is absent', async () => {
  const dir = temp(), sessionsDir = join(dir, 'sessions');
  const now = new Date(2026, 9, 29, 7, 1).getTime();
  try {
    mkdirSync(join(sessionsDir, 'project'), { recursive: true });
    const calls: string[] = [];
    const r = recorder();
    const prs = new PrWatch(() => ({ dir, name: 'p' }), r.post);
    const daily = new DailySummary(() => ({ dir, name: 'p' }), r.post, prs, () => 0, {
      now: () => now,
      sessionsDir,
      request: async () => { calls.push('request'); return {}; },
      gh: async () => { calls.push('gh'); return ''; },
      interventionScoreboard: async () => { calls.push('scoreboard'); return 'Intervenções: fixture'; },
    });
    assert.equal(await daily.maybePost(), false);
    assert.deepEqual(calls, []);
    assert.deepEqual(r.posts, []);
    assert.equal(existsSync(join(dir, 'slack-daily.json')), false, 'must not write slack-daily.json when posting is unconfigured');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DailySummary.maybePost ignores overlapping ticks while a scan is in flight', async () => {
  const dir = temp(), sessionsDir = join(dir, 'sessions');
  const now = new Date(2026, 9, 29, 7, 1).getTime();
  writeFileSync(join(dir, 'assistant.json'), '{}');
  try {
    mkdirSync(join(sessionsDir, 'project'), { recursive: true });
    let release!: () => void;
    let scoreboardCalls = 0;
    const r = recorder();
    const prs = new PrWatch(() => ({ dir, name: 'p' }), r.post);
    const daily = new DailySummary(() => ({ dir, name: 'p' }), r.post, prs, () => 0, {
      now: () => now,
      sessionsDir,
      request: async () => { throw new Error('offline'); },
      gh: async () => { throw new Error('offline'); },
      interventionScoreboard: async () => {
        scoreboardCalls++;
        await new Promise<void>(resolve => { release = resolve; });
        return 'Intervenções: fixture';
      },
    });
    const first = daily.maybePost();
    await new Promise(resolve => setImmediate(resolve));
    rmSync(join(dir, 'slack-daily.json'), { force: true });
    const second = await daily.maybePost();
    assert.equal(second, false, 'overlapping call must return false while scan is in flight');
    release();
    assert.equal(await first, true);
    assert.equal(scoreboardCalls, 1);
    assert.equal(r.posts.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a decision with ready answers goes out with its buttons, and only when the brief asks it', async () => {
  const dir = temp(), now = new Date(2026, 9, 29, 7, 1).getTime();
  try {
    addCommitment(dir, { text: 'Religar o anúncio', source: '1', owner: 'operator', choices: ['Religa', 'Espera'] }, now - 3_600_000);
    const morning = async (reply: string) => {
      rmSync(join(dir, 'slack-daily.json'), { force: true });
      const r = recorder(), offline = async () => { throw new Error('offline'); };
      await new DailySummary(() => ({ dir, name: 'p' }), r.post, new PrWatch(() => undefined, r.post), () => 0, { now: () => now, canPost: () => true, sessionsDir: join(dir, 'none'), interventionScoreboard: async () => '', request: offline, gh: offline,
        brief: () => ({ chat: { root: [], isHidden: () => false }, ask: async () => reply }) }).maybePost();
      return r.posts;
    };
    assert.deepEqual(await morning('**Nada vendido.**\nReligo o anúncio?'), [{ text: '☀️ Bom dia. **Nada vendido.**\nReligo o anúncio?', channel: null, topic: 'brief:2026-10-29', choices: ['Religa', 'Espera'] }]);
    const [silent] = await morning('**Nada vendido.**');
    assert.match(silent!.text, /1 esperando você/, 'a text that forgets the decision never goes out');
    assert.equal(silent!.choices, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a reload while the brief is written leaves the day to the next session, and only one of two sessions posts', async () => {
  const dir = temp(), now = new Date(2026, 9, 29, 7, 1).getTime(), r = recorder(), offline = async () => { throw new Error('offline'); };
  try {
    const session = (during: () => unknown = () => {}) => {
      let owner: { dir: string; name: string } | undefined = { dir, name: 'p' };
      return { stop: () => { owner = undefined; }, daily: new DailySummary(() => owner, r.post, new PrWatch(() => undefined, r.post), () => 0, { now: () => now, canPost: () => true, sessionsDir: join(dir, 'none'), interventionScoreboard: async () => '', request: offline, gh: offline,
        brief: () => ({ chat: { root: [], isHidden: () => false }, ask: async () => { await during(); return '**Tudo certo.**'; } }) }) };
    };
    const reloaded = session(() => reloaded.stop());
    assert.equal(await reloaded.daily.maybePost(), false);
    assert.deepEqual([r.posts.length, existsSync(join(dir, 'slack-daily.json'))], [0, false]);
    assert.equal(await session(() => session().daily.maybePost()).daily.maybePost(), false, 'the other one was faster');
    assert.equal(r.posts.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sessionShares parses each non-empty line once and matches tallySession + wakeYield', async () => {
  const dir = temp(), sessionsDir = join(dir, 'sessions');
  const now = new Date(2026, 9, 29, 7, 1).getTime();
  const start = now - 86_400_000;
  const sessionA = [
    { type: 'message', timestamp: new Date(now - 5000).toISOString(), message: { role: 'user', content: 'oi' } },
    { type: 'message', timestamp: new Date(now - 4900).toISOString(), message: { role: 'assistant', model: 'claude-opus-4' } },
    { type: 'custom_message', timestamp: new Date(now - 4000).toISOString(), customType: 'gitwatch', content: 'pr' },
    { type: 'message', timestamp: new Date(now - 3900).toISOString(), message: { role: 'assistant', model: 'claude-opus-4' } },
    { type: 'custom_message', timestamp: new Date(now - 3000).toISOString(), content: '[OptChat heartbeat] check' },
    { type: 'message', timestamp: new Date(now - 2900).toISOString(), message: { role: 'assistant', model: 'claude-opus-4', content: [{ type: 'toolCall', name: 'spawn', arguments: {} }] } },
    { type: 'custom_message', timestamp: new Date(now - 2000).toISOString(), content: '[OptChat heartbeat] check' },
    { type: 'message', timestamp: new Date(now - 1900).toISOString(), message: { role: 'assistant', model: 'claude-sonnet-4' } },
  ].map(e => JSON.stringify(e)).join('\n');
  const sessionB = [
    { type: 'custom_message', timestamp: new Date(now - 1500).toISOString(), customType: 'optchat-report', content: 'notice' },
    { type: 'message', timestamp: new Date(now - 1400).toISOString(), message: { role: 'assistant', model: 'claude-opus-4' } },
    { type: 'custom_message', timestamp: new Date(now - 1000).toISOString(), content: '[OptChat heartbeat] check' },
    { type: 'message', timestamp: new Date(now - 900).toISOString(), message: { role: 'assistant', model: 'claude-opus-4' } },
  ].map(e => JSON.stringify(e)).join('\n');

  const expectedNonEmptyLines = sessionA.split('\n').length + sessionB.split('\n').length;
  let expectedTotal = 0, expectedMachine = 0, expectedWakes = 0, expectedWithout = 0;
  for (const jsonl of [sessionA, sessionB]) {
    const { models } = tallySession(jsonl, start, undefined, now);
    const { summary } = wakeYield(jsonl, start, now);
    expectedWakes += summary.wakes;
    expectedWithout += summary.without;
    for (const [model, counts] of models) if (model.startsWith('claude-opus')) {
      expectedMachine += counts.machine;
      expectedTotal += counts.human + counts.machine + counts.heartbeat + counts.unknown + counts.worker;
    }
  }

  try {
    mkdirSync(join(sessionsDir, 'project'), { recursive: true });
    for (const [name, content] of [['a.jsonl', sessionA + '\n\n'], ['b.jsonl', sessionB]]) {
      const path = join(sessionsDir, 'project', name);
      writeFileSync(path, content);
      utimesSync(path, new Date(now - 500), new Date(now - 500));
    }

    const originalParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls++;
      return originalParse(...args);
    }) as typeof JSON.parse;
    let actual: Awaited<ReturnType<typeof sessionShares>>;
    try {
      actual = await sessionShares(sessionsDir, now);
    } finally {
      JSON.parse = originalParse;
    }

    assert.equal(parseCalls, expectedNonEmptyLines, 'JSON.parse must be called once per non-empty line');
    assert.equal(actual.opusMachineShare, `Opus em avisos de máquina: ${expectedMachine}/${expectedTotal} (${Number((100 * expectedMachine / expectedTotal).toFixed(1))}%) — meta: perto de 0 depois do #447`);
    assert.equal(actual.wakeWithoutDelivery, `Wakes sem entrega: ${expectedWithout}/${expectedWakes} (${Math.round(100 * expectedWithout / expectedWakes)}%) — um wake sem PR/commit conta como vazio`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PrWatch batches check-step lookups for failing PRs and caches verdicts by commit oid', async () => {
  const dir = temp();
  try {
    writeAreas(dir);
    writeFileSync(join(dir, 'assistant.json'), '{}');
    writeFileSync(join(dir, 'pr-watch.json'), '{}');
    const makeNode = (n: number, oid: string) => ({
      id: `PR_node_${n}`,
      number: n,
      title: `PR ${n}`,
      url: `https://github.com/lennix1337/pi-optchat/pull/${n}`,
      state: 'OPEN',
      isDraft: false,
      createdAt: '2020-01-01T00:00:00Z',
      repository: { name: 'pi-optchat', nameWithOwner: 'lennix1337/pi-optchat' },
      commits: { nodes: [{ commit: { oid, statusCheckRollup: { state: 'FAILURE' } } }] },
    });
    const oids = Array.from({ length: 10 }, (_, i) => `sha-${i + 1}-v1`);
    let nodes = oids.map((oid, i) => makeNode(i + 1, oid));
    const stepsById = new Map<string, number>(nodes.map((n, i) => [n.id, i % 2 === 0 ? 0 : 4]));
    let calls: string[][] = [];
    const r = recorder();
    let now = Date.parse('2026-10-29T12:00:00Z');
    const gh = async (args: string[]) => {
      calls.push(args);
      const query = args.find(a => a.startsWith('query=')) ?? '';
      if (query.includes('nodes(ids:')) {
        const ids = args.filter(a => a.startsWith('ids[]=')).map(a => a.slice('ids[]='.length));
        return JSON.stringify({
          data: {
            nodes: ids.map(id => ({
              id,
              commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', conclusion: 'FAILURE', steps: { totalCount: stepsById.get(id) ?? 1 } }] } } } }] },
            })),
          },
        });
      }
      return JSON.stringify({ data: { search: { nodes } } });
    };
    const watch = new PrWatch(() => ({ dir, name: 'p' }), r.post, gh, () => now);

    await watch.poll();
    assert.equal(calls.length, 3, 'cold poll with 10 failing PRs runs 2 searches + 1 batched nodes(ids) call');
    const batchCall = calls.find(c => c.some(a => a.includes('nodes(ids:')));
    assert.ok(batchCall, 'expected a batched nodes(ids) call');
    assert.equal(batchCall.filter(a => a.startsWith('ids[]=')).length, 10);
    const saved = JSON.parse(readFileSync(join(dir, 'pr-watch.json'), 'utf8')) as Record<string, { sig: string; oid?: string; checkedAt?: number }>;
    assert.equal(saved['lennix1337/pi-optchat#1']?.sig, 'OPEN:NOT_RUN');
    assert.equal(saved['lennix1337/pi-optchat#1']?.oid, 'sha-1-v1');
    assert.equal(saved['lennix1337/pi-optchat#1']?.checkedAt, now);
    assert.equal(saved['lennix1337/pi-optchat#2']?.sig, 'OPEN:FAILURE');
    assert.equal(saved['lennix1337/pi-optchat#2']?.oid, 'sha-2-v1');

    calls = [];
    now += 3 * 60_000;
    await watch.poll();
    assert.equal(calls.length, 2, 'warm poll with unchanged commit oids runs only the 2 search calls');
    assert.equal(calls.some(c => c.some(a => a.includes('nodes(ids:'))), false);

    calls = [];
    now += 3 * 60_000;
    nodes[0] = makeNode(1, 'sha-1-v2');
    stepsById.set('PR_node_1', 3);
    await watch.poll();
    assert.equal(calls.length, 3, 'commit oid change re-queries only the changed PR');
    const recheckCall = calls.find(c => c.some(a => a.includes('nodes(ids:')));
    assert.deepEqual(recheckCall?.filter(a => a.startsWith('ids[]=')), ['ids[]=PR_node_1']);
    const afterUpdate = JSON.parse(readFileSync(join(dir, 'pr-watch.json'), 'utf8')) as Record<string, { sig: string; oid?: string }>;
    assert.equal(afterUpdate['lennix1337/pi-optchat#1']?.sig, 'OPEN:FAILURE');
    assert.equal(afterUpdate['lennix1337/pi-optchat#1']?.oid, 'sha-1-v2');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PrWatch chunks batched check-step queries above 50 failing PRs', async () => {
  const dir = temp();
  try {
    writeAreas(dir);
    writeFileSync(join(dir, 'assistant.json'), '{}');
    writeFileSync(join(dir, 'pr-watch.json'), '{}');
    const nodes = Array.from({ length: 55 }, (_, i) => ({
      id: `PR_chunk_${i + 1}`,
      number: i + 1,
      title: `PR ${i + 1}`,
      url: `https://github.com/lennix1337/pi-optchat/pull/${i + 1}`,
      state: 'OPEN',
      isDraft: false,
      createdAt: '2020-01-01T00:00:00Z',
      repository: { name: 'pi-optchat', nameWithOwner: 'lennix1337/pi-optchat' },
      commits: { nodes: [{ commit: { oid: `sha-${i + 1}`, statusCheckRollup: { state: 'FAILURE' } } }] },
    }));
    const batchSizes: number[] = [];
    let totalCalls = 0;
    const gh = async (args: string[]) => {
      totalCalls++;
      const query = args.find(a => a.startsWith('query=')) ?? '';
      if (query.includes('nodes(ids:')) {
        const ids = args.filter(a => a.startsWith('ids[]=')).map(a => a.slice('ids[]='.length));
        batchSizes.push(ids.length);
        return JSON.stringify({
          data: {
            nodes: ids.map(id => ({
              id,
              commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', conclusion: 'FAILURE', steps: { totalCount: 0 } }] } } } }] },
            })),
          },
        });
      }
      return JSON.stringify({ data: { search: { nodes } } });
    };
    const watch = new PrWatch(() => ({ dir, name: 'p' }), recorder().post, gh, () => Date.parse('2026-10-29T12:00:00Z'));
    await watch.poll();
    assert.equal(totalCalls, 4, '55 failing PRs need 2 searches + 2 batch calls');
    assert.deepEqual(batchSizes, [50, 5]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PrWatch revalidates CI_NOT_RUN after TTL, falls back to FAILURE on batch errors, and guards overlapping polls', async () => {
  const dir = temp();
  try {
    writeAreas(dir);
    writeFileSync(join(dir, 'assistant.json'), '{}');
    writeFileSync(join(dir, 'pr-watch.json'), '{}');
    const makePr = (id: string, number: number, oid: string, ci = 'FAILURE') => ({
      id,
      number,
      title: `PR ${number}`,
      url: `https://github.com/lennix1337/pi-optchat/pull/${number}`,
      state: 'OPEN',
      isDraft: false,
      createdAt: '2020-01-01T00:00:00Z',
      repository: { name: 'pi-optchat', nameWithOwner: 'lennix1337/pi-optchat' },
      commits: { nodes: [{ commit: { oid, statusCheckRollup: { state: ci } } }] },
    });
    let now = Date.parse('2026-10-29T12:00:00Z');
    let batchMode: 'not_run' | 'real_failure' | 'error' | 'missing_node' = 'not_run';
    let nodes = [makePr('PR_ttl_1', 1, 'sha-ttl')];
    let calls = 0;
    const r = recorder();
    const gh = async (args: string[]) => {
      calls++;
      const query = args.find(a => a.startsWith('query=')) ?? '';
      if (query.includes('nodes(ids:')) {
        if (batchMode === 'error') throw new Error('HTTP 502');
        const ids = args.filter(a => a.startsWith('ids[]=')).map(a => a.slice('ids[]='.length));
        if (batchMode === 'missing_node') return JSON.stringify({ data: { nodes: [null] } });
        const steps = batchMode === 'not_run' ? 0 : 7;
        return JSON.stringify({
          data: {
            nodes: ids.map(id => ({
              id,
              commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', conclusion: 'FAILURE', steps: { totalCount: steps } }] } } } }] },
            })),
          },
        });
      }
      return JSON.stringify({ data: { search: { nodes } } });
    };
    const watch = new PrWatch(() => ({ dir, name: 'p' }), r.post, gh, () => now);

    await watch.poll();
    assert.equal(calls, 3);
    assert.equal(JSON.parse(readFileSync(join(dir, 'pr-watch.json'), 'utf8'))['lennix1337/pi-optchat#1'].sig, 'OPEN:NOT_RUN');

    calls = 0;
    now += 10 * 60_000;
    batchMode = 'real_failure';
    await watch.poll();
    assert.equal(calls, 2, 'within 15-minute TTL, cached CI_NOT_RUN skips batch call');
    assert.equal(JSON.parse(readFileSync(join(dir, 'pr-watch.json'), 'utf8'))['lennix1337/pi-optchat#1'].sig, 'OPEN:NOT_RUN');

    calls = 0;
    now += 6 * 60_000;
    assert.equal(await watch.poll(), 1, 'after 15-minute TTL expires, rerun real failure surfaces as OPEN:FAILURE');
    assert.equal(calls, 3);
    assert.equal(JSON.parse(readFileSync(join(dir, 'pr-watch.json'), 'utf8'))['lennix1337/pi-optchat#1'].sig, 'OPEN:FAILURE');
    assert.match(r.posts.at(-1)!.text, /^❌ CI vermelho/);

    nodes = [makePr('PR_err_2', 2, 'sha-err'), makePr('PR_miss_3', 3, 'sha-miss')];
    batchMode = 'error';
    await watch.poll();
    const afterErr = JSON.parse(readFileSync(join(dir, 'pr-watch.json'), 'utf8')) as Record<string, { sig: string }>;
    assert.equal(afterErr['lennix1337/pi-optchat#2']?.sig, 'OPEN:FAILURE', 'batch query error falls back to OPEN:FAILURE');
    assert.equal(afterErr['lennix1337/pi-optchat#3']?.sig, 'OPEN:FAILURE');

    nodes = [makePr('PR_miss_4', 4, 'sha-miss-4')];
    batchMode = 'missing_node';
    await watch.poll();
    assert.equal(JSON.parse(readFileSync(join(dir, 'pr-watch.json'), 'utf8'))['lennix1337/pi-optchat#4'].sig, 'OPEN:FAILURE', 'missing node falls back to OPEN:FAILURE');

    let release!: () => void;
    let overlapCalls = 0;
    const blockingWatch = new PrWatch(() => ({ dir, name: 'p' }), recorder().post, async () => {
      overlapCalls++;
      if (overlapCalls === 1) await new Promise<void>(resolve => { release = resolve; });
      return JSON.stringify({ data: { search: { nodes: [] } } });
    }, () => now);
    const first = blockingWatch.poll();
    await new Promise(resolve => setImmediate(resolve));
    const second = await blockingWatch.poll();
    assert.equal(second, 0, 'overlapping poll returns 0 while a prior poll is in flight');
    assert.equal(overlapCalls, 2, 'overlapping poll does not spawn extra gh calls');
    release();
    assert.equal(await first, 0);
    await blockingWatch.poll();
    assert.equal(overlapCalls, 4, 'guard resets after poll finishes');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sessionShares skips full streaming for historical files with old mtime and old tail timestamp while counting restored files', async () => {
  const dir = temp(), sessionsDir = join(dir, 'sessions');
  const now = new Date(2026, 9, 29, 7, 1).getTime();
  const oldTs = (offsetMs: number) => new Date(now - 5 * 86_400_000 + offsetMs).toISOString();
  const recentTs = (offsetMs: number) => new Date(now - 3_600_000 + offsetMs).toISOString();
  const oldMtime = new Date(now - 5 * 86_400_000);
  try {
    mkdirSync(join(sessionsDir, 'project'), { recursive: true });
    const historicalLines = Array.from({ length: 40 }, (_, i) =>
      JSON.stringify({ type: 'message', timestamp: oldTs(i * 1000), message: { role: 'user', content: `old message ${i} ${'z'.repeat(300)}` } }),
    );
    const historical = join(sessionsDir, 'project', 'historical.jsonl');
    writeFileSync(historical, historicalLines.join('\n') + '\n\n');
    utimesSync(historical, oldMtime, oldMtime);

    const restoredLines = [
      JSON.stringify({ type: 'custom_message', customType: 'gitwatch', content: 'update' }),
      JSON.stringify({ type: 'message', timestamp: recentTs(0), message: { role: 'assistant', model: 'claude-opus-4' } }),
      JSON.stringify({ type: 'custom_message', timestamp: recentTs(1000), content: '[OptChat heartbeat] check' }),
    ];
    const restored = join(sessionsDir, 'project', 'restored.jsonl');
    writeFileSync(restored, restoredLines.join('\n') + '\n');
    utimesSync(restored, oldMtime, oldMtime);

    const originalParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls++;
      return originalParse(...args);
    }) as typeof JSON.parse;
    let result: Awaited<ReturnType<typeof sessionShares>>;
    try {
      result = await sessionShares(sessionsDir, now);
    } finally {
      JSON.parse = originalParse;
    }

    assert.equal(parseCalls, 1 + 1 + restoredLines.length, 'historical file must only parse its tail line, restored file probes tail then streams');
    assert.equal(result.opusMachineShare, 'Opus em avisos de máquina: 1/1 (100%) — meta: perto de 0 depois do #447');
    assert.equal(result.wakeWithoutDelivery, 'Wakes sem entrega: 1/1 (100%) — um wake sem PR/commit conta como vazio');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sessionShares handles multi-byte UTF-8 near the 8 KiB tail boundary and falls back on oversized or malformed tail lines', async () => {
  const dir = temp(), sessionsDir = join(dir, 'sessions');
  const now = new Date(2026, 9, 29, 7, 1).getTime();
  const oldMtime = new Date(now - 3 * 86_400_000);
  const oldIso = new Date(now - 3 * 86_400_000).toISOString();
  const recentIso = new Date(now - 60_000).toISOString();
  try {
    mkdirSync(join(sessionsDir, 'project'), { recursive: true });
    const utf8Lines = [
      JSON.stringify({ type: 'message', timestamp: oldIso, message: { role: 'user', content: '🚀'.repeat(2500) } }),
      JSON.stringify({ type: 'message', timestamp: oldIso, message: { role: 'user', content: 'ação final' } }),
    ];
    const utf8File = join(sessionsDir, 'project', 'utf8-old.jsonl');
    writeFileSync(utf8File, utf8Lines.join('\n') + '\n');
    utimesSync(utf8File, oldMtime, oldMtime);

    const oversizedLines = [
      JSON.stringify({ type: 'custom_message', customType: 'gitwatch', content: 'pr' }),
      JSON.stringify({ type: 'message', timestamp: recentIso, message: { role: 'assistant', model: 'claude-opus-4', content: [{ type: 'text', text: 'é'.repeat(9000) }] } }),
    ];
    const oversizedFile = join(sessionsDir, 'project', 'oversized-tail.jsonl');
    writeFileSync(oversizedFile, oversizedLines.join('\n') + '\n');
    utimesSync(oversizedFile, oldMtime, oldMtime);

    const result = await sessionShares(sessionsDir, now);
    assert.equal(result.opusMachineShare, 'Opus em avisos de máquina: 1/1 (100%) — meta: perto de 0 depois do #447');

    const corruptFile = join(sessionsDir, 'project', 'corrupt-old.jsonl');
    writeFileSync(corruptFile, `${JSON.stringify({ type: 'message', timestamp: oldIso })}\n{broken json\n`);
    utimesSync(corruptFile, oldMtime, oldMtime);
    assert.deepEqual(await sessionShares(sessionsDir, now), {}, 'malformed tail in old file must fall back and fail the scan cleanly');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
