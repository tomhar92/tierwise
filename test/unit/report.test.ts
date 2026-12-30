import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { summarize, resolveLedgerPath, deltaLabel, parseReportArgs, reportMain } from "../../bin/report.js";
import { appendLedgerLine, type LedgerLine } from "../../src/ledger.js";
import { PRICES_CHECKED } from "../../src/pricing.js";

function line(overrides: Partial<LedgerLine>): LedgerLine {
  return {
    v: 2,
    ts: new Date().toISOString(),
    conversationKey: "conn-1",
    probabilities: { haiku: 0.25, sonnet: 0.25, opus: 0.25, fable: 0.25 },
    confidence: 0.5,
    downgradeMargin: 0,
    upgradeMargin: 0,
    decision: "held",
    resetDetected: false,
    suggestedUpgradeTo: null,
    suggestedUpgradeCostUsd: null,
    actualModel: "claude-sonnet-5",
    actualTier: "sonnet",
    turnsOnCurrentTier: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    actualCostUsd: 0,
    counterfactualNoRoutingCostUsd: 0,
    ...overrides,
  };
}

test("summarize counts each decision kind and totals actual vs counterfactual cost", () => {
  const lines: LedgerLine[] = [
    line({ decision: "held", actualCostUsd: 0.01, counterfactualNoRoutingCostUsd: 0.01 }),
    line({ decision: "downgraded", actualCostUsd: 0.005, counterfactualNoRoutingCostUsd: 0.01 }),
    line({ decision: "downgraded-on-reset", actualCostUsd: 0.001, counterfactualNoRoutingCostUsd: 0.002 }),
    line({ decision: "upgraded-on-reset", actualCostUsd: 0.02, counterfactualNoRoutingCostUsd: 0.01 }),
    line({ decision: "upgrade-suggested", actualCostUsd: 0.01, counterfactualNoRoutingCostUsd: 0.01 }),
  ];
  const summary = summarize(lines);
  assert.equal(summary.turns, 5);
  assert.equal(summary.held, 1);
  assert.equal(summary.downgraded, 2);
  assert.equal(summary.upgradedOnReset, 1);
  assert.equal(summary.suggested, 1);
  assert.ok(Math.abs(summary.totalActualUsd - 0.046) < 1e-9);
  assert.ok(Math.abs(summary.totalCounterfactualUsd - 0.042) < 1e-9);
  assert.ok(Math.abs(summary.deltaUsd - (0.046 - 0.042)) < 1e-9);
});

test("summarize handles an empty ledger", () => {
  const summary = summarize([]);
  assert.equal(summary.turns, 0);
  assert.equal(summary.totalActualUsd, 0);
  assert.equal(summary.totalCounterfactualUsd, 0);
});

test("summarize counts classifier-unavailable turns separately from a policy-driven hold", () => {
  const lines: LedgerLine[] = [
    line({ decision: "held" }),
    line({ decision: "classifier-unavailable", probabilities: {} as LedgerLine["probabilities"], confidence: null }),
    line({ decision: "classifier-unavailable", probabilities: {} as LedgerLine["probabilities"], confidence: null }),
  ];
  const summary = summarize(lines);
  assert.equal(summary.turns, 3);
  assert.equal(summary.held, 1);
  assert.equal(summary.classifierUnavailable, 2);
});

test("summarize counts unknown-model turns and treats their unpriced cost as zero", () => {
  const lines: LedgerLine[] = [
    line({ decision: "held", actualCostUsd: 0.01, counterfactualNoRoutingCostUsd: 0.01 }),
    line({ decision: "unknown-model", actualCostUsd: null, counterfactualNoRoutingCostUsd: null }),
  ];
  const summary = summarize(lines);
  assert.equal(summary.turns, 2);
  assert.equal(summary.unknownModel, 1);
  assert.ok(Math.abs(summary.totalActualUsd - 0.01) < 1e-9);
  assert.ok(Math.abs(summary.totalCounterfactualUsd - 0.01) < 1e-9);
  assert.ok(Math.abs(summary.deltaUsd) < 1e-9);
});

test("resolveLedgerPath: argument, then env, then default; --help yields null", () => {
  assert.equal(resolveLedgerPath(["a.jsonl"], { ROUTER_LEDGER_PATH: "b.jsonl" }), "a.jsonl");
  assert.equal(resolveLedgerPath([], { ROUTER_LEDGER_PATH: "b.jsonl" }), "b.jsonl");
  assert.equal(resolveLedgerPath([], {}), "./router-ledger.jsonl");
  assert.equal(resolveLedgerPath(["--help"], {}), null);
});

