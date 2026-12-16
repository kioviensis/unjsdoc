# unjsdoc — design

Converts a project's JSDoc-typed CommonJS `.js` files to `.mts` (ESM TypeScript) by script, batch by batch, with the project's own checks as the referee. The output is real TypeScript syntax, not JSDoc. Hand refinement covers only the flagged residue (short flag list below).

The campaign procedure lives in [RUNBOOK.md](./RUNBOOK.md). This file is the tool.

## Why .mts and not .ts — verified evidence

Every probe below ran on one machine before the tool was built: Node v22.23.3, TypeScript 5.9.3, and TypeScript 7.0.2 (native preview) where a row says TS7.

| Probe | Result | Consequence |
| --- | --- | --- |
| `module.exports = {...}` inside a `.ts` file | runtime OK; TS7 reports TS2459 "not exported" for consumers | CJS `.ts` has no typed export shape |
| `export =` inside a `.ts` file | Node type-stripping refuses it (non-erasable syntax) | The one TS construct that types CJS `.ts` is unrunnable |
| JSDoc `@param`/`@type` inside `.ts`/`.mts` | TS7 ignores them (TS7006 implicit-any) | No JSDoc fallback: every type must inline into syntax |
| `import`/`export` syntax in a `.ts` file, package `type: commonjs` | runtime fails: "Failed to load the ES module" | ESM-syntax `.ts` is dead in a CommonJS package |
| `.mts` file, same package | always ESM; runtime OK | `.mts` is the only strippable, typed, phased option |
| `.mts` file inside `node_modules` | Node refuses to execute it | published output must be type-stripped to plain `.mjs` at pack time |
| CJS `.js` doing `require("./x.mts")` | runtime OK (require-of-ESM unflagged); TS7 under `module: nodenext` types it fully (TS2554 canary) | Consumers may stay `.js` during phasing |
| `node --test` on `.mts` | passes | Test files migrate like any other |
| c8 coverage on `.mts` | runs, but default include patterns miss `.mts` | Batch-0 config item (see RUNBOOK) |
| `import { q } from "./dep.js"` (`.mts` → CJS `.js`) | runtime OK (cjs-module-lexer); TS7 reports TS2305 | Avoided by bottom-up ordering, never occurs |
| `stripTypeScriptTypes` from `node:module` | available | Source-parsing tooling can keep parsing migrated files |

