# unjsdoc — design

Converts a project's JSDoc-typed CommonJS `.js` files to `.mts` (ESM TypeScript) by script, batch by batch, with the project's own checks as the referee. The output is real TypeScript syntax, not JSDoc. Hand refinement covers only the flagged residue (short flag list below).

The campaign procedure lives in [RUNBOOK.md](./RUNBOOK.md). This file is the tool.

<a id="probe-tables"></a>

## Why .mts and not .ts — verified evidence (probe tables)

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

`--ts` serves the other repository shape: sources never run on bare Node, so the `.mts` guarantees are unnecessary and `.ts` is the native extension. The input contract is the same JSDoc-typed CommonJS; the output is typed ESM `.ts`. `lib/ts-mode.mts` owns the planner and the proof. The syntax transform is shared: `transformSyntaxCore` in `lib/transform.mts` takes a resolver and an import-specifier formatter, and the `.mts` path keeps its own probe unchanged.

Two configurations, detected from the effective root `tsconfig.json` (JSONC and `extends` included):

- Bundler: `moduleResolution: "bundler"` plus an ESM module setting (`esnext`, `es2022`, `es2020`, `es2015`, or `preserve`, which implies bundler). Generated imports keep extensionless relative paths.
- NodeNext: `module: "nodenext"`. The nearest `package.json` of each output must declare `"type": "module"`. Generated imports name the emitted JavaScript: `./leaf.js`, `./folder/index.js`.

Config validation runs before planning and exits with code 2 on failure: the root `tsconfig.json` must own sources, `allowJs` and `checkJs` on, `strict` on, `noCheck` off, `noImplicitAny` not disabled. Targets are the `.js` files the checked project owns, narrowed by the path arguments. Requires are parsed with the TypeScript AST and resolved through `ts.resolveModuleName` with the project's own module settings. A relative require that still resolves to `.js` blocks the target until a later run, even if both files are selected. Non-relative requires that resolve through a local alias instead of `node_modules` are flagged, because runtime resolution belongs to the bundler, not to the tool.

The proof is project-wide and differential, and replaces the per-file probe:

1. Baseline: the original project compiles with its own effective settings plus `noEmit`. Any error blocks all writes for the run, every candidate is reported blocked with a baseline reason, and no target reports `READY`.
2. Proposed: a compiler host overlays the approved `.ts` files in memory and stops seeing their `.js` sources. Only targets the transform accepted enter the proof, so a rejected file is never compiled as a virtual `.ts` file. Config discovery reads the edited `tsconfig.json` text; the JSONC edits come from AST token positions, so comments, globs, and the original entry spelling, including a leading `./`, survive. The config is reparsed through the same virtual view, and each output must be inside the checked program, otherwise the target is flagged `config-excluded` with the entry that needs to change. The coverage check is static and runs before the transform, so a dropped output never reaches the proof.
3. The proposed program compiles with `noEmit`. Every error that is not already expected becomes a `residual-typing` flag on the candidate, carrying the original diagnostic code, including errors in unchanged consumers.
4. Acceptance tries the full batch first. On failure, errors sitting on candidate files mark their files as suspects: the suspects settle recursively and the rest re-proves as one batch, so one broken file never blocks an independent one, and every acceptance follows a clean compile of exactly the accepted set. `--allow-flags=residual-typing` accepts a candidate anyway and records its errors as expected, reported `READY*`. `READY`, config edits, and writes all derive from the same accepted set.

References stay put: existing consumers are never rewritten, and the consumer scan covers `.js`, `.ts`, `.jsx`, and `.tsx` files. Extensionless requires keep resolving to `.ts` in bundler mode, and nodenext generated specifiers already name emitted files. Built-ins and packages convert to imports like `import path from "node:path"`, so no `require` call survives in the output. Explicit `.js` references to a renamed file are flagged, because `tsc` and esbuild map `./leaf.js` to `leaf.ts` but Node's ESM loader does not. Before a rename is approved in bundler mode, same-stem siblings (`leaf.jsx` next to `leaf.js`) are flagged as `ambiguous-path`, because extensionless resolution can move from the sibling to the renamed file. `package.json` script strings that name a renamed source are reported, not rewritten.

