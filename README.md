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
       alt="An unjsdoc batch runs three stages: plan scopes lib, scripts, and test and orders the require graph bottom-up; transform inlines JSDoc types and converts CommonJS to typed ESM; probe type-checks the output with strict tsc. On a strictness match the file is renamed and staged with git and consumers are rewritten; residue is reported as a flag and blocks the batch.">
</p>

Each run plans, transforms, and probes. The transform inlines JSDoc types into syntax and rewrites CommonJS to ESM. The probe type-checks the output with the tool's own strict `tsc`: every strict error except unresolvable relative imports flags the file instead of writing it. Written files are renamed and staged with one `git add` that covers only the renamed pairs, the rewritten consumers, and the touched configs, and every consumer `require` that resolves to a renamed file is rewritten, so `.js` consumers keep working during the migration.

Transform rules and the full flag catalog: [docs/DESIGN.md](docs/DESIGN.md). Campaign procedure: [docs/RUNBOOK.md](docs/RUNBOOK.md).

## The `--ts` mode

`--ts` outputs ESM `.ts` instead of `.mts`, for repositories that ship through a bundler or compile and run emitted JavaScript. The `.mts` guarantees are unnecessary there, and `.ts` is the native extension. Two configurations are supported:

- `moduleResolution: "bundler"` with an ESM module setting, for example `module: "esnext"`: sources ship through a bundler.
- `module: "nodenext"`, with the nearest `package.json` of each output declaring `"type": "module"`: sources run as emitted JavaScript.

The plan is stricter than the `.mts` plan, because bundlers and emit steps give breakage more room to hide:

- The original project must already compile clean under its own strict `checkJs` settings. A failing baseline is reported with file, location, and diagnostic code, every target is reported blocked, and nothing is written until you fix it.
- The proposed project is compiled in memory before anything is written: approved `.ts` files replace their `.js` sources, the edited `tsconfig.json` is reparsed, and the whole program, including unchanged consumers, must produce no new errors. Only targets the transform accepted enter the proof, so a rejected file is never compiled as a virtual `.ts` file, and `READY`, config edits, and writes all come from the same accepted set. New errors are reported as `residual-typing` flags carrying the original TypeScript diagnostic code.
- The full candidate batch is tried first. If it fails, candidates are retried one by one in path order against the accepted set, so one broken file cannot block an independent one.
- Before the first rename, the whole batch is preflighted in two git calls, so an untracked, conflicted, or rejected source aborts the batch instead of leaving it half applied.

References behave differently from the `.mts` mode, because the module system is somebody else's job:

- In the bundler configuration, generated imports keep extensionless relative paths, and existing consumers are never rewritten.
- In the nodenext configuration, generated imports name the emitted JavaScript: `./leaf.js`, `./folder/index.js`. Built-ins and packages become imports like `import path from "node:path"`, so no `require` call survives in the output.
- A same-stem sibling is flagged before a rename is approved: with `leaf.jsx` next to `leaf.js`, an extensionless `require("./leaf")` loads `leaf.jsx` today and would load `leaf.ts` after the rename. Node's own resolution never loads those siblings, so the flag guards bundler mode.
- An explicit `.js` runtime reference to a renamed file is flagged. TypeScript and esbuild resolve `./leaf.js` to `leaf.ts`, but Node's own ESM loader and stricter bundlers do not, so the reference stays yours to update. The scan covers `.js`, `.ts`, `.jsx`, and `.tsx` consumers.
- `tsconfig.json` `files` and `include` entries that name a renamed file exactly are updated with JSONC text edits that preserve comments, globs, and the original spelling, including a leading `./`. An output that would fall out of the checked program is flagged with the entry that needs to change, and a blocked or flagged target never causes a config edit.
- `package.json` script strings that name a renamed source are reported as flags, not rewritten: how those scripts launch or build source files stays yours.

