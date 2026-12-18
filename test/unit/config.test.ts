import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyConfig, ConfigFileError, maskSecret, readConfig, validateSetting, writeConfig } from "../../src/config.js";
import { configMain } from "../../bin/config.js";

const dir = () => mkdtempSync(join(tmpdir(), "tierwise-config-"));

function capture(fn: () => number): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a) => void out.push(a.join(" "));
  console.error = (...a) => void err.push(a.join(" "));
  try {
    return { code: fn(), out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("a stored value fills an unset variable but never overrides one that is set", () => {
  const path = join(dir(), "config.json");
  writeConfig(path, { ROUTER_MAX_TIER: "opus", TYPESAFE_API_KEY: "from-file" });
  const env: NodeJS.ProcessEnv = { TYPESAFE_API_KEY: "from-env" };
  applyConfig(env, path);
  assert.equal(env.TYPESAFE_API_KEY, "from-env");
  assert.equal(env.ROUTER_MAX_TIER, "opus");
});

test("a blank variable counts as unset, like the rest of the router", () => {
  const path = join(dir(), "config.json");
  writeConfig(path, { ROUTER_MAX_TIER: "opus" });
  const env: NodeJS.ProcessEnv = { ROUTER_MAX_TIER: "  " };
  applyConfig(env, path);
  assert.equal(env.ROUTER_MAX_TIER, "opus");
});

test("the file is created readable by its owner only", () => {
  const path = join(dir(), "nested", "config.json");
  writeConfig(path, { TYPESAFE_API_KEY: "secret" });
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a missing file is empty but a malformed one is an error", () => {
  const base = dir();
  assert.deepEqual(readConfig(join(base, "none.json")), {});
  const bad = join(base, "bad.json");
  writeFileSync(bad, "{not json");
  assert.throws(() => readConfig(bad), ConfigFileError);
  writeFileSync(bad, "[1,2]");
  assert.throws(() => readConfig(bad), ConfigFileError);
});

test("keys not in the registry are ignored when applying", () => {
  const path = join(dir(), "config.json");
  writeFileSync(path, JSON.stringify({ PATH: "/evil", ROUTER_MAX_TIER: "opus" }));
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
  applyConfig(env, path);
  assert.equal(env.PATH, "/usr/bin");
});

test("validation rejects unknown keys and bad values", () => {
  assert.match(validateSetting("NOPE", "1")!, /unknown setting/);
  assert.match(validateSetting("ROUTER_MARGIN_THRESHOLD", "abc")!, /number/);
  assert.match(validateSetting("ROUTER_MAX_TIER", "gpt")!, /one of/);
  assert.match(validateSetting("TYPESAFE_BASE_URL", "not a url")!, /URL/);
  assert.match(validateSetting("TYPESAFE_API_KEY", "  ")!, /empty/);
  assert.equal(validateSetting("ROUTER_MAX_TIER", "Opus"), null);
  assert.equal(validateSetting("ROUTER_MARGIN_THRESHOLD", "0.15"), null);
});

test("secrets are masked: short ones entirely, longer ones keep three characters at the front and four at the back", () => {
  assert.equal(maskSecret("sk-abcdefghijkl"), "sk-…ijkl");
  assert.equal(maskSecret(""), "****");
  assert.equal(maskSecret("short"), "****");
  // The cut-off: eight characters would show three and four of them, which is
  // most of the secret, so eight is still hidden entirely and nine is the first to be shortened.
  assert.equal(maskSecret("12345678"), "****");
  assert.equal(maskSecret("123456789"), "123…6789");
  assert.doesNotMatch(maskSecret("sk-abcdefghijkl"), /defgh/, "the middle is never shown");
});

test("set, get, list and unset round trip through the file", () => {
  const path = join(dir(), "config.json");
  const env = { TIERWISE_CONFIG: path };
  assert.equal(capture(() => configMain(["set", "ROUTER_MAX_TIER", "opus"], env)).code, 0);
  assert.equal(capture(() => configMain(["set", "TYPESAFE_API_KEY", "sk-abcdefghijkl"], env)).code, 0);
  assert.equal(capture(() => configMain(["get", "ROUTER_MAX_TIER"], env)).out, "opus");
  const list = capture(() => configMain(["list"], env)).out;
  assert.match(list, /ROUTER_MAX_TIER\s+opus\s+file/);
  assert.match(list, /TYPESAFE_API_KEY\s+sk-…ijkl\s+file/);
  assert.doesNotMatch(list, /abcdefgh/);
  assert.match(list, /ROUTER_MIN_TIER\s+-\s+default/);
  assert.equal(capture(() => configMain(["unset", "ROUTER_MAX_TIER"], env)).code, 0);
  assert.equal(capture(() => configMain(["get", "ROUTER_MAX_TIER"], env)).code, 1);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).TYPESAFE_API_KEY, "sk-abcdefghijkl");
});

