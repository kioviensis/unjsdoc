<p align="center">
  <img src="./assets/readme/hero.svg" width="100%"
       alt="unjsdoc: a Node codemod that promotes JSDoc types to real TypeScript, with proof that nothing was lost.">
</p>

> Promote JSDoc types to real TypeScript, with proof that nothing was lost.

`unjsdoc` converts JSDoc-typed CommonJS `.js` files into typed ESM `.mts` files, bottom-up through the require graph: a file is converted only after everything it requires is already converted, so the files that are not yet migrated stay fully type-checked against the files that are. The `--ts` mode converts the same input into typed ESM `.ts` files for repositories whose sources never run on bare Node.

Requires Node `>= 20` when installed: the published package is plain `.mjs`, type-stripped at pack time. Running from a clone of this repository needs Node `>= 22.18` (built-in type stripping of the `.mts` sources).

**It refuses what it cannot prove. That is the feature.** A pattern that cannot be converted without changing behavior is reported as a flag and blocks the batch instead of being guessed at.

## Before / after

Input, `lib/leaf.js`:

```js
// @ts-check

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
/**
 * Doubles a number.
 */
function double(n: number): number {
  return n * 2;
}

export { double };
```

The JSDoc types became real TypeScript syntax. Nothing else changed.

## How it works

<p align="center">
  <img src="./assets/readme/how-it-works.svg" width="100%"
       alt="An unjsdoc batch runs three stages: plan scopes lib, scripts, and test and orders the require graph bottom-up; transform inlines JSDoc types and converts CommonJS to typed ESM; probe type-checks the output with strict tsc. On a strictness match the file is written with git mv and consumers are rewritten; residue is reported as a flag and blocks the batch.">
</p>

Each run plans, transforms, and probes. The transform inlines JSDoc types into syntax and rewrites CommonJS to ESM. The probe type-checks the output with the tool's own strict `tsc`: the `.mts` result must match the input's strictness exactly, or the file is flagged instead of written. Written files move with `git mv`, and every consumer `require` that resolves to a renamed file is rewritten, so `.js` consumers keep working during the migration.

Transform rules and the full flag catalog: [docs/DESIGN.md](docs/DESIGN.md). Campaign procedure: [docs/RUNBOOK.md](docs/RUNBOOK.md).

## The `--ts` mode

`--ts` outputs ESM `.ts` instead of `.mts`, for repositories that ship through a bundler or compile and run emitted JavaScript. The `.mts` guarantees are unnecessary there, and `.ts` is the native extension. Two configurations are supported:

- `moduleResolution: "bundler"` with an ESM module setting, for example `module: "esnext"`: sources ship through a bundler.
- `module: "nodenext"`, with the nearest `package.json` of each output declaring `"type": "module"`: sources run as emitted JavaScript.

The plan is stricter than the `.mts` plan, because bundlers and emit steps give breakage more room to hide:

- The original project must already compile clean under its own strict `checkJs` settings. A failing baseline is reported with file, location, and diagnostic code, every target is reported blocked, and nothing is written until you fix it.
- The proposed project is compiled in memory before anything is written: approved `.ts` files replace their `.js` sources, the edited `tsconfig.json` is reparsed, and the whole program, including unchanged consumers, must produce no new errors. Only targets the transform accepted enter the proof, so a rejected file is never compiled as a virtual `.ts` file, and `READY`, config edits, and writes all come from the same accepted set. New errors are reported as `residual-typing` flags carrying the original TypeScript diagnostic code.
- The full candidate batch is tried first. If it fails, candidates are retried one by one in path order against the accepted set, so one broken file cannot block an independent one.
- Before the first rename, every move is preflighted with `git mv --dry-run`, so a conflicted or rejected source aborts the whole batch instead of leaving it half applied.

References behave differently from the `.mts` mode, because the module system is somebody else's job:

