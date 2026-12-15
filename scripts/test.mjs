// Runs every test file with the built-in test runner. Replaces a shell one-liner
// (`find ... | $(...)`) that does not work on Windows. A per-test timeout means a
// test that leaves a server open fails instead of hanging the run.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const files = readdirSync("test", { recursive: true })
  .map(String)
  .filter((f) => f.endsWith(".test.ts"))
  .map((f) => join("test", f))
  .sort();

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