The `--ts` probe table (every row run against the real compilers with TypeScript 5.9.3 and esbuild 0.28) is canonical in [`docs/DESIGN.md`](docs/DESIGN.md#probe-tables).

A runnable example lives in `examples/ts-bundler`:

```sh
cd examples/ts-bundler
git init -q && git add -A
node ../../bin/unjsdoc.mts --ts --plan src
```

## Flags

Flagged patterns are reported, never converted: the flagged file stays `.js`, and the manual fix is yours before the batch commits. The full catalog (id, trigger, manual fix, waiver status) is canonical in [`docs/DESIGN.md`](docs/DESIGN.md#flag-catalog); `--allow-flags` ids must match the printed ids exactly. `splice-overlap` in the default mode and `destination-exists`, `config-excluded`, `outside-project`, `not-js` in `--ts` mode cannot be waived.

## Quick start

The repository ships a runnable example. In a clone of this repository, with dependencies installed:

```sh
cd examples/mini-repo
git init -q && git add -A   # the tool renames and stages with git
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

Nothing is published yet; run the CLI from a clone of this repository (Node `>= 22.18` for type stripping):

```
node bin/unjsdoc.mts --plan lib            # dry run: report, nothing is written
node bin/unjsdoc.mts --write lib           # rename ready targets, rewrite consumers
node bin/unjsdoc.mts --write lib --allow-flags lazy-require,json-require
node bin/unjsdoc.mts --plan lib --format json   # one JSON object instead of the text report
node bin/unjsdoc.mts --version
```

When the package ships to npm, the `node bin/unjsdoc.mts` prefixes above become `npx unjsdoc`.

Run from the repository root: a `package.json` and a `tsconfig.json` must exist there, because the tool rewrites `tsconfig` include entries and `package.json` script strings that name renamed files.

`--allow-flags` ids are validated against the flag catalog: an unknown id exits 2 with the valid list, and a warning names any id that cannot be waived (`splice-overlap` and `config-excluded` in the default mode; `destination-exists`, `config-excluded`, `outside-project`, `not-js` with `--ts`) and any report-only id (`explicit-js-reference` with `--ts`). `--plan` and `--write` are mutually exclusive. `--format json` keeps raw flag details and locations; the text report strips control characters.

Per file, `--write` renames `x.js` to `x.mts`, writes the transformed content to the new path, then rewrites every consumer `require` specifier that resolves to a renamed file: in `.js` consumers, `package.json` scripts, and `tsconfig.json` include entries. The renamed pairs, the rewritten consumers, and the touched configs are staged in one `git add`; nothing else in the worktree is staged. The target repository must be a git repository.

Exit codes:

- 0: `--plan` found at least one READY target, or `--write` completed.
- 1: `--plan` matched no target or found none ready (every target blocked or flagged), or the `--ts` strict baseline failed; `--write` had nothing to write, or a write failed.
- 2: usage errors (no arguments, unknown option, `--plan` with `--write`, an invalid `--allow-flags` id, an invalid `--format` value), no `package.json` or `tsconfig.json` in the working directory, or CONFIG diagnostics (an unparseable `tsconfig.json` or `package.json`, an extends-only or solution-style config, unsupported `--ts` settings).

A blocked or flagged target never blocks the ready ones in the same batch.

## Assumptions

The tool assumes:

- Input is JSDoc-typed CommonJS Node code (`// @ts-check` on, `checkJs` on).
- One `module.exports =` assignment per file: a single object literal, no `exports.x =` mutations, no reassignment.
- Relative specifiers are literal strings, extensionless or explicit; both are rewritten when they resolve to a renamed file. A relative specifier that resolves to nothing flags `unresolved-relative` in both modes, and explicit `./leaf.js` references are reported in `--ts` bundler mode (see the flag catalog in `docs/DESIGN.md`).
- The require graph is acyclic: a bottom-up order must exist.
- Default output is `.mts` ESM, for code that Node runs directly.
- Files that break an assumption are flagged instead of converted.

The tool scans `lib/`, `scripts/`, and `test/` for candidate `.js` files. Config files and anything outside those directories stay untouched.

`--ts` adds its own contract on top: `allowJs` and `checkJs` on, `strict` on, `noCheck` and `noImplicitAny: false` off, and a source-owning root `tsconfig.json`. Instead of the fixed directory scan, targets are the `.js` files the checked project owns, so `src/` and any other source directory are in scope.

## Why `.mts`

The full probe table (every row run against the real compilers before the tool was built: Node v22.23.3, TypeScript 5.9.3, the TypeScript 7 native preview where a row says TS7) is canonical in [`docs/DESIGN.md`](docs/DESIGN.md#probe-tables); the copy there includes the `.mts`-inside-`node_modules` row and the exact diagnostic codes.

The target tsconfig `module`/`moduleResolution` must move to `nodenext` before the first batch, because `node16` predates typed require-of-ESM. Migration is bottom-up in the require graph, so every converted edge runs `.mts` to `.mts` (named imports, fully typed) and every consumer edge is `.js` requiring `.mts` (fully typed).

## The proof

The tool type-checks with its own TypeScript 5. `typescript@^5` is a direct dependency because the TypeScript 7 native compiler ships no JavaScript compiler API, which the AST work needs. The two modes prove differently:

- Default mode: a per-file probe. The transformed file is compiled alone in a synthetic strict project (`noImplicitAny`, `strict`, the shipped `@types/node`); every error except unresolvable relative imports becomes a `residual-typing` flag, so a file with implicit-any residue is flagged instead of written. The probe cannot see import resolution across files, the repository's own tsconfig, or options beyond strict; the project's own typecheck stays the authority in the per-batch pipeline.
- `--ts` mode: a project-wide differential proof. Before migration, the input `.js` tree must already pass strict `checkJs` type-checking; after migration, the proposed `.ts` tree must pass the same strictness; a deliberately type-broken fixture fails type-checking on both sides.

## Comparison with other tools

[ts-migrate](https://github.com/airbnb/ts-migrate) also inlines JSDoc into TS annotations through its jsdoc plugin, so the real difference is residue handling: ts-migrate reaches a compiling project by silencing errors (`any`, `$TSFixMe`, `@ts-ignore`), while this tool keeps strictness in charge and you fix the flagged residue by hand. It has been unmaintained for years (last publish 2022).

The closest rival is [Rehearsal](https://github.com/rehearsal-js/rehearsal-js): it also runs a graph-ordered leaf-to-trunk campaign with `git mv` renames, but it infers types when JSDoc is missing and suppresses unresolved errors with `@ts-expect-error @rehearsal TODO` comments, where this tool refuses to invent or suppress anything (last publish 2023).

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