test("deltaLabel says no change for a zero or rounding-dust delta, not cost more", () => {
  assert.equal(deltaLabel(0), "no change");
  assert.equal(deltaLabel(1e-17), "no change");
  assert.equal(deltaLabel(-0.00001), "no change");
  assert.equal(deltaLabel(-0.0123), "saved");
  assert.equal(deltaLabel(0.0123), "cost more");
});

test("report args: --since and --today scope the window, bad values are errors", async () => {
  const { parseReportArgs } = await import("../../bin/report.js");
  const now = new Date("2026-10-12T12:00:00");
  assert.equal(parseReportArgs(["--since", "1d"], {}, now).since?.getTime(), now.getTime() - 86_400_000);
  assert.equal(parseReportArgs(["--today"], {}, now).since?.getDate(), 12);
  assert.equal(parseReportArgs(["x.jsonl", "--since", "2w"], {}, now).path, "x.jsonl");
  assert.match(parseReportArgs(["--since", "nonsense"], {}, now).error ?? "", /--since/);
  assert.match(parseReportArgs(["--bogus"], {}, now).error ?? "", /unknown option/);
  assert.equal(parseReportArgs(["--help"], {}, now).path, null);
});

test("summarize adds the classifier's cost and a net delta", () => {
  const s = summarize([
    { decision: "held", actualCostUsd: 0.1, counterfactualNoRoutingCostUsd: 0.3, classifierCostUsd: 0.001, classifierInputTokens: 5000, classifierOutputTokens: 5 },
    { decision: "held", actualCostUsd: 0.1, counterfactualNoRoutingCostUsd: 0.1 },
  ] as never);
  assert.equal(s.classifierTokens, 5005);
  assert.ok(Math.abs(s.classifierUsd - 0.001) < 1e-12);
  assert.ok(Math.abs(s.deltaUsd - -0.2) < 1e-12);
  assert.ok(Math.abs(s.netDeltaUsd - -0.199) < 1e-12);
});

// ---------------------------------------------------------------------------
// What the report prints. Run in-process against a real ledger file.

function ledgerFile(lines: LedgerLine[]): string {
  const path = join(mkdtempSync(join(tmpdir(), "tierwise-report-")), "ledger.jsonl");
  for (const l of lines) appendLedgerLine(path, l);
  return path;
}

/** Runs reportMain and returns what it printed, split by stream, plus the exit code it set. */
function runReport(argv: string[], now?: Date): { out: string[]; err: string[]; exitCode: typeof process.exitCode } {
  const out: string[] = [];
  const err: string[] = [];
  const { log, error } = console;
  const savedExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  try {
    reportMain(argv, now);
    return { out, err, exitCode: process.exitCode };
  } finally {
    console.log = log;
    console.error = error;
    process.exitCode = savedExit;
  }
}

const day = (n: number) => new Date(Date.parse(`${PRICES_CHECKED}T00:00:00Z`) + n * 86_400_000);
const FRESH = day(5);

test("argument parsing: the usage flags, the order of things, and what wins", () => {
  const now = new Date("2026-10-12T12:00:00");
  for (const help of [["--help"], ["-h"], ["x.jsonl", "-h"], ["--since", "1d", "--help"]]) {
    assert.deepEqual(parseReportArgs(help, {}, now), { path: null, since: null }, help.join(" "));
  }
  // Only the first path counts, wherever it sits among the options.
  assert.equal(parseReportArgs(["--since", "1d", "a.jsonl", "b.jsonl"], {}, now).path, "a.jsonl");
  assert.equal(parseReportArgs(["a.jsonl", "b.jsonl"], { ROUTER_LEDGER_PATH: "e" }, now).path, "a.jsonl");
  // The later of two window options wins.
  assert.equal(parseReportArgs(["--today", "--since", "1d"], {}, now).since?.getTime(), now.getTime() - 86_400_000);
  assert.equal(parseReportArgs(["--since", "1d", "--today"], {}, now).since?.getTime(), new Date(2026, 9, 12).getTime());
  // No window means none.
  assert.equal(parseReportArgs(["a.jsonl"], {}, now).since, null);
});

