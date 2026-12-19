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
    "residual-typing",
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

test("a rest parameter typed with the JSDoc dots form converts to an array type", () => {
  const input = `// @ts-check
"use strict";
/**
 * @param {...number} args
 * @returns {number}
 */
function sum(...args) { return args.length; }
module.exports = { sum };
`;
  const { newText, flags } = run(input);
  assert.deepEqual(flags, []);
  assert.ok(newText.includes("function sum(...args: number[]): number {"));
});

test("a dots-form type on a plain parameter flags a shape conflict", () => {
  const input = `// @ts-check
"use strict";
/** @param {...number} args */
function total(args) { return args.length; }
module.exports = { total };
`;
  const kinds = run(input).flags.map((f) => f.kind);
  assert.ok(kinds.includes("param-shape-conflict"));
});

test("a JSDoc closure function type flags instead of converting", () => {
  const input = `// @ts-check
"use strict";
/** @param {function(string): number} cb */
function apply(cb) { return cb("x"); }
module.exports = { apply };
`;
  const kinds = run(input).flags.map((f) => f.kind);
  assert.ok(kinds.includes("jsdoc-type-syntax"));
  assert.ok(kinds.includes("residual-typing"));
});

test("a JSDoc on the const arrow owner converts params and returns", () => {
  const input = `// @ts-check
"use strict";
/**
 * @param {number} n
 * @returns {number}
 */
const step = (n) => n * 2;
module.exports = { step };
`;
  const { newText, flags } = run(input);
  assert.deepEqual(flags, []);
  assert.ok(newText.includes("const step = (n: number): number => n * 2;"));
});

test("a module-qualified typedef name flags and emits nothing", () => {
  const input = `// @ts-check
"use strict";
/** @typedef {string} module:foo.Bar */
module.exports = {};
`;
  const { newText, flags } = run(input);
  const kinds = flags.map((f) => f.kind);
  assert.ok(kinds.includes("qualified-typedef"));
  assert.ok(!newText.includes("type module"));
});

test("an untyped sub-property tag flags instead of filling unknown", () => {
  const input = `// @ts-check
"use strict";
/**
 * @param {object} opts
 * @param opts.debug
 */
function build(opts) { return Boolean(opts.debug); }
module.exports = { build };
`;
  const { newText, flags } = run(input);
  const sub = flags.find((f) => f.kind === "subtags-without-type");
  assert.ok(sub);
  assert.equal(sub!.detail, "opts.debug");
  assert.ok(!newText.includes("unknown"));
  assert.ok(!newText.includes("{ debug"));
});

test("an untyped property row flags instead of filling unknown", () => {
  const input = `// @ts-check
"use strict";
/**
 * @typedef {object} Conf
 * @property {string} mode
 * @property limit
 */
/** @param {Conf} conf */
function use(conf) { return conf.mode; }
module.exports = { use };
`;
  const { newText, flags } = run(input);
  const kinds = flags.map((f) => f.kind);
  assert.ok(kinds.includes("property-missing-type"));
  assert.ok(!newText.includes("interface Conf"));
  assert.ok(!newText.includes("unknown"));
});

test("constructor-function classes and prototype assignments flag", () => {
  const input = `// @ts-check
"use strict";
/**
 * @constructor
 * @param {string} name
 */
function Person(name) { this.name = name; }
Person.prototype.greet = function () { return this.name; };
module.exports = { Person };
`;
  const kinds = run(input).flags.map((f) => f.kind);
  assert.ok(kinds.includes("cjs-class-pattern"));
});

test("this, overload, satisfies, extends, and implements tags flag with their own kinds", () => {
  const input = `// @ts-check
"use strict";
/** @this {Window} */
function probe() { return this; }

/**
 * @overload
 * @param {string} key
 * @returns {string}
 */
/**
 * @param {string | number} key
 * @returns {string}
 */
function get(key) { return String(key); }

/** @satisfies {Object<string, number>} */
const counts = { a: 1 };

/** @extends {Error} */
class CustomError extends Error {}

/** @implements {Iterable<number>} */
class Numbers {}
module.exports = { probe, get, counts, CustomError, Numbers };
`;
  const kinds = run(input).flags.map((f) => f.kind);
  for (const kind of ["this-tag", "overload-tag", "satisfies-tag", "extends-tag", "implements-tag"])
    assert.ok(kinds.includes(kind), `missing ${kind}`);
});

test("constructor and accessor JSDoc flags", () => {
  const input = `// @ts-check
"use strict";
class Box {
  /** @param {string} value */
  constructor(value) { this.stored = value; }
  /** @returns {string} */
  get value() { return this.stored; }
}
module.exports = { Box };
`;
  const kinds = run(input).flags.map((f) => f.kind);
  assert.ok(kinds.includes("constructor-accessor-jsdoc"));
});

