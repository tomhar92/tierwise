import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PRICING, PRICES_CHECKED, stalePriceWarning, unfamiliarModelNote, warnIfPricesStale } from "../../src/pricing.js";
import { reportMain } from "../../bin/report.js";
import { appendLedgerLine, type LedgerLine } from "../../src/ledger.js";

const daysAfterChecked = (days: number) => new Date(new Date(`${PRICES_CHECKED}T00:00:00Z`).getTime() + days * 86_400_000);

test("the table says when its prices were last checked", () => {
  assert.match(PRICES_CHECKED, /^\d{4}-\d{2}-\d{2}$/);
});

test("prices up to 90 days old are not mentioned; older ones are, with the date and the age", () => {
  assert.equal(stalePriceWarning(daysAfterChecked(0)), null);
  assert.equal(stalePriceWarning(daysAfterChecked(90)), null);
  const warning = stalePriceWarning(daysAfterChecked(91));
  assert.match(warning ?? "", new RegExp(PRICES_CHECKED));
  assert.match(warning ?? "", /91 days/);
  assert.match(warning ?? "", /may be off/);
});

test("warnIfPricesStale prints the warning once through the given writer, and nothing when fresh", () => {
  const lines: string[] = [];
  warnIfPricesStale(daysAfterChecked(5), (l) => lines.push(l));
  assert.equal(lines.length, 0);
  warnIfPricesStale(daysAfterChecked(120), (l) => lines.push(l));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^tierwise: /);
});

test("a model the table covers is familiar, whatever its date suffix or vendor prefix", () => {
  const covered: [string, "haiku" | "sonnet" | "opus" | "fable"][] = [
    ["claude-haiku-5-5", "haiku"],
    ["claude-sonnet-5-5", "sonnet"],
    ["claude-sonnet-5-5-20260401", "sonnet"],
    ["anthropic.claude-opus-5-5-v1:0", "opus"],
    ["claude-fable-5-2", "fable"],
  ];
  for (const [model, tier] of covered) assert.equal(unfamiliarModelNote(DEFAULT_PRICING, model, tier), null, model);
});

test("another version of a tier is flagged, naming the model and the one the prices are for", () => {
  for (const [model, tier] of [["claude-sonnet-5", "sonnet"], ["claude-opus-5-6", "opus"], ["claude-haiku-4-5", "haiku"]] as const) {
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
