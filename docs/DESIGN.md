# unjsdoc — design

Converts a project's JSDoc-typed CommonJS `.js` files to `.mts` (ESM
TypeScript) by script, batch by batch, with the project's own gates as the
referee. The output is real TypeScript syntax, not JSDoc. Hand refinement
covers only the flagged residue (short ledger below).

The campaign procedure lives in [RUNBOOK.md](./RUNBOOK.md). This file is the
tool.

## Why .mts and not .ts — verified evidence

Every probe below ran on one machine before the tool was built: Node v22.23.3,
TypeScript 5.9.3, and TypeScript 7.0.2 (native preview) where a row says TS7.

| Probe                                                              | Result                                                                                             | Consequence                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `module.exports = {...}` inside a `.ts` file                       | runtime OK; TS7 reports TS2459 "not exported" for consumers                                        | CJS `.ts` has no typed export shape                     |
| `export =` inside a `.ts` file                                     | Node type-stripping refuses it (non-erasable syntax)                                               | The one TS construct that types CJS `.ts` is unrunnable |
| JSDoc `@param`/`@type` inside `.ts`/`.mts`                         | TS7 ignores them (TS7006 implicit-any)                                                             | No JSDoc fallback: every type must inline into syntax   |
| `import`/`export` syntax in a `.ts` file, package `type: commonjs` | runtime fails: "Failed to load the ES module"                                                      | ESM-syntax `.ts` is dead in a CommonJS package          |
| `.mts` file, same package                                          | always ESM; runtime OK                                                                             | `.mts` is the only strippable, typed, phased option     |
| CJS `.js` doing `require("./x.mts")`                               | runtime OK (require-of-ESM unflagged); TS7 under `module: nodenext` types it fully (TS2554 canary) | Consumers may stay `.js` during phasing                 |
| `node --test` on `.mts`                                            | passes                                                                                             | Test files migrate like any other                       |
| c8 coverage on `.mts`                                              | runs, but default include patterns miss `.mts`                                                     | Batch-0 config item (see RUNBOOK)                       |
| `import { q } from "./dep.js"` (`.mts` → CJS `.js`)                | runtime OK (cjs-module-lexer); TS7 reports TS2305                                                  | Avoided by bottom-up ordering, never occurs             |
| `stripTypeScriptTypes` from `node:module`                          | available                                                                                          | Source-parsing tooling can keep parsing migrated files  |

