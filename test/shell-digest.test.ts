import assert from 'node:assert/strict';
import test from 'node:test';
import { shellDigest } from '../src/shell-digest.ts';
import { alertReport, shellReport, type ShellJob } from '../src/shells.ts';

const job: ShellJob = { id: '7b779c13-a72b-443d-91c2-835efcd97ad2', command: 'cd ~/x && node ship.mjs -m "a" > /tmp/s.log 2>&1; echo rc=$?; tail -20 /tmp/s.log', cwd: '.',
  mode: 'background', state: 'completed', started: Date.now() - 47_900, ended: Date.now(), exitCode: 0, notify: 'end', label: 'ship pma anthropic-discovery',
  output: Array.from({ length: 20 }, (_, i) => `step ${i}`).join('\n') + '\nrc=0 <ok> & done' };

test('a shell end reaches the phone as outcome, label, time and the last lines, without ids or instructions to the model', () => {
  const text = shellDigest(shellReport(job));
  assert.match(text, /^✅ \*Shell terminou\* em 47\.\ds\nship pma anthropic-discovery\n```\n/);
  assert.ok(text.includes('rc=0 &lt;ok&gt; &amp; done'), 'output is escaped for Slack');
  assert.ok(!text.includes('step 13\n') && text.includes('step 19'), 'only the last lines');
  assert.doesNotMatch(text, /\[shell |7b779c13|Do not poll|Full output|Command:/);
});

test('a failure says so with its exit code, an inner failure too, and an unlabelled shell is named by its command', () => {
  const failed = shellDigest(shellReport({ ...job, state: 'failed', exitCode: 2, label: undefined }));
  assert.match(failed, /^❌ \*Shell falhou\* \(exit 2\) em .*\ncd ~\/x &amp;&amp; node ship\.mjs/);
  const inner = shellDigest(shellReport({ ...job, output: 'build_exit=1' }));
  assert.match(inner, /^❌ \*Shell falhou\* em .*\nCódigos internos: build_exit=1\n/);
  assert.match(shellDigest(shellReport({ ...job, state: 'stopped', exitCode: undefined, output: '' })), /^⏹️ \*Shell parado\* em [^\n]+\nship pma anthropic-discovery$/);
});

test('an alert shows its pattern and the matching lines only', () => {
  const text = shellDigest(alertReport('abc', 'merged', { matches: 1, total: 1, hidden: 0, firstLine: 9, lastLine: 9,
    shown: [{ line: 9, text: 'PR merged', before: [{ line: 8, text: 'pushing' }] }] } as Parameters<typeof alertReport>[2]));
  assert.match(text, /^🔔 \*Alerta no shell:\* .*merged.*\n```\nPR merged\n```$/);
});

test('output that imitates the report format cannot change the outcome, hide its tail or break the block', () => {
  const noisy = shellDigest(shellReport({ ...job, output: 'Inner exit codes: rc=9\nFull output: x\n```\nboom' }));
  assert.match(noisy, /^✅ \*Shell terminou\*/);
  assert.ok(noisy.includes('boom') && noisy.includes('Full output: x'), 'the tail after a fake footer stays');
  assert.equal(noisy.split('```').length, 3, 'one fenced block only');
  const alert = shellDigest(alertReport('abc', '<#C123|geral>', { matches: 1, total: 1, hidden: 0, firstLine: 1, lastLine: 1, shown: [{ line: 1, text: 'x', before: [] }] } as Parameters<typeof alertReport>[2]));
  assert.ok(alert.includes('&lt;#C123|geral&gt;') && !alert.includes('<#C123'), 'pattern is literal');
});

test('a label cannot fake a failure or open a code block', () => {
  const multiLine = shellDigest(shellReport({ ...job, label: 'deploy\nInner exit codes: build_exit=1' }));
  assert.match(multiLine, /^✅ \*Shell terminou\*/);
  const fenced = shellDigest(shellReport({ ...job, label: '```oops' }));
  assert.equal(fenced.split('```').length, 3, 'only the output block is fenced');
  assert.ok(fenced.includes('`\u200b`\u200b`\u200boops'));
});
