import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeCodeAdapter } from "../../src/adapters/claude-code/index.js";
import { adaptBodyForTier } from "../../src/adapters/claude-code/adaptRequest.js";
import { markMessages } from "../../src/adapters/claude-code/reset.js";

const adapter = claudeCodeAdapter;

test("matches the messages route and ignores a query string", () => {
  assert.equal(adapter.matches("POST", "/v1/messages"), true);
  assert.equal(adapter.matches("POST", "/v1/messages?beta=true"), true);
  assert.equal(adapter.matches("POST", "/v1/messages/count_tokens"), false);
  assert.equal(adapter.matches("GET", "/v1/messages"), false);
  assert.equal(adapter.matches(undefined, undefined), false);
});

test("a request with no tools is a side call, and one with tools is not", () => {
  assert.equal(adapter.isSideCall({}), true);
  assert.equal(adapter.isSideCall({ tools: [] }), true);
  assert.equal(adapter.isSideCall({ tools: [{ name: "Read" }] }), false);
});

test("retarget shapes a request for a tier the way adaptBodyForTier does", () => {
  const make = () => ({ model: "m", thinking: { type: "adaptive" }, max_tokens: 10, messages: [] as unknown[] });
  const viaAdapter = make();
  const direct = make();
  adapter.retarget(viaAdapter, "haiku");
  adaptBodyForTier(direct, "haiku");
  assert.deepEqual(viaAdapter, direct);
});

test("isReset and userRanModelCommand read the mark the adapter wrote", () => {
  const history = [{ role: "user", content: "a" }, { role: "assistant", content: "b" }];
  const mark = markMessages(history);
  assert.equal(adapter.isReset(mark, history), false);
  assert.equal(adapter.isReset(mark, [{ role: "user", content: "different" }]), true);
  assert.equal(adapter.isReset(undefined, history), true, "no mark yet is a fresh conversation");
  assert.equal(adapter.userRanModelCommand(mark, history), false);
});

test("recentMessages keeps the last few, cleaned for the classifier", () => {
  const messages = Array.from({ length: 10 }, (_, i) => ({ role: "user", content: `m${i}` }));
  const recent = adapter.recentMessages(messages, 6);
  assert.equal(recent.length, 6);
  assert.match(JSON.stringify(recent.at(-1)), /m9/);
});

test("the adapter holds the whole Claude Code surface", () => {
  const members = [
    "name", "matches", "isSideCall", "latestUserText", "isToolContinuation", "recentMessages",
    "isReset", "userRanModelCommand", "retarget", "retargetBetaHeader",
    "createNoteInjector", "injectNoteIntoJson", "createUsageAccumulator", "createConversationStore", "updateState",
  ];
  assert.deepEqual(Object.keys(adapter).sort(), [...members].sort());
  assert.equal(adapter.name, "claude-code");
});
