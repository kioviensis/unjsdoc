# JS → TypeScript migration — end-to-end runbook

Audience: whoever runs the migration campaign. Tool design:
[DESIGN.md](./DESIGN.md). Rule of the campaign: **every batch ends green under
the project's own gates, in one commit, revertible alone.** Nothing in the
working tree is ever left migrated-but-red.

## Phase 0 — one-time config (before any migration)

1. `tsconfig.json`: `module`/`moduleResolution` `node16 → nodenext`;
   keep `allowImportingTsExtensions` if the project uses `noEmit` (it becomes
   useful once `.mts` specifiers appear).
2. ESLint: add a `*.mts` block with the TypeScript parser
   (`@typescript-eslint/parser`). Without it, renamed files silently drop out
   of lint.
3. Prettier/format scripts: add `"**/*.mts"` to the format globs.
4. Coverage: add `**/*.mts` to the coverage include patterns (c8's defaults
   miss `.mts`; probed).
5. Source-parsing tooling (affected-test graphs, dependency cruisers): strip
   `.mts` sources before parsing (`stripTypeScriptTypes` from `node:module`),
   so the analysis graph survives migration.
6. Run the full gate after these edits. Phase 0 is its own commit.

## Phase R — rehearsal (the "test locally before executing" gate)

On a scratch worktree, never the working tree:

```
git worktree add ../<project>-rehearse master
cd ../<project>-rehearse
unjsdoc --plan lib/<leaf-file>.js
unjsdoc --write lib/<leaf-file>.js
<your typecheck> && <your lint> && <your format check>
node --test "test/<the leaf's tests>.test.js"
git status   # renames detected, no adds/deletes pairs
```

Green means: the tool, the phase-0 config, and the pipeline work end to end.
The rehearsal changes are discarded; the real batch then runs on the working
tree. If anything here fails, the campaign does not start.

## Phase 1 — lib/, bottom-up

- The tool computes require-DAG levels; a batch is one level slice,
  ≤ ~30 files. Leaf modules (required by many, requiring nothing) go first.
- Files not yet in the root tsconfig `include` must be added **while still
  `.js`** and made typecheck-green first (the checkJs baseline). This is where
  genuine typing work happens; the tool does not invent types.
- Per batch: pipeline steps 1–4 from DESIGN (plan → baseline green → write →
  gates → one commit).
- CLI entry points that docs invoke by path migrate with their level; the
  tool rewrites `package.json` script strings, and the report lists doc
  references for a manual sweep (README files, guides — command examples
  only; the operator reviews the diff).

## Phase 2 — scripts/

Same procedure. Extra care: files spawned by gate scripts — gate lists that
use npm script names only change inside `package.json` strings. Shebangs are
kept; `.mts` with a shebang runs as before.

## Phase 3 — test/, last

- Tests are pure consumers (DAG roots), so they migrate only after everything
  they require is `.mts`.
- This phase flips the globs: `test/*.test.js` → `test/*.test.mts` in
  `package.json` scripts, root tsconfig `include`, the eslint config's source
  globs, prettier globs, and the CI workflow if it names test paths (check,
  do not assume).
- The fast test lane and the coverage step must both pass on `.mts` tests
  before the phase-3 batches commit.

## Phase 4 — closeout

1. Manual sweep of doc references (the report's accumulated list).
2. Remove the tool from devDependencies — the campaign is complete and this
   runbook is the record.
3. Full gate + CI green.
4. Optional v2 decision, separate approval: already-ESM subtrees (`.mjs`,
   own tsconfig) — a strictness campaign first, then renames; the tool's
   import/export rules do not apply (already ESM), only the typing rules do.

## Rollback

- Any red batch: `git revert <batch-commit>`; renames revert cleanly because
  each batch is one commit.
- Mid-batch abort (tool crashed mid-`--write`): `git checkout -- .` plus
  `git reset` restores the pre-batch tree; the tool never commits by itself.
- Phase-0 config: revertable as its own commit; the project stays runnable
  without any migrated file since nothing else depends on the config changes.

## Ledger discipline

Every flag the tool reports (multi- or non-literal `module.exports`,
`require.resolve`, `require.cache`, `module.require`, computed requires, json
requires, lazy requires, `module:`-qualified typedefs, `@enum`) is fixed in
the same batch that flags it, or the batch is not committed. The campaign ends
with an empty ledger, not a deferred one.