test("argument parsing: every bad input is an error that says what was wrong and gives no path", () => {
  const now = new Date("2026-10-12T12:00:00");
  const missing = parseReportArgs(["--since"], {}, now);
  assert.equal(missing.error, "--since needs 12h, 1d, 2w, today or a date, got: nothing");
  const bad = parseReportArgs(["--since", "soon"], {}, now);
  assert.equal(bad.error, "--since needs 12h, 1d, 2w, today or a date, got: soon");
  assert.equal(parseReportArgs(["-x"], {}, now).error, "unknown option -x");
  assert.equal(parseReportArgs(["--bogus", "a.jsonl"], {}, now).error, "unknown option --bogus");
  for (const args of [["--since"], ["--since", "soon"], ["-x"]]) {
    const result = parseReportArgs(args, {}, now);
    assert.equal(result.path, null);
    assert.equal(result.since, null);
  }
  assert.equal(parseReportArgs(["a.jsonl"], {}, now).error, undefined);
});

test("every decision kind is counted on its own, so no two can be mixed up", () => {
  const kinds: [LedgerLine["decision"], number][] = [
    ["held", 1], ["downgraded", 2], ["upgraded-on-reset", 3], ["upgraded", 4], ["upgrade-suggested", 5],
    ["classifier-unavailable", 6], ["skipped-tool-result", 7], ["manual-switch", 8], ["side-request", 9], ["unknown-model", 10],
  ];
  const lines = kinds.flatMap(([decision, count]) => Array.from({ length: count }, () => line({ decision })));
  const s = summarize(lines);
  assert.equal(s.turns, 55);
  assert.deepEqual(
    [s.held, s.downgraded, s.upgradedOnReset, s.upgraded, s.suggested, s.classifierUnavailable, s.skippedToolResult, s.manualSwitch, s.sideRequests, s.unknownModel],
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  );
  // A downgrade on a reset is a downgrade too.
  assert.equal(summarize([line({ decision: "downgraded-on-reset" }), line({ decision: "downgraded" })]).downgraded, 2);
});

test("the report names a missing ledger and an empty window, and says how many were left out", () => {
  const missing = join(mkdtempSync(join(tmpdir(), "tierwise-report-")), "nope.jsonl");
  const none = runReport([missing], FRESH);
  assert.deepEqual(none.out, [`No ledger entries found at ${missing}`]);
  assert.equal(none.exitCode, undefined, "an empty ledger is not an error");

  const path = ledgerFile([line({ ts: "2026-01-01T00:00:00.000Z" }), line({ ts: "2026-01-02T00:00:00.000Z" })]);
  const cutoff = new Date("2026-06-01T00:00:00.000Z");
  const outside = runReport([path, "--since", "2026-06-01T00:00:00.000Z"], FRESH);
  assert.deepEqual(outside.out, [`No ledger entries since ${cutoff.toISOString()} at ${path} (2 older)`]);
});

test("the report prints a Since header only when a window was asked for", () => {
  const path = ledgerFile([line({ ts: "2026-07-01T00:00:00.000Z" })]);
  assert.ok(!runReport([path], FRESH).out.some((l) => l.startsWith("Since ")));
  const windowed = runReport([path, "--since", "2026-06-01T00:00:00.000Z"], FRESH).out;
  assert.equal(windowed[0], `Since ${new Date("2026-06-01T00:00:00.000Z").toISOString()}`);
  assert.equal(windowed[1], "Turns: 1");
});

test("the report's totals line, counts line and money lines have the exact shape people read", () => {
  const path = ledgerFile([
    line({ decision: "held", actualCostUsd: 0.01234, counterfactualNoRoutingCostUsd: 0.05 }),
    line({ decision: "downgraded", actualCostUsd: 0.02, counterfactualNoRoutingCostUsd: 0.04 }),
    line({ decision: "upgraded", actualCostUsd: 0.1, counterfactualNoRoutingCostUsd: 0.1 }),
  ]);
  const { out, err } = runReport([path], FRESH);
  assert.deepEqual(err, []);
  assert.deepEqual(out, [
    "Turns: 3",
    "  held: 1, downgraded: 1, upgraded-on-reset: 0, upgraded: 1, upgrade-suggested: 0",
    "Actual cost:         $0.1323",
    "No-routing baseline: $0.1900",
    "Delta:               $-0.0577 (saved)",
  ]);
});

test("a delta that cost money says so, and one that is zero says no change", () => {
  const more = runReport([ledgerFile([line({ actualCostUsd: 0.2, counterfactualNoRoutingCostUsd: 0.1 })])], FRESH).out;
  assert.ok(more.includes("Delta:               $0.1000 (cost more)"), more.join("\n"));
  const same = runReport([ledgerFile([line({ actualCostUsd: 0.1, counterfactualNoRoutingCostUsd: 0.1 })])], FRESH).out;
  assert.ok(same.includes("Delta:               $0.0000 (no change)"), same.join("\n"));
});

