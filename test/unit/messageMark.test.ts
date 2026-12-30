import { test } from "node:test";
import assert from "node:assert/strict";
import { asMessageMark, EMPTY_MARK } from "../../src/adapters/claude-code/messageMark.js";
import { markMessages } from "../../src/adapters/claude-code/reset.js";

test("a mark the adapter wrote comes back as it was", () => {
  const mark = markMessages([{ role: "user", content: "hello" }]);
  assert.equal(asMessageMark(mark), mark);
});

test("anything that is not a mark reads as the empty mark, so a state without one still works", () => {
  for (const notAMark of [undefined, null, 0, "x", [], {}, { count: "2", digest: "d" }, { count: 2 }]) {
    assert.deepEqual(asMessageMark(notAMark), EMPTY_MARK);
  }
});
