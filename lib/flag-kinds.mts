/**
 * Flag-kind registries for `--allow-flags` validation. Waivable kinds block a
 * target only until allowed; unwaivable kinds either mark internal safety
 * violations or report-level signals that never gate a target.
 */
export const TRANSFORM_FLAG_KINDS: readonly string[] = [
  "annotation-multi-declarator",
  "arrow-paren-required",
  "cast-unbalanced",
  "cjs-class-pattern",
  "config-excluded",
  "computed-require",
  "constructor-accessor-jsdoc",
  "dependency-not-migrated",
  "destructured-param-typed",
  "enum",
  "extends-tag",
  "implements-tag",
  "jsdoc-type-syntax",
  "json-require",
  "lazy-require",
  "mixed-typedef-doc",
  "module-exports-operator",
  "module-exports-shape",
  "multiple-module-exports",
  "overload-tag",
  "param-shape-conflict",
  "property-dotted",
  "property-missing-type",
  "qualified-typedef",
  "require-property",
  "residual-module",
  "residual-require",
  "residual-typing",
  "return-unbalanced",
  "satisfies-tag",
  "splice-overlap",
  "subtags-without-type",
  "template-on-arrow",
  "this-param",
  "this-tag",
  "typedef-index-signature",
  "typedef-missing-type",
  "type-missing-type",
  "type-tag-orphan",
  "unresolved-relative",
  "unsupported-import-binding",
];

export const TS_ONLY_FLAG_KINDS: readonly string[] = [
  "ambiguous-path",
  "cjs-package",
  "destination-exists",
  "esm-syntax",
  "explicit-js-reference",
  "local-alias",
  "not-js",
  "outside-project",
  "ts-nocheck",
];

export const DEFAULT_MODE_KINDS: readonly string[] = TRANSFORM_FLAG_KINDS;

export const DEFAULT_MODE_UNWAIVABLE_KINDS: readonly string[] = [
  "config-excluded",
  "splice-overlap",
];

export const TS_MODE_KINDS: readonly string[] = [...TRANSFORM_FLAG_KINDS, ...TS_ONLY_FLAG_KINDS];

export const TS_MODE_REPORT_ONLY_KINDS: readonly string[] = ["explicit-js-reference"];

/** Unwaivable kinds that block a target; report-only kinds never gate one. */
export const TS_MODE_BLOCKING_KINDS: readonly string[] = [
  "config-excluded",
  "destination-exists",
  "not-js",
  "outside-project",
];


/** Append a flag to a target unless the same kind and detail are already there. */
export function addFlag(target: { flags: import("./transform.mts").Flag[] }, flag: import("./transform.mts").Flag): void {
  const dup = target.flags.some(
    (existing) => existing.kind === flag.kind && (existing.detail ?? "") === (flag.detail ?? ""),
  );
  if (!dup) target.flags.push(flag);
}

