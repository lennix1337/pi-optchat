import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homeShape } from '../assistant/src/channels/home-view.ts';
import { object } from '../assistant/src/contracts/validation.ts';
import { homeBody, type HomeState } from '../src/home-dashboard.ts';
import { missionHome } from '../src/mission-brief.ts';

const NOW = Date.parse('2026-12-22T23:00:00Z'), HOUR = 3_600_000, WEEK = { windowSeconds: 604_800 };
const CARD = { title: 'Hoje, 22/12', figures: [{ value: '2', label: 'vendas' }], rows: [] };
const home = (over: Partial<HomeState> = {}, files: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'home-'));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const body = homeBody({ dir, now: NOW, work: { prs: [], commitments: [] }, approvals: [], waiting: [], quota: {}, ...over });
    object(body, homeShape(body));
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
  const read = (argv?: string[], missionLine = '') => {
    writeFileSync(join(dir, 'mission.md'), `Goal: Vender.\nUntil: 2026-01-01\n${missionLine}\n`);
    if (argv) writeFileSync(join(dir, 'config.json'), JSON.stringify({ missionHome: argv }));
    else rmSync(join(dir, 'config.json'), { force: true });
    return missionHome(dir);
  };
  try {
    writeFileSync(join(dir, 'card.json'), JSON.stringify({ card: CARD, down: ['🔴 loja fora do ar'], up: '2 lojas' }));
    const file = join(dir, 'card.json'), canary = join(dir, 'home-canary.txt');
    assert.deepEqual(await read([process.execPath, '-e', 'console.log(require("fs").readFileSync(process.argv[1],"utf8"))', file]), { card: CARD, down: ['🔴 loja fora do ar'], up: '2 lojas' }, 'also after the last day of the mission');
    for (const argv of [[process.execPath, '-e', 'process.exit(3)'], [process.execPath, '-e', 'console.log("{}")'], [process.execPath, '-e', 'console.log("0 vendas")']]) {
      assert.equal(await read(argv), 'unread', argv.join(' '));
    }
    assert.equal(await read(undefined, `Home: \`node -e "require('fs').writeFileSync(${JSON.stringify(canary)}, 'pwned')"\``), 'unread');
    assert.equal(existsSync(canary), false, 'mission.md Home strings must never execute');
    assert.equal(await read(undefined), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a site that fails goes to the top with the moment it began; the ones that answer stay in the last line', () => {
  const { down, status } = home({}, probes([10, 'api', true], [10, 'site', true], [5, 'api', false], [5, 'site', true], [0, 'api', false], [0, 'site', true]));
  assert.deepEqual(down.map(line => line.replace(/\|.*/, '')), [`🔴 *api* com falha, <!date^${(NOW - 5 * 60_000) / 1000}^começou {ago}`]);
  assert.match(status, /🟢 No ar: site\n/);
});

test('the quota line names the fullest account and the one that will run out first, turns red only when every account is out, and dates an old reading', () => {
  const usage = (used: number, more = {}) => ({ fetchedAt: NOW, secondary: { usedPercent: used, resetAt: NOW + 50 * HOUR, ...WEEK }, ...more });
  const pace = [{ provider: 'agy', verdict: 'over' as const }, { provider: 'openai-codex', verdict: 'under' as const }];
  const line = (usageByProvider: object) => home({ quota: { usageByProvider }, pace });
  assert.match(line({ anthropic: usage(6), 'openai-codex': usage(52) }).status, /🟢 Cota: a mais usada é Codex conta 1, 52% da semana\n/);
  assert.match(line({ anthropic: usage(100), 'openai-codex': usage(52) }).status, /🟡 Cota: 1 conta esgotada; a mais usada é Codex conta 1, 52% da semana\n/);
  assert.match(line({ anthropic: usage(100) }).status, /🔴 Cota esgotada até 24\/12 22:00\n/);
  assert.match(line({ agy: usage(49, { fetchedAt: NOW - 9 * HOUR }) }).details.join('\n'), /agy conta 1: 49% da semana, renova 24\/12 22:00, <!date\^\d+\^lida \{ago\}/);
  assert.match(line({ agy: usage(49), 'openai-codex': usage(52) }).status, /🟡 Cota: agy conta 1 acaba antes de renovar; a mais usada é Codex conta 1, 52% da semana\n/);
  assert.match(line({ agy: usage(49, { fetchedAt: NOW - 9 * HOUR }) }).status, /🟢 Cota: a mais usada é agy conta 1, 49% da semana, <!date/, 'an old reading foretells nothing');
});

test('Jarvis is free only when nothing of his runs; tests that never ran are not a failure', () => {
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
