import type { PricingConfig, Tier, TokenRates } from "./types.js";

// Source: Anthropic's pricing page and models overview, 2026-12-30, current
// generation, USD per million tokens. Cache writes are the 5-minute rate, 1.25x
// input; cache reads are a different fraction of input on each model (Sonnet 5.6/5.5
// and Opus 5.6/5.5 are 0.05x, Fable 5.2 is 0.025x, Haiku 5.5 is 0.1x), so they are
// stated, not derived. The pricing page prices 5.6 and 5.5 alike for Sonnet and Opus.
// Verify against current pricing before trusting real spend numbers - there is
// no pricing API, see README.
function rates(inputPerMTok: number, outputPerMTok: number, cacheReadPerMTok: number): TokenRates {
  return { inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok: inputPerMTok * 1.25 };
}

/** When the prices below were last compared with Anthropic's pricing page. */
export const PRICES_CHECKED = "2026-12-30";
const MAX_PRICE_AGE_DAYS = 90;

/** The model each tier's prices are for, by the version in its name. */
const PRICED_MODELS: Record<Tier, RegExp> = {
  haiku: /haiku-5-5/i,
  sonnet: /sonnet-5-[56]/i,
  opus: /opus-5-[56]/i,
  fable: /fable-5-2/i,
};

/** A reminder when the table has not been checked for a while, otherwise null. */
export function stalePriceWarning(now: Date = new Date()): string | null {
  const days = Math.floor((now.getTime() - new Date(`${PRICES_CHECKED}T00:00:00Z`).getTime()) / 86_400_000);
  if (days <= MAX_PRICE_AGE_DAYS) return null;
  return (
    `prices were last checked on ${PRICES_CHECKED} (${days} days ago), so cost and savings figures may be off; ` +
    `compare src/pricing.ts with Anthropic's pricing page`
  );
}

export function warnIfPricesStale(now: Date = new Date(), write: (line: string) => void = console.warn): void {
  const warning = stalePriceWarning(now);
  if (warning) write(`tierwise: ${warning}`);
}

/** Says so when a model is priced as its tier but is not the version the prices
 * are for. A new release is the likeliest way for the table to be out of date. */
export function unfamiliarModelNote(pricing: PricingConfig, model: string, tier: Tier): string | null {
  if (model === pricing.modelAlias[tier] || PRICED_MODELS[tier].test(model)) return null;
  return (
    `${model} is priced as ${tier} using the rates for ${pricing.modelAlias[tier]}, ` +
    `so its costs may be off (prices checked ${PRICES_CHECKED})`
  );
}

export const DEFAULT_PRICING: PricingConfig = {
  rates: {
    haiku: { ...rates(0.1, 0.5, 0.01), longPrompt: { aboveTokens: 100_000, ...rates(0.5, 2.5, 0.05) } },
    sonnet: rates(2, 10, 0.1),
    opus: rates(4, 20, 0.2),
    fable: rates(8, 40, 0.2),
  },
  modelAlias: {
    haiku: process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? "claude-haiku-5-5",
    sonnet: process.env.ANTHROPIC_DEFAULT_SONNET_MODEL ?? "claude-sonnet-5-6",
    opus: process.env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? "claude-opus-5-6",
    fable: process.env.ANTHROPIC_DEFAULT_FABLE_MODEL ?? "claude-fable-5-2",
  },
};

// A model ID is a tier name embedded in a longer, versioned string:
// `claude-opus-5-20260101`, `claude-3-5-haiku-20241022`,
// `us.anthropic.claude-sonnet-5-v1:0`. Exact equality matched only the
// bare aliases, so every real request from Claude Code resolved to null
// and the caller's `?? "sonnet"` fallback quietly took over - which in
// live mode rewrote Opus sessions to Sonnet and logged them as `held`.
const TIER_PATTERNS: ReadonlyArray<readonly [Tier, RegExp]> = [
  ["fable", /(^|[^a-z0-9])fable([^a-z0-9]|$)/],
  ["opus", /(^|[^a-z0-9])opus([^a-z0-9]|$)/],
  ["sonnet", /(^|[^a-z0-9])sonnet([^a-z0-9]|$)/],
  ["haiku", /(^|[^a-z0-9])haiku([^a-z0-9]|$)/],
];

export function tierForModel(pricing: PricingConfig, model: unknown): Tier | null {
  if (typeof model !== "string" || model.length === 0) return null;
  // An exact alias wins over the patterns: it is the operator's own
  // mapping, and ANTHROPIC_DEFAULT_*_MODEL may deliberately point a tier
  // at a model whose name says otherwise.
  for (const [tier, alias] of Object.entries(pricing.modelAlias) as [Tier, string][]) {
    if (alias === model) return tier;
  }
  const normalized = model.toLowerCase();
  for (const [tier, pattern] of TIER_PATTERNS) {
    if (pattern.test(normalized)) return tier;
  }
  return null;
}

/**
 * The one place that turns token counts into a dollar cost. `breakEven.ts`
 * used to duplicate this arithmetic in its own `turnCost` helper (with a
 * `cacheField` parameter picking read vs. write) - same formula, two
 * places to get subtly out of sync.
 */
export function computeCostUsd(
  pricing: PricingConfig,
  tier: Tier,
  inputTokens: number,
  outputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number
): number {
  const tierRates = pricing.rates[tier];
  const promptTokens = inputTokens + cacheCreationTokens + cacheReadTokens;
  const rates =
    tierRates.longPrompt && promptTokens > tierRates.longPrompt.aboveTokens ? tierRates.longPrompt : tierRates;
  return (
    (inputTokens * rates.inputPerMTok +
      outputTokens * rates.outputPerMTok +
      cacheCreationTokens * rates.cacheWritePerMTok +
      cacheReadTokens * rates.cacheReadPerMTok) /
    1_000_000
  );
}
