// Runs the test files with the built-in test runner. Replaces a shell one-liner
// (`find ... | $(...)`) that does not work on Windows. A per-test timeout means a
// test that leaves a server open fails instead of hanging the run.
//
//   node scripts/test.mjs                 every test
//   node scripts/test.mjs unit            only test/unit
//   node scripts/test.mjs integration     only test/integration
// Anything else on the line is passed to the test runner (for example a
// coverage flag).
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findTestFiles } from "./test-files.mjs";

const SIDES = ["unit", "integration"];
const args = process.argv.slice(2);
const side = args.find((a) => SIDES.includes(a));
const flags = args.filter((a) => a !== side);
const root = side ? join("test", side) : "test";

const files = findTestFiles(root).map((f) => join(root, f));

if (files.length === 0) {
  console.error(`no test files found under ${root}/`);
  process.exit(1);
}

// Tests, and the programs they start, may only connect to this machine.
const guard = fileURLToPath(new URL("./no-network.mjs", import.meta.url));
const nodeOptions = [process.env.NODE_OPTIONS, `--import=${guard}`].filter(Boolean).join(" ");

const result = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", "--test-timeout=60000", ...flags, ...files],
  { stdio: "inherit", env: { ...process.env, NODE_OPTIONS: nodeOptions } }
);
process.exit(result.status ?? 1);
