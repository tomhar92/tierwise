import { TIER_ORDER, type ClassifyResult, type ConversationState, type Decision, type PricingConfig, type Tier } from "./types.js";
import { computeMargins } from "./margins.js";
import { breakEvenTurns, rebuildCost, turnCosts, upgradePaysOff } from "./breakEven.js";
import { invalidUpgradeSettings } from "./config.js";

export function envNumber(name: string, fallback: number): number {
  // Trimmed and checked for emptiness *before* Number(): Number(" ") is 0,
  // so an untrimmed whitespace-only value (a stray trailing space from a
  // copy-pasted .env line, an empty template substitution, ...) would
  // otherwise silently become a real, very-different threshold (0) rather
  // than falling back.
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function envTier(name: string, fallback: Tier): Tier {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return (TIER_ORDER as readonly string[]).includes(raw) ? (raw as Tier) : fallback;
}

/** A number that is only in effect when it is set to something readable. */
export function envOptionalNumber(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export type UpgradeMode = "auto" | "suggest";

export function envChoice<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = process.env[name]?.trim().toLowerCase();
  return raw && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

export interface PolicyLimits {
  marginThreshold: number;
  stickyAssumption: number;
  minTier: Tier;
  maxTier: Tier;
  resetConfidenceFloor: number;
  /** `auto` runs a mid-session upgrade on this turn when the classifier is sure
   * enough; `suggest` only ever offers it after the reply. */
  upgradeMode: UpgradeMode;
  /** A fixed classifier confidence an automatic upgrade needs. Null (the default)
   * means decide by cost instead: upgrade when the chance the current tier is
   * wrong, times what a miss costs, outweighs the cost of a needless upgrade. */
  upgradeConfidence: number | null;
  /** What a turn that misses costs you beyond its tokens (your time, a retry, a
   * worse answer), in dollars. Higher makes the router upgrade more readily. */
  upgradeMissCostUsd: number;
  /** An upgrade whose one-time cache rebuild costs more than this stays a suggestion. */
  upgradeMaxCostUsd: number;
}

export const MARGIN_THRESHOLD = envNumber("ROUTER_MARGIN_THRESHOLD", 0.1);
export const STICKY_ASSUMPTION = envNumber("ROUTER_STICKY_ASSUMPTION", 3);

export const DEFAULT_LIMITS: PolicyLimits = {
  marginThreshold: MARGIN_THRESHOLD,
  stickyAssumption: STICKY_ASSUMPTION,
  minTier: envTier("ROUTER_MIN_TIER", "haiku"),
  maxTier: envTier("ROUTER_MAX_TIER", "fable"),
  resetConfidenceFloor: envNumber("ROUTER_RESET_CONFIDENCE_FLOOR", 0.5),
  // A setting that cannot be read as written must not spend money on a guess.
  upgradeMode: invalidUpgradeSettings(process.env).length
    ? "suggest"
    : envChoice("ROUTER_UPGRADE_MODE", ["auto", "suggest"] as const, "auto"),
  upgradeConfidence: envOptionalNumber("ROUTER_UPGRADE_CONFIDENCE"),
  upgradeMissCostUsd: envNumber("ROUTER_UPGRADE_MISS_COST_USD", 0.25),
  upgradeMaxCostUsd: envNumber("ROUTER_UPGRADE_MAX_COST_USD", 1),
};

function clampTier(tier: Tier, limits: PolicyLimits): Tier {
  const index = TIER_ORDER.indexOf(tier);
  const low = TIER_ORDER.indexOf(limits.minTier);
  const high = TIER_ORDER.indexOf(limits.maxTier);
  if (index < low) return limits.minTier;
  if (index > high) return limits.maxTier;
  return tier;
}

/** The chance the current tier is the wrong one: the classifier's probability on
 * every tier above it. A tier the router may not use still means this one is too
 * low, so it counts. */
function chanceCurrentTierIsTooLow(classification: ClassifyResult, current: Tier): number {
  return TIER_ORDER.slice(TIER_ORDER.indexOf(current) + 1).reduce((sum, tier) => sum + classification.probabilities[tier], 0);
}

function worthUpgradingFirst(
  classification: ClassifyResult,
  state: ConversationState,
  to: Tier,
  rebuildUsd: number,
  pricing: PricingConfig,
  limits: PolicyLimits
): boolean {
  // A fixed threshold someone set on purpose keeps meaning what it said.
  if (limits.upgradeConfidence !== null) return classification.confidence >= limits.upgradeConfidence;
  const { stayUsd, premiumUsd } = turnCosts(
    state.lastPrefixTokens, state.lastNewTokens, state.lastOutputTokens, state.currentTier, to, pricing
  );
  const p = chanceCurrentTierIsTooLow(classification, state.currentTier);
  return upgradePaysOff(p, limits.upgradeMissCostUsd, stayUsd, rebuildUsd, premiumUsd);
}

export function decide(
  classification: ClassifyResult,
  state: ConversationState,
  /** True when the cache behind this conversation is gone (a new session, `/clear`,
   * `/compact`, a rewind). The adapter for the client works that out from the
   * history; the policy only needs the answer. */
  isReset: boolean,
  pricing: PricingConfig,
  limits: PolicyLimits = DEFAULT_LIMITS
): Decision {

  if (isReset) {
    // A reset is a free window - the cache is being rebuilt anyway - but
    // "free to switch" is not "switch on any signal". Taking the raw
    // argmax here let a 0.34/0.33 split park a fresh session on the most
    // expensive tier for the rest of its life, since a later downgrade
    // still has to clear the break-even test.
    const to = clampTier(classification.choice, limits);
    if (to === state.currentTier) return { kind: "held" };
    if (classification.confidence < limits.resetConfidenceFloor) return { kind: "held" };
    // The margin for `to` specifically, not the strongest candidate's:
    // after clamping, `to` may not be the tier computeMargins would pick.
    const margin = classification.probabilities[to] - classification.probabilities[state.currentTier];
    if (!(margin > limits.marginThreshold)) return { kind: "held" };
    const isDowngrade = TIER_ORDER.indexOf(to) < TIER_ORDER.indexOf(state.currentTier);
    return isDowngrade ? { kind: "downgraded-on-reset", to } : { kind: "upgraded-on-reset", to };
  }

  const { downgradeCandidate, downgradeMargin, upgradeCandidate, upgradeMargin } =
    computeMargins(classification.probabilities, state.currentTier, { min: limits.minTier, max: limits.maxTier });

  const downgradeEligible = downgradeCandidate !== null && downgradeMargin > limits.marginThreshold;
  const upgradeEligible = upgradeCandidate !== null && upgradeMargin > limits.marginThreshold;

  if (!downgradeEligible && !upgradeEligible) {
    return { kind: "held" };
  }

  const preferDowngrade =
    downgradeEligible && (!upgradeEligible || downgradeMargin >= upgradeMargin);

  if (preferDowngrade) {
    // The user chose this model on purpose; a classifier opinion is not
    // enough to take it away.
    if (state.pinnedByUser) return { kind: "held" };
    const turns = breakEvenTurns(
      state.lastPrefixTokens,
      state.lastNewTokens,
      state.lastOutputTokens,
      state.currentTier,
      downgradeCandidate!,
      pricing
    );
    if (turns <= limits.stickyAssumption) {
      return { kind: "downgraded", to: downgradeCandidate!, breakEvenTurns: turns };
    }
    return { kind: "held" };
  }

  // The last turn's input and reply are part of the history by now.
  const estimatedCostUsd = rebuildCost(
    state.lastPrefixTokens + state.lastNewTokens + state.lastOutputTokens,
    state.currentTier,
    upgradeCandidate!,
    pricing
  );
  // The turn that triggered this is the one that needs the better model; a
  // suggestion shown after its reply cannot help it. So when upgrading first is
  // worth it, the turn runs upgraded. A pinned model is the user's own choice,
  // and is only ever offered the upgrade.
  if (
    limits.upgradeMode === "auto" &&
    !state.pinnedByUser &&
    estimatedCostUsd <= limits.upgradeMaxCostUsd &&
    worthUpgradingFirst(classification, state, upgradeCandidate!, estimatedCostUsd, pricing, limits)
  ) {
    return { kind: "upgraded", to: upgradeCandidate!, estimatedCostUsd };
  }
  return { kind: "upgrade-suggested", to: upgradeCandidate!, estimatedCostUsd };
}
