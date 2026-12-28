import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { hasSecret, normalizeSpans, scanFileHandleForSecrets, scanStreamForSecrets, scrubSecrets } from '../src/secret-scrub.ts';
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

test('hasSecret matches scrubSecrets parity across all 14 named secret patterns, entropy tokens, and safe inputs', () => {
  const secretSamples: Array<[string, string, boolean]> = [
    ['private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----', true],
    ['url auth', 'https://deploy:s3cr3tP4ssw0rd@registry.example.com/pkg', true],
    ['jwt', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', true],
    ['slack xoxb', 'token=xo' + 'xb-123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx', true],
    ['github ghp', 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD', true],
    ['sentry', 'sntryu_9f3a7c2e1b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a', true],
    ['aws akia', 'AKIAIOSFODNN7EXAMPLE', true],
    ['google aiza', 'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGew123', true],
    ['openai sk', 'sk-proj-AbCdEf123456GhIjKl789012MnOpQr345678StUvWx', true],
    ['payment whsec', 'wh' + 'sec_1234567890abcdefABCDEF1234567890', true],
    ['bearer', 'Authorization: Bearer tok_live_9876543210fedcbaABCDEF', true],
    ['basic', 'Authorization: Basic dXNlcjpwYXNzMTIzNDU2Nzg=', true],
    ['env line', 'DATABASE_SECRET=my_super_secret_db_pass_9911', true],
    ['kv secret', 'api_key="AbCdEfGhIjKl123456"', true],
    ['high entropy', 'key is 9fK2mP8xQ4vL7nR3wZ6yB1cT5jH0dG8sA end', false],
  ];

  for (const [label, sample, isNamed] of secretSamples) {
    assert.equal(hasSecret(sample), scrubSecrets(sample) !== sample, `${label}: full parity`);
    assert.equal(hasSecret(sample), true, `${label}: must detect secret`);
    assert.equal(hasSecret(sample, { skipEntropy: true }), isNamed, `${label}: skipEntropy parity`);
    const scrubbed = scrubSecrets(sample);
    assert.equal(hasSecret(scrubbed), false, `${label}: already-scrubbed text must not re-trigger`);
  }

  const safeSamples = [
    '',
    'C:\\Projetos\\pi-optchat\\worktrees\\agy-oh-scrub\\src\\memory.ts',
    'commit a3f5b8c9d1e2f4a6b7c8d9e0f1a2b3c4d5e6f7a8',
    '550e8400-e29b-41d4-a716-446655440000',
    'PWD=/home/user/pi-optchat\nNODE_ENV=production\nDATABASE_SECRET=changeme\nSSL_KEY_PATH=/etc/ssl/key.pem',
    'package sk-configuration-manager-service loaded',
    'Authorization: Basic onlyletterswithoutdigits',
    'api_key="550e8400-e29b-41d4-a716-446655440000"',
  ];
  for (const sample of safeSamples) {
    assert.equal(hasSecret(sample), false, `safe sample must not match: ${sample}`);
    assert.equal(hasSecret(sample), scrubSecrets(sample) !== sample);
  }
});

test('streaming secret scanners detect every secret format across chunk boundaries including multi-line PEM and high-entropy tokens', async () => {
  const boundarySecrets: Array<[string, string]> = [
    ['slack xoxb', 'token=xo' + 'xb-123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx'],
    ['slack xoxp', 'xo' + 'xp-998877665544-112233445566-ZyXwVuTsRqPoNmLkJiHgFeDc'],
    ['github ghp', 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD'],
    ['github pat', 'github_pat_11ABCDEFG0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'],
    ['openai sk', 'sk-proj-AbCdEf123456GhIjKl789012MnOpQr345678StUvWx'],
    ['aws akia', 'AKIAIOSFODNN7EXAMPLE'],
    ['google aiza', 'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGew123'],
    ['jwt', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'],
    ['bearer', 'Authorization: Bearer tok_live_9876543210fedcbaABCDEF'],
    ['basic', 'Authorization: Basic dXNlcjpwYXNzMTIzNDU2Nzg='],
    ['env line', 'DATABASE_SECRET=my_super_secret_db_pass_9911'],
    ['export env', 'export SENTRY_AUTH_TOKEN="sntrys_AbCdEf1234567890"'],
    ['kv secret', 'client_secret="AbCdEfGhIjKl123456"'],
    ['url auth', 'https://deploy:s3cr3tP4ssw0rd@registry.example.com/pkg'],
    ['asaas', 'usa $aa' + 'ct_prod_000MzkwODA2MWY2OGM3MWRlMDU2NWM3::$aach_1234 aqui'],
    ['webhook', 'wh' + 'sec_1234567890abcdefABCDEF1234567890'],
    ['resend', 'r' + 'e_123Abc45_9xYz8wVu7tSr6qPo5nMl'],
    ['private key', '-----BEGIN RSA PRIVATE KEY-----\n' + 'MIIEowIBAAKCAQEA'.repeat(40) + '\n-----END RSA PRIVATE KEY-----'],
    ['high entropy', 'key is 9fK2mP8xQ4vL7nR3wZ6yB1cT5jH0dG8sA end'],
  ];

  await withTempDir(async dir => {
    const chunkSize = 256;
    const overlapBytes = 192;
    for (const [index, [label, secret]] of boundarySecrets.entries()) {
      const splitOffset = Math.min(12, Math.max(4, Math.floor(secret.length / 2)));
      const prefix = 'x'.repeat(chunkSize - splitOffset - 1) + '\n';
      const payload = Buffer.from(`${prefix}${secret}\n${'y'.repeat(chunkSize)}`, 'latin1');
      const filePath = join(dir, `case-${index}.txt`);
      writeFileSync(filePath, payload);

      const handle = await open(filePath, 'r');
      try {
        const fileRes = await scanFileHandleForSecrets(handle, { chunkSize, overlapBytes });
        assert.equal(fileRes.hasSecret, true, `scanFileHandleForSecrets missed boundary secret: ${label}`);
      } finally {
        await handle.close();
      }

      async function* asChunks() {
        for (let off = 0; off < payload.length; off += chunkSize) {
          yield payload.subarray(off, off + chunkSize);
        }
      }
      const streamRes = await scanStreamForSecrets(asChunks(), { chunkSize, overlapBytes });
      assert.equal(streamRes.hasSecret, true, `scanStreamForSecrets missed boundary secret: ${label}`);
    }

    const malformedPemThenReal = Buffer.from(
      '-----BEGIN RSA PRIVATE KEY-----\n' + 'not-closed-'.repeat(120) + '\n'
      + '-----BEGIN EC PRIVATE KEY-----\n' + 'MIIE'.repeat(120) + '\n-----END EC PRIVATE KEY-----\n',
      'latin1',
    );
    const pemFile = join(dir, 'malformed-then-real.pem.txt');
    writeFileSync(pemFile, malformedPemThenReal);
    const pemHandle = await open(pemFile, 'r');
    try {
      const res = await scanFileHandleForSecrets(pemHandle, { chunkSize: 128, overlapBytes: 128, maxPemBytes: 1024 });
      assert.equal(res.hasSecret, true, 'must recover after bounded malformed PEM header and detect later valid PEM key');
    } finally {
      await pemHandle.close();
    }

    const malformedOnly = Buffer.from('-----BEGIN RSA PRIVATE KEY-----\n' + 'clean data '.repeat(400), 'latin1');
    const malformedFile = join(dir, 'malformed-only.txt');
    writeFileSync(malformedFile, malformedOnly);
    const malformedHandle = await open(malformedFile, 'r');
    try {
      const res = await scanFileHandleForSecrets(malformedHandle, { chunkSize: 128, overlapBytes: 128, maxPemBytes: 512 });
      assert.equal(res.hasSecret, false, 'unclosed PEM header must stay bounded and not false-positive');
    } finally {
      await malformedHandle.close();
    }

    const splitPlaceholder = Buffer.from(`${'a'.repeat(240)}\nDATABASE_SECRET=changeme\n${'b'.repeat(240)}`, 'latin1');
    const placeholderFile = join(dir, 'split-placeholder.txt');
    writeFileSync(placeholderFile, splitPlaceholder);
    const placeholderHandle = await open(placeholderFile, 'r');
    try {
      const res = await scanFileHandleForSecrets(placeholderHandle, { chunkSize: 256, overlapBytes: 128 });
      assert.equal(res.hasSecret, false, 'placeholder env value split across chunk boundary must not false-positive');
    } finally {
      await placeholderHandle.close();
    }
  });
});

test('streaming scanners skip entropy when a NUL byte appears in a later chunk, and early-exit on named secrets', async () => {
  await withTempDir(async dir => {
    const entropyToken = '9fK2mP8xQ4vL7nR3wZ6yB1cT5jH0dG8sA';
    const chunkSize = 256;
    const lateNulPayload = Buffer.concat([
      Buffer.from(`header ${entropyToken}\n` + 'clean text line\n'.repeat(40), 'latin1'),
      Buffer.from([0x00]),
      Buffer.from('trailing bytes'.repeat(20), 'latin1'),
    ]);
    const lateNulFile = join(dir, 'late-nul.bin');
    writeFileSync(lateNulFile, lateNulPayload);

    const handle = await open(lateNulFile, 'r');
    try {
      const res = await scanFileHandleForSecrets(handle, { chunkSize, overlapBytes: 128 });
      assert.equal(res.hasNul, true);
      assert.equal(res.hasSecret, false, 'late NUL byte must skip entropy scanning');
      assert.equal(res.bytesRead, lateNulPayload.length);
    } finally {
      await handle.close();
    }

    async function* asStream(buf: Buffer) {
      for (let off = 0; off < buf.length; off += chunkSize) yield buf.subarray(off, off + chunkSize);
    }
    const streamRes = await scanStreamForSecrets(asStream(lateNulPayload), { chunkSize, overlapBytes: 128 });
    assert.equal(streamRes.hasNul, true);
    assert.equal(streamRes.hasSecret, false, 'stream scanner must skip entropy when NUL appears in a later chunk');

    const earlySecretPayload = Buffer.concat([
      Buffer.from('token=ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD\n', 'latin1'),
      Buffer.alloc(chunkSize * 20, 0x61),
    ]);
    const earlyFile = join(dir, 'early-secret.log');
    writeFileSync(earlyFile, earlySecretPayload);
    const earlyHandle = await open(earlyFile, 'r');
    try {
      const res = await scanFileHandleForSecrets(earlyHandle, { chunkSize, overlapBytes: 128 });
      assert.equal(res.hasSecret, true);
      assert.ok(res.bytesRead < earlySecretPayload.length, `expected early exit before reading full file (${res.bytesRead} < ${earlySecretPayload.length})`);
    } finally {
      await earlyHandle.close();
    }
  });
});
