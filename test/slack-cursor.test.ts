import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSlackCursor, SLACK_CURSOR, writeSlackCursor } from '../src/slack-cursor.ts';

test('writeSlackCursor persists JSON seq and round-trips with readSlackCursor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-cursor-'));
  try {
    assert.equal(readSlackCursor(dir), 0);

    writeSlackCursor(dir, 7);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, SLACK_CURSOR), 'utf8')), { seq: 7 });
    assert.equal(readSlackCursor(dir), 7);

    writeSlackCursor(dir, 42);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, SLACK_CURSOR), 'utf8')), { seq: 42 });
    assert.equal(readSlackCursor(dir), 42);

    writeFileSync(join(dir, SLACK_CURSOR), 'not-json');
    assert.equal(readSlackCursor(dir), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
