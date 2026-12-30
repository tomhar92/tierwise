import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { run, launchClaude, tierwiseCommand } from "../../bin/router.js";
import { execFileSync } from "node:child_process";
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
    TIERWISE_SKILL: "0",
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
    TIERWISE_SKILL: "0",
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
    TIERWISE_SKILL: "0",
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
    TIERWISE_SKILL: "0",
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

function fakeClaude(report: string) {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  const out = join(dir, "seen.json");
  const fake = join(dir, "claude");
  writeFileSync(fake, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(${report}));\n`);
  chmodSync(fake, 0o755);
  return { dir, out, path: `${dir}${delimiter}${process.env.PATH}` };
}

test("bare launch teaches claude about tierwise: a plugin directory and the command that runs it", async () => {
  const fake = fakeClaude("{args: process.argv.slice(2), command: process.env.TIERWISE_COMMAND}");
  await launchClaude(["--model", "haiku"], { ...process.env, PATH: fake.path, TYPESAFE_API_KEY: "k", TIERWISE_STATUSLINE: "0" });
  const seen = JSON.parse(readFileSync(fake.out, "utf8"));
  assert.equal(seen.args[0], "--plugin-dir");
  assert.ok(existsSync(join(seen.args[1], ".claude-plugin", "plugin.json")), "the plugin directory holds a plugin");
  assert.ok(existsSync(join(seen.args[1], "skills", "tierwise", "SKILL.md")), "and its skill");
  assert.deepEqual(seen.args.slice(2), ["--model", "haiku"], "the user's own arguments come after, unchanged");
  assert.match(seen.command, /router\.(ts|js)'$/);
});

test("the plugin directory comes with the status line settings, ahead of the user's arguments", async () => {
  const fake = fakeClaude("process.argv.slice(2)");
  const home = mkdtempSync(join(tmpdir(), "tierwise-home-"));
  await launchClaude(["--model", "haiku"], { ...process.env, HOME: home, PATH: fake.path, TYPESAFE_API_KEY: "k" });
  const args = JSON.parse(readFileSync(fake.out, "utf8"));
  assert.deepEqual([args[0], args[2]], ["--settings", "--plugin-dir"]);
  assert.deepEqual(args.slice(4), ["--model", "haiku"]);
});

test("TIERWISE_SKILL=0 starts claude without the plugin or the command", async () => {
  const fake = fakeClaude("{args: process.argv.slice(2), command: process.env.TIERWISE_COMMAND ?? null}");
  await launchClaude(["-p"], { ...process.env, PATH: fake.path, TYPESAFE_API_KEY: "k", TIERWISE_STATUSLINE: "0", TIERWISE_SKILL: "0" });
  assert.deepEqual(JSON.parse(readFileSync(fake.out, "utf8")), { args: ["-p"], command: null });
});

test("the command handed to claude runs through eval even when a path has spaces and quotes", () => {
  const dir = mkdtempSync(join(tmpdir(), "it's a dir "));
  const script = join(dir, "show args.js");
  writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)))");
  const out = execFileSync("sh", ["-c", `eval "$TIERWISE_COMMAND config list"`], {
    env: { ...process.env, TIERWISE_COMMAND: tierwiseCommand(script, process.execPath) },
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out), ["config", "list"]);
});