- In the bundler configuration, generated imports keep extensionless relative paths, and existing consumers are never rewritten.
- In the nodenext configuration, generated imports name the emitted JavaScript: `./leaf.js`, `./folder/index.js`. Built-ins and packages become imports like `import path from "node:path"`, so no `require` call survives in the output.
- A same-stem sibling is flagged before a rename is approved: with `leaf.jsx` next to `leaf.js`, an extensionless `require("./leaf")` loads `leaf.jsx` today and would load `leaf.ts` after the rename. Node's own resolution never loads those siblings, so the flag guards bundler mode.
- An explicit `.js` runtime reference to a renamed file is flagged. TypeScript and esbuild resolve `./leaf.js` to `leaf.ts`, but Node's own ESM loader and stricter bundlers do not, so the reference stays yours to update. The scan covers `.js`, `.ts`, `.jsx`, and `.tsx` consumers.
- `tsconfig.json` `files` and `include` entries that name a renamed file exactly are updated with JSONC text edits that preserve comments, globs, and the original spelling, including a leading `./`. An output that would fall out of the checked program is flagged with the entry that needs to change, and a blocked or flagged target never causes a config edit.
- `package.json` script strings that name a renamed source are reported as flags, not rewritten: how those scripts launch or build source files stays yours.

Every row of this table was probed against the real compilers and tools, with TypeScript 5.9.3 and esbuild 0.28:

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

A runnable example lives in `examples/ts-bundler`:

```sh
cd examples/ts-bundler
git init -q && git add -A
node ../../bin/unjsdoc.mts --ts --plan src
```

## Flags

These patterns are reported, never converted. `--allow-flags` accepts the listed kinds for one batch, and the manual fix is then yours:

- lazy `require` inside a function: hoisting it changes import-time side effects
- `require.resolve`, `require.cache`, `module.require`
- computed or non-literal `require(...)`
- `require("./file.json")`
- multiple or non-literal `module.exports` assignments
- `@enum`: TS enums are non-erasable and would break type stripping
- `module:`-qualified or dotted `@typedef` names
- residual implicit-any typing in the transformed output (the strictness probe)

The `--ts` mode reports additional kinds: a source outside the checked project, a file that already uses ESM syntax, `@ts-nocheck`, an unresolved relative require, a require through a local alias, a destination that already exists, a same-stem sibling that can change bundler resolution, an output the checked program would drop, a CommonJS package in the nodenext configuration, and project-wide residual typing. Four of those cannot be waived: `destination-exists`, `config-excluded`, `outside-project`, and `not-js`.

## Quick start

The repository ships a runnable example. In a clone of this repository, with dependencies installed:

```sh
cd examples/mini-repo
git init -q && git add -A   # the tool renames via `git mv`
node ../../bin/unjsdoc.mts --plan lib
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
node ../../bin/unjsdoc.mts --write lib/leaf.js
node ../../bin/unjsdoc.mts --write lib/mid.js
node ../../bin/unjsdoc.mts --write scripts/entry.js
node scripts/entry.mts      # runs the migrated tree (Node >= 22.18)
node test/mid.test.js       # CJS test requiring migrated .mts still passes
```

## Usage

```
Usage: unjsdoc [--plan] [--write] [--ts] [--allow-flags kind1,kind2] <paths...>

--plan is the default: no file is touched.
--write renames ready targets and updates the affected config entries.
--ts converts to ESM .ts instead of .mts, for projects that ship through a
bundler (moduleResolution bundler) or declare type module (module nodenext).
Without --ts a target is ready when every in-scope require dependency is
already .mts and the transform reports no flags (or only allowed kinds).
With --ts readiness also requires a clean strict baseline and a passing
project-wide differential proof.
```

Run from the repository root: a `package.json` and a `tsconfig.json` must exist there, because the tool rewrites `tsconfig` include entries and `package.json` script strings that name renamed files.

```sh
npx unjsdoc --plan lib            # dry run: report, nothing is written
npx unjsdoc --write lib           # rename ready targets, rewrite consumers
npx unjsdoc --write lib --allow-flags lazy-require,json-require
```

Per file, `--write` does `git mv x.js x.mts`, then writes the transformed content to the new path, then rewrites every consumer `require` specifier that resolves to a renamed file: in `.js` consumers, `package.json` scripts, and `tsconfig.json` include entries. The target repository must be a git repository.

Exit codes:

- `--plan` exits non-zero when no target matched.
- `--write` exits non-zero when nothing was ready to write or a flag blocks every target.
- With `--ts`, unsupported compiler settings exit with code 2 before planning, and a failing strict baseline exits non-zero with nothing written.

A blocked or flagged target never blocks the ready ones in the same batch.

## Assumptions

The tool assumes:

- Input is JSDoc-typed CommonJS Node code (`// @ts-check` on, `checkJs` on).
- One `module.exports =` assignment per file: a single object literal, no `exports.x =` mutations, no reassignment.
- Relative specifiers are extensionless (`require("./leaf")`, not `require("./leaf.js")`).
- The require graph is acyclic: a bottom-up order must exist.
- Default output is `.mts` ESM, for code that Node runs directly.
- Files that break an assumption are flagged instead of converted.