Writes preflight the whole batch in two git calls before the first rename (one `ls-files` for tracked sources, one `status --porcelain` for unmerged ones, both with `core.quotePath=false` so non-ascii paths compare raw), so an untracked, conflicted, or rejected source aborts the batch instead of leaving a half-applied one. Then rename, write the transformed content, apply the config text edits from the same plan the proof checked, and stage only the renamed pairs, the rewritten consumers, and the touched configs in one `git add`.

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
| a merge-conflicted file in the worktree | `git ls-files` reports it as tracked while a rename would splice the markers | the batched preflight checks tracked and unmerged state in two git calls before the first rename |
| esbuild bundle of the fixture at every stage: all `.js`, mixed, fully migrated | identical output and runtime result | the mixed-module build contract holds |

## Scope

Root CommonJS project only: `lib/`, `scripts/`, `test/`, plus config-file reference updates. Out of scope: already-ESM subtrees (`.mjs` projects with their own tsconfig — a separate strictness-first decision), and the `.js` config files themselves (`eslint.config.js` and friends stay `.js`). The `--ts` mode widens the scope to any repository whose sources are checked by the root tsconfig and never run on bare Node.

## Tool layout

```
bin/unjsdoc.mts     CLI; owns the plan report, summary, and flag report
lib/plan.mts        require-DAG levels, rename map, rewrite plan
lib/transform.mts   shared JSDoc → TS syntax transform; the .mts strictness probe
lib/ts-mode.mts     --ts planner, project-wide differential proof, writes
lib/rename.mts      preflight + rename + write transformed content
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
- `--write` performs per file: rename `x.js` to `x.mts`, then write the transformed content to the new path; the batch is staged once and rename detection stays clean.
- Exit non-zero if any flag-level residue is unhandled; `--allow-flags` lists flag ids to accept for this batch.
- With `--ts`, unsupported compiler settings exit with code 2 before planning, and a failing strict baseline exits non-zero with nothing written.

## Transform rules

Order matters; rules 1–3 are structural, 4–13 are per-file syntax.

1. **Rename**: plain rename `<file>.js` to `<file>.mts`, staged in one `git add` per batch. Same directory, no moves.
2. **Require sites (project-wide)**: every `require("<relative>")` that resolves to a renamed file gets its specifier rewritten to the `.mts` path — in all `.js` consumers, `package.json` script command strings, and root `tsconfig.json` include entries. Resolution-based, not pattern-based: extensionless specifiers are the norm and stay untouched unless their target is renamed. The plan reports every rewrite.
3. **tsconfig include**: root `tsconfig.json` `include` and `files` strings that name a renamed file exactly are updated. A rename covered only by an entry that stops matching the output (a `test/**/*.js` glob) flags `config-excluded` with the covering entry, so the file never silently leaves the checked program.
4. **`// @ts-check`** removed. `@ts-expect-error` kept.
5. **Top-level `require` → `import`**: `const { a, b } = require("./x.mts")` becomes `import { a, b } from "./x.mts"`. `require("node:fs")` becomes `import fs from "node:fs"` (default import for node builtins), named destructures become named imports from `node:` builtins.
6. **Lazy `require`**: flagged, never auto-converted. Hoisting a lazy require to a top-level import changes import-time side effects, and projects use intentional lazy requires (optional-dependency probing, deferred cost). Each flagged site is triaged by hand in its batch. `require(<variable>)` or computed targets flag the file the same way.
7. **`module.exports = { a, b }` → `export { a, b }`**: the assumed shape is a single assignment of an object literal with zero `exports.x =` mutations. The assignment statement is removed; names become named exports; aliased and function/arrow properties hoist to declarations. If `module.exports` appears more than once, is reassigned, or is not an object literal, the file flags.
8. **JSDoc types inline** (no fallback exists — TS ignores JSDoc in TS files): `@type {T}` → declaration annotation; `@param {T} name` / `[name]` (optional) → parameter annotations, with destructured sub-tags (`@param {string} options.rootDir`) rolled into an inline object type; a sub-tag without its own `{T}` flags `subtags-without-type` instead of filling `unknown`; `@param {...T} args` on a rest parameter → `args: T[]`, and a dots form on a plain parameter flags `param-shape-conflict`; an `@type` without `{T}` flags `type-missing-type` instead of inventing a type; `@returns {T}` → return annotation; inline casts `/** @type {T} */ (expr)` → `(expr) as T`, kept inside the parens as `(expr as T)` only when a trailing `(`, `[`, `.`, or backtick would extend the type past the cast. Tags are parsed from the raw comment text, because the AST merges untyped duplicate tags into their predecessor.
9. **`@typedef` → `type`/`interface`**: `@typedef {T} Name` → `type Name = T`; `@typedef {object} Name` + `@property` rows → `interface Name { ... }` with descriptions kept as member comments; a `@property` row without its own `{T}` flags `property-missing-type` instead of filling `unknown`, and a dotted `@property` row flags `property-dotted`. `import("./x").T` type expressions inside any inlined type are rewritten through the same rename map when the specifier resolves to a renamed file; external and unresolved specifiers stay verbatim.
10. **`@template`** → type parameters on the annotated function/class.
11. **`@enum`** → flagged (TS enum is non-erasable and would fail stripping; `as const` + union type is a hand fix).
12. **`__dirname` / `__filename`** → `import.meta.dirname` / `import.meta.filename` (Node >= 20.11 has both).
13. **Kept verbatim**: `"use strict"` directives (harmless in ESM), shebangs, prose comments, `@example` blocks, any tag the tool does not own.

