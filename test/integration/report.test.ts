import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appendLedgerLine, type LedgerLine } from "../../src/ledger.js";

// The standalone `tierwise-report` program: started for real, so that reading
// its own arguments and running only when it is the entry point are both checked.

const repo = fileURLToPath(new URL("../..", import.meta.url));
const script = join(repo, "bin", "report.ts");

function ledgerWith(decision: LedgerLine["decision"], ts: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "tierwise-report-bin-")), "ledger.jsonl");
  appendLedgerLine(path, {
    v: 2, ts, conversationKey: "c", probabilities: { haiku: 0.25, sonnet: 0.25, opus: 0.25, fable: 0.25 }, confidence: 0.5,
    downgradeMargin: 0, upgradeMargin: 0, decision, resetDetected: false, suggestedUpgradeTo: null, suggestedUpgradeCostUsd: null,
    actualModel: "claude-sonnet-5-5", actualTier: "sonnet", turnsOnCurrentTier: 1, inputTokens: 0, outputTokens: 0,
    cacheCreationTokens: 0, cacheReadTokens: 0, actualCostUsd: 0.5, counterfactualNoRoutingCostUsd: 0.75,
  } as LedgerLine);
  return path;
}

function report(args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "tierwise-report-home-"));
  // A clean environment: nothing from the developer's shell or home can change what is printed.
  const env = { PATH: process.env.PATH ?? "", HOME: dir, TIERWISE_CONFIG: join(dir, "config.json"), ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) };
  const result = spawnSync(process.execPath, ["--import", "tsx", script, ...args], { cwd: repo, env, encoding: "utf8", timeout: 30_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("run as a program it reads the path and the window from its own arguments", () => {
  const path = ledgerWith("downgraded", new Date().toISOString());
  const today = report([path, "--today"]);
  assert.equal(today.status, 0);
  assert.match(today.stdout, /^Since /);
  assert.match(today.stdout, /Turns: 1\n/);
  assert.match(today.stdout, /Delta: +\$-0\.2500 \(saved\)/);

  // A window that excludes the only line, so the answer depends on the arguments being read.
  const old = ledgerWith("held", "2020-01-01T00:00:00.000Z");
  const excluded = report([old, "--since", "1d"]);
  assert.equal(excluded.status, 0);
  assert.match(excluded.stdout, /No ledger entries since .* \(1 older\)/);
  assert.match(report([old]).stdout, /Turns: 1\n/, "without the window the old line is counted");
});

test("run as a program, help and a bad option behave as documented", () => {
  const help = report(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: tierwise-report /);
  const bad = report(["--bogus"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^unknown option --bogus\nUsage: tierwise-report /);
  assert.equal(bad.stdout, "");
});
