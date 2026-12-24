import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_LIMITS, type PolicyLimits } from "../../src/policy.js";

const thresholdsFixture = fileURLToPath(
  new URL("./fixtures/policy-thresholds.ts", import.meta.url)
);

/** The shell this runs in may have its own ROUTER_* or TIERWISE_* settings exported; a test of the defaults must not see them. */
function withoutRouterSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^(ROUTER_|TIERWISE_)/.test(key)));
}

function readThresholds(env: Record<string, string> = {}): { MARGIN_THRESHOLD: number; STICKY_ASSUMPTION: number; DEFAULT_LIMITS: PolicyLimits } {
  const output = execFileSync(process.execPath, ["--import", "tsx", thresholdsFixture], {
    encoding: "utf8",
    env: { ...withoutRouterSettings(process.env), ...env },
  });
  return JSON.parse(output);
}

test("MARGIN_THRESHOLD/STICKY_ASSUMPTION default to 0.1/3 with no env override", () => {
  const thresholds = readThresholds();
  assert.equal(thresholds.MARGIN_THRESHOLD, 0.1);
  assert.equal(thresholds.STICKY_ASSUMPTION, 3);
});

test("MARGIN_THRESHOLD/STICKY_ASSUMPTION pick up ROUTER_MARGIN_THRESHOLD/ROUTER_STICKY_ASSUMPTION", () => {
  const thresholds = readThresholds({
    ROUTER_MARGIN_THRESHOLD: "0.25",
    ROUTER_STICKY_ASSUMPTION: "5",
  });
  assert.equal(thresholds.MARGIN_THRESHOLD, 0.25);
  assert.equal(thresholds.STICKY_ASSUMPTION, 5);
});

test("DEFAULT_LIMITS picks up ROUTER_MAX_TIER and ROUTER_RESET_CONFIDENCE_FLOOR", () => {
  const thresholds = readThresholds({
    ROUTER_MAX_TIER: "opus",
    ROUTER_RESET_CONFIDENCE_FLOOR: "0.7",
  });
  assert.equal(thresholds.DEFAULT_LIMITS.maxTier, "opus");
  assert.equal(thresholds.DEFAULT_LIMITS.resetConfidenceFloor, 0.7);
});

test("DEFAULT_LIMITS default to the full tier range, a 0.5 reset floor, and ignore the shell's own settings", () => {
  const defaults = readThresholds().DEFAULT_LIMITS;
  assert.equal(defaults.minTier, "haiku");
  assert.equal(defaults.maxTier, "fable");
  assert.equal(defaults.resetConfidenceFloor, 0.5);
  assert.equal(defaults.marginThreshold, 0.1);
  assert.equal(defaults.stickyAssumption, 3);
  const set = readThresholds({ ROUTER_MIN_TIER: "sonnet", ROUTER_MAX_TIER: "opus", ROUTER_RESET_CONFIDENCE_FLOOR: "0.7" }).DEFAULT_LIMITS;
  assert.equal(set.minTier, "sonnet");
  assert.equal(set.maxTier, "opus");
  assert.equal(set.resetConfidenceFloor, 0.7);
});

test("DEFAULT_LIMITS upgrade settings default to auto, decided by cost with a $0.25 miss cost and a $1 rebuild cap, and read the environment", () => {
  const defaults = readThresholds().DEFAULT_LIMITS;
  assert.equal(defaults.upgradeMode, "auto");
  assert.equal(defaults.upgradeConfidence, null);
  assert.equal(defaults.upgradeMissCostUsd, 0.25);
  assert.equal(defaults.upgradeMaxCostUsd, 1);
  const set = readThresholds({
    ROUTER_UPGRADE_MODE: "suggest",
    ROUTER_UPGRADE_CONFIDENCE: "0.95",
    ROUTER_UPGRADE_MISS_COST_USD: "0.75",
    ROUTER_UPGRADE_MAX_COST_USD: "0.25",
  }).DEFAULT_LIMITS;
  assert.equal(set.upgradeMode, "suggest");
  assert.equal(set.upgradeConfidence, 0.95);
  assert.equal(set.upgradeMissCostUsd, 0.75);
  assert.equal(set.upgradeMaxCostUsd, 0.25);
  });

test("any invalid upgrade setting turns automatic upgrades off rather than spending on a guess", () => {
  const invalid: Record<string, string>[] = [
    { ROUTER_UPGRADE_MODE: "off" },
    { ROUTER_UPGRADE_MODE: "sugest" },
    { ROUTER_UPGRADE_MAX_COST_USD: "$0.25" },
    { ROUTER_UPGRADE_MAX_COST_USD: "-1" },
    { ROUTER_UPGRADE_MISS_COST_USD: "-0.1" },
    { ROUTER_UPGRADE_MISS_COST_USD: "a quarter" },
    { ROUTER_UPGRADE_CONFIDENCE: "-1" },
    { ROUTER_UPGRADE_CONFIDENCE: "95" },
    { ROUTER_UPGRADE_CONFIDENCE: "high" },
  ];
  for (const env of invalid) {
    assert.equal(readThresholds(env).DEFAULT_LIMITS.upgradeMode, "suggest", JSON.stringify(env));
  }
});

