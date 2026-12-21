#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const EXCLUDED = new Set(['test/pi-runtime-compat.test.mjs']);
const files = readdirSync(new URL('../test', import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
  .map((entry) => `test/${entry.name}`)
  .filter((file) => !EXCLUDED.has(file))
  .sort();

if (files.length === 0) {
  process.exit(0);
}

const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { stdio: 'inherit' });
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exitCode = result.status ?? 1;
