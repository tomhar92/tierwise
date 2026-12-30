import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { validateStartupConfig, describeBackend, reportStartupProblems, resolveUpstream, upstreamNotice } from "../../src/server.js";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, launchEnv, launchLimits, hasOwnStatusLine, statusLineSettings, unsupportedPlatformNote, skillPluginDir } from "../../bin/router.js";
import { fileURLToPath } from "node:url";
import { DEFAULT_LIMITS } from "../../src/policy.js";

test("refuses to start silently without a TypeSafe key", () => {
  const problems = validateStartupConfig({});
  assert.equal(problems.length >= 1, true);
  assert.match(problems[0], /TYPESAFE_API_KEY/);
});

test("treats a blank TypeSafe key as missing", () => {
  assert.match(validateStartupConfig({ TYPESAFE_API_KEY: "  " })[0], /TYPESAFE_API_KEY/);
});

test("warns when there is no ceiling on spend", () => {
  const problems = validateStartupConfig({ TYPESAFE_API_KEY: "k" });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /ROUTER_MAX_TIER/);
});

test("is quiet on a complete configuration", () => {
  assert.deepEqual(
    validateStartupConfig({ TYPESAFE_API_KEY: "k", ROUTER_MAX_TIER: "opus" }),
    []
  );
});

test("does not demand a key for a self-hosted /v1/systemone endpoint", () => {
  assert.deepEqual(validateStartupConfig({ TYPESAFE_BASE_URL: "http://localhost:8000", ROUTER_MAX_TIER: "opus" }), []);
});

test("still demands a key when the base URL is TypeSafe's hosted API", () => {
  const problems = validateStartupConfig({ TYPESAFE_BASE_URL: "https://api.typesafe.ai/" });
  assert.match(problems[0], /TYPESAFE_API_KEY/);
});

test("treats an unparseable base URL as a problem rather than guessing", () => {
  const problems = validateStartupConfig({ TYPESAFE_API_KEY: "k", TYPESAFE_BASE_URL: "not a url", ROUTER_MAX_TIER: "opus" });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /TYPESAFE_BASE_URL/);
});

test("describeBackend names the endpoint and model in use", () => {
  assert.equal(
    describeBackend({ TYPESAFE_BASE_URL: "http://localhost:8000", TYPESAFE_DEFAULT_MODEL: "openjev-4b" }),
    "http://localhost:8000 (model openjev-4b)"
  );
  assert.equal(describeBackend({}), "https://api.typesafe.ai (model jev-latest)");
});

test("the launcher caps spend at opus unless the operator chose a ceiling", () => {
  assert.equal(launchEnv({}).ROUTER_MAX_TIER, "opus");
  assert.equal(launchLimits({}).maxTier, "opus");
  assert.equal(launchEnv({ ROUTER_MAX_TIER: "fable" }).ROUTER_MAX_TIER, "fable");
  assert.equal(launchLimits({ ROUTER_MAX_TIER: "fable" }).maxTier, DEFAULT_LIMITS.maxTier);
  // The launcher's default is not a warning: opus is what the warning asks for.
  assert.deepEqual(validateStartupConfig({ ...launchEnv({}), TYPESAFE_API_KEY: "k" }), []);
});

test("the missing-key message says where to get one and how to set it", () => {
  const [problem] = validateStartupConfig({});
  assert.match(problem, /typesafe\.ai/);
  assert.match(problem, /tierwise config set TYPESAFE_API_KEY/);
});

test("the status line settings run this script's status command, quoting awkward paths", () => {
  const settings = JSON.parse(statusLineSettings("/a b/it's/router.js", "/usr/bin/node"));
  assert.equal(settings.statusLine.type, "command");
  assert.equal(settings.statusLine.command, "'/usr/bin/node' '/a b/it'\\''s/router.js' status");
});

test("an existing statusLine in the user's settings is detected, anywhere claude would read it", () => {
  const home = mkdtempSync(join(tmpdir(), "tierwise-home-"));
  const project = mkdtempSync(join(tmpdir(), "tierwise-proj-"));
  assert.equal(hasOwnStatusLine(home, project), false);
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ theme: "dark" }));
  assert.equal(hasOwnStatusLine(home, project), false);
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "x" } }));
  assert.equal(hasOwnStatusLine(home, project), true);
  writeFileSync(join(home, ".claude", "settings.json"), "{ not json");
  assert.equal(hasOwnStatusLine(home, project), false);
});

