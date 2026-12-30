import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeConfig } from "../../src/config.js";

const dir = () => mkdtempSync(join(tmpdir(), "tierwise-config-"));

test("a stored threshold reaches policy.ts, which reads it at import time", () => {
  const path = join(dir(), "config.json");
  writeConfig(path, { ROUTER_MARGIN_THRESHOLD: "0.77" });
  const env: NodeJS.ProcessEnv = { ...process.env, TIERWISE_CONFIG: path };
  delete env.NODE_TEST_CONTEXT;
  delete env.ROUTER_MARGIN_THRESHOLD;
  const script =
    'await import("./src/loadConfig.ts"); const p = await import("./src/policy.ts"); console.log(p.DEFAULT_LIMITS.marginThreshold)';
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { env, encoding: "utf8" });
  assert.equal(run.stdout.trim(), "0.77", run.stderr);
});

test("a broken config stops the launcher with a clear message", () => {
  const path = join(dir(), "config.json");
  writeFileSync(path, "{oops");
  const env: NodeJS.ProcessEnv = { ...process.env, TIERWISE_CONFIG: path };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", 'await import("./src/loadConfig.ts")'], {
    env,
    encoding: "utf8",
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /not valid JSON/);
});

test("the launcher warns, without printing values, when the environment overrides the file", () => {
  const path = join(dir(), "config.json");
  writeConfig(path, { TYPESAFE_API_KEY: "file-key-value" });
  const env: NodeJS.ProcessEnv = { ...process.env, TIERWISE_CONFIG: path, TYPESAFE_API_KEY: "env-key-value" };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", 'await import("./src/loadConfig.ts")'], {
    env,
    encoding: "utf8",
  });
  assert.match(run.stderr, /TYPESAFE_API_KEY.*environment.*overrides/);
  assert.doesNotMatch(run.stderr, /env-key-value|file-key-value/);
});