test("list shows an environment value as winning over the file", () => {
  const path = join(dir(), "config.json");
  writeConfig(path, { ROUTER_MAX_TIER: "opus" });
  const env = { TIERWISE_CONFIG: path, ROUTER_MAX_TIER: "sonnet" };
  assert.match(capture(() => configMain(["list"], env)).out, /ROUTER_MAX_TIER\s+sonnet\s+env/);
  assert.equal(capture(() => configMain(["get", "ROUTER_MAX_TIER"], env)).out, "sonnet");
  assert.match(capture(() => configMain(["set", "ROUTER_MAX_TIER", "haiku"], env)).out, /environment/);
});

test("set rejects bad input without touching the file", () => {
  const path = join(dir(), "config.json");
  const env = { TIERWISE_CONFIG: path };
  const result = capture(() => configMain(["set", "ROUTER_MAX_TIER", "gpt"], env));
  assert.equal(result.code, 1);
  assert.match(result.err, /one of/);
  assert.deepEqual(readConfig(path), {});
  assert.equal(capture(() => configMain(["set", "NOPE", "1"], env)).code, 1);
  assert.equal(capture(() => configMain(["frobnicate"], env)).code, 1);
});

test("applying reports which stored values an environment variable overrode with a different one", () => {
  const path = join(dir(), "config.json");
  writeConfig(path, { TYPESAFE_API_KEY: "new-key", ROUTER_MAX_TIER: "opus", ROUTER_MIN_TIER: "haiku" });
  const env: NodeJS.ProcessEnv = { TYPESAFE_API_KEY: "old-key", ROUTER_MAX_TIER: "opus" };
  assert.deepEqual(applyConfig(env, path), ["TYPESAFE_API_KEY"]);
  assert.equal(env.TYPESAFE_API_KEY, "old-key");
  assert.equal(env.ROUTER_MIN_TIER, "haiku");
});

test("the upgrade settings are validated", () => {
  assert.equal(validateSetting("ROUTER_UPGRADE_MODE", "auto"), null);
  assert.equal(validateSetting("ROUTER_UPGRADE_MODE", "Suggest"), null);
  assert.match(validateSetting("ROUTER_UPGRADE_MODE", "always")!, /auto or suggest/);
  assert.equal(validateSetting("ROUTER_UPGRADE_CONFIDENCE", "0.9"), null);
  assert.match(validateSetting("ROUTER_UPGRADE_CONFIDENCE", "90")!, /0 to 1/);
  assert.match(validateSetting("ROUTER_UPGRADE_CONFIDENCE", "high")!, /0 to 1/);
  assert.equal(validateSetting("ROUTER_UPGRADE_MAX_COST_USD", "0.5"), null);
  assert.match(validateSetting("ROUTER_UPGRADE_MAX_COST_USD", "-1")!, /0 or more/);
});

test("ROUTER_UPSTREAM is a known setting and must be an http(s) URL", () => {
  assert.equal(validateSetting("ROUTER_UPSTREAM", "https://gateway.example.com"), null);
  assert.equal(validateSetting("ROUTER_UPSTREAM", "http://127.0.0.1:4000"), null);
  assert.match(validateSetting("ROUTER_UPSTREAM", "ftp://files.example.com")!, /http\(s\) URL/);
  assert.match(validateSetting("ROUTER_UPSTREAM", "gateway.example.com")!, /URL/);
});
