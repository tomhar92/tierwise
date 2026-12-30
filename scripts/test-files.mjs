import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Every `*.test.ts` under `root`, relative to it and sorted. Walks the folders
 * itself: the `recursive` option of `readdirSync` is missing from the first Node
 * 20 releases, which the package still allows.
 */
export function findTestFiles(root) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = join(dir, entry.name);
      if (entry.isDirectory()) walk(relative);
      else if (entry.name.endsWith(".test.ts")) found.push(relative);
    }
  };
  walk("");
  return found.sort();
}
