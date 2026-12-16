# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `--ts` mode: converts the same JSDoc-typed CommonJS input into typed ESM `.ts` files for repositories that ship through a bundler (`moduleResolution: bundler`) or declare `type` `module` (`module: nodenext`). The mode adds a project-wide differential proof: a clean strict baseline, an in-memory compile of the proposed project, JSONC-preserving `tsconfig.json` edits, and new flag kinds for consumer references, destinations, and config coverage. Built-ins and packages convert to imports, same-stem siblings flag before a rename, the proof compiles only transformed files, every `git mv` is preflighted as a batch, and `./`-prefixed tsconfig entries keep their spelling.

## [0.1.0] - 2026-12-10

### Added

- Initial release: `unjsdoc`, a bottom-up codemod that converts JSDoc-typed CommonJS `.js` files into typed ESM `.mts` files, with a dry-run plan, a flag report, and a differential strictness proof.

[unreleased]: https://github.com/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/releases/tag/v0.1.0
