# unjsdoc

> Promote JSDoc types to real TypeScript — with proof that nothing was lost.

`unjsdoc` is a codemod that converts JSDoc-typed CommonJS `.js` files into typed
ESM `.mts` files. It migrates bottom-up through the require graph: a file is
converted only after everything it requires is already converted, so the files
that are not yet migrated stay fully type-checked against the files that are.

**It refuses what it cannot prove. That is the feature.** Patterns the tool
cannot convert without changing behavior are reported in a flag ledger and
block the batch — they are never guessed at.

## Before / after

Input, `lib/leaf.js`:

```js
// @ts-check
"use strict";

/**
 * Doubles a number.
 * @param {number} n the input
 * @returns {number} twice the input
 */
function double(n) {
  return n * 2;
}

module.exports = { double };
```

Output, `lib/leaf.mts`, produced by `unjsdoc --write lib/leaf.js`:

```ts
"use strict";

/**
 * Doubles a number.
 */
function double(n: number): number {
  return n * 2;
}

export { double };
```

The JSDoc types became real TypeScript syntax. Nothing else changed.

## Assumptions

The tool converts what it can prove and refuses the rest. It assumes:

- Input is JSDoc-typed CommonJS Node code (`// @ts-check` on, `checkJs` on).
- One `module.exports =` assignment per file: a single object literal, no
  `exports.x =` mutations, no reassignment.
- Relative specifiers are extensionless (`require("./leaf")`, not
  `require("./leaf.js")`).
- The require graph is acyclic — bottom-up order must exist.
- Output is `.mts` ESM, always.
- Non-conforming files land in the flag ledger, not converted.

Scope: the tool scans `lib/`, `scripts/`, and `test/` for candidate `.js`
files. Config files and anything outside those directories stay untouched.

## Usage

```
Usage: unjsdoc [--plan] [--write] [--allow-flags kind1,kind2] <paths...>

--plan is the default: no file is touched.
--write renames ready targets, rewrites consumers, package.json scripts, tsconfig include.
A target is ready when every in-scope require dependency is already .mts and the
transform reports no flags (or only allowed kinds).
```

Run from the repository root (a `package.json` and a `tsconfig.json` must
exist there — the tool rewrites `tsconfig` include entries and `package.json`
script strings that name renamed files).

```sh
npx unjsdoc --plan lib            # dry run: report, nothing is written
npx unjsdoc --write lib           # rename ready targets, rewrite consumers
npx unjsdoc --write lib --allow-flags lazy-require,json-require
```

Per file, `--write` does `git mv x.js x.mts`, then writes the transformed
content to the new path, then rewrites every consumer `require` specifier that
resolves to a renamed file — in `.js` consumers, `package.json` scripts, and
`tsconfig.json` include entries. The target repository must be a git
repository.

Exit codes: `--plan` exits non-zero when no target matched; `--write` exits
non-zero when nothing was ready to write or a flag blocks every target. A
blocked or flagged target never blocks the ready ones in the same batch.

## Flag ledger

These patterns are reported, never converted (pass `--allow-flags` to accept
the listed kinds for one batch — you then own the manual fix):

- lazy `require` inside a function — hoisting it changes import-time side effects
- `require.resolve`, `require.cache`, `module.require`
- computed or non-literal `require(...)`
- `require("./file.json")`
- multiple or non-literal `module.exports` assignments
- `@enum` (TS enums are non-erasable and would break type stripping)
- `module:`-qualified or dotted `@typedef` names
- residual implicit-any typing in the transformed output (the strictness probe)

## Quick start

The repository ships a runnable example. In a clone of this repository, with
dependencies installed:

```sh
cd examples/mini-repo
git init -q && git add -A   # the tool renames via `git mv`
node ../../bin/unjsdoc.mjs --plan lib
```

Output:

```
READY    lib/leaf.js -> lib/leaf.mts
BLOCKED  lib/mid.js (needs migration first: lib/leaf.js)
CONSUMERS 3 require rewrite(s) in 2 file(s)
  scripts/entry.js: ../lib/leaf -> ../lib/leaf.mts, ../lib/mid -> ../lib/mid.mts
  test/mid.test.js: ../lib/mid -> ../lib/mid.mts
TSCONFIG include edits:
  lib/leaf.js -> lib/leaf.mts
  lib/mid.js -> lib/mid.mts
SUMMARY  targets=2 ready=1 blocked=1 flagged=0
DRY-RUN  no files were touched (pass --write to apply)
```

Apply the migration bottom-up, then run the migrated tree:

