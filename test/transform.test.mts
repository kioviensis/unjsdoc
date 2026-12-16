import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { transformFile } from "../lib/transform.mts";
import { nodeTypeRoots } from "../lib/node-types.mts";

const externalOnly: (spec: string) => import("../lib/plan.mts").ResolvedSpec = (spec) => ({
  external: true,
  unresolved: false,
  file: null,
  spec,
});

const run = (
  sourceText: string,
  resolveSpec: (spec: string) => import("../lib/plan.mts").ResolvedSpec = externalOnly,
) => transformFile({ filePath: "/x/fixture.js", sourceText, resolveSpec });

test("imports, exports, annotations and directives convert", () => {
  const input = `// @ts-check
"use strict";

const fs = require("node:fs");
const { join } = require("node:path");

/**
 * Doubles.
 * @param {number} n input
 * @param {number} [mult] multiplier
 * @returns {number} result
 */
function double(n, mult) {
  return n * (mult ?? 2);
}

const here = __dirname;

module.exports = { double, here, join, fs };
`;
  const { newText, flags } = run(input);
  assert.deepEqual(flags, []);
  assert.ok(!newText.includes("@ts-check"), "@ts-check must be removed");
  assert.ok(newText.includes('import fs from "node:fs";'));
  assert.ok(newText.includes('import { join } from "node:path";'));
  assert.ok(newText.includes("function double(n: number, mult?: number): number {"));
  assert.ok(newText.includes("import.meta.dirname"));
  assert.ok(newText.includes("export { double, here, join, fs };"));
  assert.ok(!newText.includes("require("));
  assert.ok(!newText.includes("module.exports"));
});

test("internal require becomes a named import from the migrated dependency", () => {
  const input = `// @ts-check
"use strict";
const { parse } = require("./leaf");
module.exports = { parse };
`;

  const resolveSpec: (spec: string) => import("../lib/plan.mts").ResolvedSpec = (spec) =>
    spec.startsWith(".")
      ? {
          external: false,
          unresolved: false,
          file: `/x/${spec.replace(/^\.\//, "").replace(/\.js$/, "")}.mts`,
          spec,
        }
      : { external: true, unresolved: false, file: null, spec };
  const { newText, flags } = run(input, resolveSpec);
  assert.deepEqual(flags, []);
  assert.ok(newText.includes('import { parse } from "./leaf.mts";'));
});

test("aliased and function-hoisting exports convert", () => {
  const input = `// @ts-check
"use strict";
function real() { return 1; }
module.exports = {
  run: real,
  make: function make() { return 2; },
  /** @param {number} x */
  step: (x) => x,
};
`;
  const { newText, flags } = run(input);
  assert.deepEqual(flags, []);
  assert.ok(newText.includes("function make() { return 2; };"));
  assert.ok(newText.includes("const step = (x: number) => x;"));
  assert.ok(newText.includes("export { real as run, make, step };"));
});

test("typedef with properties becomes an interface with member docs", () => {
  const input = `// @ts-check
"use strict";
/**
 * @typedef {object} Policy
 * @property {string} mode the mode name
 * @property {number} [limit] optional limit
 */

/** @param {Policy} policy @returns {string} */
function name(policy) { return policy.mode; }

module.exports = { name };
`;
  const { newText, flags } = run(input);
  assert.deepEqual(flags, []);
  assert.ok(newText.includes("interface Policy {"));
  assert.ok(newText.includes("  /** the mode name */\n  mode: string;"));
  assert.ok(newText.includes("  limit?: number;"));
  assert.ok(newText.includes("function name(policy: Policy): string {"));
});

test("inline casts convert to as-expressions", () => {
  const input = `// @ts-check
"use strict";
const config = /** @type {{ retries: number }} */ ({ retries: 1 });
module.exports = { config };
`;
  const { newText, flags } = run(input);
  assert.deepEqual(flags, []);
  assert.ok(newText.includes("({ retries: 1 }) as { retries: number }"));
});

test("multiline casts put the as outside the parens", () => {
  const input = `// @ts-check
"use strict";
const parsed =
  /** @type {{ n: number }} */ (
    { n: 1 }
  );
module.exports = { parsed };
`;
  const { newText, flags } = run(input);
  assert.deepEqual(flags, []);
  assert.ok(newText.includes(") as { n: number }"));
  assert.ok(!newText.includes(" as { n: number })"));
});

test("casts that are called, indexed, or member-accessed keep the as inside the parens", () => {
  const input = `// @ts-check
"use strict";

/**
 * @param {number} x
 * @returns {number}
 */
function inc(x) { return x + 1; }

/** @typedef {{ mode: string }} Conf */

/**
 * @param {Conf} conf
 * @returns {string}
 */
function pick(conf) { return conf.mode; }

const out = /** @type {{ (x: number): number }} */ (inc)(2);
const list = ["a"];
const conf = { mode: "fast" };
const first = /** @type {string[]} */ (list)[0];
const mode = /** @type {Conf} */ (conf).mode;
module.exports = { out, first, mode };
`;
  const { newText, flags } = run(input);
  assert.deepEqual(flags, []);
  assert.ok(newText.includes("(inc as { (x: number): number })(2)"));
  assert.ok(newText.includes("(list as string[])[0]"));
  assert.ok(newText.includes("(conf as Conf).mode"));
});

