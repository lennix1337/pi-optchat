import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROMPT, leanPrompt } from '../src/recipe-prompt.ts';

const profile = `# me

## Principles
- Finish.

## Authority
- **Free, do and report:** merging PRs, restarting Pi.

## Talking
- Short.

## Compaction
Free actions are plain facts, never disputed.
`;

test('a compactor on another model keeps the profile authority map and compaction rules, nothing else', () => {
  const lean = leanPrompt(profile);
  assert.ok(lean.startsWith(PROMPT));
  assert.match(lean, /## Authority\n- \*\*Free, do and report:\*\* merging PRs, restarting Pi\./);
  assert.match(lean, /## Compaction\nFree actions are plain facts, never disputed\.\n<\/instructions>$/);
  assert.doesNotMatch(lean, /Principles|Talking|Finish\.|Short\./);
});

test('a profile without those sections leaves the recipe prompt unchanged', () => {
  assert.equal(leanPrompt('# me\n\n## Principles\n- Finish.\n'), PROMPT);
});

test('a Windows profile with CRLF still gives the sections, and a level-1 title ends a section', () => {
  const lean = leanPrompt('## Authority\r\n- Merge freely.\r\n# Notes\r\nPrivate.\r\n## Compaction\r\nPlain facts.\r\n');
  assert.match(lean, /## Authority\n- Merge freely\.\n\n## Compaction\nPlain facts\.\n<\/instructions>$/);
  assert.doesNotMatch(lean, /Notes|Private|\r/);
});

test('a fenced example title stays inside its section, and trailing spaces after a title are ignored', () => {
  const lean = leanPrompt('## Authority  \n- Merge freely.\n```md\n## Example\n```\n- Restart Pi.\n## Talking\nShort.\n');
  assert.match(lean, /## Authority\n- Merge freely\.\n```md\n## Example\n```\n- Restart Pi\.\n<\/instructions>$/);
  assert.doesNotMatch(lean, /Talking|Short/);
});

test('a four-backtick fence holding a three-backtick line, and a title with closing hashes, keep the whole section', () => {
  const lean = leanPrompt('## Authority ##\n- Merge freely.\n````md\n```\n## Talking\n````\n- Restart Pi.\n## Talking\nShort.\n');
  assert.match(lean, /## Authority\n- Merge freely\.\n````md\n```\n## Talking\n````\n- Restart Pi\.\n<\/instructions>$/);
  assert.doesNotMatch(lean, /Short/);
});
