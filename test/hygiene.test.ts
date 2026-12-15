import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

// Rules about how the tests themselves are written, kept as tests so a slip
// fails CI instead of showing up later as a failure nobody can explain.

const dir = fileURLToPath(new URL(".", import.meta.url));
// `listen(0)` or `listen(0, <anything but "127.0.0.1">`. The `(?=\S)` stops the
// whitespace from backtracking so the check looks at the host itself.
const bindsAllInterfaces = /\.listen\(\s*0\s*(\)|,\s*(?=\S)(?!["']127\.0\.0\.1["']))/;
const testFiles = readdirSync(dir).filter((f) => f.endsWith(".test.ts") && f !== "hygiene.test.ts");

test("no test starts a server on every network interface", () => {
  // `listen(0)` with no host binds all interfaces. The router and the launcher
  // bind 127.0.0.1, and the two kinds of server must never be able to share a
  // port number: a request meant for a test's fake could then be answered by a
  // different server. Bound to 127.0.0.1, the operating system refuses a
  // duplicate. It also keeps the test servers off the local network.
  const offenders: string[] = [];
  for (const file of testFiles) {
    readFileSync(join(dir, file), "utf8")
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
