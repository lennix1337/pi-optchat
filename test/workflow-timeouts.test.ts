import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const dir = new URL("../.github/workflows/", import.meta.url);

function jobsWithoutTimeout(text: string): string[] {
  const jobsAt = text.indexOf("\njobs:");
  assert.ok(jobsAt >= 0, "jobs: section not found");
  const blocks = text.slice(jobsAt + 6).split(/\n(?=  [A-Za-z0-9_-]+:\n)/).filter((b) => /^\s*[A-Za-z0-9_-]+:\n/.test(b));
  assert.ok(blocks.length >= 1, "no jobs found");
  return blocks
    .filter((b) => !/^ {4}uses:/m.test(b))
    .filter((b) => !/^ {4}timeout-minutes: (\d+|\$\{\{.+\}\})\s*(#.*)?$/m.test(b))
    .map((b) => b.trim().split(":")[0]);
}

test("a job that calls a reusable workflow is exempt: GitHub rejects timeout-minutes next to uses", () => {
  const text = "name: x\njobs:\n  call:\n    uses: ./.github/workflows/other.yml\n  build:\n    runs-on: ubuntu-latest\n    steps: []\n";
  assert.deepEqual(jobsWithoutTimeout(text), ["build"]);
});

test("a timeout followed by a comment or given as an expression counts", () => {
  const text = "name: x\njobs:\n  a:\n    timeout-minutes: 5 # short\n    runs-on: x\n  b:\n    timeout-minutes: ${{ inputs.t }}\n    runs-on: x\n";
  assert.deepEqual(jobsWithoutTimeout(text), []);
});

for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
  test(`every job of ${file} sets timeout-minutes, so a hung runner cannot hold CI for the 6 h default`, () => {
    assert.deepEqual(jobsWithoutTimeout(readFileSync(new URL(file, dir), "utf8")), []);
  });
}
