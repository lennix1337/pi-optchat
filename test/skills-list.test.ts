import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSkillsForPrompt, type Skill } from '@earendil-works/pi-coding-agent';
import { PROMPT, TURN_PROMPT } from '../src/recipe-prompt.ts';
import { parseSkillsList } from '../src/skill-budget.ts';
import { skillsList } from '../src/skills-list.ts';

const skill = (name: string, folder: string, description: string, extra: object = {}) => ({ name, description, filePath: `${folder}/${name}/SKILL.md`, baseDir: `${folder}/${name}`, disableModelInvocation: false, ...extra }) as unknown as Skill;
const skills = [skill('retro', '/home/a/.agents/skills', 'Look back at the day.'), skill('gitwatch', '/home/a/.pi/skills', `Watch CI. ${'More words here. '.repeat(30)}`), skill('deslop', '/home/a/.agents/skills', 'Remove filler.'),
  skill('hidden', '/home/a/.pi/skills', 'Only by name.', { disableModelInvocation: true }), skill('odd', '/x', 'Elsewhere.', { filePath: '/x/other-name.md' })];

test('the short list names every skill the model may load, where its file is, and stays far below Pi\'s own', () => {
  const text = skillsList(skills)!;
  assert.match(text, /\/home\/a\/\.agents\/skills\/\n- retro: Look back at the day\.\n- deslop: Remove filler\./);
  assert.match(text, /- gitwatch: Watch CI\. .{60,140}…$/m);
  assert.match(text, /Elsewhere:\n- odd \(\/x\/other-name\.md\): Elsewhere\./);
  assert.doesNotMatch(text, /hidden/);
  const many = Array.from({ length: 40 }, (_, i) => skill(`skill-${i}`, '/home/a/.pi/agent/skills', 'What it does and when to use it, in a sentence or two. '.repeat(6)));
  assert.ok(skillsList(many)!.length < formatSkillsForPrompt(many).length / 2);
  assert.equal(skillsList([skills[3]!]), undefined);
});

test('the skill budget still finds each skill and its file in the short list', () => {
  const { entries } = parseSkillsList(`<skills>\n${skillsList(skills)}\n</skills>\n\n<cwd>\n/x\n</cwd>`);
  assert.deepEqual(entries.map(({ name, location }) => [name, location]), [['retro', '/home/a/.agents/skills/retro/SKILL.md'], ['deslop', '/home/a/.agents/skills/deslop/SKILL.md'], ['gitwatch', '/home/a/.pi/skills/gitwatch/SKILL.md'], ['odd', '/x/other-name.md']]);
});

test('the turn prompt keeps the recipe\'s view and turns, and says nothing of compactions', () => {
  for (const part of ['# The view', '# Turns', 'zoom is your only\nallowed mechanism', '"[OptChat status]" is OptChat\'s own live note']) assert.ok(TURN_PROMPT.includes(part), part);
  assert.doesNotMatch(TURN_PROMPT, /ompaction|only when the user asks/);
  assert.ok(TURN_PROMPT.startsWith(PROMPT.slice(0, 40)), 'src/index.ts tells its own prompt by its first words');
});
