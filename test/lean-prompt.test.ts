import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROMPT, leanPrompt } from '../src/recipe-prompt.ts';

test('a compactor on another model gets the recipe prompt and the whole profile, authority map included', () => {
  const lean = leanPrompt('# me\r\n\r\n## Authority\r\n- **Free, do and report:** merging PRs, restarting Pi.\r\n');
  assert.equal(lean, `${PROMPT}\n\n<instructions>\n# me\n\n## Authority\n- **Free, do and report:** merging PRs, restarting Pi.\n</instructions>`);
});

test('an empty profile leaves the recipe prompt unchanged', () => {
  assert.equal(leanPrompt(' \n'), PROMPT);
});
