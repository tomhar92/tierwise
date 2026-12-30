import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, envNumber, DEFAULT_LIMITS, type PolicyLimits } from "../../src/policy.js";
import { DEFAULT_PRICING } from "../../src/pricing.js";
import { breakEvenTurns, rebuildCost, turnCosts, upgradePaysOff } from "../../src/breakEven.js";
import { detectReset, markMessages } from "../../src/adapters/claude-code/reset.js";
import type { ConversationState, ClassifyResult } from "../../src/types.js";
import type { PricingConfig } from "../../src/types.js";

function state(overrides: Partial<ConversationState> = {}): ConversationState {
  return {
    connectionId: "conn-1",
    currentTier: "sonnet",
    turnsOnCurrentTier: 5,
    lastPrefixTokens: 20_000,
    lastNewTokens: 1_000,
    lastOutputTokens: 500,
    lastMark: markMessages([{ role: "user", content: "a" }, { role: "assistant", content: "b" }]),
    lastRequestedTier: "sonnet",
    ...overrides,
  };
}

// decide() is told whether this request is a reset; the adapter works that out
// from the history. These tests state the history, so this asks the same
// question the server does and passes the answer on.
function decideOn(
  classification: ClassifyResult,
  s: ConversationState,
  history: unknown[],
  pricing: PricingConfig,
  limits?: PolicyLimits
) {
  return decide(classification, s, detectReset(s.lastMark, history), pricing, limits);
}

const currentMessages = [
  { role: "user", content: "a" },
  { role: "assistant", content: "b" },
  { role: "user", content: "c" },
];

const LIMITS = {
  marginThreshold: 0.1,
  stickyAssumption: 3,
  minTier: "haiku" as const,
  maxTier: "fable" as const,
  resetConfidenceFloor: 0.5,
  upgradeMode: "auto" as const,
  upgradeConfidence: null,
  upgradeMissCostUsd: 0.25,
  upgradeMaxCostUsd: 1,
};

// A mid-session upgrade is decided for the turn that just arrived, so a
// suggestion shown after the reply helps nothing for it. When the classifier is
// very sure, the turn runs on the higher tier and the user is told.
const hardTurn = (confidence: number): ClassifyResult => ({
  choice: "opus",
  confidence,
  probabilities: { haiku: 0.0, sonnet: 1 - confidence, opus: confidence, fable: 0 },
});
const sameHistory = [{ role: "user", content: "a" }, { role: "assistant", content: "b" }];
const midSession = (overrides: Partial<ConversationState> = {}) =>
  state({ currentTier: "sonnet", lastMark: markMessages(sameHistory), ...overrides });

test("envNumber: uses the fallback when the env var is unset", () => {
  assert.equal(envNumber("ROUTER_TEST_DOES_NOT_EXIST", 0.1), 0.1);
});

test("envNumber: parses a valid numeric value", () => {
  process.env.ROUTER_TEST_NUMBER = "0.25";
  try {
    assert.equal(envNumber("ROUTER_TEST_NUMBER", 0.1), 0.25);
  } finally {
    delete process.env.ROUTER_TEST_NUMBER;
  }
});

test("envNumber: falls back on an empty string, not on Number('') === 0", () => {
  process.env.ROUTER_TEST_NUMBER = "";
  try {
    assert.equal(envNumber("ROUTER_TEST_NUMBER", 3), 3);
  } finally {
    delete process.env.ROUTER_TEST_NUMBER;
  }
});

test("envNumber: falls back on a whitespace-only value, not on Number(' ') === 0", () => {
  process.env.ROUTER_TEST_NUMBER = "   ";
  try {
    assert.equal(envNumber("ROUTER_TEST_NUMBER", 3), 3);
  } finally {
    delete process.env.ROUTER_TEST_NUMBER;
  }
});

test("envNumber: falls back on a non-numeric value instead of silently becoming NaN", () => {
  process.env.ROUTER_TEST_NUMBER = "not-a-number";
  try {
    assert.equal(envNumber("ROUTER_TEST_NUMBER", 3), 3);
  } finally {
    delete process.env.ROUTER_TEST_NUMBER;
  }
});

