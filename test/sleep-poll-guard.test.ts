import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sleepPollRefusal } from '../src/sleep-poll-guard.ts';

for (const command of ['sleep 20; cd /tmp; gh pr view 241 --json state', 'while true; do gh run view 1 --json status; sleep 5; done'])
  test(`refuses ${command}`, () => assert.match(sleepPollRefusal(command) ?? '', /Não executado/));

for (const command of ['sleep 2; gh pr view 1', 'sleep 30; curl -s localhost:3000/health', 'npm run dev & sleep 20; npx playwright test', 'echo "sleep 60; gh pr view"', 'gh pr view 1', 'sleep 25; echo', 'sleep 1m'])
  test(`allows ${command}`, () => assert.equal(sleepPollRefusal(command), undefined));
