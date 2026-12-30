// Fails if the published package would contain anything unintended, or miss the
// entry points, or does not run once installed the way a user installs it. Run
// after `npm run build`. Installing needs the npm registry (for the one runtime
// dependency), so this is a CI check and not part of `npm test`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8" });
if (run.status !== 0) {
  console.error(run.stderr || run.stdout);
  process.exit(1);
}

const files = JSON.parse(run.stdout)[0].files.map((f) => f.path.replaceAll("\\", "/"));
const allowed = /^(dist\/.+|claude-plugin\/.+|README\.md|CHANGELOG\.md|LICENSE|package\.json)$/;
const unexpected = files.filter((f) => !allowed.test(f));
const missing = ["dist/bin/router.js", "dist/bin/report.js", "claude-plugin/.claude-plugin/plugin.json", "claude-plugin/skills/tierwise/SKILL.md", "README.md", "LICENSE", "package.json"].filter(
  (f) => !files.includes(f)
);

if (unexpected.length || missing.length) {
  if (unexpected.length) console.error(`unexpected files in the package:\n  ${unexpected.join("\n  ")}`);
  if (missing.length) console.error(`missing from the package:\n  ${missing.join("\n  ")}`);
  process.exit(1);
}
console.log(`package contents ok (${files.length} files)`);

// Pack the real tarball, install it into an empty project, and run both commands
// from node_modules/.bin. This is what catches a wrong `bin` path, a file missing
// from the tarball, or a runtime import that is only a dev dependency: the tests
// run the source, and the list above only names files.
const dir = mkdtempSync(join(tmpdir(), "tierwise-pack-"));
try {
  const pack = spawnSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", dir], { encoding: "utf8" });
  if (pack.status !== 0) fail("npm pack failed", pack.stderr || pack.stdout);
  const tarball = join(dir, JSON.parse(pack.stdout)[0].filename);

  const project = join(dir, "project");
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), '{"name":"pack-smoke","private":true}');
  const install = spawnSync("npm", ["install", tarball, "--no-audit", "--no-fund", "--ignore-scripts"], { cwd: project, encoding: "utf8" });
  if (install.status !== 0) fail("the packed package does not install", install.stderr || install.stdout);

  for (const [command, expected] of [["tierwise", /tierwise - cache-aware/], ["tierwise-report", /^Usage: tierwise-report/]]) {
    const ran = spawnSync(join(project, "node_modules", ".bin", command), ["--help"], { encoding: "utf8", timeout: 30_000 });
    if (ran.status !== 0 || !expected.test(ran.stdout)) {
      fail(`\`${command} --help\` does not work from the installed package (exit ${ran.status})`, ran.stderr || ran.stdout);
    }
  }
  // The launcher hands claude this plugin, found next to the installed package's root.
  const pluginSkill = join(project, "node_modules", "tierwise", "claude-plugin", "skills", "tierwise", "SKILL.md");
  if (!existsSync(pluginSkill)) fail("the installed package has no claude plugin for tierwise", pluginSkill);
  console.log("installed package runs: tierwise --help, tierwise-report --help, and carries its claude plugin");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

function fail(message, detail) {
  console.error(`${message}:\n${String(detail).trim()}`);
  rmSync(dir, { recursive: true, force: true });
  process.exit(1);
}
