# AGENTS.md

Guidance for coding agents in unjsdoc. Keep this concrete and synchronized. Code is the source of truth; docs are operational references.

## Project Shape

- unjsdoc is a Node CLI codemod: JSDoc-typed CommonJS `.js` to typed ESM `.mts` (default) or typed ESM `.ts` (`--ts`), migrated bottom-up through the require graph.
- `bin/unjsdoc.mts` owns argument parsing, the plan report, and the flag report.
- `lib/plan.mts` builds the `.mts` plan: scope, require DAG, blocked targets, rename map, consumer and config rewrites.
- `lib/transform.mts` holds the shared JSDoc-to-TypeScript syntax transform (`transformSyntaxCore`) and the `.mts` strictness probe (`transformFile`).
- `lib/ts-mode.mts` owns the `--ts` mode: config validation, planner, project-wide differential proof, and writes.
- `lib/rename.mts` applies `.mts` writes: `git mv`, content writes, consumer and config rewrites.
- `lib/node-types.mts` locates the shipped `@types/node` for the probe.
- `assets/readme/` holds the README SVG hero and the mechanism diagram.
- `test/*.test.mts` holds rule fixtures, differential strictness checks, and the end-to-end fixtures that run `examples/mini-repo`, `examples/ts-bundler`, and `examples/ts-nodenext` through the real CLI. The `--ts` tests create temp git repositories under `.tmp/` (gitignored) so `tsc`, `esbuild`, and `@types/node` resolve from this repository's `node_modules`.
- `docs/DESIGN.md` is the transform-rule reference; `docs/RUNBOOK.md` is the campaign procedure.
- `scripts/build.mts` type-strips `bin/` + `lib/` to plain `.mjs` in gitignored `dist/` at pack time (`prepack`): Node refuses to run `.mts` from inside `node_modules`, so the published CLI is the stripped `.mjs`. `scripts/check-package-files.mts` validates the tarball against Git plus `dist/`.

## Operating Rules

- All sources are typed `.mts` running directly on Node `>= 22.18` through type stripping; `erasableSyntaxOnly` in tsconfig keeps the syntax strippable. Add types in TypeScript syntax.
- Preserve the flag-not-convert discipline: a transform never guesses at a pattern it cannot prove; new uncertainty becomes a new flag kind with a test.
- The CLI defaults to `--plan`; nothing is written without `--write`.
- In `--ts` mode, run the probes before writing assertions: every flag kind and every proof behavior needs a fixture that can fail.
- Checks before finishing: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, `npm run check:package`.
- Keep `examples/mini-repo` and the README quick start synchronized; the end-to-end test runs both. Keep the `examples/ts-*` fixtures synchronized with `test/ts-mode.test.mts` and `test/ts-e2e.test.mts`.