test("import() type specifiers rewrite through the rename map", () => {
  const input = `// @ts-check
"use strict";
/**
 * @param {import("./x-types").Conf} cfg
 * @param {import("unjsdoc").TransformResult} r
 * @param {import("./missing").Thing} t
 * @returns {import("./x-types").Out}
 */
function use(cfg, r, t) { return cfg; }
module.exports = { use };
`;
  const resolveSpec: (spec: string) => import("../lib/plan.mts").ResolvedSpec = (spec) => {
    if (spec === "./x-types")
      return { external: false, unresolved: false, file: "/x/x-types.mts", spec };
    if (spec === "./missing")
      return { external: false, unresolved: true, file: null, spec };
    return { external: true, unresolved: false, file: null, spec };
  };
  const { newText, flags } = run(input, resolveSpec);
  assert.deepEqual(
    flags.map((f) => f.kind),
    ["residual-typing"],
  );
  assert.match(flags[0]?.detail ?? "", /TS2307.*unjsdoc/);
  assert.ok(newText.includes('cfg: import("./x-types.mts").Conf'));
  assert.ok(newText.includes('): import("./x-types.mts").Out'));
  assert.ok(newText.includes('r: import("unjsdoc").TransformResult'));
  assert.ok(newText.includes('t: import("./missing").Thing'));
});

test("the probe reports strict errors the old allowlist let through", () => {
  const input = `// @ts-check
"use strict";
/** @param {object} o */
function pluck(o) { return o.missing; }
module.exports = { pluck };
`;
  const { flags } = run(input);
  const residual = flags.find((f) => f.kind === "residual-typing");
  assert.ok(residual);
  assert.ok(residual!.detail!.includes("TS2339"));
});

test("a dotted property row in an object typedef flags property-dotted and keeps the doc", () => {
  const { newText, flags } = run(`// @ts-check
"use strict";

/**
 * Options.
 * @typedef {object} Options
 * @property {number} size the size
 * @property {number} nested.depth a nested row
 */

/**
 * Uses options.
 * @param {Options} o the options
 * @returns {number} the size
 */
function use(o) {
  return o.size;
}

module.exports = { use };
`);
  const kinds = flags.map((f) => f.kind);
  assert.ok(kinds.includes("property-dotted"));
  assert.ok(newText.includes("@property {number} nested.depth"));
  assert.ok(!newText.includes("interface Options"));
});


test("a broken bare package import flags residual-typing while relative imports stay exempt", () => {
  const { flags } = run(
    `const pkg = require("no-such-package");\nconst rel = require("./sibling.mts");\nmodule.exports = { pkg, rel };\n`,
  );
  const residual = flags.filter((f) => f.kind === "residual-typing");
  assert.equal(residual.length, 1);
  assert.match(residual[0]?.detail ?? "", /TS2307/);
  assert.match(residual[0]?.detail ?? "", /no-such-package/);
});

test("an @type doc without braces flags type-missing-type instead of inventing a type", () => {
  const { newText, flags } = run(`/** @type */\nconst x = 1;\nmodule.exports = { x };\n`);
  assert.ok(flags.some((f) => f.kind === "type-missing-type"));
  assert.ok(newText.includes("/** @type */"));
  assert.ok(!newText.includes(": null"));
});

test("a line comment containing /** does not swallow code as a doc block", () => {
  const input = `"use strict";

// legacy note: /** the old spec lives in the wiki
function setupSideEffect() {}
setupSideEffect();

/**
 * @typedef {Object} Widget
 * @property {string} name
 */
const widget = {};

module.exports = { setupSideEffect, widget };
`;
  const result = run(input);
  assert.ok(result.newText.includes("interface Widget {"), result.newText);
  assert.ok(result.newText.includes("setupSideEffect();"), result.newText);
  assert.deepEqual(result.flags.map((f) => f.kind), []);
});

test("crlf doc bodies do not leak carriage returns into generated code", () => {
  const input =
    "/**\r\n * Keeps the lines.\r\n * @typedef {Object} Cfg\r\n * @property {string} name the name\r\n *   continued here\r\n */\r\nmodule.exports = {};\r\n";
  const result = run(input);
  assert.ok(result.newText.includes("/** Keeps the lines. */"), result.newText);
  assert.match(result.newText, /  \/\*\* the name\s+continued here \*\//);
  const ifaceAt = result.newText.indexOf("interface Cfg {");
  assert.ok(ifaceAt !== -1, result.newText);
  const iface = result.newText.slice(ifaceAt, result.newText.indexOf("}", ifaceAt) + 1);
  assert.ok(!iface.includes("\r"), iface);
});

test("an @type doc with no cast or declaration to attach to flags type-tag-orphan", () => {
  const input = `/** @type {number} */\nmodule.exports = {};\n`;
  const kinds = run(input).flags.map((f) => f.kind);
  assert.deepEqual(kinds, ["type-tag-orphan"]);
});
