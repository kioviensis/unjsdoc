import path from "node:path";

export function show(text: string): string {
  // eslint-disable-next-line no-control-regex -- the strip is the point: repository content must never inject C0/C1 into report lines
  return text.replace(/[\x00-\x1F\x7F-\x9F]/g, "");
}

export interface JsonTarget {
  file: string;
  to: string;
  status: string;
  blockedBy: string[];
  allowedKinds: string[];
  flags: { kind: string; detail?: string; at?: number }[];
}

export interface JsonReport {
  mode: string;
  dryRun: boolean;
  targets: JsonTarget[];
  consumerRewrites: {
    file: string;
    spec: string;
    newSpec: string;
    applied: boolean;
    needs?: string;
  }[];
  consumerFlags: { file: string; kind: string; count: number; detail?: string }[];
  packageJsonEdits: {
    key: string;
    from: string;
    to: string;
    applied: boolean;
    needs?: string[];
  }[];
  tsconfigEdits: { from: string; to: string; needs?: string; applied: boolean }[];
  scriptFlags: { key: string; reference: string }[];
  missing: string[];
  outOfScope: string[];
  baselineDiagnostics: { file: string; line: number; col: number; code: number; message: string }[];
  configErrors: string[];
  summary: { targets: number; ready: number; blocked: number; flagged: number };
  written: string[];
}

export interface ReportRun {
  root: string;
  jsonMode: boolean;
  report: JsonReport;
  out: (line: string) => void;
  rel: (file: string) => string;
  flagCatalogHint: () => void;
}

/**
 * The shared report scaffold: one JSON report per run, a text printer that goes
 * quiet in JSON mode, and the once-per-run flag catalog hint.
 */
export function createReportRun(root: string, mode: "mts" | "ts", write: boolean, jsonMode: boolean): ReportRun {
  const report: JsonReport = {
    mode,
    dryRun: !write,
    targets: [],
    consumerRewrites: [],
    consumerFlags: [],
    packageJsonEdits: [],
    tsconfigEdits: [],
    scriptFlags: [],
    missing: [],
    outOfScope: [],
    baselineDiagnostics: [],
    configErrors: [],
    summary: { targets: 0, ready: 0, blocked: 0, flagged: 0 },
    written: [],
  };
  let hintShown = false;
  return {
    root,
    jsonMode,
    report,
    out: (line: string) => {
      if (!jsonMode) console.log(line);
    },
    rel: (file: string) => path.relative(root, file),
    flagCatalogHint: () => {
      if (hintShown) return;
      hintShown = true;
      if (!jsonMode) console.log("  flag catalog: docs/DESIGN.md#flag-catalog");
    },
  };
}

export function exitOnConfigErrors(run: ReportRun, errors: string[]): never {
  for (const error of errors) console.error(`CONFIG   ${show(error)}`);
  if (run.jsonMode) console.log(JSON.stringify(run.report, null, 2));
  process.exit(2);
}

export function reportMissing(run: ReportRun, missing: string[]): void {
  for (const file of missing) {
    run.report.missing.push(run.rel(file));
    run.out(`MISSING  ${show(run.rel(file))}`);
  }
}

export function printBlockedTarget(run: ReportRun, targetRel: string, blockedBy: string[]): void {
  run.out(
    `BLOCKED  ${show(targetRel)} (needs migration first: ${blockedBy.map((d) => show(run.rel(d))).join(", ")})`,
  );
}

export function printFlaggedTarget(
  run: ReportRun,
  targetRel: string,
  flags: { kind: string; detail?: string }[],
): void {
  run.out(`FLAGGED  ${show(targetRel)}`);
  for (const flag of flags)
    run.out(`  - ${show(flag.kind)}${flag.detail ? `: ${show(flag.detail)}` : ""}`);
  run.flagCatalogHint();
}

export function printReadyTarget(
  run: ReportRun,
  targetRel: string,
  newRel: string,
  allowedKinds: string[],
): void {
  if (allowedKinds.length > 0)
    run.out(`READY*   ${show(targetRel)} (allowed flags: ${allowedKinds.join(", ")})`);
  else run.out(`READY    ${show(targetRel)} -> ${show(newRel)}`);
}

export function finishDryRun(run: ReportRun, readyCount: number, baselineClean: boolean): never {
  run.out("DRY-RUN  no files were touched (pass --write to apply)");
  if (run.jsonMode) console.log(JSON.stringify(run.report, null, 2));
  process.exit(readyCount > 0 && baselineClean ? 0 : 1);
}

export function finishWrite(
  run: ReportRun,
  writtenTo: string[],
  apply: () => void,
  wroteLine: (count: number) => string,
): never {
  if (writtenTo.length === 0) {
    run.out("NOTHING TO WRITE");
    if (run.jsonMode) console.log(JSON.stringify(run.report, null, 2));
    process.exit(1);
  }
  try {
    apply();
  } catch (err) {
    console.error(show(String((err as Error).message ?? err)));
    if (run.jsonMode) console.log(JSON.stringify(run.report, null, 2));
    process.exit(1);
  }
  for (const file of writtenTo) run.report.written.push(run.rel(file));
  run.out(wroteLine(writtenTo.length));
  if (run.jsonMode) console.log(JSON.stringify(run.report, null, 2));
  process.exit(0);
}