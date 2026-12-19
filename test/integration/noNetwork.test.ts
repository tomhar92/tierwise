import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

// The guard that keeps tests off the real network (scripts/no-network.mjs). It is
// loaded here explicitly, in a child, so this holds however the suite was started.

const guard = fileURLToPath(new URL("../../scripts/no-network.mjs", import.meta.url));

function underGuard(script: string) {
  const run = spawnSync(process.execPath, ["--import", guard, "--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: process.env.PATH ?? "" },
  });
  return { status: run.status, out: run.stdout.trim(), err: run.stderr.trim() };
}

const attempt = (options: string) => `
  import net from "node:net";
  const socket = net.connect(${options});
  socket.on("error", (e) => { console.log(e.code); process.exit(0); });
  socket.on("connect", () => { console.log("connected"); process.exit(0); });
`;

test("a connection to anywhere but this machine is refused before it is attempted", () => {
  for (const options of [
    '{ host: "example.com", port: 80 }',
    '{ host: "93.184.216.34", port: 80 }',
    '80, "example.com"',
    '{ host: "api.anthropic.com", port: 443 }',
  ]) {
    assert.equal(underGuard(attempt(options)).out, "ETESTNETWORK", options);
  }
});

test("a connection to this machine is let through, however it is spelled", async () => {
  const server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    for (const options of [`{ host: "127.0.0.1", port: ${port} }`, `${port}, "127.0.0.1"`, `{ host: "localhost", port: ${port} }`, `{ port: ${port}, host: "LOCALHOST" }`]) {
      const result = underGuard(attempt(options));
      // "localhost" may resolve to ::1 where nothing listens: that is a refusal by the machine, not by the guard.
      assert.notEqual(result.out, "ETESTNETWORK", options);
    }
    assert.equal(underGuard(attempt(`{ host: "127.0.0.1", port: ${port} }`)).out, "connected");
  } finally {
    server.close();
  }
});

test("a local socket path is not a network connection", () => {
  assert.notEqual(underGuard(attempt('{ path: "/tmp/tierwise-no-such-socket" }')).out, "ETESTNETWORK");
});

test("a request made with fetch to another host is refused too", () => {
  const result = underGuard(`
    try { await fetch("http://example.com/"); console.log("reached"); }
    catch (e) { console.log(e.cause?.code ?? e.code ?? e.message); }
  `);
  assert.equal(result.out, "ETESTNETWORK", result.err);
});