Flag report (reported, blocks `--write` unless allowed): every kind below except the unwaivable ones. Each is a small bounded hand fix recorded per batch.

<a id="flag-catalog"></a>

## Flag catalog

`--allow-flags` ids match the `id` column exactly. Unwaivable kinds never stop blocking, even when allowed.

### Default mode (`.mts`)

| id | trigger | manual fix |
| --- | --- | --- |
| `annotation-multi-declarator` | an `@type` doc precedes a multi-declarator `const a = 1, b = 2` | split the declaration or annotate each declarator |
| `arrow-paren-required` | an arrow parameter has no parentheses, so no annotation can attach | add the parentheses |
| `cast-unbalanced` | an inline `@type` cast has no matching closing paren | balance the expression or drop the cast |
| `cjs-class-pattern` | an explicit `@constructor` tag or a `.prototype.` assignment | rewrite the constructor function as a `class` |
| `config-excluded` (unwaivable) | the renamed file would fall out of the checked program | adjust the `include`/`files` entries |
| `computed-require` | `require(<expression>)` with a non-literal argument | make the specifier a literal or convert by hand |
| `constructor-accessor-jsdoc` | JSDoc on a constructor, getter, or setter | move the tags into TS syntax by hand |
| `dependency-not-migrated` | a require resolves to a file that is still `.js` | migrate the dependency first (bottom-up order) |
| `destructured-param-typed` | a destructured parameter carries `@param` tags | annotate the binding pattern by hand |
| `enum` | `@enum` tag: a TS enum is non-erasable and breaks type stripping | use `as const` plus a union type |
| `extends-tag` | an `@extends` tag on a class | move the clause into the `class` syntax by hand |
| `implements-tag` | an `@implements` tag on a class | move the clause into the `class` syntax by hand |
| `jsdoc-type-syntax` | an inlined type uses JSDoc-only syntax, for example a closure `function(string): number` | rewrite the type in TS syntax (`(arg: string) => number`) |
| `json-require` | `require("./x.json")` | use a `.ts` data module or import attributes by hand |
| `lazy-require` | a `require` inside a function body | hoist to a top-level import, or keep it and allow per batch |
| `mixed-typedef-doc` | a doc mixes `@typedef` with other owning tags | split the tags into separate docs |
| `module-exports-operator` | a compound `module.exports +=`-style assignment | rewrite as a single assignment or convert by hand |
| `module-exports-shape` | `module.exports` is not one object-literal assignment | rewrite the export shape or convert by hand |
| `multiple-module-exports` | `module.exports` is assigned more than once | consolidate into one assignment |
| `overload-tag` | an `@overload` tag | write TS overload signatures by hand |
| `param-shape-conflict` | a dots-form `@param {...T}` type on a plain parameter | correct the JSDoc form |
| `property-dotted` | a `@property` row names a nested member (`a.b`) | flatten the row into a nested type by hand |
| `property-missing-type` | a `@property` row without its own `{T}` | add the type to the row |
| `qualified-typedef` | a `module:`-qualified or dotted `@typedef` name | rename the type or emit it by hand |
| `require-property` | `require.resolve`, `require.cache`, or `module.require` | convert the call by hand |
| `residual-module` | a `module.x` or `exports.x` reference survives the conversion | convert the reference by hand |
| `residual-require` | a `require(...)` call survives the conversion | convert the call by hand |
| `residual-typing` | the strict probe found an error in the converted output, except unresolvable relative imports | fix the typing by hand |
| `return-unbalanced` | the `@returns` annotation found no closing paren | fix the signature |
| `satisfies-tag` | an `@satisfies` tag | use a `satisfies` expression by hand |
| `splice-overlap` (unwaivable) | internal: two edits overlap, the output would be corrupt | report it as a tool bug |
| `subtags-without-type` | a `@param` sub-property tag without its own `{T}` | add the type to the sub-tag |
| `template-on-arrow` | an `@template` tag on an arrow function | name the arrow or move the tag to a declaration |
| `this-param` | a `@param {T} this`-style receiver tag | type the receiver by hand |
| `this-tag` | an `@this` tag | type the receiver by hand |
| `typedef-index-signature` | an `Object<T, U>` typedef form | use a mapped or `Record` type by hand |
| `typedef-missing-type` | a `@typedef` without `{T}` | add the type |
| `type-missing-type` | an `@type` without `{T}` | add the type or drop the tag |
| `type-tag-orphan` | an `@type` doc with no declaration to annotate | move the doc or annotate by hand |
| `unsupported-import-binding` | an import binding shape the converter does not own (default values, renames in patterns) | rewrite the binding by hand |
| `unresolved-relative` | a relative require resolves to nothing | fix the specifier |

### `--ts` mode additions

| id | trigger | manual fix |
| --- | --- | --- |
| `ambiguous-path` | a same-stem sibling (`.jsx`, `.mjs`, ...) competes for the same extensionless specifier | rename or remove the sibling |
| `cjs-package` | nodenext mode: the nearest `package.json` does not declare `type: module` | set `type: module` or use bundler mode |
| `destination-exists` (unwaivable) | the target `.ts` path already exists | remove or rename the existing file |
| `esm-syntax` | the file already uses `import`/`export` syntax | nothing to migrate, or convert by hand |
| `explicit-js-reference` (report only) | a consumer references the renamed file with an explicit `.js` suffix | update the reference |
| `local-alias` | a require resolves through a local `paths` alias | convert the alias reference by hand |
| `not-js` (unwaivable) | the target argument is not a `.js` file | pass `.js` files |
| `outside-project` (unwaivable) | the file is not included by `tsconfig.json` | add it to the config or use the default mode |
| `ts-nocheck` | the file disables checking with `// @ts-nocheck` | remove the pragma |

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
