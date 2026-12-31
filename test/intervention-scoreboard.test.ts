import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSessions, tallyScoreboard, scoreboardLine } from '../src/intervention-scoreboard.ts';

const entry = (timestamp: string, text: string) => ({ type: 'message', timestamp, message: { role: 'user', content: [{ type: 'text', text }] } });
const session = (entries: ReturnType<typeof entry>[], name = 'demo') => [{ type: 'custom', customType: 'optchat.profile', data: { name } }, ...entries];

test('counts only operator messages in OptChat and merged PRs in Brasilia calendar days', () => {
  const now = Date.parse('2026-11-20T15:00:00Z');
  const sessions = [session([
    entry('2026-11-20T12:00:00Z', '[Slack] Não, isso está errado'),
    entry('2026-11-20T13:00:00Z', 'Pode fazer'),
    entry('2026-11-20T14:00:00Z', 'Por que falhou?'),
    entry('2026-11-20T14:01:00Z', '[gitwatch] PR fechado'),
    entry('2026-11-20T14:02:00Z', '[shell 9] done'),
    entry('2026-11-20T14:03:00Z', '[OptChat wake] heartbeat'),
    entry('2026-11-20T14:04:00Z', '[Slack #harness] not a DM'),
    entry('2026-11-20T14:05:00Z', '[Slack] (aprovação) machine notice'),
    entry('2026-11-20T02:00:00Z', 'uma mensagem ontem'),
    entry('2026-11-13T02:00:00Z', 'fora da semana'),
  ]), [entry('2026-11-20T12:00:00Z', 'worker prompt')]];
  const prs = [{ mergedAt: '2026-11-20T11:00:00Z' }, { mergedAt: '2026-11-20T02:00:00Z' }];
  const result = tallyScoreboard([...sessions, session([entry('2026-11-20T12:00:00Z', 'outro perfil')], 'other')], prs, now, 'demo');
  assert.equal(result.days.length, 7);
  assert.deepEqual(result.days.at(-1), { date: '2026-11-20', interventions: 3, mergedPRs: 1, perPR: 3 });
  assert.deepEqual(result.week, { interventions: 4, mergedPRs: 2, perPR: 2, friction: { cobrou: 0, corrigiu: 2, repetiu: 0 } });
  assert.match(scoreboardLine(result), /atrito: cobrou 0, corrigiu 2, repetiu 0\./);
  assert.match(scoreboardLine(result), /hoje.*3.*1.*3/);
  assert.match(scoreboardLine(result), /ontem 1 intervenções \/ 1 PRs \(1 por PR\)/);
});

test('zero PRs are undefined, not zero', () => {
  const result = tallyScoreboard([session([entry('2026-11-20T12:00:00Z', 'Faça')])], [], Date.parse('2026-11-20T15:00:00Z'), 'demo');
  assert.equal(result.week.perPR, null);
  assert.match(scoreboardLine(result), /sem PR/i);
});

