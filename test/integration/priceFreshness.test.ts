import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PRICING, unfamiliarModelNote } from "../../src/pricing.js";
import { createProxyServer } from "../../src/server.js";

const messageBody = (model: string) =>
  JSON.stringify({ model, max_tokens: 10, tools: [{ name: "Read" }], messages: [{ role: "user", content: "hi" }] });

function listen(server: import("node:http").Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

test("a model the operator mapped to a tier on purpose is not second-guessed", () => {
  const pricing = { ...DEFAULT_PRICING, modelAlias: { ...DEFAULT_PRICING.modelAlias, sonnet: "claude-sonnet-5" } };
  assert.equal(unfamiliarModelNote(pricing, "claude-sonnet-5", "sonnet"), null);
});

test("an unfamiliar model is noticed once per model, a covered one never", async () => {
  const warn = mock.method(console, "warn", () => {});
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const upstreamPort = await listen(upstream);
  const router = createProxyServer({
    upstream: `http://127.0.0.1:${upstreamPort}`,
    ledgerPath: join(mkdtempSync(join(tmpdir(), "ledger-")), "l.jsonl"),
    classify: async () => null,
  });
  const port = await listen(router);
  const send = (model: string) =>
    fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: messageBody(model) }).then((r) => r.text());
  try {
    await send("claude-sonnet-5-5");
    await send("claude-sonnet-5");
    await send("claude-sonnet-5");
    await send("claude-opus-5-6");
    const notes = warn.mock.calls.map((c) => String(c.arguments[0])).filter((l) => /costs may be off/.test(l));
    assert.equal(notes.length, 2);
    assert.match(notes[0], /claude-sonnet-5\b/);
    assert.match(notes[1], /claude-opus-5-6/);
  } finally {
    router.close();
    upstream.close();
    warn.mock.restore();
  }
});