test("template tags convert to type parameters", () => {
  const input = `// @ts-check
"use strict";
/**
 * @template T
 * @param {() => T} operation
 * @returns {T}
 */
function withLock(operation) { return operation(); }
module.exports = { withLock };
`;
  const { newText, flags } = run(input);
  assert.deepEqual(flags, []);
  assert.ok(newText.includes("function withLock<T>(operation: () => T): T {"));
});

test("destructured sub-property params roll into an inline object type", () => {
  const input = `// @ts-check
"use strict";
/**
 * @param {string} options.rootDir the root
 * @param {string} [options.chunkVersion] defaults to V1
 */
function build(options) { return options.rootDir.length; }
module.exports = { build };
`;
  const { newText, flags } = run(input);
  assert.deepEqual(flags, []);
  assert.ok(
    newText.includes("function build(options: { rootDir: string, chunkVersion?: string }) {"),
  );
});

test("flags: lazy require, require.resolve, computed require, json require, enum, non-literal exports", () => {
  const input = `// @ts-check
"use strict";
const fs = require("node:fs");

function late() {
  const leaf = require("./leaf");
  return leaf;
}

const resolved = require.resolve("./leaf");
const dynamicTarget = require(process.env.MOD);
const version = require("./package.json");
/** @enum {string} */
const MODE = Object.freeze({ a: "a" });

module.exports = function broken() { return 1; };
`;

  const resolveSpec: (spec: string) => import("../lib/plan.mts").ResolvedSpec = (spec) => {
    if (spec === "./package.json")
      return { external: false, unresolved: false, file: "/x/package.json", spec };
    if (spec.startsWith("."))
      return {
        external: false,
        unresolved: false,
        file: `/x/${spec.replace(/^\.\//, "").replace(/\.js$/, "")}.mts`,
        spec,
      };
    return { external: true, unresolved: false, file: null, spec };
  };
  const kinds = run(input, resolveSpec)
    .flags.map((f) => f.kind)
    .sort();
  assert.deepEqual(kinds, [
    "computed-require",
    "enum",
    "json-require",
    "lazy-require",
    "module-exports-shape",
    "require-property",
  ]);
});

test("dependency that is still .js is flagged, not converted", () => {
  const input = `// @ts-check
"use strict";
const { parse } = require("./leaf");
module.exports = { parse };
`;

  const resolveSpec: (spec: string) => import("../lib/plan.mts").ResolvedSpec = (spec) => ({
    external: false,
    unresolved: false,
    file: "/x/leaf.js",
    spec,
  });
  const { newText, flags } = run(input, resolveSpec);
  assert.ok(flags.some((f) => f.kind === "dependency-not-migrated"));
  assert.ok(!newText.includes("import"));
});

test("differential: pre .js tree and post .mts tree typecheck identically, broken typing fails on both", async () => {
  const ts = (await import("typescript")).default;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unjsdoc-diff-"));

  const preJs = `// @ts-check
"use strict";
/**
 * @param {number} n
 * @returns {number}
 */
function double(n) { return n * 2; }
module.exports = { double };
`;
  const postMts = `"use strict";
function double(n: number): number { return n * 2; }
export { double };
`;
  const preBroken = `// @ts-check
"use strict";
/** @param {string} s */
function f(s) { return s * 2; }
module.exports = { f };
`;
  const postBroken = `"use strict";
export function f(s: string): number { return s * 2; }
`;

  const typeRoots = nodeTypeRoots();
  const compile = (
    fileName: string,
    text: string,
    allowJs: boolean,
    checkJs: boolean,
  ): import("typescript").Diagnostic[] => {
    const filePath = path.join(dir, fileName);
    fs.writeFileSync(filePath, text);
    const options = {
      allowJs,
      checkJs,
      strict: true,
      noEmit: true,
      noImplicitAny: true,
      skipLibCheck: true,
      types: ["node"],
      typeRoots,
      lib: ["lib.es2024.d.ts"],
      target: ts.ScriptTarget.ES2024,
      module: ts.ModuleKind.Node16,
      moduleResolution: ts.ModuleResolutionKind.Node16,
    };
    const program = ts.createProgram({ rootNames: [filePath], options });
    return ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.category === ts.DiagnosticCategory.Error);
  };

  assert.deepEqual(compile("good.js", preJs, true, true), []);
  assert.deepEqual(compile("good.mts", postMts, false, false), []);
  assert.ok(compile("bad.js", preBroken, true, true).length > 0);
  assert.ok(compile("bad.mts", postBroken, false, false).length > 0);
});

function supportsTypeStripping(): boolean {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
}

test(
  "runtime: migrated module imports and behaves under type stripping",
  { skip: supportsTypeStripping() ? false : "type stripping needs Node >= 22.18" },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unjsdoc-run-"));
    const leafMts = path.join(dir, "leaf.mts");
    fs.writeFileSync(
      leafMts,
      `"use strict";\nexport function double(n: number): number { return n * 2; }\n`,
    );
    const consumerMts = path.join(dir, "consumer.mts");
    fs.writeFileSync(
      consumerMts,
      `"use strict";\nimport { double } from "./leaf.mts";\nexport function run(x: number): number { return double(x) + 1; }\n`,
    );
    const mod = await import(consumerMts);
    assert.equal(mod.run(2), 5);
  },
);
