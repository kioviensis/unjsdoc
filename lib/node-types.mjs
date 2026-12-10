import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** @returns {string[]} */
export function nodeTypeRoots() {
  return [path.dirname(path.dirname(require.resolve("@types/node/package.json")))];
}
