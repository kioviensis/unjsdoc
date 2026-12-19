#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlan, resolveSpec } from "../lib/plan.mts";
import type { ConsumerRewrite, PackageJsonEdit, ResolvedSpec } from "../lib/plan.mts";
import { transformFile } from "../lib/transform.mts";
import { applyWrites } from "../lib/rename.mts";
import { buildTsPlan, applyTsWrites } from "../lib/ts-mode.mts";
import {
  DEFAULT_MODE_KINDS,
  DEFAULT_MODE_UNWAIVABLE_KINDS,
  TS_MODE_BLOCKING_KINDS,
  TS_MODE_KINDS,
  TS_MODE_REPORT_ONLY_KINDS,
} from "../lib/flag-kinds.mts";
import { replaceScriptPath } from "../lib/paths.mts";
import {
  createReportRun,
  exitOnConfigErrors,
  finishDryRun,
  finishWrite,
  printBlockedTarget,
  printFlaggedTarget,
  printReadyTarget,
  reportMissing,
  show,
} from "../lib/report.mts";

const USAGE = `Usage: unjsdoc [--plan] [--write] [--ts] [--format text|json] [--allow-flags kind1,kind2] <paths...>

--plan is the default: no file is touched. --plan and --write are mutually exclusive.
--write renames ready targets and updates the affected config entries.
--ts converts to ESM .ts instead of .mts, for projects that ship through a
bundler (moduleResolution bundler) or declare type module (module nodenext).
--format json prints the plan and flag report as one JSON object.
--version prints the package version.
Without --ts a target is ready when every in-scope require dependency is
already .mts and the transform reports no flags (or only allowed kinds).
With --ts readiness also requires a clean strict baseline and a passing
project-wide differential proof.`;

type Format = "text" | "json";

type Mode = {
  write: boolean;
  ts: boolean;
  format: Format;
  allowFlags: Set<string>;
  targets: string[];
};

function parseArgs(argv: string[]): Mode {
  const mode: Mode = {
    write: false,
    ts: false,
    format: "text",
    allowFlags: new Set(),
    targets: [],
  };
  let planRequested = false;
  const addAllowFlags = (value: string | undefined) => {
    for (const kind of (value ?? "").split(",")) {
      const trimmed = kind.trim();
      if (trimmed) mode.allowFlags.add(trimmed);
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--write") mode.write = true;
    else if (arg === "--plan") planRequested = true;
    else if (arg === "--ts") mode.ts = true;
    else if (arg === "--version" || arg === "-v") {
      console.log(findVersion());
      process.exit(0);
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (arg.startsWith("--allow-flags=")) addAllowFlags(arg.slice("--allow-flags=".length));
    else if (arg === "--allow-flags") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        console.error(
          "error: --allow-flags needs a comma-separated kind list as its next argument",
        );
        console.error(USAGE);
        process.exit(2);
      }
      i += 1;
      addAllowFlags(value);
    } else if (arg.startsWith("--format=")) {
      const value = arg.slice("--format=".length);
      if (value !== "text" && value !== "json") {
        console.error("error: --format accepts text or json");
        process.exit(2);
      }
      mode.format = value;
    } else if (arg === "--format") {
      const value = argv[i + 1];
      if (value !== "text" && value !== "json") {
        console.error("error: --format accepts text or json");
        process.exit(2);
      }
      mode.format = value;
      i += 1;
    } else if (arg.startsWith("-")) {
      console.error(`unknown option: ${arg}`);
      console.error(USAGE);
      process.exit(2);
    } else mode.targets.push(arg);
  }
  if (mode.write && planRequested) {
    console.error("error: --plan and --write are mutually exclusive");
    process.exit(2);
  }
  return mode;
}

function findVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
      if (parsed.version) return parsed.version;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "unknown";
}

function validateAllowFlags(ts: boolean, allowFlags: Set<string>) {
  const kinds = ts ? TS_MODE_KINDS : DEFAULT_MODE_KINDS;
  const blocking = ts ? TS_MODE_BLOCKING_KINDS : DEFAULT_MODE_UNWAIVABLE_KINDS;
  const reportOnly = ts ? TS_MODE_REPORT_ONLY_KINDS : [];
  for (const id of allowFlags) {
    if (!kinds.includes(id)) {
      console.error(`error: unknown flag kind: ${id}`);
      console.error(`valid kinds: ${[...kinds].sort().join(", ")}`);
      process.exit(2);
    }
    if (reportOnly.includes(id))
      console.error(`warning: ${id} is report-only; allowing it changes nothing`);
    else if (blocking.includes(id))
      console.error(`warning: ${id} cannot be waived, it still blocks its target`);
  }
}