```sh
node ../../bin/unjsdoc.mjs --write lib/leaf.js
node ../../bin/unjsdoc.mjs --write lib/mid.js
node ../../bin/unjsdoc.mjs --write scripts/entry.js
node scripts/entry.mts      # runs the migrated tree (Node >= 22.18)
node test/mid.test.js       # CJS test requiring migrated .mts still passes
```

## Why `.mts` — verified evidence

Every probe below was run before this tool was built: Node v22.23.3,
TypeScript 5.9.3, and the TypeScript 7 native preview where a row says TS7.

| Probe                                                              | Result                                                | Consequence                                              |
| ------------------------------------------------------------------ | ----------------------------------------------------- | -------------------------------------------------------- |
| `module.exports = {...}` inside a `.ts` file                       | runs; TS7 reports TS2459 "not exported" for consumers | CJS `.ts` has no typed export shape                      |
| `export =` inside a `.ts` file                                     | Node type-stripping refuses it (non-erasable syntax)  | the one TS construct that types CJS `.ts` is unrunnable  |
| JSDoc `@param`/`@type` inside `.ts`/`.mts`                         | ignored (TS7006 implicit-any)                         | no JSDoc fallback: every type must inline into syntax    |
| `import`/`export` syntax in a `.ts` file, package `type: commonjs` | runtime fails: "Failed to load the ES module"         | ESM-syntax `.ts` is dead in a CommonJS package           |
| `.mts` file, same package                                          | always ESM; runs                                      | `.mts` is the only strippable, typed, phased option      |
| CJS `.js` doing `require("./x.mts")`                               | runs; TS under `module: nodenext` types it fully      | consumers may stay `.js` during phasing                  |
| `node --test` on `.mts`                                            | passes                                                | test files migrate like any other                        |
| `import { q } from "./dep.js"` (`.mts` → CJS `.js`)                | runs; TS reports TS2305                               | avoided by bottom-up ordering, never occurs              |
| `stripTypeScriptTypes` from `node:module`                          | available                                             | source-parsing tooling keeps working on migrated files   |
| coverage tools (for example c8)                                    | run, but default include patterns miss `.mts`         | add `**/*.mts` to include patterns (batch-0 config item) |

Two decisions follow. First, the target tsconfig `module`/`moduleResolution`
must move to `nodenext` before the first batch: `node16` predates typed
require-of-ESM. Second, migration is bottom-up in the require graph, so every
converted edge is `.mts` → `.mts` (named imports, fully typed) and every
consumer edge is `.js require(".mts")` (fully typed).

## The proof gate

The tool type-checks with its own TypeScript 5 (`typescript@^5` is a direct
dependency — the TypeScript 7 native compiler ships no JavaScript compiler
API, which the AST work needs). The proof is differential:

- Before migration, the input `.js` tree must already pass strict `checkJs`
  type-checking.
- After migration, the `.mts` tree must pass the same strictness.
- A deliberately type-broken fixture must fail type-checking on both sides.

The strictness probe is part of the transform itself: if the transformed
output still contains implicit-any residue, the file is flagged, not written.

## Comparison with ts-migrate

The closest tool is [ts-migrate](https://github.com/airbnb/ts-migrate). It is
dormant — unmaintained for years — and philosophically the opposite of this
tool. ts-migrate reaches a compiling project by silencing errors: it inserts
`any`, `$TSFixMe`, and `@ts-ignore` until the build goes quiet. `unjsdoc`
keeps strictness as the referee and refuses what it cannot prove; the price is
that you fix the flagged residue by hand, and the reward is that nothing was
lost in the conversion.

## Requirements

- Node >= 20 to run the tool.
- Node >= 22.18 to run migrated `.mts` output directly (native type
  stripping), or strip types at build time for older runtimes. The emitted
  `import.meta.dirname`/`import.meta.filename` need Node >= 20.11.
- The target repository is a git repository and has `package.json` and
  `tsconfig.json` at its root.

## Development

```sh
npm install
npm run typecheck     # tsc --noEmit, strict checkJs over the tool's own sources
npm run lint          # eslint
npm run format:check  # prettier --check
npm test              # node --test: rule fixtures, differential checks, e2e fixture
```

The tool's own sources are JSDoc-typed `.mjs` files under the same strict
`checkJs` regime the tool demands of its input.

Design and campaign procedure: [docs/DESIGN.md](docs/DESIGN.md),
[docs/RUNBOOK.md](docs/RUNBOOK.md).

## License

[MIT](LICENSE)