test("an invalid upgrade setting is reported at startup, without stopping the router", async () => {
  const { validateStartupConfig, reportStartupProblems } = await import("../../src/server.js");
  const env = { TYPESAFE_API_KEY: "k", ROUTER_MAX_TIER: "opus", ROUTER_UPGRADE_MODE: "off" };
  const problems = validateStartupConfig(env);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /ROUTER_UPGRADE_MODE.*automatic upgrades are off/);
  assert.equal(reportStartupProblems(env), false);
});

test("requests go to the upstream option, then ROUTER_UPSTREAM, then Anthropic", () => {
  assert.equal(resolveUpstream({}, {}), "https://api.anthropic.com");
  assert.equal(resolveUpstream({}, { ROUTER_UPSTREAM: "" }), "https://api.anthropic.com");
  assert.equal(resolveUpstream({}, { ROUTER_UPSTREAM: "  " }), "https://api.anthropic.com");
  assert.equal(resolveUpstream({}, { ROUTER_UPSTREAM: "http://localhost:4000/" }), "http://localhost:4000");
  assert.equal(resolveUpstream({ upstream: "http://127.0.0.1:1/" }, { ROUTER_UPSTREAM: "http://localhost:4000" }), "http://127.0.0.1:1");
});

test("a ROUTER_UPSTREAM that is not an http(s) URL is a fatal startup problem", () => {
  for (const bad of ["not a url", "ftp://files.example.com", "gateway.example.com", "javascript:alert(1)"]) {
    const env = { TYPESAFE_API_KEY: "k", ROUTER_MAX_TIER: "opus", ROUTER_UPSTREAM: bad };
    const problems = validateStartupConfig(env);
    assert.equal(problems.length, 1, bad);
    assert.match(problems[0], /^ROUTER_UPSTREAM is not a valid http\(s\) URL/, bad);
  }
  const quiet = mock.method(console, "warn", () => {});
  try {
    assert.equal(reportStartupProblems({ TYPESAFE_API_KEY: "k", ROUTER_MAX_TIER: "opus", ROUTER_UPSTREAM: "nope" }), true);
    assert.equal(reportStartupProblems({ TYPESAFE_API_KEY: "k", ROUTER_MAX_TIER: "opus", ROUTER_UPSTREAM: "http://127.0.0.1:9" }), false);
  } finally {
    quiet.mock.restore();
  }
});

test("the upstream notice names only the origin, and warns about credentials for anything that is not this machine", () => {
  assert.equal(upstreamNotice({}), null);
  assert.equal(upstreamNotice({ ROUTER_UPSTREAM: "https://api.anthropic.com" }), null);
  assert.equal(upstreamNotice({ ROUTER_UPSTREAM: "https://api.anthropic.com/" }), null);
  for (const local of ["http://127.0.0.1:4000", "http://localhost:4000/v1", "http://[::1]:4000"]) {
    const note = upstreamNotice({ ROUTER_UPSTREAM: local })!;
    assert.match(note, /sending requests to .* not api\.anthropic\.com/, local);
    assert.doesNotMatch(note, /credentials/, local);
  }
  const remote = upstreamNotice({ ROUTER_UPSTREAM: "https://user:pw@gateway.example.com:8443/path?key=secret" })!;
  assert.match(remote, /your Anthropic credentials and conversations to https:\/\/gateway\.example\.com:8443/);
  assert.doesNotMatch(remote, /user|pw|path|secret/, "no userinfo, path or query is ever printed");
});

test("only Windows is told it is unsupported, and WSL is named as the way through", () => {
  assert.equal(unsupportedPlatformNote("darwin"), null);
  assert.equal(unsupportedPlatformNote("linux"), null);
  assert.match(unsupportedPlatformNote("win32") ?? "", /not supported on Windows/);
  assert.match(unsupportedPlatformNote("win32") ?? "", /WSL/);
});

test("the plugin directory is found from the running script, in a clone and in a built package", () => {
  const root = mkdtempSync(join(tmpdir(), "pkg-"));
  mkdirSync(join(root, "claude-plugin", ".claude-plugin"), { recursive: true });
  writeFileSync(join(root, "claude-plugin", ".claude-plugin", "plugin.json"), "{}");
  mkdirSync(join(root, "dist", "bin"), { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  assert.equal(skillPluginDir(join(root, "dist", "bin", "router.js")), join(root, "claude-plugin"));
  assert.equal(skillPluginDir(join(root, "bin", "router.ts")), join(root, "claude-plugin"));
  assert.equal(skillPluginDir(join(mkdtempSync(join(tmpdir(), "elsewhere-")), "bin", "router.js")), null);
  assert.ok(skillPluginDir(fileURLToPath(new URL("../../bin/router.ts", import.meta.url))), "this repository has one");
});
