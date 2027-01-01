import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { slackAgo, type HomeBody } from '../assistant/src/channels/home-view.ts';
import { FakeSlack, noService, startService } from '../assistant/test/service-host.ts';
import { homeBody, type HomeState } from '../src/home-dashboard.ts';
import { homeWorkers } from '../src/home-workers.ts';
import { missionHome } from '../src/mission-brief.ts';
import type { RunInfo } from '../src/runs.ts';
import { ShellJobs } from '../src/shells.ts';

const NOW = Date.parse('2026-12-22T23:00:00Z'), HOUR = 3_600_000, WEEK = { windowSeconds: 604_800 };
const CARD = { title: 'Hoje, 22/12', figures: [{ value: '2', label: 'vendas' }], rows: [] };
const built: HomeBody[] = [];
const home = (over: Partial<HomeState> = {}, files: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'home-'));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const body = homeBody({ dir, now: NOW, work: { prs: [], commitments: [] }, approvals: [], waiting: [], quota: {}, ...over });
    built.push(body);
    return body;
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const probes = (...rows: [minutesAgo: number, probe: string, ok: boolean][]) => ({ 'prod-health.history.jsonl': `quebrada\n${rows.map(([ago, probe, ok]) => JSON.stringify({ at: NOW - ago * 60_000, probe, ms: 1, ok })).join('\n')}\n` });

test('what was not read is said, never shown as zero, as free or as green', () => {
  const { card, caption, status, details, down } = home({ numbers: 'unread', work: { prs: [], prsKnown: false, commitments: [] } });
  assert.deepEqual([card, caption, down], [undefined, '⚪ Vendas e anúncios sem leitura agora.', []]);
  assert.match(status, /⚪ Produção sem leitura\n⚪ Cota sem leitura\n<!date\^\d+\^Conferido \{ago\}/);
  assert.match(details.join('\n'), /PRs abertas\*\nsem leitura/);
  assert.match(home({}, probes([16, 'site', true])).status, /⚪ Produção sem leitura, <!date\^\d+\^a última foi \{ago\}/, 'an old round proves nothing about now');
  assert.deepEqual(home({ numbers: { card: CARD, caption: 'Lido agora' } }).card, CARD);
});

test('a card the command could not print, or printed wrong, is no card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-mission-'));
  const read = (command: string) => { writeFileSync(join(dir, 'mission.md'), `Goal: Vender.\nUntil: 2026-01-01\n${command}\n`); return missionHome(dir); };
  try {
    writeFileSync(join(dir, 'card.json'), JSON.stringify({ card: CARD, down: ['🔴 loja fora do ar'], up: '2 lojas' }));
    const file = join(dir, 'card.json').replaceAll('\\', '/');
    assert.deepEqual(await read(`Home: \`cat ${file}\``), { card: CARD, down: ['🔴 loja fora do ar'], up: '2 lojas' }, 'also after the last day of the mission');
    for (const command of ['Home: `exit 3`', 'Home: `echo {}`', 'Home: `echo 0 vendas`']) assert.equal(await read(command), 'unread', command);
    assert.equal(await read(''), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a site that fails goes to the top with the moment it began; the ones that answer stay in the last line', () => {
  const { down, status } = home({}, probes([10, 'api', true], [10, 'site', true], [5, 'api', false], [5, 'site', true], [0, 'api', false], [0, 'site', true]));
  assert.deepEqual(down.map(line => line.replace(/\|.*/, '')), [`🔴 *api* com falha, <!date^${(NOW - 5 * 60_000) / 1000}^começou {ago}`]);
  assert.match(status, /🟢 No ar: site\n/);
});