function main() {
  const { write, ts, format, allowFlags, targets } = parseArgs(process.argv.slice(2));
  if (targets.length === 0) {
    console.error(USAGE);
    process.exit(2);
  }
  validateAllowFlags(ts, allowFlags);
  const root = process.cwd();
  if (
    !fs.existsSync(path.join(root, "package.json")) ||
    !fs.existsSync(path.join(root, "tsconfig.json"))
  ) {
    console.error("run from the repository root (package.json and tsconfig.json must exist)");
    process.exit(2);
  }
  if (ts) {
    runTsMode(root, targets, allowFlags, write, format);
    return;
  }
  const run = createReportRun(root, "mts", write, format === "json");
  const { report, out, rel } = run;
  const plan = buildPlan(root, targets);
  report.configErrors = plan.configErrors;
  if (plan.configErrors.length > 0) exitOnConfigErrors(run, plan.configErrors);
  reportMissing(run, plan.missing);
  for (const file of plan.outOfScope) {
    report.outOfScope.push(rel(file));
    out(
      `SKIPPED  ${show(rel(file))} is outside the default scope (lib/, scripts/, test/); --ts covers every file the tsconfig program checks`,
    );
  }
  const writes: { from: string; to: string; newText: string }[] = [];
  let blockedCount = 0;
  let flaggedCount = 0;
  for (const target of plan.targets) {
    const targetRel = rel(target.file);
    const newRel = rel(target.renameMap[target.file]);
    const jsonTarget: import("../lib/report.mts").JsonTarget = {
      file: targetRel,
      to: newRel,
      status: "ready",
      blockedBy: target.blockedBy.map(rel),
      allowedKinds: [],
      flags: [],
    };
    report.targets.push(jsonTarget);
    if (target.blockedBy.length > 0) {
      blockedCount += 1;
      jsonTarget.status = "blocked";
      printBlockedTarget(run, targetRel, target.blockedBy);
      continue;
    }
    const sourceText = fs.readFileSync(target.file, "utf8");

    const resolveFrom: (spec: string) => ResolvedSpec = (spec) =>
      resolveSpec(root, target.file, spec);
    const { newText, flags } = transformFile({
      filePath: target.file,
      sourceText,
      resolveSpec: resolveFrom,
    });
    const allFlags: import("../lib/transform.mts").Flag[] = [
      ...flags,
      ...target.configFlags.map((flag) => ({ ...flag, at: undefined })),
      ...[...new Set(target.unresolvedSpecs)].map((spec) => ({
        kind: "unresolved-relative",
        detail: `require("${spec}") resolves to nothing`,
        at: undefined,
      })),
    ];
    for (const flag of allFlags) {
      jsonTarget.flags.push({ kind: flag.kind, detail: flag.detail, at: flag.at });
    }
    const blocking = allFlags.filter(
      (flag) => DEFAULT_MODE_UNWAIVABLE_KINDS.includes(flag.kind) || !allowFlags.has(flag.kind),
    );
    if (blocking.length > 0) {
      flaggedCount += 1;
      jsonTarget.status = "flagged";
      printFlaggedTarget(run, targetRel, blocking);
      continue;
    }
    const allowed = allFlags.filter((flag) => allowFlags.has(flag.kind));
    for (const flag of allowed) jsonTarget.allowedKinds.push(flag.kind);
    if (allowed.length > 0) jsonTarget.status = "ready-starred";
    printReadyTarget(
      run,
      targetRel,
      newRel,
      allowed.map((f) => f.kind),
    );
    writes.push({ from: target.file, to: target.renameMap[target.file], newText });
  }

  const writtenFroms = new Set(writes.map((w) => w.from));
  const appliedConsumerRewrites = plan.consumerRewrites.filter((r) =>
    writtenFroms.has(r.targetFrom),
  );
  const deferredConsumerRewrites = plan.consumerRewrites.filter(
    (r) => !writtenFroms.has(r.targetFrom),
  );
  const appliedTsconfigEdits = plan.tsconfigEdits.filter((e) => writtenFroms.has(e.targetFrom));
  const deferredTsconfigEdits = plan.tsconfigEdits.filter((e) => !writtenFroms.has(e.targetFrom));
  const fullyAppliedPackageJson = plan.packageJsonEdits.filter((edit) =>
    edit.replacements.every((r) => writtenFroms.has(r.targetFrom)),
  );
  const writePackageJsonEdits: PackageJsonEdit[] = [];
  const deferredPackageJson: { key: string; from: string; to: string; needs: string[] }[] = [];
  for (const edit of plan.packageJsonEdits) {
    const written = edit.replacements.filter((r) => writtenFroms.has(r.targetFrom));
    const blocked = edit.replacements.filter((r) => !writtenFroms.has(r.targetFrom));
    if (written.length > 0) {
      let to = edit.from;
      for (const r of written) to = replaceScriptPath(to, r.fromRel, r.toRel) ?? to;
      writePackageJsonEdits.push(to === edit.to ? edit : { ...edit, to });
    }
    if (blocked.length > 0)
      deferredPackageJson.push({
        key: edit.key,
        from: edit.from,
        to: edit.to,
        needs: blocked.map((r) => r.fromRel),
      });
  }

  const consumers: Map<string, ConsumerRewrite[]> = new Map();
  for (const rewrite of appliedConsumerRewrites) {
    let list = consumers.get(rewrite.file);
    if (!list) {
      list = [];
      consumers.set(rewrite.file, list);
    }
    list.push(rewrite);
  }
  for (const rewrite of appliedConsumerRewrites)
    report.consumerRewrites.push({
      file: rel(rewrite.file),
      spec: rewrite.spec,
      newSpec: rewrite.newSpec,
      applied: true,
    });
  for (const rewrite of deferredConsumerRewrites)
    report.consumerRewrites.push({
      file: rel(rewrite.file),
      spec: rewrite.spec,
      newSpec: rewrite.newSpec,
      applied: false,
      needs: rel(rewrite.targetFrom),
    });
  if (consumers.size > 0) {
    out(
      `CONSUMERS ${appliedConsumerRewrites.length} require rewrite(s) in ${consumers.size} file(s)`,
    );
    for (const [file, rewrites] of consumers) {
      out(
        `  ${show(rel(file))}: ${rewrites.map((r) => `${show(r.spec)} -> ${show(r.newSpec)}`).join(", ")}`,
      );
    }
  }
  if (deferredConsumerRewrites.length > 0) {
    const deferredByFile = new Map<string, ConsumerRewrite[]>();
    for (const rewrite of deferredConsumerRewrites) {
      let list = deferredByFile.get(rewrite.file);
      if (!list) {
        list = [];
        deferredByFile.set(rewrite.file, list);
      }
      list.push(rewrite);
    }
    out(
      `DEFERRED ${deferredConsumerRewrites.length} require rewrite(s) in ${deferredByFile.size} file(s) (target not written this run):`,
    );
    for (const [file, rewrites] of deferredByFile) {
      out(
        `  ${show(rel(file))}: ${rewrites.map((r) => `${show(r.spec)} -> ${show(r.newSpec)} (needs ${show(rel(r.targetFrom))})`).join(", ")}`,
      );
    }
  }
  for (const flag of plan.consumerFlags) {
    report.consumerFlags.push({ file: rel(flag.file), kind: flag.kind, count: flag.count });
  }
  if (plan.consumerFlags.length > 0) {
    out(`CONSUMER FLAGS (manual check before commit):`);
    for (const flag of plan.consumerFlags)
      out(`  ${show(rel(flag.file))}: ${show(flag.kind)} x${flag.count}`);
  }
  for (const edit of fullyAppliedPackageJson)
    report.packageJsonEdits.push({ key: edit.key, from: edit.from, to: edit.to, applied: true });
  for (const edit of deferredPackageJson)
    report.packageJsonEdits.push({
      key: edit.key,
      from: edit.from,
      to: edit.to,
      applied: false,
      needs: edit.needs,
    });
  if (fullyAppliedPackageJson.length > 0) {
    out("PACKAGE.JSON script edits:");
    for (const edit of fullyAppliedPackageJson)
      out(`  ${show(edit.key)}: ${show(edit.from)} -> ${show(edit.to)}`);
  }
  if (deferredPackageJson.length > 0) {
    out("DEFERRED package.json script edits (target not written this run):");
    for (const edit of deferredPackageJson)
      out(
        `  ${show(edit.key)}: ${show(edit.from)} -> ${show(edit.to)} (needs ${edit.needs.map((n) => show(n)).join(", ")})`,
      );
  }
  for (const edit of appliedTsconfigEdits)
    report.tsconfigEdits.push({ from: edit.from, to: edit.to, applied: true });
  for (const edit of deferredTsconfigEdits)
    report.tsconfigEdits.push({
      from: edit.from,
      to: edit.to,
      needs: rel(edit.targetFrom),
      applied: false,
    });
  if (appliedTsconfigEdits.length > 0) {
    out("TSCONFIG include edits:");
    for (const edit of appliedTsconfigEdits) out(`  ${show(edit.from)} -> ${show(edit.to)}`);
  }
  if (deferredTsconfigEdits.length > 0) {
    out("DEFERRED tsconfig include edits (target not written this run):");
    for (const edit of deferredTsconfigEdits)
      out(`  ${show(edit.from)} -> ${show(edit.to)} (needs ${show(rel(edit.targetFrom))})`);
  }
  report.summary = {
    targets: plan.targets.length,
    ready: writes.length,
    blocked: blockedCount,
    flagged: flaggedCount,
  };
  out(
    `SUMMARY  targets=${plan.targets.length} ready=${writes.length} blocked=${blockedCount} flagged=${flaggedCount}`,
  );
  if (!write) finishDryRun(run, writes.length, true);
  finishWrite(
    run,
    writes.map((w) => w.to),
    () =>
      applyWrites({
        root,
        writes,
        consumerRewrites: appliedConsumerRewrites,
        packageJsonEdits: writePackageJsonEdits,
        tsconfigEdits: appliedTsconfigEdits,
      }),
    (count) => `WROTE    ${count} file(s) renamed to .mts, consumers and configs updated`,
  );
}

