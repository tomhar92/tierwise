import { test } from "node:test";
import assert from "node:assert/strict";
import { createConversationStore, updateState } from "../../src/adapters/claude-code/conversationKey.js";

const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

function seed(store: ReturnType<typeof createConversationStore>, messages: unknown[]) {
  const state = store.getOrInitState({}, "sonnet", messages);
  updateState(state, "sonnet", usage, messages);
  return state;
}

const first = { role: "user", content: [{ type: "text", text: "start the task" }] };
const reply = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] };

// What Claude Code does on `/model`: it removes the previous model's thinking
// blocks from earlier replies, records the command, and may reshape other
// messages for the new model. It is still the same conversation.
const thought = { type: "thinking", thinking: "hmm", signature: "s" };
const call = { type: "tool_use", id: "t1", name: "Read", input: {} };
const toolResultB = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "A" }] };
const command = {
  role: "user",
  content: [{ type: "text", text: "<command-name>/model</command-name>\n<command-args>haiku</command-args>" }],
};

test("a request that changes an earlier message is reported with the block that moved", () => {
  const store = createConversationStore();
  const before = [first, reply, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "A" }] }];
  seed(store, before);
  const changedReply = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Grep", input: {} }] };
  const after = [
    first,
    changedReply,
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "A" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
  ];
  const state = store.getOrInitState({}, "sonnet", after);
  const note = state.identityNote;
  assert.equal(note?.reason, "diverged");
  if (note?.reason !== "diverged") return;
  assert.equal(note.at, 1);
  assert.equal(note.previousCount, 3);
  assert.equal(note.currentCount, 4);
  assert.equal(note.changedBlocks.length, 1);
  assert.match(note.changedBlocks[0], /^0: tool_use#[0-9a-f]{4} -> tool_use#[0-9a-f]{4}$/);
});

test("replacing only the newest recorded message is not an identity break", () => {
  const store = createConversationStore();
  const before = [first, reply, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "A" }] }];
  const state = seed(store, before);
  const after = [first, reply, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "B" }] }];
  assert.equal(store.getOrInitState({}, "sonnet", after), state);
});

test("a shorter history is reported as shorter", () => {
  const store = createConversationStore();
  seed(store, [first, reply, { role: "user", content: "x" }]);
  const state = store.getOrInitState({}, "sonnet", [first]);
  // A one-message history equal to the first is a shorter request.
  assert.deepEqual(state.identityNote, { reason: "shorter", previousCount: 3, currentCount: 1 });
});

test("a brand new first message is a plain new conversation, and a continuation carries no note", () => {
  const store = createConversationStore();
  const a = seed(store, [first]);
  assert.deepEqual(a.identityNote, { reason: "new-first-message" });
  const again = store.getOrInitState({}, "sonnet", [first, reply, { role: "user", content: "x" }]);
  assert.equal(again, a);
});

test("the note never contains message text", () => {
  const store = createConversationStore();
  const secret = "SECRET-PASSWORD-123";
  seed(store, [first, { role: "user", content: [{ type: "text", text: secret }] }]);
  const state = store.getOrInitState({}, "sonnet", [first, { role: "user", content: [{ type: "text", text: secret + "!" }] }]);
  assert.doesNotMatch(JSON.stringify(state.identityNote), /SECRET/);
});

test("removing thinking blocks from earlier replies does not lose the conversation", () => {
  const store = createConversationStore();
  const state = seed(store, [first, { role: "assistant", content: [thought, call] }, toolResultB]);
  const after = [
    first,
    { role: "assistant", content: [call] },
    toolResultB,
    { role: "assistant", content: [{ type: "text", text: "done" }] },
    { role: "user", content: "next" },
  ];
  assert.equal(store.getOrInitState({}, "haiku", after), state);
});

test("a new /model command keeps the conversation even when earlier messages were reshaped", () => {
  const store = createConversationStore();
  const state = seed(store, [first, reply, toolResultB]);
  const reshaped = [
    first,
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { reshaped: true } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "A" }, { type: "text", text: "folded reminder" }] },
    { role: "assistant", content: "done" },
    command,
    { role: "user", content: "next" },
  ];
  assert.equal(store.getOrInitState({}, "haiku", reshaped), state);
});

test("an old /model command does not excuse a later edit of the history", () => {
  const store = createConversationStore();
  const history = [first, reply, command, { role: "user", content: "q" }, { role: "assistant", content: "a" }];
  const state = seed(store, history);
  const edited = [first, { role: "assistant", content: "rewritten" }, command, { role: "user", content: "q2" }];
  assert.notEqual(store.getOrInitState({}, "sonnet", edited), state);
});
