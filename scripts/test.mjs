// Runs every test file with the built-in test runner. Replaces a shell one-liner
// (`find ... | $(...)`) that does not work on Windows. A per-test timeout means a
// test that leaves a server open fails instead of hanging the run.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { findTestFiles } from "./test-files.mjs";

const files = findTestFiles("test").map((f) => join("test", f));

if (files.length === 0) {
  console.error("no test files found under test/");
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", "--test-timeout=60000", ...process.argv.slice(2), ...files],
  { stdio: "inherit" }
);
process.exit(result.status ?? 1);
