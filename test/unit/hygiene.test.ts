import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";

// Rules about how the tests themselves are written, kept as tests so a slip
// fails CI instead of showing up later as a failure nobody can explain.

const testRoot = fileURLToPath(new URL("..", import.meta.url));

/** Every file under `dir` (any depth) whose name satisfies `keep`, as paths relative to the test root. */
function filesUnder(dir: string, keep: (name: string) => boolean): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full, keep) : keep(name) ? [relative(testRoot, full)] : [];
  });
}

const testFiles = filesUnder(testRoot, (name) => name.endsWith(".test.ts"));
// Fixtures are programs the tests start; they bind servers too.
const sourceFiles = filesUnder(testRoot, (name) => name.endsWith(".ts"));
const unitFiles = testFiles.filter((f) => f.startsWith("unit/"));
// `listen(0)` or `listen(0, <anything but "127.0.0.1">`. The `(?=\S)` stops the
// whitespace from backtracking so the check looks at the host itself.
const bindsAllInterfaces = /\.listen\(\s*0\s*(\)|,\s*(?=\S)(?!["']127\.0\.0\.1["']))/;

test("no test starts a server on every network interface", () => {
  // `listen(0)` with no host binds all interfaces. The router and the launcher
  // bind 127.0.0.1, and the two kinds of server must never be able to share a
  // port number: a request meant for a test's fake could then be answered by a
  // different server. Bound to 127.0.0.1, the operating system refuses a
  // duplicate. It also keeps the test servers off the local network.
  const offenders: string[] = [];
  for (const file of sourceFiles.filter((f) => f !== "unit/hygiene.test.ts")) {
    readFileSync(join(testRoot, file), "utf8")
      .split("\n")
      .forEach((line, index) => {
        if (bindsAllInterfaces.test(line)) offenders.push(`${file}:${index + 1}  ${line.trim()}`);
      });
  }
  assert.deepEqual(offenders, [], `bind test servers to 127.0.0.1:\n${offenders.join("\n")}`);
});

test("the rule above does recognise the shapes it is meant to catch", () => {
  const catches = (line: string) => bindsAllInterfaces.test(line);
  assert.equal(catches("server.listen(0, () => {"), true);
  assert.equal(catches("server.listen(0)"), true);
  assert.equal(catches('server.listen(0, "0.0.0.0", () => {'), true);
  assert.equal(catches('server.listen(0, "127.0.0.1", () => {'), false);
  assert.equal(catches("server.listen(port, host, () => {"), false);
});

test("every test file lives in test/unit or test/integration, and nowhere else", () => {
  // The folder is the label. `unit` is quick, in-process logic; `integration`
  // starts a server or a program, or both. A file dropped anywhere else would
  // be in neither count and could never be held to either standard.
  const misplaced = testFiles.filter((f) => !/^(unit|integration)\/[^/]+\.test\.ts$/.test(f));
  assert.deepEqual(misplaced, [], `move these into test/unit or test/integration:\n${misplaced.join("\n")}`);
  assert.ok(unitFiles.length > 0, "the unit folder was not found, so the other rules checked nothing");
});

// What makes a test an integration test: it starts something that runs on its
// own. A unit test that does is mislabelled, and would be counted as fast and
// isolated when it is neither.
// `launchClaude` and `run` start a proxy and a child program, so they count too.
const startsSomething = /node:child_process|node:http\b|node:https\b|node:net\b|\.listen\(|createProxyServer\(|\bfetch\(|\bspawn|\blaunchClaude\(|\bawait run\(/;

test("unit tests start no server and no program", () => {
  const offenders = unitFiles
    .filter((f) => f !== "unit/hygiene.test.ts") // this file quotes those shapes to test its own rule
    .filter((f) => startsSomething.test(readFileSync(join(testRoot, f), "utf8")));
  assert.deepEqual(offenders, [], `these start a server or a program, so they belong in test/integration:\n${offenders.join("\n")}`);
});

test("the unit rule does recognise the shapes it is meant to catch", () => {
  for (const line of [
    'import { createServer } from "node:http";',
    'import { spawnSync } from "node:child_process";',
    "const router = createProxyServer({ upstream });",
    "server.listen(0, () => {});",
    "await fetch(url);",
    'const code = await launchClaude(["-p"], env);',
    'assert.equal(await run(["node"]), 0);',
  ]) {
    assert.equal(startsSomething.test(line), true, line);
  }
  assert.equal(startsSomething.test('import { decide } from "../../src/policy.js";'), false);
});

test("the test runner turns on the guard that keeps tests off the real network", () => {
  // Without it a test that quietly reaches a real service passes on a laptop with
  // a key and fails (or spends money) elsewhere. The guard itself is tested in
  // test/integration/noNetwork.test.ts.
  const runner = readFileSync(join(testRoot, "..", "scripts", "test.mjs"), "utf8");
  assert.match(runner, /no-network\.mjs/);
  assert.match(runner, /NODE_OPTIONS/);
});
