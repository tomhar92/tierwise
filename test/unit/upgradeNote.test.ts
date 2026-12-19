import { test } from "node:test";
import assert from "node:assert/strict";
import { buildUpgradeNoticeText, isRouterNote } from "../../src/upgradeNote.js";

test("the suggestion names the tier, the one-time cost and the command to switch, and reads as the router speaking", () => {
  const text = buildUpgradeNoticeText("opus", 0.5412);
  assert.match(text, /opus/);
  assert.match(text, /\$0\.54/);
  assert.match(text, /\/model opus/);
  assert.match(text, /Router note/);
  assert.match(buildUpgradeNoticeText("sonnet", 0.1), /Router note/, "whatever the tier");
});

test("an upgrade the router applied to this turn says where it ran, what it cost once, and the way back", async () => {
  const { buildAutoUpgradeNoticeText } = await import("../../src/upgradeNote.js");
  const text = buildAutoUpgradeNoticeText("opus", "haiku", 0.2836);
  assert.match(text, /^\n\n---\n\*Router note:/);
  assert.match(text, /moved this conversation to opus from haiku/);
  assert.match(text, /\$0\.28/);
  assert.match(text, /\/model haiku/);
  const { isRouterNote } = await import("../../src/upgradeNote.js");
  assert.equal(isRouterNote(text), true);
});

test("isRouterNote recognises the router's own note, and nothing else", () => {
  const note = buildUpgradeNoticeText("opus", 0.5);
  assert.equal(isRouterNote(note), true);
  assert.equal(isRouterNote(note.trimStart()), true, "leading whitespace does not matter");
  assert.equal(isRouterNote(`  \n${note.trimStart()}`), true);
  // Ordinary text, even text that mentions a router note or a rule, is not one.
  for (const other of ["", "hello", "---", "---\nsomething else", "*Router note: not after a rule", "text first\n\n---\n*Router note: x"]) {
    assert.equal(isRouterNote(other), false, JSON.stringify(other));
  }
  // Only text can be a note: anything else, including something that would throw if treated as text, is not.
  for (const notText of [undefined, null, 0, 42, {}, [], { startsWith: () => true, trimStart: () => ({ startsWith: () => true }) }]) {
    assert.equal(isRouterNote(notText), false, String(notText));
  }
});
