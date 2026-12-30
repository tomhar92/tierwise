import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// The core may not reach into an adapter. Every import of a file under
// src/adapters/ from outside that folder is listed here. The list can only
// shrink: the test fails when an entry stops being true, so a fixed
// violation cannot come back unnoticed.
//
// src/server.ts is the single wiring point for now. The step that adds a
// second adapter passes the adapter in and removes that entry.
const KNOWN_VIOLATIONS: readonly string[] = ["src/server.ts -> ./adapters/claude-code/index.js"];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Every module specifier a source file imports, re-exports or loads. TypeScript's
 * own scanner reads it, so comments, template strings and `require` are handled
 * the way the compiler handles them, not by patterns that a stray apostrophe defeats. */
function moduleSpecifiers(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map((file) => file.fileName);
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (relative(root, path) === join("src", "adapters")) continue;
      out.push(...sourceFiles(path));
    } else if (name.endsWith(".ts")) {
      out.push(path);
    }
  }
  return out;
}

test("the core imports nothing from an adapter, apart from the known wiring", () => {
  const found: string[] = [];
  for (const dir of ["src", "bin"]) {
    for (const file of sourceFiles(join(root, dir))) {
      for (const specifier of moduleSpecifiers(readFileSync(file, "utf8"))) {
        if (!specifier.startsWith(".")) continue;
        const target = resolve(dirname(file), specifier);
        if (relative(root, target).split(/[\\/]/).slice(0, 2).join("/") === "src/adapters") {
          found.push(`${relative(root, file).split("\\").join("/")} -> ${specifier}`);
        }
      }
    }
  }
  const known = [...KNOWN_VIOLATIONS].sort();
  const actual = found.sort();
  const newOnes = actual.filter((entry) => !known.includes(entry));
  const fixed = known.filter((entry) => !actual.includes(entry));
  assert.deepEqual(
    { newOnes, fixed },
    { newOnes: [], fixed: [] },
    "newOnes are core files that now import an adapter; fixed are entries to delete from KNOWN_VIOLATIONS"
  );
});

test("the boundary check sees imports that a pattern match would lose", () => {
  const source = [
    "import {\n  // don't use this one\n  x,\n} from \"./adapters/apostrophe.js\";",
    "import {\n  y, // a; b\n} from \"./adapters/semicolon.js\";",
    "const t = await import(`./adapters/template.js`);",
    "const r = require(\"./adapters/required.js\");",
  ].join("\n");
  assert.deepEqual(moduleSpecifiers(source).sort(), [
    "./adapters/apostrophe.js",
    "./adapters/required.js",
    "./adapters/semicolon.js",
    "./adapters/template.js",
  ]);
});

test("the boundary check sees every kind of import", () => {
  const source = [
    `import { a } from "./adapters/one.js";`,
    `import type { B } from "./adapters/two.js";`,
    `export { c } from "./adapters/three.js";`,
    `import "./adapters/four.js";`,
    `const five = await import("./adapters/five.js");`,
    `import {\n  d,\n  e,\n} from "./adapters/six.js";`,
  ].join("\n");
  assert.deepEqual(moduleSpecifiers(source).sort(), [
    "./adapters/five.js",
    "./adapters/four.js",
    "./adapters/one.js",
    "./adapters/six.js",
    "./adapters/three.js",
    "./adapters/two.js",
  ]);
});
