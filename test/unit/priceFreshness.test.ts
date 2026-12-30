import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PRICING, PRICES_CHECKED, stalePriceWarning, unfamiliarModelNote, warnIfPricesStale } from "../../src/pricing.js";
import { reportMain } from "../../bin/report.js";
import { appendLedgerLine, type LedgerLine } from "../../src/ledger.js";

const daysAfterChecked = (days: number) => new Date(new Date(`${PRICES_CHECKED}T00:00:00Z`).getTime() + days * 86_400_000);

test("the date the prices were last checked is a real calendar day, and not one that has not happened yet", () => {
  assert.match(PRICES_CHECKED, /^\d{4}-\d{2}-\d{2}$/);
  const parsed = new Date(`${PRICES_CHECKED}T00:00:00Z`);
  // 2026-02-30 would parse to March 2, so round-tripping catches an impossible day.
  assert.equal(parsed.toISOString().slice(0, 10), PRICES_CHECKED);
  // A typo such as 2062 would make the table look fresh forever, and the staleness warning would never fire.
  assert.ok(parsed.getTime() <= Date.now(), `${PRICES_CHECKED} is in the future`);
});

test("prices up to 90 days old are not mentioned; older ones are, with the date and the age", () => {
  assert.equal(stalePriceWarning(daysAfterChecked(0)), null);
  assert.equal(stalePriceWarning(daysAfterChecked(90)), null);
  const warning = stalePriceWarning(daysAfterChecked(91));
  assert.match(warning ?? "", new RegExp(PRICES_CHECKED));
  assert.match(warning ?? "", /91 days/);
  assert.match(warning ?? "", /may be off/);
});

test("warnIfPricesStale writes exactly the warning, prefixed, once; nothing when fresh or on the last fresh day", () => {
  const lines: string[] = [];
  warnIfPricesStale(daysAfterChecked(5), (l) => lines.push(l));
  warnIfPricesStale(daysAfterChecked(90), (l) => lines.push(l));
  assert.equal(lines.length, 0);
  warnIfPricesStale(daysAfterChecked(91), (l) => lines.push(l));
  assert.deepEqual(lines, [`tierwise: ${stalePriceWarning(daysAfterChecked(91))}`]);
});

test("warnIfPricesStale goes to the console when no writer is given", () => {
  const warn = mock.method(console, "warn", (..._args: unknown[]) => {});
  try {
    warnIfPricesStale(daysAfterChecked(0));
    assert.equal(warn.mock.callCount(), 0);
    warnIfPricesStale(daysAfterChecked(120));
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /^tierwise: prices were last checked on /);
  } finally {
    warn.mock.restore();
  }
});

test("a model the table covers is familiar, whatever its date suffix or vendor prefix", () => {
  const covered: [string, "haiku" | "sonnet" | "opus" | "fable"][] = [
    ["claude-haiku-5-5", "haiku"],
    ["claude-sonnet-5-5", "sonnet"],
    ["claude-sonnet-5-5-20260401", "sonnet"],
    ["claude-sonnet-5-6", "sonnet"],
    ["anthropic.claude-opus-5-5-v1:0", "opus"],
    ["claude-opus-5-6", "opus"],
    ["claude-fable-5-2", "fable"],
  ];
  for (const [model, tier] of covered) assert.equal(unfamiliarModelNote(DEFAULT_PRICING, model, tier), null, model);
});

test("another version of a tier is flagged, naming the model and the one the prices are for", () => {
  for (const [model, tier] of [["claude-sonnet-5", "sonnet"], ["claude-opus-5-7", "opus"], ["claude-haiku-4-5", "haiku"]] as const) {
    const note = unfamiliarModelNote(DEFAULT_PRICING, model, tier);
    assert.match(note ?? "", new RegExp(model), model);
    assert.match(note ?? "", new RegExp(DEFAULT_PRICING.modelAlias[tier]), model);
    assert.match(note ?? "", /costs may be off/, model);
  }
});

test("the report says so when the prices it used are old", () => {
  const path = join(mkdtempSync(join(tmpdir(), "ledger-")), "l.jsonl");
  const entry: LedgerLine = {
    v: 2, ts: new Date().toISOString(), conversationKey: "conv-1",
    probabilities: { haiku: 0.25, sonnet: 0.25, opus: 0.25, fable: 0.25 }, confidence: 0.5,
    downgradeMargin: 0, upgradeMargin: 0, decision: "held", resetDetected: false,
    suggestedUpgradeTo: null, suggestedUpgradeCostUsd: null, actualModel: "claude-sonnet-5-5",
    actualTier: "sonnet", turnsOnCurrentTier: 1, inputTokens: 1, outputTokens: 1,
    cacheCreationTokens: 0, cacheReadTokens: 0, actualCostUsd: 0.01, counterfactualNoRoutingCostUsd: 0.01,
  };
  appendLedgerLine(path, entry);
  const out: string[] = [];
  const log = mock.method(console, "log", (...a: unknown[]) => void out.push(a.join(" ")));
  const previous = process.env.ROUTER_LEDGER_PATH;
  try {
    reportMain([path], daysAfterChecked(200));
    assert.ok(out.some((l) => /may be off/.test(l)));
    out.length = 0;
    reportMain([path], daysAfterChecked(3));
    assert.equal(out.some((l) => /may be off/.test(l)), false);
  } finally {
    log.mock.restore();
    if (previous === undefined) delete process.env.ROUTER_LEDGER_PATH;
  }
});
