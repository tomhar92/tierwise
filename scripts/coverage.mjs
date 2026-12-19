// Runs the tests with coverage and fails if it is below the floor in
// coverage-thresholds.json.
//
//   node scripts/coverage.mjs              every test, against the "all" floor
//   node scripts/coverage.mjs integration  only test/integration, against its own floor
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const side = process.argv[2];
const thresholds = JSON.parse(readFileSync(new URL("./coverage-thresholds.json", import.meta.url), "utf8"));
const floor = thresholds[side ?? "all"];
if (!floor) {
  console.error(`no coverage floor for "${side}" in scripts/coverage-thresholds.json`);
  process.exit(1);
}

const runner = fileURLToPath(new URL("./test.mjs", import.meta.url));
const result = spawnSync(
  process.execPath,
  [
    runner,
    ...(side ? [side] : []),
    "--experimental-test-coverage",
    "--test-coverage-include=src/**/*.ts",
    "--test-coverage-include=bin/**/*.ts",
    `--test-coverage-lines=${floor.lines}`,
    `--test-coverage-branches=${floor.branches}`,
    `--test-coverage-functions=${floor.functions}`,
  ],
  { stdio: "inherit" }
);
process.exit(result.status ?? 1);