test("envNumber: falls back on Infinity/-Infinity instead of a threshold no margin could ever clear", () => {
  process.env.ROUTER_TEST_NUMBER = "Infinity";
  try {
    assert.equal(envNumber("ROUTER_TEST_NUMBER", 0.1), 0.1);
  } finally {
    delete process.env.ROUTER_TEST_NUMBER;
  }
});

test("holds when neither margin clears the threshold", () => {
  const classification: ClassifyResult = {
    choice: "sonnet",
    confidence: 0.4,
    probabilities: { haiku: 0.15, sonnet: 0.4, opus: 0.35, fable: 0.1 },
  };
  const decision = decideOn(classification, state(), currentMessages, DEFAULT_PRICING);
  assert.deepEqual(decision, { kind: "held" });
});

test("downgrades automatically on a steep price drop (opus -> haiku) whose break-even is well under STICKY_ASSUMPTION", () => {
  const classification: ClassifyResult = {
    choice: "haiku",
    confidence: 0.6,
    probabilities: { haiku: 0.6, sonnet: 0.05, opus: 0.3, fable: 0.05 },
  };
  const decision = decideOn(
    classification,
    state({ currentTier: "opus" }),
    currentMessages,
    DEFAULT_PRICING
  );
  assert.equal(decision.kind, "downgraded");
  if (decision.kind === "downgraded") {
    assert.equal(decision.to, "haiku");
    assert.ok(decision.breakEvenTurns < 1, `expected well under 1, got ${decision.breakEvenTurns}`);
  }
});

test("declines a shallow-drop downgrade (opus -> sonnet) whose break-even exceeds STICKY_ASSUMPTION", () => {
  const classification: ClassifyResult = {
    choice: "sonnet",
    confidence: 0.6,
    probabilities: { haiku: 0.05, sonnet: 0.6, opus: 0.3, fable: 0.05 },
  };
  const decision = decideOn(classification, state({ currentTier: "opus" }), currentMessages, DEFAULT_PRICING);
  assert.deepEqual(decision, { kind: "held" });
});

test("takes a downgrade (sonnet -> haiku) that is cheaper on the turn it happens", () => {
  const classification: ClassifyResult = {
    choice: "haiku",
    confidence: 0.5,
    probabilities: { haiku: 0.5, sonnet: 0.3, opus: 0.15, fable: 0.05 },
  };
  const decision = decideOn(classification, state(), currentMessages, DEFAULT_PRICING);
  assert.deepEqual(decision, { kind: "downgraded", to: "haiku", breakEvenTurns: 0 });
});

test("in suggest mode an upgrade outside a reset window is only offered, with the cache rebuild as the estimated cost", () => {
  const classification: ClassifyResult = {
    choice: "opus",
    confidence: 0.7,
    probabilities: { haiku: 0.05, sonnet: 0.15, opus: 0.7, fable: 0.1 },
  };
  const decision = decideOn(classification, state(), currentMessages, DEFAULT_PRICING, { ...DEFAULT_LIMITS, upgradeMode: "suggest" as const });
  assert.equal(decision.kind, "upgrade-suggested");
  if (decision.kind === "upgrade-suggested") {
    assert.equal(decision.to, "opus");
    // 21,500 tokens of history written to opus instead of read from sonnet.
    const { opus, sonnet } = DEFAULT_PRICING.rates;
    const expected = (21_500 * (opus.cacheWritePerMTok - sonnet.cacheReadPerMTok)) / 1e6;
    assert.ok(Math.abs(decision.estimatedCostUsd - expected) < 1e-9);
  }
});

test("on reset, adopts the argmax choice immediately with no margin or break-even check, downgrade direction", () => {
  const classification: ClassifyResult = {
    choice: "haiku",
    confidence: 0.34,
    probabilities: { haiku: 0.34, sonnet: 0.33, opus: 0.17, fable: 0.16 },
  };
  const resetState = state({ lastMark: markMessages([]) });
  const decision = decideOn(classification, resetState, currentMessages, DEFAULT_PRICING, {
    ...DEFAULT_LIMITS,
    marginThreshold: 0,
    resetConfidenceFloor: 0,
  });
  assert.deepEqual(decision, { kind: "downgraded-on-reset", to: "haiku" });
});

