// Fails if the published package would contain anything unintended, or miss the
// entry points. Run after `npm run build`.
import { spawnSync } from "node:child_process";

const run = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
  encoding: "utf8",
  shell: process.platform === "win32",
});
if (run.status !== 0) {
  console.error(run.stderr || run.stdout);
  process.exit(1);
}

const files = JSON.parse(run.stdout)[0].files.map((f) => f.path.replaceAll("\\", "/"));
const allowed = /^(dist\/.+|README\.md|CHANGELOG\.md|LICENSE|package\.json)$/;
const unexpected = files.filter((f) => !allowed.test(f));
const missing = ["dist/bin/router.js", "dist/bin/report.js", "README.md", "LICENSE", "package.json"].filter(
  (f) => !files.includes(f)
);

if (unexpected.length || missing.length) {
  if (unexpected.length) console.error(`unexpected files in the package:\n  ${unexpected.join("\n  ")}`);
  if (missing.length) console.error(`missing from the package:\n  ${missing.join("\n  ")}`);
  process.exit(1);
}
console.log(`package contents ok (${files.length} files)`);
