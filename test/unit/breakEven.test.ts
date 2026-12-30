import { test } from "node:test";
import assert from "node:assert/strict";
import { breakEvenTurns, switchTax } from "../../src/breakEven.js";
import { DEFAULT_PRICING } from "../../src/pricing.js";

test("worked example at current prices: opus -> sonnet needs ~4.3 turns to break even, 20k prefix / 1k new / 500 output", () => {
  // Tax: 0.057 on sonnet (20k written at $2.50) vs 0.018 on opus = 0.039.
  // Saving per turn: 0.018 on opus vs 0.009 steady on sonnet.
  const turns = breakEvenTurns(20_000, 1_000, 500, "opus", "sonnet", DEFAULT_PRICING);
  assert.ok(Math.abs(turns - 4.333) < 0.01, `expected ~4.33, got ${turns}`);
});

test("sonnet -> haiku is cheaper on the very turn it happens, so it pays back at once", () => {
  // Haiku's cache write is only slightly above sonnet's cache read, and its
  // output costs a twentieth: the rebuild is not a net cost.
  assert.ok(switchTax(20_000, 1_000, 500, "sonnet", "haiku", DEFAULT_PRICING) < 0);
  assert.equal(breakEvenTurns(20_000, 1_000, 500, "sonnet", "haiku", DEFAULT_PRICING), 0);
});

test("a steep price drop (opus -> haiku) pays back in well under one turn", () => {
  const turns = breakEvenTurns(20_000, 1_000, 500, "opus", "haiku", DEFAULT_PRICING);
  assert.ok(turns < 1, `expected well under 1, got ${turns}`);
});

test("returns Infinity when the candidate tier is not actually cheaper to read", () => {
  const turns = breakEvenTurns(20_000, 1_000, 500, "haiku", "sonnet", DEFAULT_PRICING);
  assert.equal(turns, Infinity);
});

test("switchTax for an upgrade is positive (spending more never pays for itself in cache terms)", () => {
  const tax = switchTax(20_000, 1_000, 500, "sonnet", "opus", DEFAULT_PRICING);
  assert.ok(Math.abs(tax - 0.105) < 0.0005, `expected ~0.105, got ${tax}`);
});