test('every account shows its 5 h and 7 d windows on the open part of the Home, with what is out, early, high or old', () => {
  const usage = (h5: number, d7: number, more = {}) => ({ fetchedAt: NOW, primary: { usedPercent: h5, resetAt: NOW + HOUR, windowSeconds: 18_000 }, secondary: { usedPercent: d7, resetAt: NOW + 50 * HOUR, ...WEEK }, ...more });
  const pace = [{ provider: 'agy', verdict: 'over' as const }];
  const line = (usageByProvider: object) => home({ quota: { usageByProvider }, pace }).status;
  assert.match(line({ 'openai-codex': usage(57, 9) }), /🟢 \*Codex conta 1\*  `5h ▰▰▰▱▱ 57%` até 21:00  `7d ▰▱▱▱▱ 9%` até 24\/12 22:00\n/);
  assert.match(line({ anthropic: usage(100, 73) }), /🔴 \*Claude conta 1\*  `5h ▰▰▰▰▰ 100%`[^\n]*  `7d ▰▰▰▰▱ 73%`[^\n]*  esgotada até 21:00\n/);
  assert.match(line({ 'openai-codex': usage(85, 9) }), /🟡 \*Codex conta 1\*/);
  assert.match(line({ agy: usage(2, 49) }), /🟡 \*agy conta 1\*[^\n]*acaba antes de renovar\n/);
  assert.match(line({ agy: usage(2, 49, { fetchedAt: NOW - 9 * HOUR }) }), /🟢 \*agy conta 1\*  `5h ▰▱▱▱▱ 2%`[^\n]*<!date\^\d+\^lida \{ago\}/, 'an old reading foretells nothing');
});

test('expired windows never show 0% bars or a green badge, and active cooldowns suppress expired meters', () => {
  const expired = {
    fetchedAt: NOW - 2 * HOUR,
    primary: { usedPercent: 84, resetAt: NOW - 60_000, windowSeconds: 18_000 },
    secondary: { usedPercent: 61, resetAt: NOW - 30_000, ...WEEK },
  };
  const staleStatus = home({ quota: { usageByProvider: { 'openai-codex': expired } } }).status;
  assert.match(staleStatus, /⚪ \*Codex conta 1\*  `5h` 84% \(já renovou\)  `7d` 61% \(já renovou\)/);
  assert.doesNotMatch(staleStatus, /🟢 \*Codex conta 1\*/);
  assert.doesNotMatch(staleStatus, /[▰▱]|0%/);

  const blockedStatus = home({
    quota: {
      usageByProvider: { 'openai-codex': expired },
      exhaustedUntilByProvider: { 'openai-codex': NOW + 2 * HOUR },
    },
  }).status;
  assert.match(blockedStatus, /🔴 \*Codex conta 1\*  esgotada até 22:00/);
  assert.doesNotMatch(blockedStatus, /[▰▱]|0%|já renovou/);

  const mixedStatus = home({
    quota: {
      usageByProvider: {
        anthropic: {
          fetchedAt: NOW,
          primary: { usedPercent: 90, resetAt: NOW - 60_000, windowSeconds: 18_000 },
          secondary: { usedPercent: 40, resetAt: NOW + 24 * HOUR, ...WEEK },
        },
      },
    },
  }).status;
  assert.match(mixedStatus, /🟢 \*Claude conta 1\*  `5h` 90% \(já renovou\)  `7d ▰▰▱▱▱ 40%` até 23\/12 20:00/);
});

test('unserviceable accounts and windowless API-key accounts appear in Home matching /cota', () => {
  const staleUnserviceable = home({
    quota: {
      usageByProvider: {
        'openai-codex': {
          fetchedAt: NOW - 20 * 60_000,
          serviceable: false,
          primary: { usedPercent: 12, resetAt: NOW + HOUR, windowSeconds: 18_000 },
          secondary: { usedPercent: 30, resetAt: NOW + 50 * HOUR, ...WEEK },
        },
        anthropic: {
          fetchedAt: NOW - 20 * 60_000,
          serviceable: false,
        },
      },
    },
  }).status;
  assert.match(staleUnserviceable, /🟡 \*Codex conta 1\*[^\n]*sem acesso na última leitura/);
  assert.match(staleUnserviceable, /🟡 \*Claude conta 1\*  sem acesso na última leitura/);
  assert.doesNotMatch(staleUnserviceable, /🟢 \*Codex conta 1\*|🟢 \*Claude conta 1\*/);

  const freshUnserviceable = home({
    quota: {
      usageByProvider: {
        anthropic: { fetchedAt: NOW, serviceable: false },
      },
    },
  }).status;
  assert.match(freshUnserviceable, /🔴 \*Claude conta 1\*  esgotada até 20:10/);

  const apiKeyStatus = home({
    quota: {
      usageByProvider: { anthropic: { plan: 'api-key', fetchedAt: NOW } },
      authTypeByProvider: { 'openai-codex': 'api_key' },
    },
  }).status;
  assert.match(apiKeyStatus, /⚪ \*Claude conta 1\*  API key, sem limite de cota/);
  assert.match(apiKeyStatus, /⚪ \*Codex conta 1\*  API key, sem limite de cota/);
});