test("each optional line appears only when its count is above zero, and says the count", () => {
  const optional: [LedgerLine["decision"], string][] = [
    ["classifier-unavailable", "  classifier-unavailable: 1 ("],
    ["side-request", "  side-request: 1 ("],
    ["skipped-tool-result", "  skipped-tool-result: 1 ("],
    ["manual-switch", "  manual-switch: 1 ("],
    ["unknown-model", "  unknown-model: 1 ("],
  ];
  const quiet = runReport([ledgerFile([line({ decision: "held" })])], FRESH).out;
  for (const [, prefix] of optional) assert.ok(!quiet.some((l) => l.startsWith(prefix.slice(0, prefix.indexOf(":")))), `${prefix} should be absent`);
  assert.equal(quiet.length, 5, "only the always-present lines");

  for (const [decision, prefix] of optional) {
    const printed = runReport([ledgerFile([line({ decision })])], FRESH).out;
    assert.equal(printed.filter((l) => l.startsWith(prefix)).length, 1, `${decision}: ${printed.join(" | ")}`);
    assert.equal(printed.length, 6, `${decision} adds exactly one line`);
    const others = optional.filter(([d]) => d !== decision);
    for (const [, other] of others) assert.ok(!printed.some((l) => l.startsWith(other)), `${decision} must not print ${other}`);
  }
  const two = runReport([ledgerFile([line({ decision: "manual-switch" }), line({ decision: "manual-switch" })])], FRESH).out;
  assert.ok(two.some((l) => l.startsWith("  manual-switch: 2 (")));
});

test("the classifier lines appear only when it was used, flag an unpriced one, and give the net delta", () => {
  const without = runReport([ledgerFile([line({ actualCostUsd: 0.1, counterfactualNoRoutingCostUsd: 0.3 })])], FRESH).out;
  assert.ok(!without.some((l) => l.startsWith("Classifier:") || l.startsWith("Net delta:")));

  const priced = runReport(
    [ledgerFile([line({ actualCostUsd: 0.1, counterfactualNoRoutingCostUsd: 0.3, classifierCostUsd: 0.002, classifierInputTokens: 900, classifierOutputTokens: 100 })])],
    FRESH
  ).out;
  assert.ok(priced.includes("Classifier:          $0.0020 (1000 tokens)"), priced.join("\n"));
  assert.ok(priced.includes("Net delta:           $-0.1980 (saved, after the classifier)"), priced.join("\n"));

  const unpriced = runReport([ledgerFile([line({ classifierCostUsd: 0, classifierInputTokens: 50 })])], FRESH).out;
  assert.ok(unpriced.includes("Classifier:          $0.0000 (50 tokens, unpriced - set TYPESAFE_PRICE_IN_PER_MTOK)"), unpriced.join("\n"));
  // Output tokens alone count as use.
  const outputOnly = runReport([ledgerFile([line({ classifierOutputTokens: 7 })])], FRESH).out;
  assert.ok(outputOnly.some((l) => l.startsWith("Classifier:") && l.includes("(7 tokens")));
  // And one token is enough: the line appears from the first token, not the second.
  const oneToken = runReport([ledgerFile([line({ classifierInputTokens: 1 })])], FRESH).out;
  assert.ok(oneToken.some((l) => l.startsWith("Classifier:") && l.includes("(1 tokens")), oneToken.join("\n"));
  assert.ok(oneToken.some((l) => l.startsWith("Net delta:")));
});

test("the stale-price note is printed after the report when the prices are old, and not otherwise", () => {
  const path = ledgerFile([line({})]);
  assert.ok(!runReport([path], day(90)).out.some((l) => l.includes("Note:")), "day 90 is still fresh");
  const stale = runReport([path], day(91)).out;
  const last = stale[stale.length - 1];
  assert.match(last, /^\nNote: prices were last checked on /);
});

test("a bad argument prints the reason and the usage on stderr, sets a failing exit code and prints nothing else", () => {
  const { out, err, exitCode } = runReport(["--since", "soon"], FRESH);
  assert.deepEqual(out, []);
  assert.equal(err.length, 1);
  assert.match(err[0], /^--since needs 12h, 1d, 2w, today or a date, got: soon\nUsage: tierwise-report /);
  assert.equal(exitCode, 1);
});

test("--help prints the usage on stdout and is not a failure", () => {
  const { out, err, exitCode } = runReport(["--help"], FRESH);
  assert.equal(out.length, 1);
  assert.match(out[0], /^Usage: tierwise-report \[path-to-ledger\.jsonl\] \[--since 12h\|1d\|2w\|YYYY-MM-DD\] \[--today\]$/);
  assert.deepEqual(err, []);
  assert.equal(exitCode, undefined);
});
