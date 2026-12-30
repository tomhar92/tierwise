import { test } from "node:test";
import assert from "node:assert/strict";
import { SseNoteInjector, injectNoteIntoJson } from "../../src/adapters/claude-code/responseNote.js";

const ev = (type: string, data: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

function stream(stopReason: string, blocks = 1): string {
  let out = ev("message_start", { message: { usage: { input_tokens: 5 } } });
  for (let i = 0; i < blocks; i++) {
    out += ev("content_block_start", { index: i, content_block: { type: "text", text: "" } });
    out += ev("content_block_delta", { index: i, delta: { type: "text_delta", text: `part ${i}` } });
    out += ev("content_block_stop", { index: i });
  }
  out += ev("message_delta", { delta: { stop_reason: stopReason }, usage: { output_tokens: 9 } });
  out += ev("message_stop", {});
  return out;
}

function events(raw: string) {
  return raw
    .split("\n\n")
    .filter(Boolean)
    .map((e) => JSON.parse(e.split("\n").find((l) => l.startsWith("data:"))!.slice(5)));
}

test("adds a text block after the last content block, before message_delta", () => {
  const injector = new SseNoteInjector("NOTE");
  const out = injector.push(stream("end_turn", 2)) + injector.flush();
  const types = events(out).map((e) => `${e.type}${e.index === undefined ? "" : ":" + e.index}`);
  assert.deepEqual(types, [
    "message_start",
    "content_block_start:0", "content_block_delta:0", "content_block_stop:0",
    "content_block_start:1", "content_block_delta:1", "content_block_stop:1",
    "content_block_start:2", "content_block_delta:2", "content_block_stop:2",
    "message_delta",
    "message_stop",
  ]);
  assert.equal(events(out)[8].delta.text, "NOTE");
});

test("passes everything else through byte for byte", () => {
  const input = stream("end_turn");
  const out = new SseNoteInjector("NOTE").push(input);
  const original = input.slice(0, input.indexOf("event: message_delta"));
  assert.ok(out.startsWith(original));
  assert.ok(out.endsWith(input.slice(input.indexOf("event: message_delta"))));
});

test("a reply that stops for a tool call is left alone", () => {
  const input = stream("tool_use");
  const injector = new SseNoteInjector("NOTE");
  assert.equal(injector.push(input) + injector.flush(), input);
});

test("works when events are split across arbitrary chunk boundaries, and puts the note after the last block", () => {
  const input = stream("end_turn", 3);
  const whole = new SseNoteInjector("NOTE").push(input);

  // The whole-stream answer is itself checked, so a bug that treats both paths
  // alike cannot pass: the note is a fourth block (index 3), right before message_delta.
  const wholeEvents = events(whole);
  const noteStart = wholeEvents.findIndex((e) => e.type === "content_block_start" && e.content_block?.text === "" && e.index === 3);
  assert.ok(noteStart > 0, "the note starts a block with index 3");
  assert.deepEqual(
    wholeEvents.slice(noteStart, noteStart + 4).map((e) => [e.type, e.index ?? null]),
    [["content_block_start", 3], ["content_block_delta", 3], ["content_block_stop", 3], ["message_delta", null]]
  );
  assert.equal(wholeEvents[noteStart + 1].delta.text, "NOTE");

  // Then every awkward way of cutting the same bytes gives the same result,
  // including one byte at a time, which splits every "\n\n" separator.
  for (const size of [1, 2, 3, 7, 13, 64, input.length - 1]) {
    const injector = new SseNoteInjector("NOTE");
    let out = "";
    for (let i = 0; i < input.length; i += size) out += injector.push(input.slice(i, i + size));
    assert.equal(out + injector.flush(), whole, `chunks of ${size}`);
    assert.equal(injector.wasInjected, true);
  }
});

test("the note's block index follows the highest block seen, not the count or the last one", () => {
  // Blocks arrive as 0, 1, then 5: the note must take 6, so it never collides with a real block.
  let input = ev("message_start", { message: {} });
  for (const index of [0, 1, 5]) input += ev("content_block_start", { index, content_block: { type: "text", text: "" } });
  input += ev("content_block_start", { index: 2, content_block: { type: "text", text: "" } }); // lower than the max: must not lower it
  input += ev("message_delta", { delta: { stop_reason: "end_turn" } });
  const injected = events(new SseNoteInjector("NOTE").push(input)).find((e) => e.delta?.text === "NOTE");
  assert.equal(injected.index, 6);
});

test("an event cut off by the end of the stream is held back, then handed over untouched by flush", () => {
  const injector = new SseNoteInjector("NOTE");
  const tail = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}';
  assert.equal(injector.push(tail), "", "nothing is emitted until the event is complete");
  assert.equal(injector.flush(), tail);
  assert.equal(injector.flush(), "", "and it is handed over only once");
  assert.equal(injector.wasInjected, false, "an unfinished event never gets the note");
});

test("injects at most once", () => {
  const injector = new SseNoteInjector("NOTE");
  const out = injector.push(stream("end_turn") + stream("end_turn"));
  assert.equal(events(out).filter((e) => e.delta?.text === "NOTE").length, 1);
});

test("an unparseable event is relayed as is", () => {
  const injector = new SseNoteInjector("NOTE");
  assert.equal(injector.push("event: ping\ndata: {oops\n\n"), "event: ping\ndata: {oops\n\n");
});

test("JSON body: appends a text block on end_turn only", () => {
  const body = JSON.stringify({ content: [{ type: "text", text: "a" }], stop_reason: "end_turn" });
  assert.equal(JSON.parse(injectNoteIntoJson(body, "NOTE")).content[1].text, "NOTE");
  const tool = JSON.stringify({ content: [{ type: "tool_use" }], stop_reason: "tool_use" });
  assert.equal(injectNoteIntoJson(tool, "NOTE"), tool);
  assert.equal(injectNoteIntoJson("not json", "NOTE"), "not json");
});