The tool scans `lib/`, `scripts/`, and `test/` for candidate `.js` files. Config files and anything outside those directories stay untouched.

`--ts` adds its own contract on top: `allowJs` and `checkJs` on, `strict` on, `noCheck` and `noImplicitAny: false` off, and a source-owning root `tsconfig.json`. Instead of the fixed directory scan, targets are the `.js` files the checked project owns, so `src/` and any other source directory are in scope.

## Why `.mts`

Every probe was run before this tool was built: Node v22.23.3, TypeScript 5.9.3, and the TypeScript 7 native preview where a row says TS7.

| Probe | Result | Consequence |
| --- | --- | --- |
| `module.exports = {...}` inside a `.ts` file | runs; TS7 reports TS2459 "not exported" for consumers | CJS `.ts` has no typed export shape |
| `export =` inside a `.ts` file | Node type-stripping refuses it (non-erasable syntax) | the one TS construct that types CJS `.ts` is unrunnable |
| JSDoc `@param`/`@type` inside `.ts`/`.mts` | ignored (TS7006 implicit-any) | no JSDoc fallback: every type must inline into syntax |
| `import`/`export` syntax in a `.ts` file, package `type: commonjs` | runtime fails: "Failed to load the ES module" | ESM-syntax `.ts` is dead in a CommonJS package |
| `.mts` file, same package | always ESM; runs | `.mts` is the only strippable, typed, phased option |
| CJS `.js` doing `require("./x.mts")` | runs; TS under `module: nodenext` types it fully | consumers may stay `.js` during phasing |
| `node --test` on `.mts` | passes | test files migrate like any other |
| `import { q } from "./dep.js"` (`.mts` → CJS `.js`) | runs; TS reports TS2305 | avoided by bottom-up ordering, never occurs |
| `stripTypeScriptTypes` from `node:module` | available | source-parsing tooling keeps working on migrated files |
| coverage tools (for example c8) | run, but default include patterns miss `.mts` | add `**/*.mts` to include patterns (batch-0 config item) |

The target tsconfig `module`/`moduleResolution` must move to `nodenext` before the first batch, because `node16` predates typed require-of-ESM. Migration is bottom-up in the require graph, so every converted edge runs `.mts` to `.mts` (named imports, fully typed) and every consumer edge is `.js` requiring `.mts` (fully typed).

## The proof

The tool type-checks with its own TypeScript 5. `typescript@^5` is a direct dependency because the TypeScript 7 native compiler ships no JavaScript compiler API, which the AST work needs. The proof is differential:

- Before migration, the input `.js` tree must already pass strict `checkJs` type-checking.
- After migration, the `.mts` tree must pass the same strictness.
- A deliberately type-broken fixture must fail type-checking on both sides.

The strictness probe is part of the transform itself: if the transformed output still contains implicit-any residue, the file is flagged instead of written.

## Comparison with ts-migrate

The closest tool is [ts-migrate](https://github.com/airbnb/ts-migrate). It has been unmaintained for years, and it is philosophically the opposite of this tool. ts-migrate reaches a compiling project by silencing errors: it inserts `any`, `$TSFixMe`, and `@ts-ignore` until the build goes quiet. `unjsdoc` instead keeps strictness in charge: you fix the flagged residue by hand, and nothing is lost in the conversion.

## Requirements

- Node >= 20 to run the tool.
- Node >= 22.18 to run migrated `.mts` output directly (native type stripping), or strip types at build time for older runtimes. The emitted `import.meta.dirname`/`import.meta.filename` need Node >= 20.11.
- The target repository is a git repository and has `package.json` and `tsconfig.json` at its root.

## Development

```sh
npm install
npm run typecheck     # tsc --noEmit, strict, over the tool's own sources
npm run lint          # eslint
npm run format:check  # prettier --check
npm test              # node --test: rule fixtures, differential checks, e2e fixture
npm run build         # strip .mts sources to plain .mjs in dist/ for npm pack
```

The tool's own sources are typed `.mts` files, run directly through Node's type stripping — the same zero-build shape the tool's default output produces. `npm run build` (also `npm pack`, via `prepack`) strips them into `dist/` for publishing: Node refuses to run `.mts` files from inside `node_modules`, so the installed CLI ships as plain `.mjs`.

## License

[MIT](LICENSE)
