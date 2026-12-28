import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareRetroForge, retroPrompt } from '../src/daily-retro.ts';
import { appendExecLog, type ExecEntry } from '../src/exec-log.ts';
import { saveSkillProposals } from '../src/skill-stocktake.ts';
import { proposeSkills } from '../src/tool-forge.ts';

const now = Date.parse('2026-11-22T22:00:00Z');
const row = (day: number, run: string, extra: Partial<ExecEntry> = {}): ExecEntry => ({
  at: new Date(now - day * 86_400_000).toISOString(), source: 'tool', name: 'bash',
  target: `npm run build -- src/file${day}.ts && node scripts/check.mjs`, class: 'ok', run, ...extra,
});

function validateDraft(text: string): boolean {
  return /^---\nname: [a-z0-9-]+\ndescription: .+\n---\n/m.test(text)
    && /description: .*Use quando /i.test(text)
    && ['Quando usar', 'Entradas', 'Passos', 'Validação', 'O que pede aprovação']
      .every(section => text.includes(`## ${section}\n`));
}

test('proposes a draft only for three distinct successful runs in seven days', () => {
  const repeated = [row(1, 'a'), row(2, 'b'), row(3, 'c')];
  const proposals = proposeSkills(repeated, { now });
  assert.equal(proposals.length, 1);
  assert.ok(validateDraft(proposals[0].draft));
  assert.match(proposals[0].slug, /^repeated-task-[0-9a-f]{12}$/);
  assert.equal(proposeSkills([...repeated].reverse(), { now })[0].slug, proposals[0].slug);
  assert.match(proposals[0].draft, /npm run build -- <path> && node <path>/);
  const plumbing = [row(1, 'a'), row(2, 'b'), row(3, 'c')].map(entry => ({ ...entry, target: 'cd /tmp/x && git status -sb | head -5; node scripts/check.mjs' }));
  assert.deepEqual(proposeSkills(plumbing, { now }), []);
  const of = (target: string) => proposeSkills(plumbing.map(entry => ({ ...entry, target })), { now }).length;
  assert.equal(of('pwd && whoami'), 0);
  assert.equal(of('npm run build && gh api repos/a/b/issues'), 0);
  assert.equal(of('npm run build && gh api --method POST repos/a/b/issues'), 1);
  assert.equal(of('npm run build && gh api --method GET repos/a/b/issues'), 0);
  assert.equal(of('npm run build && gh pr status'), 0);
  assert.deepEqual(proposeSkills([row(1, 'a')], { now }), []);
  assert.deepEqual(proposeSkills([row(1, 'a'), row(2, 'a'), row(3, 'a')], { now }), []);
  assert.deepEqual(proposeSkills([row(1, 'a'), row(2, 'b'), row(3, 'c', { class: 'error' })], { now }), []);
  assert.deepEqual(proposeSkills([row(1, 'a'), row(2, 'b'), row(8, 'c')], { now }), []);
  assert.deepEqual(proposeSkills([row(1, 'a'), row(2, 'b'), row(-1, 'c')], { now }), []);
});

const task = (day: number, id: string, text = 'Auditar artefatos sintéticos') => ({
  id, title: text, ended: now - day * 86_400_000, state: 'completed' as const,
});

test('uses a repeated task title across distinct completed runs, not duplicate or failed runs', () => {
  const tasks = [task(1, 'a'), task(2, 'b', '  AUDITAR artefatos sintéticos '), task(3, 'c')];
  const proposals = proposeSkills([], { now, tasks });
  assert.equal(proposals.length, 1);
  assert.ok(validateDraft(proposals[0].draft));
  assert.match(proposals[0].draft, /auditar artefatos sintéticos/);
  assert.equal(proposeSkills([], { now, tasks: [...tasks].reverse() })[0].slug, proposals[0].slug);
  assert.deepEqual(proposeSkills([], { now, tasks: [tasks[0], tasks[1], task(3, 'b')] }), []);
  assert.deepEqual(proposeSkills([], { now, tasks: [...tasks.slice(0, 2), { ...tasks[2], state: 'failed' }] }), []);
  assert.deepEqual(proposeSkills([], { now, tasks: [...tasks.slice(0, 2), { ...tasks[2], patrol: true }] }), []);
  assert.deepEqual(proposeSkills([], { now, tasks: [...tasks.slice(0, 2), task(8, 'c')] }), []);
  assert.deepEqual(proposeSkills([], { now, tasks: [...tasks.slice(0, 2), task(-1, 'c')] }), []);
});

