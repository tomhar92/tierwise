import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainModule } from "../../src/isMainModule.js";

// The decision is made from `process.argv[1]` and the module's own URL, so the
// edge cases can be set up in-process without starting anything. The integration
// test with the same name runs it for real, as a program and through a symlink.

function withEntry<T>(entry: string | undefined, fn: () => T): T {
  const saved = process.argv[1];
  if (entry === undefined) process.argv.length = 1;
  else process.argv[1] = entry;
  try {
    return fn();
  } finally {
    process.argv[1] = saved;
  }
}

// Resolved, because Node reports a module by its real path (on macOS the temp folder is itself a symlink).
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "is-main-")));
const entryFile = join(scratch, "entry.js");
const otherFile = join(scratch, "other.js");
writeFileSync(entryFile, "");
writeFileSync(otherFile, "");
const urlOf = (path: string) => pathToFileURL(path).href;

test("true when the module is the file the process was started with", () => {
  assert.equal(withEntry(entryFile, () => isMainModule(urlOf(entryFile))), true);
});

test("true when started through a symlink to the module", () => {
  const link = join(scratch, "link.js");
  symlinkSync(entryFile, link);
  assert.equal(withEntry(link, () => isMainModule(urlOf(entryFile))), true);
});

test("false when the process was started with a different file", () => {
  assert.equal(withEntry(otherFile, () => isMainModule(urlOf(entryFile))), false);
});

test("false when there is no entry file at all", () => {
  assert.equal(withEntry(undefined, () => isMainModule(urlOf(entryFile))), false);
  assert.equal(withEntry("", () => isMainModule(urlOf(entryFile))), false);
});

test("false, not an error, when the entry file does not exist", () => {
  assert.equal(withEntry(join(scratch, "missing.js"), () => isMainModule(urlOf(join(scratch, "missing.js")))), false);
});

test("this very file is recognised only when it is the entry", () => {
  const self = fileURLToPath(import.meta.url);
  assert.equal(withEntry(self, () => isMainModule(import.meta.url)), true);
  assert.equal(withEntry(entryFile, () => isMainModule(import.meta.url)), false);
});