test('homeBody bounds status to 3,000 characters on whole-line boundaries while prioritizing blocked and warning accounts', () => {
  const usageByProvider: Record<string, unknown> = {};
  const exhaustedUntilByProvider: Record<string, number> = {};
  for (let i = 1; i <= 50; i++) {
    const id = `acc-${String(i).padStart(2, '0')}`;
    usageByProvider[id] = {
      fetchedAt: NOW,
      primary: { usedPercent: 25, resetAt: NOW + HOUR, windowSeconds: 18_000 },
      secondary: { usedPercent: 35, resetAt: NOW + 50 * HOUR, ...WEEK },
    };
  }
  usageByProvider['zzz-blocked'] = {
    fetchedAt: NOW - 2 * HOUR,
    primary: { usedPercent: 100, resetAt: NOW - 60_000, windowSeconds: 18_000 },
  };
  exhaustedUntilByProvider['zzz-blocked'] = NOW + 2 * HOUR;
  usageByProvider['zzz-warning'] = {
    fetchedAt: NOW - 20 * 60_000,
    serviceable: false,
  };

  const { status } = home({ quota: { usageByProvider, exhaustedUntilByProvider } }, probes([0, 'site', true]));
  assert.ok(status.length <= 3000, `expected status.length <= 3000, got ${status.length}`);
  const lines = status.split('\n');
  assert.equal(lines[0], '🟢 No ar: site');
  assert.match(lines.at(-1)!, /^<!date\^\d+\^Conferido \{ago\}\|[^>]+>$/);
  assert.match(lines.at(-2)!, /^e mais \d+ contas?$/);
  assert.match(status, /🔴 \*zzz-blocked conta 1\*  esgotada até 22:00/);
  assert.match(status, /🟡 \*zzz-warning conta 1\*  sem acesso na última leitura/);
  for (const row of lines.slice(1, -2)) {
    assert.match(row, /^(?:🔐|🔴|🟡|🟢|⚪) \*[^*]+\*/, `line must stay intact: ${row}`);
  }
});

