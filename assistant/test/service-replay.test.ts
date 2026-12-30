import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FakeSlack, noService, pause, startService, until, type Service, type SlackCall } from './service-host.ts';

type Step = { event: string; payload: unknown; ack: unknown } | { http: string; body?: unknown; headers?: Record<string, string | null>; status?: number; answer?: unknown };
type Case = { name: string; files?: Record<string, string>; steps: Step[]; slack?: (SlackCall & { reply: Record<string, unknown> | 'drop' })[] };
type Tables = Record<string, unknown[]>;

const TOKEN = 'token-de-teste-123';
const recorded = readFileSync(new URL('./fixtures/slack-service.jsonl', import.meta.url), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const [setup, cases, { database }] = [recorded[0], recorded.slice(1, -1) as Case[], recorded.at(-1) as { database: Record<string, Tables> }];

function withoutClocksAndIds(value: unknown, folder: string): any {
  return JSON.parse(JSON.stringify(value ?? null).replaceAll(folder, '<pasta>').replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d\d\dZ/g, '<iso>').replace(/\b(1[78]\d{8})\.000000/g, '<agora>').replace(/\b1[78]\d{11}\b/g, '1000000000001')
    .replace(/slack-files\/\d+-/g, 'slack-files/N-').replace(/"(at|created|updated|next_at|changed)":\d+/g, '"$1":"<ms>"'));
}
const bare = (row: Record<string, unknown>) => Object.entries(row).map(([name, value]) => /^(?:at|created|updated|next_at|changed)$/.test(name) ? '<ms>' : value);

test('a recorded day of the replaced TypeScript service: same answers, same calls to Slack, same rows', { skip: noService, timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-replay-')), slack = new FakeSlack(dir);
  const profile = join(dir, 'home/profiles', setup.config.profileId), work = join(dir, 'tmp');
  mkdirSync(profile, { recursive: true }); mkdirSync(work); writeFileSync(join(profile, 'config.json'), JSON.stringify({ bots: setup.bots }));
  const graphvizStandIn = join(dir, 'dot'); writeFileSync(graphvizStandIn, "#!/bin/sh\nprintf '\\211PNG\\r\\n\\032\\n'; sha256sum\n", { mode: 0o700 });
  await slack.open();
  const { slack: block, notifications } = setup.config;
  let service: Service | undefined;
  const differences: string[] = [];
  const same = (what: string, actual: unknown, expected: unknown) => { try { assert.deepEqual(withoutClocksAndIds(actual, dir), expected); } catch (error) { differences.push(`${what}: ${(error as Error).message.slice(0, 600)}`); } };
  const bot = (headers: Record<string, string | null> = {}) => {
    const id = headers['x-optchat-bot'];
    return id && headers.authorization ? { authorization: `Bearer ${createHmac('sha256', TOKEN).update(`optchat/slack-bot/v1/${id}`).digest('hex')}` } : {};
  };
  try {
    service = await startService({ database: join(dir, 'tasks.sqlite'), profileId: setup.config.profileId, token: TOKEN, config: { slack: block, notifications },
      env: { ...slack.env, OPTCHAT_HOME: join(dir, 'home'), TMPDIR: work, HOME: dir, OPTCHAT_DOT_PATH: graphvizStandIn } });
    for (const { name, files = {}, steps, slack: calls = [] } of cases) {
      for (const [file, data] of Object.entries(files)) writeFileSync(join(work, file), Buffer.from(data, 'base64'));
      const left = [...calls]; let done = 0;
      slack.answer = call => {
        done++;
        const at = left.findIndex(({ reply: _reply, ...expected }) => JSON.stringify(expected) === JSON.stringify(withoutClocksAndIds(call, dir)));
        if (at < 0) { differences.push(`${name}: an unexpected call ${JSON.stringify(withoutClocksAndIds(call, dir)).slice(0, 600)}\n  instead of ${JSON.stringify(left[0]).slice(0, 600)}`); return { ok: true, ts: '1.1' }; }
        return left.splice(at, 1)[0]!.reply;
      };
      for (const step of steps) {
        if ('event' in step) { same(`${name}: acknowledgement`, await slack.event(step.event, step.payload), step.ack); continue; }
        const [method, path] = step.http.split(' ') as [string, string];
        const headers = { authorization: `Bearer ${TOKEN}`, ...(step.body === undefined ? {} : { 'content-type': 'application/json' }), ...step.headers, ...bot(step.headers) };
        const body = step.body === undefined ? undefined : (typeof step.body === 'string' ? step.body : JSON.stringify(step.body)).replaceAll('<pasta>', dir);
        const response = await fetch(service.endpoint + path, { method, headers: Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== null)) as Record<string, string>, ...(body === undefined ? {} : { body }) });
        same(`${name}: ${step.http}`, [response.status, JSON.parse(await response.text())], [step.status, step.answer]);
      }
      await until(() => done >= calls.length, `${name}: ${calls.length} calls to Slack, got ${done}`, 12_000).catch(error => differences.push((error as Error).message));
    }
    await pause(200);
    assert.deepEqual(await service.stop(), [0, null]);
    for (const [file, tables] of Object.entries(database)) {
      const db = new DatabaseSync(join(dir, `${file}.sqlite`), { readOnly: true });
      try { for (const [table, rows] of Object.entries(tables)) if (!table.startsWith('$')) same(`${file}.${table}`, db.prepare(`SELECT * FROM "${table}"`).all().map(row => bare(row)), rows); }
      finally { db.close(); }
    }
    assert.deepEqual(differences, []);
  } finally { await service?.kill(); await slack.close(); rmSync(dir, { recursive: true, force: true }); }
});