test("a request on a fresh connection counts as a reset, and decide() acts on being told so", () => {
  const classification: ClassifyResult = {
    choice: "opus",
    confidence: 0.9,
    probabilities: { haiku: 0.02, sonnet: 0.05, opus: 0.9, fable: 0.03 },
  };
  const fresh = state({ lastMark: markMessages([]) });
  assert.equal(detectReset(fresh.lastMark, currentMessages), true);
  assert.deepEqual(decide(classification, fresh, true, DEFAULT_PRICING), { kind: "upgraded-on-reset", to: "opus" });
  // The same answer, told it is not a reset, goes through the mid-session rules instead.
  assert.notEqual(decide(classification, fresh, false, DEFAULT_PRICING).kind, "upgraded-on-reset");
});

test("on reset, adopts the argmax choice immediately, upgrade direction", () => {
  const classification: ClassifyResult = {
    choice: "opus",
    confidence: 0.4,
    probabilities: { haiku: 0.1, sonnet: 0.3, opus: 0.4, fable: 0.2 },
  };
  const resetState = state({ lastMark: markMessages([]) });
  const decision = decideOn(classification, resetState, currentMessages, DEFAULT_PRICING, {
    ...DEFAULT_LIMITS,
    marginThreshold: 0,
    resetConfidenceFloor: 0,
  });
  assert.deepEqual(decision, { kind: "upgraded-on-reset", to: "opus" });
});

test("on reset, holds when the argmax choice equals the current tier", () => {
  const classification: ClassifyResult = {
    choice: "sonnet",
    confidence: 0.4,
    probabilities: { haiku: 0.2, sonnet: 0.4, opus: 0.3, fable: 0.1 },
  };
  const resetState = state({ lastMark: markMessages([]) });
  const decision = decideOn(classification, resetState, currentMessages, DEFAULT_PRICING);
  assert.deepEqual(decision, { kind: "held" });
});

test("when both a downgrade and an upgrade candidate clear the threshold, the larger margin wins (downgrade), and it clears break-even too", () => {
  const classification: ClassifyResult = {
    choice: "haiku",
    confidence: 0.45,
    probabilities: { haiku: 0.45, sonnet: 0.05, opus: 0.15, fable: 0.35 },
  };
  const decision = decideOn(
    classification,
    state({ currentTier: "opus" }),
    currentMessages,
    DEFAULT_PRICING
  );
  assert.equal(decision.kind, "downgraded");
  if (decision.kind === "downgraded") assert.equal(decision.to, "haiku");
});

test("when both clear the threshold, the larger margin wins (upgrade)", () => {
  const classification: ClassifyResult = {
    choice: "opus",
    confidence: 0.58,
    probabilities: { haiku: 0.22, sonnet: 0.1, opus: 0.58, fable: 0.1 },
  };
  const decision = decideOn(classification, state(), currentMessages, DEFAULT_PRICING, { ...DEFAULT_LIMITS, upgradeMode: "suggest" as const });
  assert.equal(decision.kind, "upgrade-suggested");
  if (decision.kind === "upgrade-suggested") assert.equal(decision.to, "opus");
});

test("a reset holds when the classifier is not confident enough to spend on a switch", () => {
  const resetState = state({ currentTier: "sonnet", lastMark: markMessages([]) });
  const classification: ClassifyResult = {
    choice: "fable",
    confidence: 0.34,
    probabilities: { haiku: 0.1, sonnet: 0.22, opus: 0.34, fable: 0.34 },
  };
  const decision = decideOn(classification, resetState, [{ role: "user", content: "go" }], DEFAULT_PRICING, LIMITS);
  assert.equal(decision.kind, "held");
});

test("ROUTER_MAX_TIER caps a reset-window upgrade at the ceiling", () => {
  const resetState = state({ currentTier: "sonnet", lastMark: markMessages([]) });
  const classification: ClassifyResult = {
    choice: "fable",
    confidence: 0.9,
    probabilities: { haiku: 0.02, sonnet: 0.03, opus: 0.15, fable: 0.8 },
  };
  const decision = decideOn(classification, resetState, [{ role: "user", content: "go" }], DEFAULT_PRICING, {
    ...LIMITS,
    maxTier: "opus",
  });
  assert.equal(decision.kind, "upgraded-on-reset");
  assert.equal(decision.kind === "upgraded-on-reset" && decision.to, "opus");
});