function runTsMode(
  root: string,
  targets: string[],
  allowFlags: Set<string>,
  write: boolean,
  format: Format,
) {
  const run = createReportRun(root, "ts", write, format === "json");
  const { report, out, rel } = run;
  const plan = buildTsPlan(root, targets, allowFlags);
  report.configErrors = plan.configErrors;
  if (plan.configErrors.length > 0) exitOnConfigErrors(run, plan.configErrors);
  reportMissing(run, plan.missing);
  out(`CONFIG   --ts mode=${plan.mode} (${show(plan.moduleInfo)})`);
  let readyCount = 0;
  let blockedCount = 0;
  let flaggedCount = 0;
  for (const target of plan.targets) {
    const targetRel = rel(target.file);
    const newRel = rel(target.to);
    const jsonTarget = {
      file: targetRel,
      to: newRel,
      status: target.status,
      blockedBy: target.blockedBy.map(rel),
      allowedKinds: target.allowedKinds,
      flags: target.flags.map((flag) => ({
        kind: flag.kind,
        detail: flag.detail,
        at: flag.at,
      })),
    };
    report.targets.push(jsonTarget);
    if (target.status === "blocked") {
      blockedCount += 1;
      if (target.blockedBy.length === 0)
        out(`BLOCKED  ${show(targetRel)} (the strict baseline is not clean)`);
      else printBlockedTarget(run, targetRel, target.blockedBy);
    } else if (target.status === "flagged") {
      flaggedCount += 1;
      printFlaggedTarget(run, targetRel, target.flags);
    } else {
      readyCount += 1;
      printReadyTarget(run, targetRel, newRel, target.allowedKinds);
    }
  }
  if (plan.baselineDiagnostics.length > 0) {
    out(
      `BASELINE ${plan.baselineDiagnostics.length} error(s) in the original project, fix before migrating:`,
    );
    for (const diag of plan.baselineDiagnostics) {
      report.baselineDiagnostics.push(diag);
      out(`  ${show(diag.file)}:${diag.line}:${diag.col} TS${diag.code} ${show(diag.message)}`);
    }
  }
  for (const flag of plan.consumerFlags) {
    report.consumerFlags.push({
      file: rel(flag.file),
      kind: flag.kind,
      count: flag.count,
      detail: flag.detail,
    });
  }
  if (plan.consumerFlags.length > 0) {
    for (const flag of plan.consumerFlags) {
      out(`CONSUMER FLAG ${show(rel(flag.file))}: ${show(flag.kind)} x${flag.count}`);
      if (flag.detail) out(`  ${show(flag.detail)}`);
    }
  }
  for (const flag of plan.scriptFlags) {
    report.scriptFlags.push({ key: flag.key, reference: flag.reference });
    out(`SCRIPT FLAG ${show(flag.key)}: references ${show(flag.reference)}`);
  }
  if (plan.configEdits.length > 0) {
    out("TSCONFIG include edits:");
    for (const edit of plan.configEdits) {
      report.tsconfigEdits.push({ from: edit.from, to: edit.to, applied: true });
      out(`  ${show(edit.from)} -> ${show(edit.to)}`);
    }
  }
  report.summary = {
    targets: plan.targets.length,
    ready: readyCount,
    blocked: blockedCount,
    flagged: flaggedCount,
  };
  out(
    `SUMMARY  targets=${plan.targets.length} ready=${readyCount} blocked=${blockedCount} flagged=${flaggedCount}`,
  );
  if (!write) finishDryRun(run, readyCount, plan.baselineDiagnostics.length === 0);
  finishWrite(
    run,
    plan.writes.map((w) => w.to),
    () => applyTsWrites({ root, writes: plan.writes, configEdits: plan.configEdits }),
    (count) => `WROTE    ${count} file(s) renamed to .ts, tsconfig.json updated`,
  );
}

main();
