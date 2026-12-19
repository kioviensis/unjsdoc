# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-19

First npm release.

### Added

- `unjsdoc`, a bottom-up codemod that converts JSDoc-typed CommonJS `.js` files into typed ESM `.mts` files, with a dry-run plan, a flag report, and a differential strictness proof.
- `--ts` mode: converts the same JSDoc-typed CommonJS input into typed ESM `.ts` files for repositories that ship through a bundler (`moduleResolution: bundler`) or declare `type` `module` (`module: nodenext`). The mode adds a project-wide differential proof: a clean strict baseline, an in-memory compile of the proposed project, JSONC-preserving `tsconfig.json` edits, and new flag kinds for consumer references, destinations, and config coverage. Built-ins and packages convert to imports, same-stem siblings flag before a rename, the proof compiles only transformed files, and `./`-prefixed tsconfig entries keep their spelling.
- `--version` and `--format json` outputs, with `--allow-flags` id validation and a non-zero exit for an all-flagged `--plan`.

### Changed

- Inline `@type` casts now emit the outside form `(expr) as T`, keeping the inside form `(expr as T)` only when a trailing `(`, `[`, `.`, or backtick would extend the type.
- The strictness probe flags every strict error in the converted output except unresolvable relative imports, instead of a fixed nine-code allowlist; previously accepted files can now flag `residual-typing`.
- New flag-first kinds (constructor-function classes, `@this`/`@overload`/`@satisfies`/`@extends`/`@implements` tags, untyped `@param` sub-tags and `@property` rows, closure function types, orphan `@type` docs, module-qualified typedefs) are reported instead of silently mangled or filled with `unknown`.
- A dotted `@property` row in an object typedef flags `property-dotted` instead of being dropped from the generated interface.
- Writes rename files and stage only the renamed pairs, the rewritten consumers, and the touched configs; the preflight checks tracked and unmerged state in two batched git calls (with `core.quotePath=false`, so non-ascii paths work), refuses unmerged consumers and gitignored destinations, and verifies every config and script edit against the raw text captured at plan time, all before the first rename.
- A failing `--ts` proof batch retries by error attribution: candidates whose files carry the new errors settle separately from the rest, so one broken file never blocks an independent one, and every acceptance follows a clean compile.
- The tool's own sources are typed `.mts` now (running from a clone needs Node `>= 22.18` type stripping). The published package is unchanged for consumers: type-stripped plain `.mjs` built at pack time, `engines` stays `node >= 20`.

[unreleased]: https://github.com/kioviensis/unjsdoc/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/kioviensis/unjsdoc/releases/tag/v0.1.0
