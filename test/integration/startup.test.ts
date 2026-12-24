import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { run, launchClaude } from "../../bin/router.js";
import { DEFAULT_LIMITS } from "../../src/policy.js";

test("run points the child at a live proxy and returns its exit code", async () => {
  // The probe sends a request the router rejects by itself (malformed JSON),
  // so nothing is forwarded to the real API, and only a router answers with
  // this error: something else listening on the port would not.
  const probe = `
    const url = process.env.ANTHROPIC_BASE_URL;
    if (!/^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(url)) process.exit(2);
    fetch(url + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" })
      .then(async (r) => process.exit(r.status === 400 && (await r.json()).error?.type === "invalid_request_error" ? 0 : 4),
            () => process.exit(3));
  `;
  assert.equal(await run([process.execPath, "-e", probe]), 0);
});

test("run propagates a non-zero exit code from the child", async () => {
  assert.equal(await run([process.execPath, "-e", "process.exit(7)"]), 7);
});

test("run with no command is a usage error", async () => {
  assert.equal(await run([]), 1);
});

test("bare launch runs claude with the user's arguments behind the proxy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  const out = join(dir, "seen.json");
  const fake = join(dir, "claude");
  writeFileSync(
    fake,
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({args: process.argv.slice(2), url: process.env.ANTHROPIC_BASE_URL}));\n`
  );
  chmodSync(fake, 0o755);
  const code = await launchClaude(["--model", "haiku"], {
    ...process.env,
    PATH: `${dir}${delimiter}${process.env.PATH}`,
    TYPESAFE_API_KEY: "k",
    TIERWISE_STATUSLINE: "0",
  });
  assert.equal(code, 0);
  const seen = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(seen.args, ["--model", "haiku"]);
  assert.match(seen.url, /^http:\/\/127\.0\.0\.1:\d+$/);
});

test("bare launch refuses to start without a key", async () => {
  assert.equal(await launchClaude([], { PATH: process.env.PATH }), 1);
});

test("bare launch hands claude the status line settings and the status file, then cleans up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  const out = join(dir, "seen.json");
  const fake = join(dir, "claude");
  writeFileSync(
    fake,
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({args: process.argv.slice(2), file: process.env.TIERWISE_STATUS_FILE}));\n`
  );
  chmodSync(fake, 0o755);
  const home = mkdtempSync(join(tmpdir(), "tierwise-home-"));
  const code = await launchClaude(["--model", "haiku"], {
    ...process.env,
    HOME: home,
    PATH: `${dir}${delimiter}${process.env.PATH}`,
    TYPESAFE_API_KEY: "k",
  });
  assert.equal(code, 0);
  const seen = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(seen.args[0], "--settings");
  assert.equal(JSON.parse(seen.args[1]).statusLine.type, "command");
  assert.deepEqual(seen.args.slice(2), ["--model", "haiku"]);
  assert.match(seen.file, /tierwise-\d+\.json$/);
  assert.ok(!existsSync(seen.file), "status file removed on exit");
});

test("TIERWISE_STATUSLINE=0 launches claude without touching its settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  const out = join(dir, "seen.json");
  const fake = join(dir, "claude");
  writeFileSync(
    fake,
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`
  );
  chmodSync(fake, 0o755);
  await launchClaude(["--model", "haiku"], {
    ...process.env,
    PATH: `${dir}${delimiter}${process.env.PATH}`,
    TYPESAFE_API_KEY: "k",
    TIERWISE_STATUSLINE: "0",
  });
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), ["--model", "haiku"]);
});

test("a user who already has a status line keeps it: no --settings is passed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  const out = join(dir, "seen.json");
  const fake = join(dir, "claude");
  writeFileSync(
    fake,
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`
  );
  chmodSync(fake, 0o755);
  const home = mkdtempSync(join(tmpdir(), "tierwise-home-"));
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
  await launchClaude(["-p"], {
    ...process.env,
    HOME: home,
    PATH: `${dir}${delimiter}${process.env.PATH}`,
    TYPESAFE_API_KEY: "k",
  });
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), ["-p"]);
});


test("when the command cannot be started, the launcher says which one and why", async () => {
  const error = mock.method(console, "error", () => {});
  try {
    const code = await run(["tierwise-no-such-command-xyz"], DEFAULT_LIMITS, { ...process.env });
    assert.equal(code, 1);
    const line = error.mock.calls.map((c) => String(c.arguments[0])).find((l) => /could not start/.test(l));
    assert.match(line ?? "", /tierwise-no-such-command-xyz/);
    assert.match(line ?? "", /not found on PATH/);
  } finally {
    error.mock.restore();
  }
});

test("a command that starts and fails is not reported as a failure to start", async () => {
  const error = mock.method(console, "error", () => {});
  try {
    assert.equal(await run([process.execPath, "-e", "process.exit(3)"], DEFAULT_LIMITS, { ...process.env }), 3);
    assert.equal(error.mock.calls.some((c) => /could not start/.test(String(c.arguments[0]))), false);
  } finally {
    error.mock.restore();
  }
});