test("ROUTER_MAX_TIER keeps fable out of the non-reset upgrade candidates", () => {
  const resetState = state({ currentTier: "sonnet", lastMark: markMessages([{ role: "user", content: "go" }]) });
  const classification: ClassifyResult = {
    choice: "fable",
    confidence: 0.9,
    probabilities: { haiku: 0.02, sonnet: 0.03, opus: 0.05, fable: 0.9 },
  };
  const decision = decideOn(classification, resetState, [{ role: "user", content: "go" }], DEFAULT_PRICING, {
    ...LIMITS,
    maxTier: "opus",
  });
  assert.equal(decision.kind, "held");
});

test("a mid-session upgrade the classifier is very sure about runs this turn on the higher tier", () => {
  const decision = decideOn(hardTurn(0.93), midSession(), sameHistory, DEFAULT_PRICING, DEFAULT_LIMITS);
  assert.equal(decision.kind, "upgraded");
  if (decision.kind === "upgraded") {
    assert.equal(decision.to, "opus");
    assert.ok(decision.estimatedCostUsd > 0);
  }
});

test("a fixed confidence threshold, when one is set, is still only a suggestion below it", () => {
  const decision = decideOn(hardTurn(0.85), midSession(), sameHistory, DEFAULT_PRICING, { ...DEFAULT_LIMITS, upgradeConfidence: 0.9 });
  assert.equal(decision.kind, "upgrade-suggested");
});

test("the confidence threshold is configurable", () => {
  const lenient = { ...DEFAULT_LIMITS, upgradeConfidence: 0.8 };
  assert.equal(decideOn(hardTurn(0.85), midSession(), sameHistory, DEFAULT_PRICING, lenient).kind, "upgraded");
  const strict = { ...DEFAULT_LIMITS, upgradeConfidence: 0.99 };
  assert.equal(decideOn(hardTurn(0.93), midSession(), sameHistory, DEFAULT_PRICING, strict).kind, "upgrade-suggested");
});

test("suggest mode never upgrades on its own, however sure the classifier is", () => {
  const decision = decideOn(hardTurn(0.99), midSession(), sameHistory, DEFAULT_PRICING, { ...DEFAULT_LIMITS, upgradeMode: "suggest" });
  assert.equal(decision.kind, "upgrade-suggested");
});

test("an upgrade whose cache rebuild costs more than the cap stays a suggestion", () => {
  const big = midSession({ lastPrefixTokens: 400_000 });
  const capped = decideOn(hardTurn(0.95), big, sameHistory, DEFAULT_PRICING, { ...DEFAULT_LIMITS, upgradeMaxCostUsd: 1 });
  assert.equal(capped.kind, "upgrade-suggested");
  const uncapped = decideOn(hardTurn(0.95), big, sameHistory, DEFAULT_PRICING, { ...DEFAULT_LIMITS, upgradeMaxCostUsd: 100 });
  assert.equal(uncapped.kind, "upgraded");
});

test("a conversation the user pinned with /model is only ever offered the upgrade", () => {
  const decision = decideOn(hardTurn(0.97), midSession({ pinnedByUser: true }), sameHistory, DEFAULT_PRICING, DEFAULT_LIMITS);
  assert.equal(decision.kind, "upgrade-suggested");
});

test("an auto upgrade never goes above ROUTER_MAX_TIER", () => {
  const fableTurn: ClassifyResult = {
    choice: "fable",
    confidence: 0.95,
    probabilities: { haiku: 0, sonnet: 0.05, opus: 0.2, fable: 0.75 },
  };
  const decision = decideOn(fableTurn, midSession(), sameHistory, DEFAULT_PRICING, { ...DEFAULT_LIMITS, maxTier: "opus" });
  assert.equal(decision.kind, "upgraded");
  assert.equal(decision.kind === "upgraded" && decision.to, "opus");
});