test('readSessions with sinceMs matches unbounded 7-day scoreboard and preserves earliestSession without parsing old message bodies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-scoreboard-'));
  const now = Date.parse('2026-11-20T15:00:00Z');
  const sinceMs = now - 8 * 86_400_000;
  try {
    mkdirSync(join(dir, 'project'), { recursive: true });
    const oldLines = [
      JSON.stringify({ type: 'session', id: 'old-1', timestamp: '2026-09-05T12:00:00Z' }),
      JSON.stringify({ type: 'custom', customType: 'optchat.profile', data: { name: 'demo' }, timestamp: '2026-09-05T12:00:01Z' }),
      ...Array.from({ length: 60 }, (_, i) => JSON.stringify(entry('2026-09-05T12:01:00Z', `mensagem antiga ${i} ${'a'.repeat(500)}`))),
    ];
    const oldFile = join(dir, 'project', 'old-demo.jsonl');
    writeFileSync(oldFile, oldLines.join('\n') + '\n');
    const oldMtime = new Date(Date.parse('2026-09-05T13:00:00Z'));
    utimesSync(oldFile, oldMtime, oldMtime);

    const otherProfileLines = [
      JSON.stringify({ type: 'session', id: 'old-other', timestamp: '2026-08-01T12:00:00Z' }),
      JSON.stringify({ type: 'custom', customType: 'optchat.profile', data: { name: 'other' }, timestamp: '2026-08-01T12:00:01Z' }),
      JSON.stringify(entry('2026-08-01T12:01:00Z', 'outro perfil')),
    ];
    const otherFile = join(dir, 'project', 'old-other.jsonl');
    writeFileSync(otherFile, otherProfileLines.join('\n') + '\n');
    const otherMtime = new Date(Date.parse('2026-08-01T13:00:00Z'));
    utimesSync(otherFile, otherMtime, otherMtime);

    const recentLines = [
      JSON.stringify({ type: 'session', id: 'recent-1', timestamp: '2026-11-19T12:00:00Z' }),
      JSON.stringify({ type: 'custom', customType: 'optchat.profile', data: { name: 'demo' }, timestamp: '2026-11-19T12:00:01Z' }),
      JSON.stringify(entry('2026-11-19T12:05:00Z', 'Pode fazer')),
      JSON.stringify(entry('2026-11-20T13:00:00Z', 'Por que falhou?')),
    ];
    const recentFile = join(dir, 'project', 'recent.jsonl');
    writeFileSync(recentFile, recentLines.join('\n') + '\n');
    const recentMtime = new Date(Date.parse('2026-11-20T13:05:00Z'));
    utimesSync(recentFile, recentMtime, recentMtime);

    const prs = [{ mergedAt: '2026-11-20T11:00:00Z' }];
    const unbounded = tallyScoreboard(readSessions(dir), prs, now, 'demo');

    const originalParse = JSON.parse;
    let boundedParseCalls = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      boundedParseCalls++;
      return originalParse(...args);
    }) as typeof JSON.parse;
    let boundedSessions: ReturnType<typeof readSessions>;
    try {
      boundedSessions = readSessions(dir, sinceMs);
    } finally {
      JSON.parse = originalParse;
    }

    const bounded = tallyScoreboard(boundedSessions, prs, now, 'demo');
    assert.deepEqual(bounded, unbounded);
    assert.equal(bounded.coverage.earliestSession, '2026-09-05');
    assert.ok(boundedParseCalls < oldLines.length, `expected bounded scan to skip old message bodies, got ${boundedParseCalls} parses vs ${oldLines.length} lines in old file`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readSessions with sinceMs safely handles UTF-8 header boundaries and oversized first lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-scoreboard-edge-'));
  const now = Date.parse('2026-11-20T15:00:00Z');
  const sinceMs = now - 8 * 86_400_000;
  const oldMtime = new Date(Date.parse('2026-10-01T12:00:00Z'));
  try {
    const utf8Lines = [
      JSON.stringify({ type: 'session', id: 'utf8-1', timestamp: '2026-10-01T12:00:00Z' }),
      JSON.stringify({ type: 'custom', customType: 'optchat.profile', data: { name: 'demo' }, timestamp: '2026-10-01T12:00:01Z' }),
      JSON.stringify(entry('2026-10-01T12:01:00Z', '🚀'.repeat(2500))),
    ];
    const utf8File = join(dir, 'utf8-boundary.jsonl');
    writeFileSync(utf8File, utf8Lines.join('\n') + '\n');
    utimesSync(utf8File, oldMtime, oldMtime);

    const oversizedLines = [
      JSON.stringify({ type: 'session', id: 'huge-1', timestamp: '2026-09-15T12:00:00Z', note: 'é'.repeat(9000) }),
      JSON.stringify({ type: 'custom', customType: 'optchat.profile', data: { name: 'demo' }, timestamp: '2026-09-15T12:00:01Z' }),
    ];
    const oversizedFile = join(dir, 'oversized-first-line.jsonl');
    writeFileSync(oversizedFile, oversizedLines.join('\n') + '\n');
    utimesSync(oversizedFile, oldMtime, oldMtime);

    const bounded = tallyScoreboard(readSessions(dir, sinceMs), [], now, 'demo');
    const unbounded = tallyScoreboard(readSessions(dir), [], now, 'demo');
    assert.deepEqual(bounded, unbounded);
    assert.equal(bounded.coverage.earliestSession, '2026-09-15');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
