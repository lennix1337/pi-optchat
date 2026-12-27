import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { normalizeSpans, scrubSecrets } from '../src/secret-scrub.ts';
import { Memory, type Compression } from '../src/memory.ts';
import { FileStore } from '../src/store.ts';
import { Crew } from '../src/crew.ts';
import { writeAreas } from './support.ts';

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-scrub-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('scrubSecrets masks all supported secret formats with [segredo:tipo] and is idempotent', () => {
  const cases: Array<[string, string, RegExp]> = [
    ['slack xoxb', 'token=xo' + 'xb-123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx', /\[segredo:slack\]/],
    ['slack xoxp', 'xo' + 'xp-998877665544-112233445566-ZyXwVuTsRqPoNmLkJiHgFeDc', /\[segredo:slack\]/],
    ['github ghp', 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD', /\[segredo:github\]/],
    ['github pat', 'github_pat_11ABCDEFG0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', /\[segredo:github\]/],
    ['openai sk', 'sk-proj-AbCdEf123456GhIjKl789012MnOpQr345678StUvWx', /\[segredo:api_key\]/],
    ['aws akia', 'AKIAIOSFODNN7EXAMPLE', /\[segredo:aws\]/],
    ['google aiza', 'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGew123', /\[segredo:api_key\]/],
    ['jwt', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', /\[segredo:jwt\]/],
    ['bearer', 'Authorization: Bearer tok_live_9876543210fedcbaABCDEF', /Authorization: Bearer \[segredo:bearer\]/],
    ['env line', 'DATABASE_SECRET=my_super_secret_db_pass_9911', /DATABASE_SECRET=\[segredo:env\]/],
    ['export env', 'export SENTRY_AUTH_TOKEN="sntrys_AbCdEf1234567890"', /export SENTRY_AUTH_TOKEN=\[segredo:env\]/],
    ['url auth', 'https://deploy:s3cr3tP4ssw0rd@registry.example.com/pkg', /https:\/\/\[segredo:url_auth\]@registry\.example\.com\/pkg/],
    ['database url', 'DATABASE_URL=postgresql://app:s3cr3tP4ssw0rd@db.example.com:5432/loja', /=postgresql:\/\/\[segredo:url_auth\]@db\.example\.com:5432\/loja$/],
    ['redis url', 'redis://:s3cr3tP4ssw0rd@cache:6379/0', /^redis:\/\/\[segredo:url_auth\]@cache:6379\/0$/],
    ['asaas', 'usa $aa' + 'ct_prod_000MzkwODA2MWY2OGM3MWRlMDU2NWM3::$aach_1234 aqui', /^usa \[segredo:api_key\] aqui$/],
    ['webhook', 'wh' + 'sec_1234567890abcdefABCDEF1234567890', /^\[segredo:api_key\]$/],
    ['resend', 'r' + 'e_123Abc45_9xYz8wVu7tSr6qPo5nMl', /^\[segredo:api_key\]$/],
    ['private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----', /\[segredo:private_key\]/],
    ['high entropy', 'key is 9fK2mP8xQ4vL7nR3wZ6yB1cT5jH0dG8sA end', /key is \[segredo:entropy\] end/],
  ];

  for (const [label, input, expected] of cases) {
    const scrubbed = scrubSecrets(input);
    assert.match(scrubbed, expected, `${label}: expected ${expected}, got ${scrubbed}`);
    assert.equal(scrubSecrets(scrubbed), scrubbed, `${label}: scrubSecrets must be idempotent`);
  }
});

test('scrubSecrets preserves paths, 40-hex commit hashes, UUIDs, PR IDs, and credential-free URLs', () => {
  const safeInputs = [
    'C:\\Projetos\\pi-optchat\\worktrees\\agy-oh-scrub\\src\\memory.ts',
    '/home/user/projects/pi-optchat/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
    'commit a3f5b8c9d1e2f4a6b7c8d9e0f1a2b3c4d5e6f7a8',
    'sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    '550e8400-e29b-41d4-a716-446655440000',
    'PR #288 and PR-1234 merged cleanly',
    'https://github.com/jonaslsaa/pi-optchat/pull/288?w=1&tab=files',
    'PWD=/home/user/pi-optchat\nNODE_ENV=production\nPORT=3000\nSSL_KEY_PATH=/etc/ssl/key.pem\nMAX_TOKENS=4096',
    'package sk-configuration-manager-service loaded',
    'postgres://localhost:5432/loja e re_export_all_the_things em src/re_render_everything_twice.ts',
  ];

  for (const sample of safeInputs) {
    assert.equal(scrubSecrets(sample), sample, `must not alter safe text: ${sample}`);
  }
});

test('Memory scrubs echo leaves before persisting to FileStore and before compactor summarization', async () => {
  await withTempDir(async dir => {
    const seenByCompactor: Compression[] = [];
    const memory = new Memory(dir, async input => {
      seenByCompactor.push(input);
      return input.source.slice(0, 120);
    });
    const secret = 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD';
    const bearer = 'Bearer tok_live_9876543210fedcbaABCDEF';
    const commit = 'a3f5b8c9d1e2f4a6b7c8d9e0f1a2b3c4d5e6f7a8';

    memory.append('tool', `bash: curl ${commit} ${'y'.repeat(550)}`);
    memory.append('echo', `bash: ${commit} ${secret} ${bearer} ${'x'.repeat(600)}`);
    await memory.settle(undefined, 'tree');
    await memory.close();


    const mainDir = join(dir, 'main');
    const logFiles = readdirSync(mainDir).filter(f => f.endsWith('.jsonl'));
    assert.equal(logFiles.length, 1);
    const diskLog = readFileSync(join(mainDir, logFiles[0]), 'utf8');
    assert.doesNotMatch(diskLog, new RegExp(secret));
    assert.doesNotMatch(diskLog, /tok_live_9876543210fedcbaABCDEF/);
    assert.match(diskLog, /\[segredo:github\]/);
    assert.match(diskLog, /\[segredo:bearer\]/);
    assert.match(diskLog, new RegExp(commit));


    assert.ok(seenByCompactor.length >= 2);
    for (const call of seenByCompactor) {
      assert.doesNotMatch(call.source, new RegExp(secret));
      assert.doesNotMatch(call.result ?? '', new RegExp(secret));
      assert.doesNotMatch(call.source, /tok_live_9876543210fedcbaABCDEF/);
      assert.doesNotMatch(call.result ?? '', /tok_live_9876543210fedcbaABCDEF/);
    }
  });
});

test('FileStore.append scrubs echo entries directly', async () => {
  await withTempDir(dir => {
    const store = new FileStore(dir);
    store.load();
    const secret = 'xo' + 'xb-123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx';
    store.append({ i: 0, kind: 'echo', text: `slack=${secret}`, date: '2026-11-18T00:00:00.000Z', size: 80 });
    store.close();

    const mainDir = join(dir, 'main');
    const logFiles = readdirSync(mainDir).filter(f => f.endsWith('.jsonl'));
    const raw = readFileSync(join(mainDir, logFiles[0]), 'utf8');
    assert.doesNotMatch(raw, new RegExp(secret));
    assert.match(raw, /\[segredo:slack\]/);
  });
});

test('Crew scrubs memory writes, a specialist\'s own included, its turn entries and worker run digests', async () => {
  await withTempDir(async dir => {
    writeAreas(dir);
    const crew = new Crew(join(dir, 'crew'));
    const sk = 'sk-proj-AbCdEf123456GhIjKl789012MnOpQr345678StUvWx';
    const akia = 'AKIAIOSFODNN7EXAMPLE';
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const commit = 'a3f5b8c9d1e2f4a6b7c8d9e0f1a2b3c4d5e6f7a8';

    crew.write('harness', 'memory', `AWS=${akia}\nCommit=${commit}\n`);
    crew.learn('harness', [], `- key: ${sk}`);
    const memoryMd = readFileSync(join(crew.dir, 'harness', 'memory.md'), 'utf8');
    assert.doesNotMatch(memoryMd, new RegExp(akia));
    assert.doesNotMatch(memoryMd, new RegExp(sk));
    assert.match(memoryMd, /\[segredo:aws\][\s\S]*\[segredo:api_key\]/);
    assert.match(memoryMd, new RegExp(commit));

    crew.record({
      id: 'run-1',
      kind: 'code',
      project: 'harness',
      state: 'completed',
      task: 'Goal: test',
      cwd: 'C:\\Projetos\\pi-optchat',
      model: 'test-model',
      thinking: 'medium',
      parentSession: 'main',
      depth: 1,
      guidance: [],
      started: 1000,
      ended: 2000,
      report: `Token was ${jwt} on commit ${commit}`,
    });
    const tree = crew.memory('harness');
    assert.equal(tree.root.length, 1);
    assert.doesNotMatch(tree.root[0].text, /eyJhbGci/);
    assert.match(tree.root[0].text, /\[segredo:jwt\]/);
    assert.match(tree.root[0].text, new RegExp(commit));
    await crew.closeAll();
  });
});

test('identifiers memory needs verbatim are not taken for secrets', () => {
  const ids = [
    'crates/gxengine-core/src/Parser2_spec_reader_tests.rs',
    'toolu_01AbCdEf2GhIjKl3MnOpQr4StU',
    'WriteRecordV2_IsAtomic_UnderConcurrentWriters8',
    'fix/evo3-generator-parity-shared-cache-2045',
    'Settings/Profiles/Default7/Workspace-2026x11',
    'SharedHostRecordReadResult7Tests',
    'Issue599ReproDoesNotThrowWhenEmpty',
  ];
  for (const id of ids) assert.equal(scrubSecrets(`see ${id} here`), `see ${id} here`, id);
});

test('a Sentry user token is scrubbed', () => {
  assert.equal(scrubSecrets('--access-token sntryu_9f3a7c2e1b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a4c6e8b0d2f4a6c8e0b2d4f6a8 x'), '--access-token [segredo:api_key] x');
});

test('normalizeSpans sorts, prunes dominated spans, and keeps partial overlaps unmerged', () => {
  assert.deepEqual(
    normalizeSpans([[9, 30], [3, 10], [3, 14], [10, 20], [35, 40]]),
    [[3, 14], [9, 30], [35, 40]],
  );
  const token = '9fK2mP8xQ4vL7nR3wZ6yB1cT5jH0dG8sA';
  const insideUrlWithOverlap = `p=/a/b/https://example.com?k=${token}`;
  assert.equal(scrubSecrets(insideUrlWithOverlap), insideUrlWithOverlap);
  const insidePathWithOverlap = `p=/a/b/${token}/https://example.com`;
  assert.equal(scrubSecrets(insidePathWithOverlap), insidePathWithOverlap);
  const outsideAfterOverlap = `p=/a/b/https://example.com/c ${token}`;
  assert.equal(scrubSecrets(outsideAfterOverlap), 'p=/a/b/https://example.com/c [segredo:entropy]');
});

test('scrubSecrets skipEntropy option skips high-entropy pass while keeping named secret detection', () => {
  const entropy = '9fK2mP8xQ4vL7nR3wZ6yB1cT5jH0dG8sA';
  const ghp = 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD';
  assert.equal(scrubSecrets(`raw ${entropy}`, { skipEntropy: true }), `raw ${entropy}`);
  assert.equal(scrubSecrets(`raw ${entropy} ${ghp}`, { skipEntropy: true }), `raw ${entropy} [segredo:github]`);
});

test('scrubSecrets scales linearly on multi-MB logs with many URL/path spans and high-entropy tokens', () => {
  const line = '2026-04-01T12:00:00Z INFO https://api.example.com/v2?k=9fK2mP8xQ4vL7nR3wZ6yB1cT5jH0dG8sA /var/log/app/run.log\n';
  const lineBytes = Buffer.byteLength(line, 'utf8');
  scrubSecrets(line.repeat(64));

  const measure = (mb: number) => {
    const payload = line.repeat(Math.ceil((mb * 1024 * 1024) / lineBytes));
    const t0 = performance.now();
    const out = scrubSecrets(payload);
    const ms = performance.now() - t0;
    assert.equal(out, payload);
    return ms;
  };

  const t1 = measure(1);
  const t2 = measure(2);
  assert.ok(t2 < 2000, `expected 2 MB log scrub under 2000 ms, took ${t2.toFixed(1)} ms`);
  assert.ok(t2 / Math.max(t1, 1) < 3.0, `expected near-linear scaling (2 MB / 1 MB < 3.0x), got ${(t2 / Math.max(t1, 1)).toFixed(2)}x (${t1.toFixed(1)} ms -> ${t2.toFixed(1)} ms)`);
});
