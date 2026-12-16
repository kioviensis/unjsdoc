import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export function nodeTypeRoots(): string[] {
  return [path.dirname(path.dirname(require.resolve("@types/node/package.json")))];
}
