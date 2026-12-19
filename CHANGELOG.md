# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Inline `@type` casts now emit the outside form `(expr) as T`, keeping the inside form `(expr as T)` only when a trailing `(`, `[`, `.`, or backtick would extend the type.
- The strictness probe flags every strict error in the converted output except unresolvable relative imports, instead of a fixed nine-code allowlist; previously accepted files can now flag `residual-typing`.
- New flag-first kinds (constructor-function classes, `@this`/`@overload`/`@satisfies`/`@extends`/`@implements` tags, untyped `@param` sub-tags and `@property` rows, closure function types, orphan `@type` docs, module-qualified typedefs) are reported instead of silently mangled or filled with `unknown`.
- `--allow-flags` ids are validated, `--version` and `--format json` were added, and an all-flagged `--plan` now exits non-zero.
- Writes rename files and stage only the renamed pairs, the rewritten consumers, and the touched configs; the preflight checks tracked and unmerged state in two batched git calls (with `core.quotePath=false`, so non-ascii paths work) instead of one `git mv --dry-run` per file.
- A dotted `@property` row in an object typedef flags `property-dotted` instead of being dropped from the generated interface.

## [0.2.0] - 2026-12-16

### Added

- `--ts` mode: converts the same JSDoc-typed CommonJS input into typed ESM `.ts` files for repositories that ship through a bundler (`moduleResolution: bundler`) or declare `type` `module` (`module: nodenext`). The mode adds a project-wide differential proof: a clean strict baseline, an in-memory compile of the proposed project, JSONC-preserving `tsconfig.json` edits, and new flag kinds for consumer references, destinations, and config coverage. Built-ins and packages convert to imports, same-stem siblings flag before a rename, the proof compiles only transformed files, every `git mv` is preflighted as a batch, and `./`-prefixed tsconfig entries keep their spelling.

### Changed

- The tool's own sources are typed `.mts` now (running from a clone needs Node `>= 22.18` type stripping). The published package is unchanged for consumers: type-stripped plain `.mjs` built at pack time, `engines` stays `node >= 20`.

## [0.1.0] - 2026-12-10

### Added

- Initial release: `unjsdoc`, a bottom-up codemod that converts JSDoc-typed CommonJS `.js` files into typed ESM `.mts` files, with a dry-run plan, a flag report, and a differential strictness proof.

[unreleased]: https://github.com/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/releases/tag/v0.1.0