// 8: the cap and the note speak of the cache rebuild, not of how pricey the last reply was.
test("a long previous reply does not make the cache rebuild look expensive", () => {
  const small = midSession({ lastPrefixTokens: 20_000, lastNewTokens: 0, lastOutputTokens: 0 });
  const longReply = midSession({ lastPrefixTokens: 0, lastNewTokens: 0, lastOutputTokens: 20_000 });
  const a = decideOn(hardTurn(0.95), small, sameHistory, DEFAULT_PRICING, DEFAULT_LIMITS);
  const b = decideOn(hardTurn(0.95), longReply, sameHistory, DEFAULT_PRICING, DEFAULT_LIMITS);
  assert.equal(a.kind, "upgraded");
  assert.equal(b.kind, "upgraded");
  if (a.kind === "upgraded" && b.kind === "upgraded") {
    // Both leave 20k tokens of history to rewrite.
    assert.ok(Math.abs(a.estimatedCostUsd - b.estimatedCostUsd) < 1e-9);
    const { rates } = DEFAULT_PRICING;
    const expected = (20_000 * (rates.opus.cacheWritePerMTok - rates.sonnet.cacheReadPerMTok)) / 1e6;
    assert.ok(Math.abs(a.estimatedCostUsd - expected) < 1e-9);
  }
});

// ---------------------------------------------------------------------------
// Boundaries. Each comparison in decideOn() is tested at the value on the edge and
// at one just either side of it, so turning `>` into `>=` (or the reverse) fails.
// The edge is taken from the same subtraction the code does, because 0.6 - 0.5
// is not exactly 0.1 in floating point and an approximate edge proves nothing.
// A tiny step either side of it:
const EPS = 1e-9;
const thresholdAt = (margin: number): typeof DEFAULT_LIMITS => ({ ...DEFAULT_LIMITS, marginThreshold: margin });

test("a mid-session upgrade needs a margin strictly above the threshold", () => {
  const probabilities = { haiku: 0, sonnet: 0.3, opus: 0.6, fable: 0.1 };
  const classification: ClassifyResult = { choice: "opus", confidence: 0.6, probabilities };
  const margin = probabilities.opus - probabilities.sonnet;
  const suggest = (limits: typeof DEFAULT_LIMITS) => ({ ...limits, upgradeMode: "suggest" as const });
  assert.equal(decideOn(classification, midSession(), sameHistory, DEFAULT_PRICING, suggest(thresholdAt(margin))).kind, "held", "exactly on the threshold");
  assert.equal(decideOn(classification, midSession(), sameHistory, DEFAULT_PRICING, suggest(thresholdAt(margin + EPS))).kind, "held", "just under it");
  assert.equal(decideOn(classification, midSession(), sameHistory, DEFAULT_PRICING, suggest(thresholdAt(margin - EPS))).kind, "upgrade-suggested", "just over it");
});

test("a mid-session downgrade needs a margin strictly above the threshold", () => {
  const probabilities = { haiku: 0.6, sonnet: 0.05, opus: 0.3, fable: 0.05 };
  const classification: ClassifyResult = { choice: "haiku", confidence: 0.6, probabilities };
  const margin = probabilities.haiku - probabilities.opus;
  const opus = state({ currentTier: "opus" });
  assert.equal(decideOn(classification, opus, currentMessages, DEFAULT_PRICING, thresholdAt(margin)).kind, "held", "exactly on the threshold");
  assert.equal(decideOn(classification, opus, currentMessages, DEFAULT_PRICING, thresholdAt(margin + EPS)).kind, "held", "just under it");
  assert.equal(decideOn(classification, opus, currentMessages, DEFAULT_PRICING, thresholdAt(margin - EPS)).kind, "downgraded", "just over it");
});

test("equal margins prefer the downgrade, never the upgrade", () => {
  // Haiku and opus are equally far above sonnet; the cheaper move wins the tie.
  const classification: ClassifyResult = { choice: "haiku", confidence: 0.4, probabilities: { haiku: 0.4, sonnet: 0.2, opus: 0.4, fable: 0 } };
  const decision = decideOn(classification, midSession(), sameHistory, DEFAULT_PRICING, DEFAULT_LIMITS);
  assert.equal(decision.kind, "downgraded");
  assert.equal(decision.kind === "downgraded" && decision.to, "haiku");
  // And one hair more for opus tips it to the upgrade.
  const tipped: ClassifyResult = { ...classification, probabilities: { haiku: 0.4, sonnet: 0.2, opus: 0.4 + 1e-6, fable: 0 } };
  assert.notEqual(decideOn(tipped, midSession(), sameHistory, DEFAULT_PRICING, DEFAULT_LIMITS).kind, "downgraded");
});

