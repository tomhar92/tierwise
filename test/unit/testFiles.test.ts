import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findTestFiles } from "../../scripts/test-files.mjs";

function tree(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "test-files-"));
  for (const file of files) {
    const path = join(root, file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
  }
  return root;
}

test("finds test files at any depth, sorted, and nothing else", () => {
  const root = tree(["b.test.ts", "a.test.ts", "fixtures/helper.ts", "deep/er/c.test.ts", "notes.md", "d.test.js"]);
  assert.deepEqual(findTestFiles(root), ["a.test.ts", "b.test.ts", join("deep", "er", "c.test.ts")]);
});

test("the result is sorted by path, not by the order the folders are walked", () => {
  // Walking visits the folder `b` before the file `b.test.ts`, but as paths
  // "b.test.ts" sorts before "b/x.test.ts" ("." comes before "/").
  const root = tree(["b/x.test.ts", "b.test.ts"]);
  assert.deepEqual(findTestFiles(root), ["b.test.ts", join("b", "x.test.ts")]);
});

test("an empty or missing folder gives no files rather than an error", () => {
  assert.deepEqual(findTestFiles(tree([])), []);
  assert.deepEqual(findTestFiles(join(tmpdir(), "no-such-folder-for-tierwise")), []);
});
