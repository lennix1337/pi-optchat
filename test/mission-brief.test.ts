import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { missionBrief } from '../src/mission-brief.ts';

const NOW = Date.UTC(2026, 11, 22, 15);
const withProfile = async (options: { lines?: string; config?: Record<string, unknown> }, use: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'brief-'));
  try {
    writeFileSync(join(dir, 'mission.md'), `Goal: Vender.\nUntil: 2026-12-31\n${options.lines ?? ''}\n`);
    if (options.config) writeFileSync(join(dir, 'config.json'), JSON.stringify(options.config));
    await use(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test('the configured missionBrief argv command answers with its own output without a shell', () => withProfile({
  config: { missionBrief: [process.execPath, '-e', 'console.log(process.argv[1])', '*2 vendas*: R$ 39,80; $(exit 1)'] },
}, async dir => {
  assert.equal(await missionBrief(dir, NOW)?.(), '*2 vendas*: R$ 39,80; $(exit 1)');
}));

test('a failed reading says so in Portuguese, with the reason', () => withProfile({
  config: { missionBrief: [process.execPath, '-e', 'console.error("sem acesso"); process.exit(3)'] },
}, async dir => {
  assert.match(await missionBrief(dir, NOW)!(), /^Não consegui ler as vendas agora: .*sem acesso/);
}));

test('a legacy Brief string in mission.md never executes and points the operator to config.json', () => withProfile({
  lines: '',
}, async dir => {
  const canary = join(dir, 'canary.txt');
  writeFileSync(join(dir, 'mission.md'), `Goal: Vender.\nUntil: 2026-12-31\nBrief: \`node -e "require('fs').writeFileSync(${JSON.stringify(canary)}, 'pwned')"\`\n`);
  const read = missionBrief(dir, NOW);
  assert.ok(read);
  assert.match(await read(), /^Não consegui ler as vendas agora: .*config\.json/);
  assert.equal(existsSync(canary), false, 'mission.md Brief strings must never execute');
}));

test('no missionBrief, no mission or an expired one: nothing to answer with', async () => {
  await withProfile({}, async dir => assert.equal(missionBrief(dir, NOW), undefined));
  await withProfile({ config: { missionBrief: [process.execPath, '-e', 'console.log(1)'] } }, async dir => assert.equal(missionBrief(dir, NOW + 30 * 86_400_000), undefined));
  assert.equal(missionBrief(join(tmpdir(), 'nao-existe'), NOW), undefined);
});