Two decisions follow. First, the project tsconfig module setting must move `node16 → nodenext` (batch 0): `node16` predates typed require-of-ESM. Second, migration runs **bottom-up in the require DAG**: a file migrates only after everything it requires has migrated, so every island edge is `.mts → .mts` (named imports, fully typed) and every consumer edge is `.js require(".mts")` (fully typed). The acyclic-graph assumption (enforced by the project's own test cycle, or verified by hand) guarantees an order exists.

The `.ts` probe evidence for the other repository shape lives in the [`--ts` mode section](#the---ts-mode) below.

## The `--ts` mode

`--ts` serves the other repository shape: sources never run on bare Node, so the `.mts` guarantees are unnecessary and `.ts` is the native extension. The input contract is the same JSDoc-typed CommonJS; the output is typed ESM `.ts`. `lib/ts-mode.mjs` owns the planner and the proof. The syntax transform is shared: `transformSyntaxCore` in `lib/transform.mjs` takes a resolver and an import-specifier formatter, and the `.mts` path keeps its own probe unchanged.

Two configurations, detected from the effective root `tsconfig.json` (JSONC and `extends` included):

- Bundler: `moduleResolution: "bundler"` plus an ESM module setting (`esnext`, `es2022`, `es2020`, `es2015`, or `preserve`, which implies bundler). Generated imports keep extensionless relative paths.
- NodeNext: `module: "nodenext"`. The nearest `package.json` of each output must declare `"type": "module"`. Generated imports name the emitted JavaScript: `./leaf.js`, `./folder/index.js`.

Config validation runs before planning and exits with code 2 on failure: the root `tsconfig.json` must own sources, `allowJs` and `checkJs` on, `strict` on, `noCheck` off, `noImplicitAny` not disabled. Targets are the `.js` files the checked project owns, narrowed by the path arguments. Requires are parsed with the TypeScript AST and resolved through `ts.resolveModuleName` with the project's own module settings. A relative require that still resolves to `.js` blocks the target until a later run, even if both files are selected. Non-relative requires that resolve through a local alias instead of `node_modules` are flagged, because runtime resolution belongs to the bundler, not to the tool.

The proof is project-wide and differential, and replaces the per-file probe:

1. Baseline: the original project compiles with its own effective settings plus `noEmit`. Any error blocks all writes for the run, every candidate is reported blocked with a baseline reason, and no target reports `READY`.
2. Proposed: a compiler host overlays the approved `.ts` files in memory and stops seeing their `.js` sources. Only targets the transform accepted enter the proof, so a rejected file is never compiled as a virtual `.ts` file. Config discovery reads the edited `tsconfig.json` text; the JSONC edits come from AST token positions, so comments, globs, and the original entry spelling, including a leading `./`, survive. The config is reparsed through the same virtual view, and each output must be inside the checked program, otherwise the target is flagged `config-excluded` with the entry that needs to change. The coverage check is static and runs before the transform, so a dropped output never reaches the proof.
3. The proposed program compiles with `noEmit`. Every error that is not already expected becomes a `residual-typing` flag on the candidate, carrying the original diagnostic code, including errors in unchanged consumers.
4. Acceptance tries the full batch first. On failure, candidates are retried one by one in path order against the accepted set, so one broken file never blocks an independent one. `--allow-flags=residual-typing` accepts a candidate anyway and records its errors as expected, reported `READY*`. `READY`, config edits, and writes all derive from the same accepted set.

References stay put: existing consumers are never rewritten, and the consumer scan covers `.js`, `.ts`, `.jsx`, and `.tsx` files. Extensionless requires keep resolving to `.ts` in bundler mode, and nodenext generated specifiers already name emitted files. Built-ins and packages convert to imports like `import path from "node:path"`, so no `require` call survives in the output. Explicit `.js` references to a renamed file are flagged, because `tsc` and esbuild map `./leaf.js` to `leaf.ts` but Node's ESM loader does not. Before a rename is approved in bundler mode, same-stem siblings (`leaf.jsx` next to `leaf.js`) are flagged as `ambiguous-path`, because extensionless resolution can move from the sibling to the renamed file. `package.json` script strings that name a renamed source are reported, not rewritten.

Writes preflight every move with `git mv --dry-run` before the first rename, so a conflicted or rejected source aborts the whole batch instead of leaving a half-applied one, then rename, write the transformed content, and apply the config text edits from the same plan the proof checked.

Evidence for the mode, probed with TypeScript 5.9.3, esbuild 0.28.2, Node v22.23.3:

| Check | Result | Consequence |
| --- | --- | --- |
| CJS-shaped `.js` in a `"type": "module"` package, `module: nodenext` | type-checks clean under `checkJs` | legacy require-style sources can migrate in place |
| ESM consumer importing a still-CJS module, `moduleResolution: bundler` | typed through the module's JSDoc, a wrong argument reports TS2345 before migration | consumers keep full type-checking at every stage |
| `require("./leaf")` in a mixed tree where `leaf.ts` exists | resolves to `leaf.ts` for `tsc` and esbuild | consumers stay untouched, extensionless references keep working |
| Extensionless import in an ESM `.ts` file, `module: nodenext` | TS2835 | generated imports must name the emitted `.js` |
| `require("./leaf.js")` with `leaf.ts` present | `tsc` and esbuild resolve it to `leaf.ts`, Node's ESM loader does not | explicit `.js` references to renamed files are flagged |
| `@callback` typedef left as a comment | the transformed annotation names an unknown type, TS2304 | reported as `residual-typing`, the file stays `.js` |
| `require("./leaf")` with `leaf.jsx` and `leaf.js` both present, bundler mode | esbuild loads `leaf.jsx`; after the rename of `leaf.js` to `leaf.ts` it loads `leaf.ts` | same-stem siblings are flagged before a rename is approved |
| a merge-conflicted file in the worktree | `git ls-files` reports it as tracked while `git mv` refuses it | every move is preflighted with `git mv --dry-run` before the first rename |
| esbuild bundle of the fixture at every stage: all `.js`, mixed, fully migrated | identical output and runtime result | the mixed-module build contract holds |

## Scope

Root CommonJS project only: `lib/`, `scripts/`, `test/`, plus config-file reference updates. Out of scope: already-ESM subtrees (`.mjs` projects with their own tsconfig — a separate strictness-first decision), and the `.js` config files themselves (`eslint.config.js` and friends stay `.js`). The `--ts` mode widens the scope to any repository whose sources are checked by the root tsconfig and never run on bare Node.

## Tool layout

```
bin/unjsdoc.mts     CLI; owns the plan report, summary, and flag report
lib/plan.mts        require-DAG levels, rename map, rewrite plan
lib/transform.mts   shared JSDoc → TS syntax transform; the .mts strictness probe
lib/ts-mode.mts     --ts planner, project-wide differential proof, writes
lib/rename.mts      git mv + write transformed content
lib/node-types.mts  locate the shipped @types/node for the probe
test/*.test.mts     rule fixtures, differential checks, end-to-end fixtures
docs/DESIGN.md docs/RUNBOOK.md
```

Why ts-morph and a pinned `typescript@^5`: ts-morph needs the JavaScript compiler API (`ts.createSourceFile`). The TypeScript 7 native (Go) compiler ships no JavaScript compiler API, so the tool always parses and type-checks with its own tsc 5 — a direct dependency, never whatever TypeScript the target project pins. The target project's own tsc stays the sole typecheck authority for its checks; the tool's TS5 never touches them.

The tool's own files are `.mts` (typed ESM): the repository runs the same shape the tool produces, on Node `>= 22.18` type stripping. The tarball is type-stripped `.mjs` built by `scripts/build.mts` — Node does not strip types inside `node_modules`, so the installed CLI stays plain JavaScript.

## CLI

```
unjsdoc --plan <paths...>     # default: dry-run plan
unjsdoc --write <paths...>    # execute batch
unjsdoc --ts [--write] <paths...>   # ESM .ts output for bundler or type-module repos
```

- Targets are files or directories; the tool intersects them with the bottom-up rule: a file whose dependencies are not yet `.mts` is reported `blocked`, not migrated.
- `--write` performs per file: `git mv x.js x.mts`, then writes the transformed content to the new path (rename detection stays clean).
- Exit non-zero if any flag-level residue is unhandled; `--allow-flags` lists flag ids to accept for this batch.
- With `--ts`, unsupported compiler settings exit with code 2 before planning, and a failing strict baseline exits non-zero with nothing written.

## Transform rules

Order matters; rules 1–3 are structural, 4–13 are per-file syntax.

1. **Rename**: `git mv <file>.js <file>.mts`. Same directory, no moves.
2. **Require sites (project-wide)**: every `require("<relative>")` that resolves to a renamed file gets its specifier rewritten to the `.mts` path — in all `.js` consumers, `package.json` script command strings, and root `tsconfig.json` include entries. Resolution-based, not pattern-based: extensionless specifiers are the norm and stay untouched unless their target is renamed. The plan reports every rewrite.
3. **tsconfig include**: root `tsconfig.json` `include` strings that name a renamed file are updated (explicit-path list plus `test/**/*.js`-style globs).
4. **`// @ts-check`** removed. `@ts-expect-error` kept.
5. **Top-level `require` → `import`**: `const { a, b } = require("./x.mts")` becomes `import { a, b } from "./x.mts"`. `require("node:fs")` becomes `import fs from "node:fs"` (default import for node builtins), named destructures become named imports from `node:` builtins.
6. **Lazy `require`**: flagged, never auto-converted. Hoisting a lazy require to a top-level import changes import-time side effects, and projects use intentional lazy requires (optional-dependency probing, deferred cost). Each flagged site is triaged by hand in its batch. `require(<variable>)` or computed targets flag the file the same way.
7. **`module.exports = { a, b }` → `export { a, b }`**: the assumed shape is a single assignment of an object literal with zero `exports.x =` mutations. The assignment statement is removed; names become named exports; aliased and function/arrow properties hoist to declarations. If `module.exports` appears more than once, is reassigned, or is not an object literal, the file flags.
8. **JSDoc types inline** (no fallback exists — TS ignores JSDoc in TS files): `@type {T}` → declaration annotation; `@param {T} name` / `[name]` (optional) → parameter annotations, with destructured sub-tags (`@param {string} options.rootDir`) rolled into an inline object type; `@returns {T}` → return annotation; inline casts `/** @type {T} */ (expr)` → `(expr as T)`.
9. **`@typedef` → `type`/`interface`**: `@typedef {T} Name` → `type Name = T`; `@typedef {object} Name` + `@property` rows → `interface Name { ... }` with descriptions kept as member comments. `import("./x").T` type expressions inside any inlined type are kept verbatim — type-level only, resolvable by TS, never executed.
10. **`@template`** → type parameters on the annotated function/class.
11. **`@enum`** → flagged (TS enum is non-erasable and would fail stripping; `as const` + union type is a hand fix).
12. **`__dirname` / `__filename`** → `import.meta.dirname` / `import.meta.filename` (Node >= 20.11 has both).
13. **Kept verbatim**: `"use strict"` directives (harmless in ESM), shebangs, prose comments, `@example` blocks, any tag the tool does not own.

Flag report (reported, blocks `--write` unless allowed): multi- or non-literal `module.exports`, `require.resolve`, `require.cache`, `module.require`, computed requires, json requires, lazy requires, `module:`-qualified typedef names, `@enum`, mixed typedef docs. Each is a small bounded hand fix recorded per batch.

## Per-batch pipeline (summary — RUNBOOK owns the full procedure)

1. `--plan`: bottom-up check, rename map, rewrite list, flag report.
2. Baseline green: the project's own typecheck must already pass with the batch files added to tsconfig include while still `.js` (any typing errors fixed by hand first — the tool does not invent types).
3. `--write`, then: the project's typecheck, lint, format check, tests, and a `git status` rename sanity check.
4. Commit the batch as one commit.

## Tool self-test

`test/` runs under plain `node --test`:

1. **Rule fixtures**: one input/expected pair per rule, text-compared.
2. **Integration fixture** (`examples/mini-repo`): a mini-DAG (leaf, middle, consumer, test file) copied to a temp git repository, migrated through the real CLI, then asserted three ways:
   - expected text and consumer-rewrite snapshots;
   - runtime: the migrated `.mts` tree imports and runs under type stripping, and the still-CJS test file requires the migrated `.mts` and passes;
   - differential: tsc 5 `--noEmit` is green on the pre-migration `.js` tree (checkJs) and the post-migration `.mts` tree — same strictness before and after, and a deliberately type-broken fixture must fail on both sides.
3. Rule fixtures and differential checks run in-process (ts-morph `Program`); the end-to-end fixture spawns the CLI and git in the temp repository.
4. **`--ts` fixtures** (`examples/ts-bundler`, `examples/ts-nodenext`): plan-level CLI tests plus staged end-to-end migrations into temp git repositories under `.tmp/` inside this repository (outside `node_modules`, so Node type stripping keeps working). The bundler fixture is bundled and run with esbuild at every stage; the nodenext fixture is compiled with `tsc` and the emitted JavaScript is run. Negative checks cover the dirty baseline (TS2345 with location), the callback regression (TS2304), destination collisions, glob-covered includes, the CommonJS-package rejection, and the `--allow-flags` waiver.

## Risks and honest limits

- The tool checks with its own TS5; the project's own check uses whatever TS the project pins. Any divergence surfaces as a typecheck error in step 3 of the pipeline, never silently.
- `import.meta.dirname` needs Node >= 20.11; running migrated `.mts` output directly needs Node >= 22.18 (native type stripping), or a build-time strip.
- ESM runtime semantics differ from CJS in one way that matters here: the graph is assumed acyclic, so the only CJS-only behaviors left are the flagged `require.resolve`/`require.cache` sites.
- The rehearsal (RUNBOOK phase R) is the local proof on a real batch before any working-tree migration.
