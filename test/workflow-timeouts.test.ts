import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const dir = new URL("../.github/workflows/", import.meta.url);

for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
  test(`every job of ${file} sets timeout-minutes, so a hung runner cannot hold CI for the 6 h default`, () => {
    const text = readFileSync(new URL(file, dir), "utf8");
    const jobsAt = text.indexOf("\njobs:");
    assert.ok(jobsAt >= 0, "jobs: section not found");
    const blocks = text.slice(jobsAt + 6).split(/\n(?=  [A-Za-z0-9_-]+:\n)/).filter((b) => /^\s*[A-Za-z0-9_-]+:\n/.test(b));
    assert.ok(blocks.length >= 1, `no jobs found in ${file}`);
    const missing = blocks
      .filter((b) => !/^ {4}timeout-minutes: \d+$/m.test(b))
      .map((b) => b.trim().split(":")[0]);
    assert.deepEqual(missing, []);
  });
}
