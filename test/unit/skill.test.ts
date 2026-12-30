import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SETTINGS } from "../../src/config.js";

// The skill is what claude reads to change tierwise's settings, so it must name every
// setting the code knows, with the same words, or claude will give wrong advice.
const read = (path: string) => readFileSync(new URL(`../../claude-plugin/${path}`, import.meta.url), "utf8");
const skill = read("skills/tierwise/SKILL.md");

test("the plugin names itself and its skill, so claude can load it", () => {
  assert.equal(JSON.parse(read(".claude-plugin/plugin.json")).name, "tierwise");
  const front = /^---\nname: tierwise\ndescription: (.+)\n---\n/.exec(skill);
  assert.ok(front, "front matter with the skill's name and description");
  assert.match(front[1], /tierwise/);
  assert.match(front[1], /ROUTER_\*/, "the description mentions the settings, which is when it should load");
});

test("the skill lists every setting tierwise knows, in the words the program uses", () => {
  for (const [key, { help }] of Object.entries(SETTINGS)) {
    assert.ok(skill.includes(`- \`${key}\`: ${help}`), `missing or out of date: ${key}`);
  }
});

test("the skill tells claude how to run tierwise, and never to print the key", () => {
  assert.match(skill, /eval "\$TIERWISE_COMMAND config list"/);
  for (const sub of ["config get", "config set", "config unset", "report"]) assert.ok(skill.includes(sub), sub);
  assert.match(skill, /Never read, print or ask for the API key/);
});