test("a downgrade is taken when it pays back in exactly the assumed number of turns, and not one hair more", () => {
  // Opus to sonnet is the shallow drop whose break-even is a few turns.
  const classification: ClassifyResult = { choice: "sonnet", confidence: 0.7, probabilities: { haiku: 0, sonnet: 0.7, opus: 0.3, fable: 0 } };
  const opus = state({ currentTier: "opus" });
  const turns = breakEvenTurns(opus.lastPrefixTokens, opus.lastNewTokens, opus.lastOutputTokens, "opus", "sonnet", DEFAULT_PRICING);
  assert.ok(Number.isFinite(turns) && turns > 0, `the case needs a real break-even, got ${turns}`);
  const at = (assumed: number) => decideOn(classification, opus, currentMessages, DEFAULT_PRICING, { ...DEFAULT_LIMITS, stickyAssumption: assumed });
  assert.equal(at(turns).kind, "downgraded", "exactly the assumed turns");
  assert.equal(at(turns * (1 + EPS)).kind, "downgraded", "a hair under");
  assert.equal(at(turns * (1 - 1e-6)).kind, "held", "a hair over");
});

test("an automatic upgrade needs confidence of at least the threshold: exactly on it counts", () => {
  const at = (confidence: number) => decideOn(hardTurn(confidence), midSession(), sameHistory, DEFAULT_PRICING, { ...DEFAULT_LIMITS, upgradeConfidence: 0.9 }).kind;
  assert.equal(at(0.9), "upgraded");
  assert.equal(at(0.9 - EPS), "upgrade-suggested");
  assert.equal(at(0.9 + EPS), "upgraded");
  // The extremes of the setting: 0 upgrades on any confidence, 1 only on certainty.
  const always = { ...DEFAULT_LIMITS, upgradeConfidence: 0 };
  // 0.6 keeps the margin over sonnet (0.2) above the margin threshold, so only the confidence rule is in play.
  assert.equal(decideOn(hardTurn(0.6), midSession(), sameHistory, DEFAULT_PRICING, always).kind, "upgraded");
  assert.equal(decideOn(hardTurn(0.6), midSession(), sameHistory, DEFAULT_PRICING, { ...DEFAULT_LIMITS, upgradeConfidence: 0.9 }).kind, "upgrade-suggested", "and 0.9 would not have gone ahead");
  const never = { ...DEFAULT_LIMITS, upgradeConfidence: 1 };
  assert.equal(decideOn(hardTurn(0.999), midSession(), sameHistory, DEFAULT_PRICING, never).kind, "upgrade-suggested");
});

test("an automatic upgrade costing exactly the cap is still run; one hair more is only suggested", () => {
  const priced = decideOn(hardTurn(0.95), midSession(), sameHistory, DEFAULT_PRICING, { ...DEFAULT_LIMITS, upgradeMode: "suggest" });
  assert.equal(priced.kind, "upgrade-suggested");
  const cost = priced.kind === "upgrade-suggested" ? priced.estimatedCostUsd : NaN;
  assert.ok(cost > 0, "the case needs a real cost");
  const at = (cap: number) => decideOn(hardTurn(0.95), midSession(), sameHistory, DEFAULT_PRICING, { ...DEFAULT_LIMITS, upgradeMaxCostUsd: cap }).kind;
  assert.equal(at(cost), "upgraded");
  assert.equal(at(cost * (1 + 1e-6)), "upgraded");
  assert.equal(at(cost * (1 - 1e-6)), "upgrade-suggested");
  assert.equal(at(0), "upgrade-suggested", "a cap of zero never pays for a rebuild");
});