test('Rika is free only when nothing of his runs; tests that never ran are not a failure', () => {
  const pr = { repo: 'o/site', number: 7, title: 'Troca o botão', url: 'https://github.com/o/site/pull/7' };
  const { jarvis } = home({ work: { prs: [{ ...pr, checks: 'pendentes' }], commitments: [], workers: [{ id: 'a', started: NOW - HOUR, repo: 'site' }, { id: 'b', started: NOW, shell: true }] } });
  assert.match(jarvis, /^⏳ \*Esperando\* 1 ajudante em site e 1 comando em segundo plano, <!date\^\d+\^o mais antigo começou \{ago\}[^\n]*\.$/);
  const { jarvis: free, details } = home({ work: { prs: [{ ...pr, checks: 'não rodaram' }], commitments: [] } });
  assert.match(free, /^🟢 \*Livre\*\.$/);
  assert.match(details[0]!, /⚪ <https:\/\/github\.com\/o\/site\/pull\/7\|site#7> Troca o botão · os testes não rodaram$/);
});

test('"Terminou hoje" is what the mission wrote today, each line whole, and nothing from yesterday', () => {
  const long = 'conferido no ar: nenhuma página das 2 lojas promete parcelas, então a troca do checkout não deixou nenhum texto falso no ar';
  const { done } = home({}, { 'mission.md': `Goal: Vender.\n## Results\n- 21/12 20:10 página no ar\n- 22/12 16:05 Botão de comprar na 1ª tela — PR #31, conferido\n- 22/12 20h50: 10 pins novos no ar — links com 200\n- 22/12 21h45: ${long}\n` });
  assert.equal(done, '*Terminou hoje*\n✓ Conferido no ar: nenhuma página das 2 lojas promete parcelas\n✓ 10 pins novos no ar\n✓ Botão de comprar na 1ª tela');
});

test('what waits on him keeps his answers, opens its link and never lets a text write Slack markup', () => {
  const { items } = home({ waiting: [{ text: 'Comprar <um> teste por Pix', ask: 'Abra https://loja.example/x?a=1 e pague & avise', since: NOW - HOUR, choices: ['Já comprei', 'Depois'] }] });
  assert.equal(items[0]!.title, 'Comprar <um> teste por Pix');
  assert.match(items[0]!.text!, /^Abra e pague &amp; avise\. <!date\^\d+\^Aberto \{ago\}/);
  assert.deepEqual([items[0]!.url, items[0]!.choices], ['https://loja.example/x?a=1', ['Já comprei', 'Depois']]);
  const odd = home({ waiting: [{ text: 'https://loja.example/y.' }, { text: '😀'.repeat(200) }] }).items;
  assert.deepEqual([odd[0]!.title, odd[0]!.url], ['Ver o link', 'https://loja.example/y'], 'one odd item never makes the service refuse the whole Home');
});

test('homeBody slices approvals, waiting, PRs, and commitments before formatting and keeps overflow counts', () => {
  let waitingFormatted = 0, commitmentsFormatted = 0, prsFormatted = 0;
  const waiting = Array.from({ length: 200 }, (_, i) => ({
    get text() { waitingFormatted++; return `Item ${i}`; },
    ask: `Pergunta ${i}`,
    since: NOW - (i + 1) * 60_000,
  }));
  const commitments = Array.from({ length: 200 }, (_, i) => ({
    get text() { commitmentsFormatted++; return `Compromisso ${i}`; },
    due: NOW + (i + 1) * HOUR,
  }));
  const prs = Array.from({ length: 200 }, (_, i) => ({
    repo: 'o/site',
    number: i + 1,
    get title() { prsFormatted++; return `PR ${i + 1}`; },
    url: `https://github.com/o/site/pull/${i + 1}`,
    checks: 'verdes' as const,
  }));
  const body = home({ waiting, work: { prs, commitments } });
  assert.equal(body.items.length, 10);
  assert.equal(waitingFormatted, 10);
  assert.equal(commitmentsFormatted, 10);
  assert.equal(prsFormatted, 10);
  assert.match(body.details[0]!, /^\*PRs abertas \(200\)\*[\s\S]*\ne mais 190$/);
  assert.match(body.details[1]!, /^\*Marcado para depois\*[\s\S]*\ne mais 190$/);

  let partialWaiting = 0;
  const approvals3 = Array.from({ length: 3 }, (_, i) => ({ ts: `1.${i + 1}`, summary: `Aprovar ${i}`, expires: NOW + HOUR }));
  const waiting20 = Array.from({ length: 20 }, (_, i) => ({ get text() { partialWaiting++; return `Espera ${i}`; } }));
  const mixed = home({ approvals: approvals3, waiting: waiting20 });
  assert.equal(mixed.items.length, 10);
  assert.equal(partialWaiting, 7);

  let cappedWaiting = 0, cappedApprovals = 0;
  const approvals12 = Array.from({ length: 12 }, (_, i) => ({ ts: `2.${i + 1}`, get summary() { cappedApprovals++; return `Aprovar ${i}`; }, expires: NOW + HOUR }));
  const waiting20b = Array.from({ length: 20 }, (_, i) => ({ get text() { cappedWaiting++; return `Espera ${i}`; } }));
  const full = home({ approvals: approvals12, waiting: waiting20b });
  assert.equal(full.items.length, 10);
  assert.equal(full.itemsTotal, 32);
  assert.equal(cappedApprovals, 10);
  assert.equal(cappedWaiting, 0);
  assert.equal(body.itemsTotal, 200);
  assert.equal(mixed.itemsTotal, 23);
  assert.equal(home({ approvals: approvals3, waiting: waiting20.slice(0, 7) }).itemsTotal, undefined);
});

test('waitingItem signals hidden choices inline without exceeding the section limit', () => {
  const four = home({ waiting: [{ text: 'Escolher', ask: 'Qual prefere?', since: NOW - HOUR, choices: ['A', 'B', 'C', 'D'] }] }).items[0]!;
  assert.deepEqual(four.choices, ['A', 'B', 'C', 'D']);
  assert.doesNotMatch(four.text!, /e mais/);

  const five = home({ waiting: [{ text: 'Escolher', ask: 'Qual prefere?', since: NOW - HOUR, choices: ['A', 'B', 'C', 'D', 'E'] }] }).items[0]!;
  assert.deepEqual(five.choices, ['A', 'B', 'C', 'D']);
  assert.match(five.text!, /^Qual prefere\? <!date\^\d+\^Aberto \{ago\}\|[^>]+>\. e mais 1 opção na DM\.$/);

  const sixNoAsk = home({ waiting: [{ text: 'Escolher', choices: ['A', 'B', 'C', 'D', 'E', 'F'] }] }).items[0]!;
  assert.deepEqual(sixNoAsk.choices, ['A', 'B', 'C', 'D']);
  assert.equal(sixNoAsk.text, 'e mais 2 opções na DM.');

  const longAsk = home({ waiting: [{ text: 'Escolher', ask: '&'.repeat(250), since: NOW - HOUR, choices: ['1', '2', '3', '4', '5', '6', '7'] }] }).items[0]!;
  assert.ok(longAsk.text!.length <= 3000);
  assert.match(longAsk.text!, /e mais 3 opções na DM\.$/);
});

test('slackAgo matches toLocaleTimeString across timestamps', () => {
  const samples = [
    0,
    NOW,
    Date.parse('2026-01-15T00:00:00Z'),
    Date.parse('2026-06-15T12:34:56Z'),
    Date.parse('2026-11-15T08:48:00Z'),
    Date.parse('2026-12-31T23:59:59Z'),
  ];
  for (const at of samples) {
    const expected = `<!date^${Math.floor(at / 1000)}^Conferido {ago}|Conferido às ${new Date(at).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })}>`;
    assert.equal(slackAgo(at, 'Conferido'), expected);
  }
});

test('homeBody forwards sessionAllow onto approval items and omits blank scopes', () => {
  const { items } = home({
    approvals: [
      { ts: '1.1', summary: 'git push origin main', expires: NOW + HOUR, sessionAllow: 'git -C c:/projetos/pi-optchat push origin main' },
      { ts: '1.2', summary: 'deploy prod', expires: NOW + HOUR },
      { ts: '1.3', summary: 'blank scope', expires: NOW + HOUR, sessionAllow: '   ' },
      { ts: '1.4', summary: 'long path', expires: NOW + HOUR, sessionAllow: `git -C c:/${'x'.repeat(140)} push origin main` },
    ],
  });
  assert.deepEqual(items.map(i => [i.approval, i.sessionAllow]), [
    ['1.1', 'git -C c:/projetos/pi-optchat push origin main'],
    ['1.2', undefined],
    ['1.3', undefined],
    ['1.4', undefined],
  ]);
});

test('homeBody populates structured active workers and shells and caps rendered rows with workersTotal', () => {
  const rich = home({
    work: {
      prs: [],
      commitments: [],
      workers: [
        { id: 'abc11111-1234-5678-90ab-cdef12345678', started: NOW - 5 * 60_000, repo: 'pi-optchat', label: 'Corrigir <parser> & testes', step: 'Rodando npm test' },
        { id: 'bc222222-1234-5678-90ab-cdef12345678', started: NOW - 2 * 60_000, repo: 'site', shell: true, label: '\u001b[32mnpm run build\u001b[0m' },
      ],
    },
  });
  assert.deepEqual(rich.workers, [
    { id: 'abc11111', kind: 'agent', label: 'Corrigir <parser> & testes', started: NOW - 5 * 60_000, repo: 'pi-optchat', step: 'Rodando npm test' },
    { id: 'bc222222', kind: 'shell', label: 'npm run build', started: NOW - 2 * 60_000, repo: 'site' },
  ]);
  assert.equal(rich.workersTotal, undefined);

  const many = home({
    work: {
      prs: [],
      commitments: [],
      workers: Array.from({ length: 12 }, (_, i) => ({
        id: `worker${String(i).padStart(2, '0')}-uuid`,
        started: NOW - i * 1000,
        label: `Tarefa ${i}`,
      })),
    },
  });
  assert.equal(many.workers?.length, 8);
  assert.equal(many.workersTotal, 12);
});

test('homeBody accepts waiting, paused, stopping, quota-parked subagents and stopping shells without schema changes', () => {
  const mkRun = (id: string, state: RunInfo['state'], over: Partial<RunInfo> = {}): RunInfo => ({
    id, task: `Tarefa ${id}`, cwd: '/home/u/projetos/pi-optchat', model: 'openai-codex/gpt-5', thinking: 'medium',
    parentSession: 'sess-1', started: NOW - 60_000, depth: 1, state, guidance: [], ...over,
  });
  const waiting = mkRun('wait1111-aaaa', 'waiting');
  const paused = mkRun('paus2222-bbbb', 'paused');
  const stopping = mkRun('stop3333-cccc', 'stopping');
  const parked = mkRun('park4444-dddd', 'interrupted', { parked: { until: NOW + 600_000, reason: 'quota', provider: 'anthropic', attempts: 1 } });
  const shells = new ShellJobs();
  shells.start('sleep 30', '/home/u/projetos/site', async signal => {
    await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    return { output: '', failed: false };
  }, { id: 'sh555555-eeee', label: 'build', started: NOW - 15_000 });
  shells.stop('sh555555-eeee');

  const body = home({
    work: {
      prs: [],
      commitments: [],
      workers: homeWorkers({
        runs: () => [waiting, paused, stopping, parked],
        live: id => id === waiting.id ? { info: waiting, lastTool: { name: 'read', args: { path: 'src/index.ts' } } } : undefined,
      }, shells),
    },
  });
  assert.deepEqual(body.workers?.map(w => [w.id, w.kind, w.step]), [
    ['wait1111', 'agent', 'Aguardando · lendo arquivos'],
    ['paus2222', 'agent', 'Pausado'],
    ['stop3333', 'agent', 'Parando'],
    ['park4444', 'agent', 'Aguardando cota'],
    ['sh555555', 'shell', 'Parando'],
  ]);
});

test('homeBody renders live heartbeat wake budget, next wake time, and heartbeat controls state', () => {
  const active = home({
    heartbeat: { paused: false, minutes: 30, cap: 6, usedToday: 2, used24h: 2, remaining24h: 4, nextWakeAt: NOW + 30 * 60_000 },
  });
  assert.match(active.jarvis, /Heartbeat ativo · 4\/6 wakes em 24h \(2 hoje\) · próximo às 20:30\./);
  assert.deepEqual(active.heartbeat, { paused: false, canWake: true });

  const paused = home({
    heartbeat: { paused: true, minutes: 30, cap: 6, usedToday: 2, used24h: 2, remaining24h: 4 },
  });
  assert.match(paused.jarvis, /Proatividade pausada · 4\/6 wakes em 24h \(2 hoje\)\./);
  assert.deepEqual(paused.heartbeat, { paused: true, canWake: true });

  const disabled = home({
    heartbeat: { paused: false, minutes: 0, cap: 6, usedToday: 0, used24h: 0, remaining24h: 6 },
  });
  assert.match(disabled.jarvis, /Heartbeat desligado · 6\/6 wakes em 24h \(0 hoje\)\./);
  assert.deepEqual(disabled.heartbeat, { paused: false, canWake: false });
});

test('the service accepts every Home the cases above built, and routes heartbeat and targeted Stop controls', { skip: noService, timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-service-')), slack = new FakeSlack(dir);
  await slack.open();
  const service = await startService({ database: join(dir, 'tasks.sqlite'), profileId: 'home', config: { slack: { appToken: 'xapp-1-disposable', team: 'T0TEST', appId: 'A0TEST', operators: ['U0OWNER'], botToken: 'xoxb-disposable' } }, env: { ...slack.env, HOME: dir, OPTCHAT_HOME: join(dir, 'home'), OPTCHAT_DOT_PATH: '/nonexistent' } });
  try {
    assert.ok(built.length > 10);
    for (const body of built) {
      const response = await fetch(`${service.endpoint}/v1/slack/home`, { method: 'POST', headers: { authorization: `Bearer ${service.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 200, JSON.stringify(body));
    }
    const publishes = slack.calls.filter(call => call.call === 'views.publish');
    assert.equal(publishes.length, built.length);

    const richPublish = publishes.find(call => JSON.stringify(call.sent).includes('agent:abc11111'));
    assert.ok(richPublish, 'expected a published Home view with per-worker Stop controls');
    const blocks = (richPublish.sent as { view: { blocks: any[] } }).view.blocks;
    const workerSections = blocks.filter(b => b.type === 'section' && typeof b.accessory?.action_id === 'string' && b.accessory.action_id.startsWith('optchat_home_stop_worker_'));
    assert.equal(workerSections.length, 2);
    for (const sec of workerSections) {
      assert.ok(sec.text.text.length <= 3000);
      assert.ok(sec.accessory.text.text.length <= 75);
      assert.equal(sec.accessory.style, 'danger');
      assert.ok(sec.accessory.confirm?.title?.text, 'per-row Stop button requires confirmation dialog');
    }
    assert.equal(workerSections[0]!.accessory.value, 'agent:abc11111');
    assert.equal(workerSections[1]!.accessory.value, 'shell:bc222222');

    const actionIds = (call: (typeof publishes)[number]) => {
      const blocks = ((call.sent as { view?: { blocks?: { type?: string; elements?: { action_id?: string }[] }[] } })?.view?.blocks ?? []);
      return blocks.filter(b => b.type === 'actions').flatMap(b => (b.elements ?? []).map(e => e.action_id ?? ''));
    };
    const activeCall = publishes[built.length - 3]!;
    const pausedCall = publishes[built.length - 2]!;
    const disabledCall = publishes[built.length - 1]!;
    assert.ok(actionIds(activeCall).includes('optchat_home_heartbeat_pause'));
    assert.ok(actionIds(activeCall).includes('optchat_home_heartbeat_wake'));
    assert.ok(actionIds(pausedCall).includes('optchat_home_heartbeat_resume'));
    assert.ok(actionIds(pausedCall).includes('optchat_home_heartbeat_wake'));
    assert.ok(actionIds(disabledCall).includes('optchat_home_heartbeat_pause'));
    assert.ok(!actionIds(disabledCall).includes('optchat_home_heartbeat_wake'));

    const invalid = await fetch(`${service.endpoint}/v1/slack/home`, {
      method: 'POST',
      headers: { authorization: `Bearer ${service.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...built[0], workers: [{ id: 'bad id!', kind: 'agent', label: 'x', started: NOW }] }),
    });
    assert.equal(invalid.status, 400);

    await slack.event('interactive', {
      type: 'block_actions',
      team: { id: 'T0TEST' },
      api_app_id: 'A0TEST',
      user: { id: 'U0OWNER' },
      view: { type: 'home' },
      actions: [{ action_id: 'optchat_home_stop_worker_0', action_ts: '1700000000.000100', value: 'agent:abc11111' }],
    });
    await slack.event('interactive', {
      type: 'block_actions',
      team: { id: 'T0TEST' },
      api_app_id: 'A0TEST',
      user: { id: 'U0OWNER' },
      view: { type: 'home' },
      actions: [{ action_id: 'optchat_home_stop_worker_1', action_ts: '1700000000.000200', value: 'shell:bc222222' }],
    });
    await slack.event('interactive', {
      type: 'block_actions',
      team: { id: 'T0TEST' },
      api_app_id: 'A0TEST',
      user: { id: 'U0OWNER' },
      view: { type: 'home' },
      actions: [{ action_id: 'optchat_home_stop_worker_2', action_ts: '1700000000.000300', value: 'agent:bad value' }],
    });

    const invalidHeartbeat = await fetch(`${service.endpoint}/v1/slack/home`, {
      method: 'POST',
      headers: { authorization: `Bearer ${service.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...built[0], heartbeat: { paused: 'yes' } }),
    });
    assert.equal(invalidHeartbeat.status, 400);

    for (const [i, actionId] of ['optchat_home_heartbeat_pause', 'optchat_home_heartbeat_resume', 'optchat_home_heartbeat_wake'].entries()) {
      const ack = await slack.event('interactive', {
        type: 'block_actions',
        team: { id: 'T0TEST' },
        api_app_id: 'A0TEST',
        user: { id: 'U0OWNER' },
        view: { type: 'home' },
        actions: [{ action_id: actionId, action_ts: `176600100${i}.000001`, value: actionId }],
      });
      assert.ok(ack !== null, actionId);
    }
    const inboxRes = await fetch(`${service.endpoint}/v1/slack/inbox?after=0`, { headers: { authorization: `Bearer ${service.token}` } });
    assert.equal(inboxRes.status, 200);
    const inbox = await inboxRes.json() as { messages: { channel: string; text: string }[] };
    assert.deepEqual(
      inbox.messages.map(m => [m.channel, m.text]),
      [
        ['home', 'agentes parar abc11111'],
        ['home', 'shells parar bc222222'],
        ['home', 'heartbeat pausar'],
        ['home', 'heartbeat retomar'],
        ['home', 'heartbeat acordar'],
      ],
    );
  } finally { await service.kill(); await slack.close(); rmSync(dir, { recursive: true, force: true }); }
});
