import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localDate } from '../src/local-date.ts';
import { localDate as slackReportsLocalDate } from '../src/slack-reports.ts';

test('localDate formats standard and zero-padded dates as YYYY-MM-DD', () => {
  assert.equal(localDate(new Date(2026, 0, 5, 12, 0, 0).getTime()), '2026-01-05');
  assert.equal(localDate(new Date(2026, 10, 16, 15, 30, 0).getTime()), '2026-11-16');
  assert.equal(localDate(new Date(2024, 1, 29, 9, 15, 0).getTime()), '2024-02-29');
});

test('localDate distinguishes local midnight boundaries', () => {
  const beforeMidnight = new Date(2026, 11, 31, 23, 59, 59, 999).getTime();
  const atMidnight = new Date(2027, 0, 1, 0, 0, 0, 0).getTime();
  assert.equal(localDate(beforeMidnight), '2026-12-31');
  assert.equal(localDate(atMidnight), '2027-01-01');
});

test('slack-reports re-exports the shared localDate helper', () => {
  assert.equal(slackReportsLocalDate, localDate);
});