test("on a reset the confidence floor is inclusive and the margin threshold is strict", () => {
  const resetState = state({ currentTier: "sonnet", lastMark: markMessages([]) });
  const probabilities = { haiku: 0.6, sonnet: 0.2, opus: 0.1, fable: 0.1 };
  const margin = probabilities.haiku - probabilities.sonnet;
  const decideReset = (confidence: number, limits: Partial<typeof DEFAULT_LIMITS>) =>
    decideOn({ choice: "haiku", confidence, probabilities }, resetState, currentMessages, DEFAULT_PRICING, { ...DEFAULT_LIMITS, ...limits }).kind;

  // Confidence floor: exactly on it goes ahead, just under holds.
  const open = { marginThreshold: 0, resetConfidenceFloor: 0.5 };
  assert.equal(decideReset(0.5, open), "downgraded-on-reset");
  assert.equal(decideReset(0.5 - EPS, open), "held");

  // Margin threshold: exactly on it holds, just over goes ahead.
  const confident = { resetConfidenceFloor: 0 };
  assert.equal(decideReset(0.9, { ...confident, marginThreshold: margin }), "held");
  assert.equal(decideReset(0.9, { ...confident, marginThreshold: margin + EPS }), "held");
  assert.equal(decideReset(0.9, { ...confident, marginThreshold: margin - EPS }), "downgraded-on-reset");
});

test("on a reset the answer is clamped to the floor tier, and the floor tier itself is allowed", () => {
  const resetState = state({ currentTier: "opus", lastMark: markMessages([]) });
  const wantsHaiku: ClassifyResult = { choice: "haiku", confidence: 0.9, probabilities: { haiku: 0.9, sonnet: 0.05, opus: 0.03, fable: 0.02 } };
  const decideWith = (minTier: "haiku" | "sonnet" | "opus") =>
    decideOn(wantsHaiku, resetState, currentMessages, DEFAULT_PRICING, { ...DEFAULT_LIMITS, minTier, marginThreshold: 0, resetConfidenceFloor: 0 });
  assert.deepEqual(decideWith("haiku"), { kind: "downgraded-on-reset", to: "haiku" });
  assert.deepEqual(decideWith("sonnet"), { kind: "downgraded-on-reset", to: "sonnet" }, "held at the floor, not below it");
  assert.equal(decideWith("opus").kind, "held", "the floor is where it already is, so there is nothing to do");
});

test("envNumber: zero and negative values are real values, not missing ones", () => {
  for (const [raw, expected] of [["0", 0], ["-0.5", -0.5], ["1e-3", 0.001], [" 7 ", 7]] as const) {
    process.env.ROUTER_TEST_NUMBER = raw;
    try {
      assert.equal(envNumber("ROUTER_TEST_NUMBER", 99), expected, JSON.stringify(raw));
    } finally {
      delete process.env.ROUTER_TEST_NUMBER;
    }
  }
});

// The default rule: upgrade first when the chance the current tier is wrong,
// times what a miss costs, outweighs what a needless upgrade costs.
const costsOf = (s: ConversationState) => ({
  ...turnCosts(s.lastPrefixTokens, s.lastNewTokens, s.lastOutputTokens, s.currentTier, "opus", DEFAULT_PRICING),
  rebuildUsd: rebuildCost(s.lastPrefixTokens + s.lastNewTokens + s.lastOutputTokens, s.currentTier, "opus", DEFAULT_PRICING),
});
// The chance at which the two sides are equal, for a given miss cost.
const evenAt = (s: ConversationState, missCostUsd: number) => {
  const { stayUsd, premiumUsd, rebuildUsd } = costsOf(s);
  const needless = rebuildUsd + premiumUsd;
  return needless / (stayUsd + missCostUsd + needless);
};
const atChance = (p: number, s: ConversationState, limits = DEFAULT_LIMITS) => decideOn(hardTurn(p), s, sameHistory, DEFAULT_PRICING, limits).kind;

// A large conversation: the rebuild is dear enough that the cost rule, not the margin rule, decides.
const large = () => midSession({ lastPrefixTokens: 150_000 });