test('drafts use normalized evidence without fixture addresses or live links', () => {
  const rows = [row(1, 'a'), row(2, 'b'), row(3, 'c')].map(entry => ({ ...entry, target: 'node send.mjs fixture@example.invalid && npm run deploy' }));
  const tasks = [task(1, 'a'), task(2, 'b'), task(3, 'c')].map(entry => ({ ...entry,
    title: 'Auditar fixture@example.invalid em https://example.invalid/privado',
  }));
  const drafts = proposeSkills(rows, { now, tasks }).map(proposal => proposal.draft);
  assert.equal(drafts.length, 2);
  for (const draft of drafts) {
    assert.match(draft, /\[email\]/);
    assert.doesNotMatch(draft, /example\.invalid/);
  }
  assert.ok(drafts.some(draft => draft.includes('[url]')));
});

test('retro saves proposals from both sources and mentions each new draft on one line', () => {
  const dir = mkdtempSync(join(process.cwd(), '.skill-proposal-test-'));
  const unexpected = (error: unknown) => { throw error; };
  const rows = [row(1, 'a'), row(2, 'b'), row(3, 'c')];
  const tasks = [task(1, 'e'), task(2, 'f'), task(3, 'g')];
  const options = { now, tasks, toolDir: join(dir, 'absent') };
  try {
    assert.deepEqual(prepareRetroForge(dir, { ...options, tasks: [] }, unexpected).savedSkillProposals, []);
    assert.equal(existsSync(join(dir, 'proposals')), false);
    for (const entry of rows) appendExecLog(dir, entry);
    const proposals = proposeSkills(rows, options);
    const forge = prepareRetroForge(dir, options, unexpected);
    const prompt = retroPrompt('2026-11-22', [], forge);
    assert.equal(proposals.length, 2);
    assert.deepEqual(readdirSync(join(dir, 'proposals')).sort(), proposals.map(({ slug }) => `${slug}.md`).sort());
    assert.deepEqual(prompt.split('\n').filter(line => line.includes('proposals/')),
      proposals.map(({ slug }) => `- \`proposals/${slug}.md\` — 3 distinct runs.`));
    for (const { slug, draft } of proposals) assert.equal(readFileSync(join(dir, 'proposals', `${slug}.md`), 'utf8'), draft);
    assert.doesNotMatch(prompt, /## Quando usar|Auditar artefatos sintéticos|git diff <path>/i);
    assert.match(prompt, /no review by him/);
    assert.doesNotMatch(prompt, /review required|for review/);
    assert.match(prompt, /Never list drafts in the DM/);
    assert.equal(existsSync(options.toolDir), false);

    const reviewed = join(dir, 'proposals', `${proposals[0].slug}.md`);
    writeFileSync(reviewed, 'Rascunho revisado');
    const next = prepareRetroForge(dir, options, unexpected);
    assert.doesNotMatch(retroPrompt('2026-11-23', [], next), /proposals\//);
    assert.equal(readFileSync(reviewed, 'utf8'), 'Rascunho revisado');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('proposals cannot escape the profile or follow a symlink to a skills folder', () => {
  const dir = mkdtempSync(join(process.cwd(), '.skill-proposal-test-'));
  const outside = mkdtempSync(join(process.cwd(), '.skill-proposal-outside-'));
  const options = { now, tasks: [task(1, 'a'), task(2, 'b'), task(3, 'c')], toolDir: join(dir, 'absent') };
  const [proposal] = proposeSkills([], options);
  try {
    assert.throws(() => saveSkillProposals(dir, [{ ...proposal, slug: '../escape' }]), /Invalid skill proposal slug/);
    assert.equal(existsSync(join(dir, 'escape.md')), false);
    rmSync(join(dir, 'proposals'), { recursive: true });
    symlinkSync(outside, join(dir, 'proposals'), 'junction');
    const errors: unknown[] = [];
    const forge = prepareRetroForge(dir, options, error => errors.push(error));
    assert.equal(errors.length, 1);
    assert.doesNotMatch(retroPrompt('2026-11-22', [], forge), /proposals\//);
    assert.deepEqual(readdirSync(outside), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
