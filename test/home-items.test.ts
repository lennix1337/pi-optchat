import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Commitment } from '../src/commitments.ts';
import { commitmentItems, headline, readPrItems, readWatch, repoOf, stillWaiting, watchReadBytes } from '../src/home-items.ts';
import { PRS } from '../src/slack-reports.ts';

const NOW = Date.parse('2026-11-02T15:00:00Z');
const commitment = (over: Partial<Commitment>): Commitment => ({
  id: 'c_1', text: 'Fechar o PR', owner: 'optchat', source: '12', createdAt: '2026-11-02T10:00:00Z', updatedAt: '2026-11-02T10:00:00Z',
  progressAt: '2026-11-02T10:00:00Z', status: 'open', notes: [], ...over,
});

test('readPrItems: only the open PRs of the watch, with their CI verdict and a link', () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-items-'));
  try {
    writeFileSync(join(dir, 'pr-watch.json'), JSON.stringify({
      'lennix1337/pi-optchat#13': { sig: 'OPEN:SUCCESS', seen: 1, title: 'Assistente pessoal', url: 'https://github.com/lennix1337/pi-optchat/pull/13', channel: 'harness' },
      'tecnologia-ai/dentai#97': { sig: 'OPEN:FAILURE', seen: 2, title: 'auth', url: 'https://github.com/tecnologia-ai/dentai/pull/97', channel: 'dentai' },
      'lennix1337/dotfiles#10': { sig: 'OPEN:NONE', seen: 3, title: 'sem checks', url: 'https://github.com/lennix1337/dotfiles/pull/10', channel: 'harness' },
      'lennix1337/x#1': { sig: 'MERGED:SUCCESS', seen: 4, title: 'feita', url: 'https://github.com/lennix1337/x/pull/1', channel: 'harness' },
    }));
    const prs = readPrItems(dir);
    assert.deepEqual(prs.map(p => `${p.repo}#${p.number}`), ['tecnologia-ai/dentai#97', 'lennix1337/pi-optchat#13', 'lennix1337/dotfiles#10'], 'failing CI first');
    assert.deepEqual(prs.map(p => p.checks), ['vermelhos', 'verdes', 'sem checks']);
    assert.equal(prs[1]!.url, 'https://github.com/lennix1337/pi-optchat/pull/13');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readPrItems: a missing or damaged watch file lists nothing and does not throw', () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-items-'));
  try {
    assert.deepEqual(readPrItems(dir), []);
    writeFileSync(join(dir, 'pr-watch.json'), '{ not json');
    assert.deepEqual(readPrItems(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('commitmentItems: open work of OptChat, the nearest date first, not the items already waiting on the operator', () => {
  const items = [
    commitment({ id: 'c_1', text: 'Abrir issue' }),
    commitment({ id: 'c_2', text: 'Decidir o deploy', owner: 'operator' }),
    commitment({ id: 'c_3', text: 'Aguardar o Stripe', status: 'waiting_operator' }),
    commitment({ id: 'c_4', text: 'Já feito', status: 'done' }),
    commitment({ id: 'c_5', text: 'Reler os números', due: '2026-11-04T10:00:00Z' }),
    commitment({ id: 'c_6', text: 'Revisar o PR', status: 'blocked', due: '2026-11-03T10:00:00Z' }),
  ];
  assert.deepEqual(commitmentItems(items, NOW).map(c => c.text), ['Revisar o PR', 'Reler os números', 'Abrir issue']);
});

test('headline: a title or a commitment reads as one sentence, without its asides, never cut inside a word', () => {
  assert.equal(headline('Pedir no Console (conta x, porta 9444) a indexação das 2 páginas grátis (a.dev e b.dev) e reler o status; a cota de hoje acabou'), 'Pedir no Console a indexação das 2 páginas grátis e reler o status');
  assert.equal(headline('10 pins novos no ar — perfil x, links com 200, UTM ok'), '10 pins novos no ar');
  assert.equal(headline('Sobe a v1.2 do site e confere'), 'Sobe a v1.2 do site e confere', 'a dot inside a number ends nothing');
  assert.equal(headline('um dois três quatro cinco seis', 16), 'um dois três…');
});

test('stillWaiting: an item whose named PRs all merged or closed leaves the Home; open or unknown ones stay', () => {
  const watch = { 'o/Genexus18MCP#843': { sig: 'MERGED:SUCCESS' }, 'o/pi-optchat#92': { sig: 'OPEN:PENDING' }, 'o/r#5': { sig: 'CLOSED:NONE' } };
  const items = [
    { text: 'Home mostra Esperando', ask: 'Confirme Esperando CI de Genexus18MCP#843 (GX18MCP #843)' },
    { text: 'Ver r#5 e pi-optchat #92' },
    { text: 'Confirmar o resumo das 07:00' },
    { text: 'Ver x#1, que o watch não conhece' },
  ];
  assert.deepEqual(stillWaiting(items, watch).map(i => i.text), ['Ver r#5 e pi-optchat #92', 'Confirmar o resumo das 07:00', 'Ver x#1, que o watch não conhece']);
});

test('readWatch and readPrItems cache by stat and do not re-read unchanged slack-prs.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-watch-'));
  try {
    const file = join(dir, PRS);
    writeFileSync(file, JSON.stringify({ 'o/r#1': { sig: 'OPEN:SUCCESS', url: 'https://github.com/o/r/pull/1', title: 'One' } }));
    assert.equal(Object.keys(readWatch(dir)).length, 1);
    const before = watchReadBytes;
    assert.equal(Object.keys(readWatch(dir)).length, 1);
    assert.equal(readPrItems(dir).length, 1);
    assert.equal(watchReadBytes - before, 0, 'unchanged slack-prs.json must not be re-read');
    writeFileSync(file, JSON.stringify({ 'o/r#1': { sig: 'OPEN:SUCCESS', url: 'https://github.com/o/r/pull/1', title: 'One' }, 'o/r#2': { sig: 'OPEN:PENDING', url: 'https://github.com/o/r/pull/2', title: 'Two' } }));
    assert.equal(readPrItems(dir).length, 2);
    assert.ok(watchReadBytes > before, 'updated slack-prs.json must be re-read');
    rmSync(file);
    assert.deepEqual(readWatch(dir), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('repoOf: the repository of a folder, also from one of its worktrees', () => {
  assert.equal(repoOf('/home/u/projetos/pi-optchat/worktrees/task-thread'), 'pi-optchat');
  assert.equal(repoOf('C:\\Projetos\\pi-optchat\\.worktrees\\fix-a\\src'), 'pi-optchat');
  assert.equal(repoOf('C:\\Projetos\\dotfiles'), 'dotfiles');
  assert.equal(repoOf(undefined), undefined);
});