test("by default an upgrade runs first only when the chance it is needed outweighs its cost: exactly even is not enough", () => {
  const s = large();
  const even = evenAt(s, DEFAULT_LIMITS.upgradeMissCostUsd);
  assert.ok(even > 0.6 && even < 1, `the case needs a chance that clears the margin rule, got ${even}`);
  assert.equal(atChance(even + EPS, s), "upgraded");
  assert.equal(atChance(even - EPS, s), "upgrade-suggested");
});

test("the default miss cost is a quarter of a dollar", () => {
  assert.equal(DEFAULT_LIMITS.upgradeMissCostUsd, 0.25);
  assert.equal(DEFAULT_LIMITS.upgradeConfidence, null);
});

test("a bigger conversation needs a surer classifier, because its rebuild costs more", () => {
  const small = midSession({ lastPrefixTokens: 20_000 });
  const limits = { ...DEFAULT_LIMITS, upgradeMissCostUsd: 0.05, upgradeMaxCostUsd: 100 };
  const smallEven = evenAt(small, 0.05);
  const largeEven = evenAt(large(), 0.05);
  assert.ok(smallEven > 0.6 && smallEven < largeEven, `${smallEven} ${largeEven}`);
  const between = (smallEven + largeEven) / 2;
  assert.equal(atChance(between, small, limits), "upgraded");
  assert.equal(atChance(between, large(), limits), "upgrade-suggested");
});

test("a higher miss cost makes the router upgrade at a lower chance; zero asks tokens alone to pay for it", () => {
  const s = large();
  const eager = { ...DEFAULT_LIMITS, upgradeMissCostUsd: 0.5 };
  const tokensOnly = { ...DEFAULT_LIMITS, upgradeMissCostUsd: 0 };
  const eagerEven = evenAt(s, 0.5);
  const tokensEven = evenAt(s, 0);
  assert.ok(eagerEven > 0.56 && eagerEven < evenAt(s, 0.25) && evenAt(s, 0.25) < tokensEven && tokensEven < 1);
  assert.equal(atChance(eagerEven + EPS, s, eager), "upgraded");
  assert.equal(atChance(eagerEven - EPS, s, eager), "upgrade-suggested");
  assert.equal(atChance(tokensEven + EPS, s, tokensOnly), "upgraded");
  assert.equal(atChance(tokensEven - EPS, s, tokensOnly), "upgrade-suggested");
});

test("the chance counts every tier above the current one, including one the router may not use", () => {
  const s = large();
  const even = evenAt(s, 0.25);
  const opus = even - 0.1;
  const limits = { ...DEFAULT_LIMITS, maxTier: "opus" as const };
  const withFable: ClassifyResult = { choice: "opus", confidence: opus, probabilities: { haiku: 0, sonnet: 1 - opus - 0.2, opus, fable: 0.2 } };
  const opusOnly: ClassifyResult = { choice: "opus", confidence: opus, probabilities: { haiku: 0, sonnet: 1 - opus, opus, fable: 0 } };
  const upgraded = decideOn(withFable, s, sameHistory, DEFAULT_PRICING, limits);
  assert.equal(upgraded.kind, "upgraded");
  assert.equal(upgraded.kind === "upgraded" && upgraded.to, "opus");
  assert.equal(decideOn(opusOnly, s, sameHistory, DEFAULT_PRICING, limits).kind, "upgrade-suggested");
});

test("the rebuild cap still applies to the cost rule, and so do suggest mode and a pinned model", () => {
  const s = large();
  const certain = 0.999;
  assert.equal(atChance(certain, s), "upgraded");
  assert.equal(atChance(certain, s, { ...DEFAULT_LIMITS, upgradeMaxCostUsd: 0 }), "upgrade-suggested");
  assert.equal(atChance(certain, s, { ...DEFAULT_LIMITS, upgradeMode: "suggest" }), "upgrade-suggested");
  assert.equal(atChance(certain, midSession({ pinnedByUser: true, lastPrefixTokens: 150_000 })), "upgrade-suggested");
});

test("upgradePaysOff: a sure miss pays whatever the rebuild costs; a sure hit never does", () => {
  assert.equal(upgradePaysOff(1, 0, 0.01, 100, 100), true);
  assert.equal(upgradePaysOff(0, 1000, 1000, 0, 0), false);
  assert.equal(upgradePaysOff(0.5, 0, 1, 1, 0), false, "exactly even");
});
