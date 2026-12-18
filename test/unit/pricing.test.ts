import { test } from "node:test";
import assert from "node:assert/strict";
import { computeCostUsd, DEFAULT_PRICING, tierForModel } from "../../src/pricing.js";
import type { Tier } from "../../src/types.js";

test("tierForModel resolves a configured model alias back to its tier", () => {
  const model = DEFAULT_PRICING.modelAlias.haiku;
  assert.equal(tierForModel(DEFAULT_PRICING, model), "haiku");
});

test("tierForModel returns null for an unknown model string", () => {
  assert.equal(tierForModel(DEFAULT_PRICING, "not-a-real-model"), null);
});

test("resolves a tier from dated and vendor-prefixed model ids", () => {
  const cases: [string, Tier | null][] = [
    ["claude-sonnet-5", "sonnet"],
    ["claude-sonnet-5-20250929", "sonnet"],
    ["claude-opus-5-20260101", "opus"],
    ["claude-3-5-haiku-20241022", "haiku"],
    ["claude-fable-5-1", "fable"],
    ["us.anthropic.claude-opus-5-v1:0", "opus"],
    ["gpt-4o", null],
    ["", null],
  ];
  for (const [model, expected] of cases) {
    assert.equal(tierForModel(DEFAULT_PRICING, model), expected, model);
  }
});

test("an explicit alias wins over the name-based patterns", () => {
  const pricing = {
    ...DEFAULT_PRICING,
    modelAlias: { ...DEFAULT_PRICING.modelAlias, haiku: "claude-sonnet-5-cheap-preview" },
  };
  assert.equal(tierForModel(pricing, "claude-sonnet-5-cheap-preview"), "haiku");
});

test("the default model names are the current generation", () => {
  assert.deepEqual(DEFAULT_PRICING.modelAlias, {
    haiku: "claude-haiku-5-5",
    sonnet: "claude-sonnet-5-5",
    opus: "claude-opus-5-5",
    fable: "claude-fable-5-2",
  });
});

// Per million tokens: input, output, 5-minute cache write, cache read. Cache
// reads are not one tenth of input on every model.
test("the default rates are the current published prices", () => {
  const expected = {
    haiku: [0.1, 0.5, 0.125, 0.01],
    sonnet: [2, 10, 2.5, 0.1],
    opus: [4, 20, 5, 0.2],
    fable: [8, 40, 10, 0.2],
  } as const;
  for (const tier of ["haiku", "sonnet", "opus", "fable"] as const) {
    const r = DEFAULT_PRICING.rates[tier];
    const [input, output, write, read] = expected[tier];
    assert.deepEqual([r.inputPerMTok, r.outputPerMTok, r.cacheWritePerMTok, r.cacheReadPerMTok], [input, output, write, read], tier);
  }
});

test("a Haiku prompt over 100k tokens, cache included, is priced at the long-prompt rates", () => {
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} vs ${b}`);
  // Exactly 100,000 is still the base tier.
  near(computeCostUsd(DEFAULT_PRICING, "haiku", 0, 1000, 0, 100_000), (100_000 * 0.01 + 1000 * 0.5) / 1e6);
  // Over it, the whole request moves to the long-prompt rates.
  near(computeCostUsd(DEFAULT_PRICING, "haiku", 0, 1000, 0, 150_000), (150_000 * 0.05 + 1000 * 2.5) / 1e6);
  // Reads, writes and uncached input all count toward the prompt length.
  near(
    computeCostUsd(DEFAULT_PRICING, "haiku", 10, 0, 60_000, 50_000),
    (10 * 0.5 + 60_000 * 0.625 + 50_000 * 0.05) / 1e6
  );
});

test("only Haiku has a long-prompt tier", () => {
  const cost = computeCostUsd(DEFAULT_PRICING, "sonnet", 0, 0, 0, 500_000);
  assert.ok(Math.abs(cost - (500_000 * 0.1) / 1e6) < 1e-12);
});