Two decisions follow. First, the project tsconfig module setting must move
`node16 → nodenext` (batch 0): `node16` predates typed require-of-ESM.
Second, migration runs **bottom-up in the require DAG**: a file migrates only
after everything it requires has migrated, so every island edge is
`.mts → .mts` (named imports, fully typed) and every consumer edge is
`.js require(".mts")` (fully typed). The acyclic-graph assumption (enforced by
the project's own cycle gate, or verified by hand) guarantees an order exists.

## Scope

Root CommonJS project only: `lib/`, `scripts/`, `test/`, plus config-file
reference updates. Out of scope: already-ESM subtrees (`.mjs` projects with
their own tsconfig — a separate strictness-first decision), and the `.js`
config files themselves (`eslint.config.js` and friends stay `.js`).

## Tool layout

```
bin/unjsdoc.mjs     CLI; owns the plan report, summary, and flag ledger output
lib/plan.mjs        require-DAG levels, rename map, rewrite plan
lib/transform.mjs   per-file JSDoc → TS syntax rules, strictness probe
lib/rename.mjs      git mv + write transformed content
lib/node-types.mjs  locate the shipped @types/node for the probe
test/*.test.mjs     rule fixtures, differential checks, end-to-end fixture
docs/DESIGN.md docs/RUNBOOK.md
```

Why ts-morph and a pinned `typescript@^5`: ts-morph needs the JavaScript
compiler API (`ts.createSourceFile`). The TypeScript 7 native (Go) compiler
ships no JavaScript compiler API, so the tool always parses and type-checks
with its own tsc 5 — a direct dependency, never whatever TypeScript the target
project pins. The target project's own tsc stays the sole typecheck authority
for its gates; the tool's TS5 never touches them.

The tool's own files are `.mjs` (ESM) — it never converts itself.

## CLI

```
unjsdoc --plan <paths...>     # default: dry-run plan
unjsdoc --write <paths...>    # execute batch
```

- Targets are files or directories; the tool intersects them with the
  bottom-up rule: a file whose dependencies are not yet `.mts` is reported
  `blocked`, not migrated.
- `--write` performs per file: `git mv x.js x.mts`, then writes the
  transformed content to the new path (rename detection stays clean).
- Exit non-zero if any flag-level residue is unhandled; `--allow-flags`
  lists flag ids to accept for this batch.

## Transform rules

Order matters; rules 1–3 are structural, 4–13 are per-file syntax.

1. **Rename**: `git mv <file>.js <file>.mts`. Same directory, no moves.
2. **Require sites (project-wide)**: every `require("<relative>")` that
   resolves to a renamed file gets its specifier rewritten to the `.mts`
   path — in all `.js` consumers, `package.json` script command strings, and
   root `tsconfig.json` include entries. Resolution-based, not
   pattern-based: extensionless specifiers are the norm and stay untouched
   unless their target is renamed. The plan reports every rewrite.
3. **tsconfig include**: root `tsconfig.json` `include` strings that name a
   renamed file are updated (explicit-path list plus `test/**/*.js`-style
   globs).
4. **`// @ts-check`** removed. `@ts-expect-error` kept.
5. **Top-level `require` → `import`**: `const { a, b } = require("./x.mts")`
   becomes `import { a, b } from "./x.mts"`. `require("node:fs")` becomes
   `import fs from "node:fs"` (default import for node builtins), named
   destructures become named imports from `node:` builtins.
6. **Lazy `require`**: flagged, never auto-converted. Hoisting a lazy require
   to a top-level import changes import-time side effects, and projects use
   intentional lazy requires (optional-dependency probing, deferred cost).
   Each flagged site is triaged by hand in its batch. `require(<variable>)`
   or computed targets flag the file the same way.
7. **`module.exports = { a, b }` → `export { a, b }`**: the assumed shape is
   a single assignment of an object literal with zero `exports.x =`
   mutations. The assignment statement is removed; names become named
   exports; aliased and function/arrow properties hoist to declarations. If
   `module.exports` appears more than once, is reassigned, or is not an
   object literal, the file flags.
8. **JSDoc types inline** (no fallback exists — TS ignores JSDoc in TS
   files): `@type {T}` → declaration annotation; `@param {T} name` /
   `[name]` (optional) → parameter annotations, with destructured sub-tags
   (`@param {string} options.rootDir`) rolled into an inline object type;
   `@returns {T}` → return annotation; inline casts
   `/** @type {T} */ (expr)` → `(expr as T)`.
9. **`@typedef` → `type`/`interface`**: `@typedef {T} Name` →
   `type Name = T`; `@typedef {object} Name` + `@property` rows →
   `interface Name { ... }` with descriptions kept as member comments.
   `import("./x").T` type expressions inside any inlined type are kept
   verbatim — type-level only, resolvable by TS, never executed.
10. **`@template`** → type parameters on the annotated function/class.
11. **`@enum`** → flagged (TS enum is non-erasable and would fail stripping;
    `as const` + union type is a hand fix).
12. **`__dirname` / `__filename`** → `import.meta.dirname` /
    `import.meta.filename` (Node >= 20.11 has both).
13. **Kept verbatim**: `"use strict"` directives (harmless in ESM), shebangs,
    prose comments, `@example` blocks, any tag the tool does not own.

Flag ledger (reported, blocks `--write` unless allowed): multi- or
non-literal `module.exports`, `require.resolve`, `require.cache`,
`module.require`, computed requires, json requires, lazy requires,
`module:`-qualified typedef names, `@enum`, mixed typedef docs. Each is a
small bounded hand fix recorded per batch.

## Per-batch pipeline (summary — RUNBOOK owns the full procedure)

1. `--plan`: bottom-up check, rename map, rewrite list, flag ledger.
2. Baseline green: the project's own typecheck must already pass with the
   batch files added to tsconfig include while still `.js` (any typing errors
   fixed by hand first — the tool does not invent types).
3. `--write`, then: the project's typecheck, lint, format check, tests, and a
   `git status` rename sanity check.
4. Commit the batch as one commit.

## Tool self-test

`test/` runs under plain `node --test`:

1. **Rule fixtures**: one input/expected pair per rule, text-compared.
2. **Integration fixture** (`examples/mini-repo`): a mini-DAG (leaf, middle,
   consumer, test file) copied to a temp git repository, migrated through
   the real CLI, then asserted three ways:
   - expected text and consumer-rewrite snapshots;
   - runtime: the migrated `.mts` tree imports and runs under type stripping,
     and the still-CJS test file requires the migrated `.mts` and passes;
   - differential: tsc 5 `--noEmit` is green on the pre-migration `.js` tree
     (checkJs) and the post-migration `.mts` tree — same strictness before
     and after, and a deliberately type-broken fixture must fail on both
     sides.
3. Rule fixtures and differential checks run in-process (ts-morph `Program`);
   the end-to-end fixture spawns the CLI and git in the temp repository.

## Risks and honest limits

- The tool checks with its own TS5; the project gate checks with whatever TS
  the project pins. Any divergence surfaces as a typecheck error in step 3 of
  the pipeline, never silently.
- `import.meta.dirname` needs Node >= 20.11; running migrated `.mts` output
  directly needs Node >= 22.18 (native type stripping), or a build-time strip.
- ESM runtime semantics differ from CJS in one way that matters here: the
  graph is assumed acyclic, so the only CJS-only behaviors left are the
  flagged `require.resolve`/`require.cache` sites.
- The rehearsal (RUNBOOK phase R) is the local proof on a real batch before
  any working-tree migration.
