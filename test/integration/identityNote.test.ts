import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createProxyServer } from "../../src/server.js";
import { readLedger } from "../../src/ledger.js";

const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

const first = { role: "user", content: [{ type: "text", text: "start the task" }] };
const reply = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] };

test("the ledger records the note once, on the first line of the new conversation", async () => {
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", content: [], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: "end_turn" }));
  });
  const upstreamPort = await new Promise<number>((r) => upstream.listen(0, "127.0.0.1", () => r((upstream.address() as { port: number }).port)));
  const ledgerPath = join(mkdtempSync(join(tmpdir(), "ledger-")), "l.jsonl");
  const router = createProxyServer({ upstream: `http://127.0.0.1:${upstreamPort}`, ledgerPath, classify: async () => null });
  const port = await new Promise<number>((r) => router.listen(0, "127.0.0.1", () => r((router.address() as { port: number }).port)));
  const send = (messages: unknown[]) =>
    fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 10, tools: [{ name: "Read" }], messages }),
    }).then((r) => r.text());
  try {
    await send([first]);
    await send([first, reply, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "A" }] }]);
    await send([first, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Grep", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "A" }] }, { role: "assistant", content: "x" }, { role: "user", content: "y" }]);
    const lines = readLedger(ledgerPath);
    assert.equal(lines.length, 3);
    assert.equal(lines[0].identity?.reason, "new-first-message");
    assert.equal(lines[1].identity, undefined);
    assert.equal(lines[2].identity?.reason, "diverged");
  } finally {
    router.close();
    upstream.close();
  }
});

test("a prompt that turns from a list into a string stays one conversation in the ledger", async () => {
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", content: [], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: "tool_use" }));
  });
  const upstreamPort = await new Promise<number>((r) => upstream.listen(0, "127.0.0.1", () => r((upstream.address() as { port: number }).port)));
  const ledgerPath = join(mkdtempSync(join(tmpdir(), "ledger-")), "l.jsonl");
  const router = createProxyServer({ upstream: `http://127.0.0.1:${upstreamPort}`, ledgerPath, classify: async () => null });
  const port = await new Promise<number>((r) => router.listen(0, "127.0.0.1", () => r((router.address() as { port: number }).port)));
  const send = (messages: unknown[]) =>
    fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 10, tools: [{ name: "Read" }], messages }),
    }).then((r) => r.text());
  try {
    await send([{ role: "user", content: [{ type: "text", text: "do it", cache_control: { type: "ephemeral" } }] }]);
    await send([
      { role: "user", content: "do it" },
      reply,
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ]);
    const lines = readLedger(ledgerPath);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].conversationKey, lines[1].conversationKey);
    assert.equal(lines[1].identity, undefined);
  } finally {
    router.close();
    upstream.close();
  }
});

