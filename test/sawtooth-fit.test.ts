import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Memory, Sawtooth, bytes, end, mostDue, start, type Part } from '../src/memory.ts';
import { removeDir } from './support.ts';

const VIEW_FRAME_BYTES = bytes('<chat>\n</chat>');

function referenceFit(
  initial: readonly Part[],
  total: number,
  high: number,
  low: number,
  sizes: Map<string, number>,
  unbuilt: (i: number) => string,
  options: { force?: boolean; cold?: boolean; ceiling?: number; merging?: boolean } = {},
) {
  const parts = initial.map(p => ({ ...p }));
  const lineSize = (p: Part) => bytes(`${start(p)}+${2 ** p.l}|\n`) + (sizes.get(`${p.l}:${p.i}`) ?? bytes(unbuilt(p.i)));
  let measured = 0;
  for (const p of parts) measured += lineSize(p);
  const size = () => VIEW_FRAME_BYTES + measured + (parts.length ? 0 : 1);
  let merging = options.merging ?? false;
  const ceiling = options.ceiling ?? high;
  const lines = parts.length;
  if (options.force || size() > (options.cold ? high : ceiling)) merging = true;
  for (let best: number; merging && size() > low && (best = mostDue(parts, total, part => sizes.has(`${part.l}:${part.i}`))) >= 0;) {
    const a = parts[best], b = parts[best + 1], parent = { l: a.l + 1, i: a.i / 2 };
    measured += lineSize(parent) - lineSize(a) - lineSize(b);
    parts.splice(best, 2, parent);
  }
  if (size() <= low) merging = false;
  return { parts, size: size(), merging, merged: parts.length < lines };
}

function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function assertParity(
  initial: readonly Part[],
  total: number,
  high: number,
  low: number,
  sizes: Map<string, number>,
  unbuilt: (i: number) => string,
  options: { force?: boolean; cold?: boolean; ceiling?: number; merging?: boolean } = {},
  label = '',
) {
  const saw = new Sawtooth(
    high,
    low,
    (l, i) => sizes.has(`${l}:${i}`),
    (l, i) => sizes.get(`${l}:${i}`),
    unbuilt,
    options.ceiling ?? high,
  );
  for (const p of initial) saw.push({ ...p });
  if (options.merging) saw.merging = true;

  const actualMerged = saw.fit(total, options.force ?? false, options.cold ?? false);
  const expected = referenceFit(initial, total, high, low, sizes, unbuilt, options);

  assert.deepEqual(saw.parts, expected.parts, `${label} parts mismatch`);
  assert.equal(saw.size, expected.size, `${label} size mismatch`);
  assert.equal(saw.merging, expected.merging, `${label} merging mismatch`);
  assert.equal(actualMerged, expected.merged, `${label} return value mismatch`);
}

test('Sawtooth.fit matches reference mostDue + splice across random views, missing parents, and budgets', () => {
  const rng = makeRng(0x5eed1234);
  const unbuilt = (i: number) => `unbuilt-${i}`;

  for (let trial = 0; trial < 80; trial++) {
    const total = 16 + Math.floor(rng() * 192);
    const sizes = new Map<string, number>();
    for (let i = 0; i < total; i++) {
      if (rng() < 0.9) sizes.set(`0:${i}`, Math.floor(rng() * 120));
    }
    for (let l = 1; (1 << l) <= total; l++) {
      const count = Math.floor(total / (1 << l));
      for (let i = 0; i < count; i++) {
        if (sizes.has(`${l - 1}:${2 * i}`) && sizes.has(`${l - 1}:${2 * i + 1}`) && rng() < 0.85) {
          sizes.set(`${l}:${i}`, Math.floor(rng() * 120));
        }
      }
    }

    const view: Part[] = [];
    let pos = 0;
    while (pos < total) {
      if (rng() < 0.04) { pos++; continue; }
      let maxL = 0;
      while ((pos % (1 << (maxL + 1)) === 0) && pos + (1 << (maxL + 1)) <= total && sizes.has(`${maxL + 1}:${pos / (1 << (maxL + 1))}`)) {
        maxL++;
      }
      const l = maxL > 0 && rng() < 0.45 ? 1 + Math.floor(rng() * maxL) : 0;
      const part = { l, i: pos / (1 << l) };
      view.push(part);
      pos = end(part);
    }

    const high = 300 + Math.floor(rng() * 2500);
    const low = Math.floor(high / 2);
    const ceiling = Math.floor(high * (1 + rng()));
    const force = rng() < 0.25;
    const cold = rng() < 0.5;
    const merging = rng() < 0.2;

    assertParity(view, total, high, low, sizes, unbuilt, { force, cold, ceiling, merging }, `trial=${trial}`);
  }
});

