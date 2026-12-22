import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { missionBrief } from '../src/mission-brief.ts';

const NOW = Date.UTC(2026, 11, 22, 15);
const withMission = async (lines: string, use: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'brief-'));
  try { writeFileSync(join(dir, 'mission.md'), `Goal: Vender.\nUntil: 2026-12-31\n${lines}\n`); await use(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('the Brief command of the mission answers with its own output', () => withMission('Brief: `echo "*2 vendas*: R$ 39,80" | cat`', async dir => {
  assert.equal(await missionBrief(dir, NOW)?.(), '*2 vendas*: R$ 39,80');
}));

test('a failed reading says so in Portuguese, with the reason', () => withMission('Brief: `echo sem acesso >&2; exit 3`', async dir => {
  assert.match(await missionBrief(dir, NOW)!(), /^Não consegui ler as vendas agora: .*sem acesso/);
}));

test('no Brief, no mission or an expired one: nothing to answer with', async () => {
  await withMission('Numbers: `echo 1`', async dir => assert.equal(missionBrief(dir, NOW), undefined));
  await withMission('Brief: `echo 1`', async dir => assert.equal(missionBrief(dir, NOW + 30 * 86_400_000), undefined));
  assert.equal(missionBrief(join(tmpdir(), 'nao-existe'), NOW), undefined);
});
