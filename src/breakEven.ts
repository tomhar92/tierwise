import { computeCostUsd } from "./pricing.js";
import type { PricingConfig, Tier } from "./types.js";

export function switchTax(
  lastPrefixTokens: number,
  lastNewTokens: number,
  lastOutputTokens: number,
  currentTier: Tier,
  candidateTier: Tier,
  pricing: PricingConfig
): number {
  // Switching pays the candidate tier's cache-*write* rate on the prefix
  // (the cache is being rebuilt from scratch on the new model).
  const switchTurnCost = computeCostUsd(
    pricing,
    candidateTier,
    lastNewTokens,
    lastOutputTokens,
    lastPrefixTokens,
    0
  );
  // Staying keeps hitting the cache: current tier's *read* rate.
  const stayTurnCost = computeCostUsd(
    pricing,
    currentTier,
    lastNewTokens,
    lastOutputTokens,
    0,
    lastPrefixTokens
  );
  return switchTurnCost - stayTurnCost;
}

export function breakEvenTurns(
  lastPrefixTokens: number,
  lastNewTokens: number,
  lastOutputTokens: number,
  currentTier: Tier,
  candidateTier: Tier,
  pricing: PricingConfig
): number {
  const tax = switchTax(
    lastPrefixTokens,
    lastNewTokens,
    lastOutputTokens,
    currentTier,
    candidateTier,
    pricing
  );
  const stayTurnCost = computeCostUsd(
    pricing,
    currentTier,
    lastNewTokens,
    lastOutputTokens,
    0,
    lastPrefixTokens
  );
  const candidateSteadyCost = computeCostUsd(
    pricing,
    candidateTier,
    lastNewTokens,
    lastOutputTokens,
    0,
    lastPrefixTokens
  );
  const perTurnSavings = stayTurnCost - candidateSteadyCost;
  if (perTurnSavings <= 0) return Infinity;
  // A switch that is already cheaper on the turn it happens (the output price
  // gap can outweigh the rebuild) pays back at once.
  return Math.max(0, tax / perTurnSavings);
}

/** What moving the conversation's history to another tier costs once: writing it
 * to that tier's cache instead of reading it from the current one's. Unlike
 * `switchTax` it leaves out the difference in the turn's own input and output
 * prices, so a long previous reply does not make the move look expensive. */
export function rebuildCost(
  historyTokens: number,
  currentTier: Tier,
  candidateTier: Tier,
  pricing: PricingConfig
): number {
  return (
    computeCostUsd(pricing, candidateTier, 0, 0, historyTokens, 0) -
    computeCostUsd(pricing, currentTier, 0, 0, 0, historyTokens)
  );
}

/** What one more turn costs where the conversation is now (reading its cache),
 * and how much more the same turn would cost on a pricier tier once that tier's
 * cache is warm. The first is what is wasted when the current tier turns out to
 * be the wrong one; the second is paid when the upgrade was not needed. */
export function turnCosts(
  lastPrefixTokens: number,
  lastNewTokens: number,
  lastOutputTokens: number,
  currentTier: Tier,
  candidateTier: Tier,
  pricing: PricingConfig
): { stayUsd: number; premiumUsd: number } {
  const stayUsd = computeCostUsd(pricing, currentTier, lastNewTokens, lastOutputTokens, 0, lastPrefixTokens);
  const candidateUsd = computeCostUsd(pricing, candidateTier, lastNewTokens, lastOutputTokens, 0, lastPrefixTokens);
  return { stayUsd, premiumUsd: Math.max(0, candidateUsd - stayUsd) };
}

/** Whether upgrading before the turn runs is worth it, given the chance `p` that
 * the current tier is the wrong one. If it is, staying wastes the turn
 * (`wastedTurnUsd`) and what a miss costs you beyond tokens (`missCostUsd`);
 * the rebuild is paid either way. If it is not, upgrading wasted the rebuild and
 * the pricier turn. Exactly even is not worth the spend. */
export function upgradePaysOff(
  p: number,
  missCostUsd: number,
  wastedTurnUsd: number,
  rebuildUsd: number,
  premiumUsd: number
): boolean {
  return p * (wastedTurnUsd + missCostUsd) > (1 - p) * (rebuildUsd + premiumUsd);
}