test('Sawtooth.fit breaks exact age ties oldest-first across different levels and handles edge cases', () => {
  const unbuilt = (i: number) => `u${i}`;

  const tieView: Part[] = [
    { l: 1, i: 0 },
    { l: 1, i: 1 },
    { l: 0, i: 4 },
    { l: 0, i: 5 },
    { l: 0, i: 6 },
    { l: 0, i: 7 },
    { l: 0, i: 8 },
    { l: 0, i: 9 },
    { l: 0, i: 10 },
  ];
  const tieSizes = new Map<string, number>([
    ['1:0', 100], ['1:1', 100], ['2:0', 80],
    ['0:4', 100], ['0:5', 100],
    ['0:6', 100], ['0:7', 100], ['1:3', 80],
    ['0:8', 100], ['0:9', 100], ['1:4', 80],
    ['0:10', 100],
  ]);
  assertParity(tieView, 11, 200, 850, tieSizes, unbuilt, { force: true }, 'exact-age-tie-single-merge');
  assertParity(tieView, 11, 200, 100, tieSizes, unbuilt, { force: true }, 'exact-age-tie-full-cascade');

  const multiTieView: Part[] = [
    { l: 2, i: 0 }, { l: 2, i: 1 },
    { l: 1, i: 4 }, { l: 1, i: 5 },
    { l: 0, i: 12 }, { l: 0, i: 13 },
    { l: 0, i: 14 }, { l: 0, i: 15 },
    { l: 0, i: 16 },
  ];
  const multiTieSizes = new Map<string, number>([
    ['2:0', 100], ['2:1', 100], ['3:0', 90],
    ['1:4', 100], ['1:5', 100], ['2:2', 90],
    ['0:12', 100], ['0:13', 100], ['1:6', 90],
    ['0:14', 100], ['0:15', 100], ['1:7', 90],
    ['2:3', 90], ['3:1', 90], ['4:0', 90],
    ['0:16', 100],
  ]);
  for (let low = 100; low <= 900; low += 100) {
    assertParity(multiTieView, 17, 200, low, multiTieSizes, unbuilt, { force: true }, `multi-tie-low=${low}`);
  }

  assertParity([], 0, 100, 50, new Map(), unbuilt, { force: true }, 'empty');
  assertParity([{ l: 0, i: 0 }], 1, 10, 5, new Map([['0:0', 50]]), unbuilt, { force: true }, 'single');
  assertParity(
    [{ l: 0, i: 0 }, { l: 0, i: 1 }],
    2,
    10,
    5,
    new Map([['0:0', 50], ['0:1', 50]]),
    unbuilt,
    { force: true },
    'no-built-parent',
  );
  assertParity(
    [{ l: 0, i: 0 }, { l: 0, i: 1 }, { l: 0, i: 2 }, { l: 0, i: 3 }],
    4,
    10,
    5,
    new Map([['0:0', 0], ['0:1', 0], ['1:0', 0], ['0:2', 0], ['0:3', 0], ['1:1', 0], ['2:0', 0]]),
    unbuilt,
    { force: true },
    'zero-byte-summaries',
  );
});

test('Sawtooth.fit compacts 4096 parts in under 30 ms and scales sub-quadratically from P=1024 to P=4096', () => {
  const buildSawtooth = (count: number) => {
    const levels: Uint32Array[] = [];
    for (let l = 0; (count >> l) >= 1; l++) {
      const n = count >> l;
      const arr = new Uint32Array(n);
      arr.fill(40);
      levels.push(arr);
    }
    const saw = new Sawtooth(
      1000,
      500,
      (l, i) => l < levels.length && i < levels[l].length && levels[l][i] !== 0,
      (l, i) => (l < levels.length && i < levels[l].length ? levels[l][i] : undefined),
      () => '',
    );
    for (let i = 0; i < count; i++) saw.push({ l: 0, i });
    return saw;
  };

  const measureMedian = (count: number, runs = 5) => {
    buildSawtooth(count).fit(count, true);
    const samples: number[] = [];
    for (let r = 0; r < runs; r++) {
      const saw = buildSawtooth(count);
      const t0 = performance.now();
      const merged = saw.fit(count, true);
      const dt = performance.now() - t0;
      assert.equal(merged, true);
      assert.ok(saw.size <= 500);
      samples.push(dt);
    }
    samples.sort((a, b) => a - b);
    return samples[Math.floor(samples.length / 2)];
  };

  const t1024 = measureMedian(1024);
  const t4096 = measureMedian(4096);
  assert.ok(t4096 < 30, `expected P=4096 compaction under 30 ms, got ${t4096.toFixed(2)} ms`);
  const ratio = t4096 / Math.max(t1024, 0.1);
  assert.ok(ratio < 10, `expected sub-quadratic scaling from P=1024 (${t1024.toFixed(2)} ms) to P=4096 (${t4096.toFixed(2)} ms), ratio=${ratio.toFixed(2)}x`);
});

test('Memory compaction avoids allocating ColdSummary wrappers via ColdTreeMap.get', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-cold-noalloc-'));
  try {
    mkdirSync(join(dir, 'main'));
    mkdirSync(join(dir, 'tree'));
    const count = 256;
    writeFileSync(
      join(dir, 'main', '2026-01-01.jsonl'),
      Array.from({ length: count }, (_, i) => JSON.stringify({ i, kind: 'user', text: `msg ${i}`, date: '2026-01-01T00:00:00.000Z' }) + '\n').join(''),
    );
    let treeRows = '';
    for (let l = 0; (count >> l) >= 1; l++) {
      for (let i = 0; i < (count >> l); i++) {
        treeRows += JSON.stringify({ l, i, text: `summary ${l}:${i} ${'x'.repeat(24)}` }) + '\n';
      }
    }
    writeFileSync(join(dir, 'tree', '2026-01-01.jsonl'), treeRows);

    const memory = await Memory.open(dir, async () => { throw new Error('unexpected compression'); }, () => {}, 2000, 8, undefined, 2);
    try {
      assert.ok(memory.tree.coldSize > 0);
      let getCalls = 0;
      const origGet = memory.tree.get.bind(memory.tree);
      memory.tree.get = (k: number) => { getCalls++; return origGet(k); };
      memory.cool();
      assert.equal(getCalls, 0, 'cold compaction must not call ColdTreeMap.get');
    } finally {
      await memory.close();
    }
  } finally {
    removeDir(dir);
  }
});
