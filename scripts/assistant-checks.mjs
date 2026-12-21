#!/usr/bin/env node



import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';


const NEEDS_MACHINE = {
  'assistant-computer': 'Docker engine and a prebuilt node image',
  'assistant-browser-egress-docker': 'Docker engine and the prebuilt egress image',
  'assistant-browser-egress-live': 'Docker and public network reads',
  'assistant-installed': 'an installed Pi SDK',
  'assistant-executor-tools-journey': 'Docker engine and the prebuilt browser image',
};
const NEEDS_MACHINE_FILES = {
  'assistant/test/computer-boundary.test.ts': 'Docker engine and a prebuilt node image',
  'assistant/test/computer-browser.test.ts': 'Docker engine and a prebuilt node image',
  'assistant/test/computer-egress-docker.test.ts': 'Docker engine and the prebuilt egress image',
  'assistant/test/computer-egress-fixture.test.ts': 'Docker engine and the prebuilt egress image',
  'assistant/test/computer-egress-live.test.ts': 'Docker and public network reads',
  'assistant/test/computer-lifecycle.test.ts': 'Docker engine and a prebuilt node image',
  'assistant/test/executor-tools-journey.test.ts': 'Docker engine and the prebuilt browser image',
  'assistant/test/takeover.test.ts': 'Docker engine and a prebuilt node image',
  'assistant/test/takeover-generation.test.ts': 'Docker engine and the prebuilt takeover image (optchat-computer-takeover:local)',
  'assistant/test/takeover-graphical.test.ts': 'Docker engine and the prebuilt takeover image (optchat-computer-takeover:local)',
  'assistant/test/takeover-login-continuation.test.ts': 'Docker engine and the prebuilt takeover image (optchat-computer-takeover:local)',
  'assistant/test/takeover-start-failure.test.ts': 'Docker engine and the prebuilt browser image (optchat-computer-browser:1)',
  'assistant/test/tool-backup-handoff.test.ts': 'Docker engine and the prebuilt browser image (optchat-computer-browser:1)',
  'assistant/test/tool-backup-journey.test.ts': 'Docker engine and the prebuilt browser image (optchat-computer-browser:1)',
  'assistant/test/tool-journey.test.ts': 'Docker engine and the prebuilt browser image (optchat-computer-browser:1)',
};
const ASSISTANT_TEST_PATTERN = /\.test\.(?:ts|mjs)$/;

if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) {
  console.log('usage: assistant-checks.mjs [--mutations]  (runs the hermetic assistant-* checks of .pi/checks.json plus auto-discovered assistant/test/*.test.{ts,mjs} suites)');
  process.exit(0);
}
const withMutations = process.argv.includes('--mutations');
const { checks } = JSON.parse(readFileSync(new URL('../.pi/checks.json', import.meta.url), 'utf8'));
const selected = Object.entries(checks).filter(([name]) => name.startsWith('assistant-') && !NEEDS_MACHINE[name] &&
  (withMutations || !name.endsWith('-mutations')));

const coveredFiles = new Set();
for (const [, check] of selected) {
  for (const arg of check.argv) {
    const normalized = arg.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normalized.startsWith('assistant/test/') && ASSISTANT_TEST_PATTERN.test(normalized)) {
      coveredFiles.add(normalized);
    }
  }
}

const discovered = readdirSync(new URL('../assistant/test', import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isFile() && ASSISTANT_TEST_PATTERN.test(entry.name))
  .map((entry) => `assistant/test/${entry.name}`)
  .sort()
  .filter((file) => !coveredFiles.has(file) && !NEEDS_MACHINE_FILES[file]);

const failed = [];
for (const [name, check] of selected) {
  const started = Date.now();
  console.log(`\n=== ${name}`);
  const [command, ...args] = check.argv;
  const result = spawnSync(command === 'node' ? process.execPath : command, args, { stdio: 'inherit', timeout: check.timeoutMs ?? 120_000 });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const outcome = result.error ? `error ${result.error.code ?? result.error.message}` : result.status === 0 ? 'passed' : `exit ${result.status ?? result.signal}`;
  console.log(`=== ${name}: ${outcome} in ${seconds}s`);
  if (outcome !== 'passed') failed.push(`${name} (${outcome})`);
}

let totalSteps = selected.length;
console.log(`\n=== assistant-discovered (${discovered.length} auto-discovered suites)`);
if (discovered.length > 0) {
  totalSteps += 1;
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    ['--experimental-transform-types', '--no-warnings', '--test', ...discovered],
    { stdio: 'inherit', timeout: 600_000 },
  );
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const outcome = result.error ? `error ${result.error.code ?? result.error.message}` : result.status === 0 ? 'passed' : `exit ${result.status ?? result.signal}`;
  console.log(`=== assistant-discovered: ${outcome} in ${seconds}s`);
  if (outcome !== 'passed') failed.push(`assistant-discovered (${outcome})`);
}

for (const [name, reason] of Object.entries(NEEDS_MACHINE)) console.log(`skipped ${name}: needs ${reason}`);
for (const [file, reason] of Object.entries(NEEDS_MACHINE_FILES)) console.log(`skipped ${file}: needs ${reason}`);
if (!withMutations) console.log('skipped *-mutations: run with --mutations');
console.log(failed.length
  ? `\nFAILED ${failed.length}/${totalSteps}: ${failed.join(', ')}`
  : `\nall ${selected.length} assistant checks and ${discovered.length} auto-discovered suites passed`);
process.exitCode = failed.length ? 1 : 0;
