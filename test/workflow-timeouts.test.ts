import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("every job of check.yml sets timeout-minutes, so a hung runner cannot hold CI for the 6 h default", () => {
  const text = readFileSync(new URL("../.github/workflows/check.yml", import.meta.url), "utf8");
  const jobsAt = text.indexOf("\njobs:");
  assert.ok(jobsAt >= 0, "jobs: section not found");
  const blocks = text.slice(jobsAt + 6).split(/\n(?=  [A-Za-z0-9_-]+:\n)/).filter((b) => /^\s*[A-Za-z0-9_-]+:\n/.test(b));
  assert.ok(blocks.length >= 4, `expected at least 4 jobs, found ${blocks.length}`);
  const missing = blocks
    .filter((b) => !/^ {4}timeout-minutes: \d+$/m.test(b))
    .map((b) => b.trim().split(":")[0]);
  assert.deepEqual(missing, []);
});
