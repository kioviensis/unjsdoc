# AGENTS.md

Guidance for coding agents in unjsdoc. Keep this concrete and synchronized.
Code is the source of truth; docs are operational references.

## Project Shape

- unjsdoc is a Node CLI codemod: JSDoc-typed CommonJS `.js` to typed ESM
  `.mts`, migrated bottom-up through the require graph.
- `bin/unjsdoc.mjs` owns argument parsing, the plan report, and the flag
  ledger output.
- `lib/plan.mjs` builds the plan: scope, require DAG, blocked targets, rename
  map, consumer and config rewrites.
- `lib/transform.mjs` holds the per-file JSDoc-to-TypeScript transform rules
  and the strictness probe.
- `lib/rename.mjs` applies `--write`: `git mv`, content writes, consumer and
  config rewrites.
- `lib/node-types.mjs` locates the shipped `@types/node` for the probe.
- `test/*.test.mjs` holds rule fixtures, differential strictness checks, and
  the end-to-end fixture that runs `examples/mini-repo` through the real CLI.
- `docs/DESIGN.md` is the transform-rule reference; `docs/RUNBOOK.md` is the
  campaign procedure.

## Operating Rules

- All sources are JSDoc-typed `.mjs` under strict `checkJs`; add types via
  JSDoc, do not rename files to `.ts`.
- Preserve the flag-not-convert discipline: a transform never guesses at a
  pattern it cannot prove; new uncertainty becomes a new flag kind with a
  test.
- The CLI defaults to `--plan`; nothing is written without `--write`.
- Gates before finishing: `npm run typecheck`, `npm run lint`, `npm run
format:check`, `npm test`, `npm run check:package`.
- Keep `examples/mini-repo` and the README quick start synchronized; the
  end-to-end test runs both.
