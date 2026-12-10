#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { buildPlan, resolveSpec } from "../lib/plan.mjs";
import { transformFile } from "../lib/transform.mjs";
import { applyWrites } from "../lib/rename.mjs";

const USAGE = `Usage: unjsdoc [--plan] [--write] [--allow-flags kind1,kind2] <paths...>

--plan is the default: no file is touched.
--write renames ready targets, rewrites consumers, package.json scripts, tsconfig include.
A target is ready when every in-scope require dependency is already .mts and the
transform reports no flags (or only allowed kinds).
`;

/**
 * @typedef {{ write: boolean, allowFlags: Set<string>, targets: string[] }} Mode
 */

/** @param {string[]} argv @returns {Mode} */
function parseArgs(argv) {
  const mode = /** @type {Mode} */ ({ write: false, allowFlags: new Set(), targets: [] });
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--write") mode.write = true;
    else if (arg === "--plan") mode.write = false;
    else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (arg.startsWith("--allow-flags=")) {
      for (const kind of arg.slice("--allow-flags=".length).split(","))
        mode.allowFlags.add(kind.trim());
    } else if (arg === "--allow-flags") {
      i += 1;
      for (const kind of (argv[i] ?? "").split(",")) mode.allowFlags.add(kind.trim());
    } else if (arg.startsWith("--")) {
      console.error(`unknown option: ${arg}`);
      console.error(USAGE);
      process.exit(2);
    } else mode.targets.push(arg);
  }
  return mode;
}

function main() {
  const { write, allowFlags, targets } = parseArgs(process.argv.slice(2));
  if (targets.length === 0) {
    console.error(USAGE);
    process.exit(2);
  }
  const root = process.cwd();
  if (
    !fs.existsSync(path.join(root, "package.json")) ||
    !fs.existsSync(path.join(root, "tsconfig.json"))
  ) {
    console.error("run from the repository root (package.json and tsconfig.json must exist)");
    process.exit(2);
  }
  const plan = buildPlan(root, targets);
  for (const missing of plan.missing) console.log(`MISSING  ${path.relative(root, missing)}`);
  const writes = [];
  let blockedCount = 0;
  let flaggedCount = 0;
  for (const target of plan.targets) {
    const rel = path.relative(root, target.file);
    const newRel = path.relative(root, target.renameMap[target.file]);
    if (target.blockedBy.length > 0) {
      blockedCount += 1;
      console.log(
        `BLOCKED  ${rel} (needs migration first: ${target.blockedBy.map((d) => path.relative(root, d)).join(", ")})`,
      );
      continue;
    }
    const sourceText = fs.readFileSync(target.file, "utf8");
    /** @type {(spec: string) => import("../lib/plan.mjs").ResolvedSpec} */
    const resolveFrom = (spec) => resolveSpec(root, target.file, spec);
    const { newText, flags } = transformFile({
      filePath: target.file,
      sourceText,
      resolveSpec: resolveFrom,
    });
    const blocking = flags.filter((flag) => !allowFlags.has(flag.kind));
    if (blocking.length > 0) {
      flaggedCount += 1;
      console.log(`FLAGGED  ${rel}`);
      for (const flag of blocking)
        console.log(`  - ${flag.kind}${flag.detail ? `: ${flag.detail}` : ""}`);
      continue;
    }
    const allowed = flags.filter((flag) => allowFlags.has(flag.kind));
    if (allowed.length > 0) {
      console.log(`READY*   ${rel} (allowed flags: ${allowed.map((f) => f.kind).join(", ")})`);
    } else {
      console.log(`READY    ${rel} -> ${newRel}`);
    }
    writes.push({ from: target.file, to: target.renameMap[target.file], newText });
  }
  /** @type {Map<string, import("../lib/plan.mjs").ConsumerRewrite[]>} */
  const consumers = new Map();
  for (const rewrite of plan.consumerRewrites) {
    let list = consumers.get(rewrite.file);
    if (!list) {
      list = [];
      consumers.set(rewrite.file, list);
    }
    list.push(rewrite);
  }
  if (consumers.size > 0) {
    console.log(
      `CONSUMERS ${plan.consumerRewrites.length} require rewrite(s) in ${consumers.size} file(s)`,
    );
    for (const [file, rewrites] of consumers) {
      console.log(
        `  ${path.relative(root, file)}: ${rewrites.map((r) => `${r.spec} -> ${r.newSpec}`).join(", ")}`,
      );
    }
  }
  if (plan.consumerFlags.length > 0) {
    console.log(`CONSUMER FLAGS (manual check before commit):`);
    for (const flag of plan.consumerFlags)
      console.log(`  ${path.relative(root, flag.file)}: ${flag.kind} x${flag.count}`);
  }
  if (plan.packageJsonEdits.length > 0) {
    console.log("PACKAGE.JSON script edits:");
    for (const edit of plan.packageJsonEdits)
      console.log(`  ${edit.key}: ${edit.from} -> ${edit.to}`);
  }
  if (plan.tsconfigEdits.length > 0) {
    console.log("TSCONFIG include edits:");
    for (const edit of plan.tsconfigEdits) console.log(`  ${edit.from} -> ${edit.to}`);
  }
  console.log(
    `SUMMARY  targets=${plan.targets.length} ready=${writes.length} blocked=${blockedCount} flagged=${flaggedCount}`,
  );
  if (!write) {
    console.log("DRY-RUN  no files were touched (pass --write to apply)");
    process.exit(plan.targets.length === 0 ? 1 : 0);
  }
  if (writes.length === 0) {
    console.log("NOTHING TO WRITE");
    process.exit(1);
  }
  applyWrites({
    root,
    writes,
    consumerRewrites: plan.consumerRewrites,
    packageJsonEdits: plan.packageJsonEdits,
    tsconfigEdits: plan.tsconfigEdits,
  });
  console.log(`WROTE    ${writes.length} file(s) renamed to .mts, consumers and configs updated`);
}

main();
