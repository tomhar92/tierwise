// Runs the whole suite many times and fails if any run fails. A test that fails
// one run in a hundred is a flaky test, and it is cheaper to find it here than
// when it breaks someone's unrelated pull request.
//
//   node scripts/repeat.mjs 10            ten runs, one after another
//   node scripts/repeat.mjs 40 4          forty runs, four at a time (a loaded machine)
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const runs = Number(process.argv[2] ?? 10);
const parallel = Number(process.argv[3] ?? 1);
if (!Number.isInteger(runs) || runs < 1 || !Number.isInteger(parallel) || parallel < 1) {
  console.error("usage: node scripts/repeat.mjs <runs> [parallel]");
  process.exit(2);
}

const runner = fileURLToPath(new URL("./test.mjs", import.meta.url));

function once() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runner], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (c) => (output += c));
    child.stderr.on("data", (c) => (output += c));
    child.on("close", (code) => resolve({ code, output }));
  });
}

const failures = [];
let started = 0;
let finished = 0;

async function worker() {
  while (started < runs) {
    const number = ++started;
    const { code, output } = await once();
    finished++;
    if (code !== 0) {
      failures.push({ number, names: [...new Set(output.split("\n").filter((l) => l.startsWith("✖ ") && !l.includes("failing tests")))] });
      console.log(`run ${number}: FAILED`);
    }
    if (finished % 5 === 0 || finished === runs) console.log(`${finished}/${runs} runs done, ${failures.length} failed`);
  }
}

await Promise.all(Array.from({ length: Math.min(parallel, runs) }, worker));

if (failures.length > 0) {
  const counts = new Map();
  for (const f of failures) for (const name of f.names) counts.set(name, (counts.get(name) ?? 0) + 1);
  console.error(`\n${failures.length} of ${runs} runs failed. Failing tests, and how many runs each failed in:`);
  for (const [name, count] of [...counts].sort((a, b) => b[1] - a[1])) console.error(`  ${count}x ${name}`);
  process.exit(1);
}
console.log(`all ${runs} runs passed`);
