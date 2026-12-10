import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * @param {object} options
 * @param {string} options.root
 * @param {{ from: string, to: string, newText: string }[]} options.writes
 * @param {import("./plan.mjs").ConsumerRewrite[]} options.consumerRewrites
 * @param {import("./plan.mjs").PackageJsonEdit[]} options.packageJsonEdits
 * @param {import("./plan.mjs").TsconfigEdit[]} options.tsconfigEdits
 */
export function applyWrites({ root, writes, consumerRewrites, packageJsonEdits, tsconfigEdits }) {
  for (const write of writes) {
    execFileSync("git", ["mv", write.from, write.to], {
      cwd: root,
      stdio: ["ignore", "ignore", "pipe"],
    });
  }
  for (const write of writes) {
    fs.writeFileSync(write.to, write.newText);
  }
  /** @type {Map<string, import("./plan.mjs").ConsumerRewrite[]>} */
  const byFile = new Map();
  for (const rewrite of consumerRewrites) {
    let list = byFile.get(rewrite.file);
    if (!list) {
      list = [];
      byFile.set(rewrite.file, list);
    }
    list.push(rewrite);
  }
  for (const [file, rewrites] of byFile) {
    let text = fs.readFileSync(file, "utf8");
    for (const rewrite of [...rewrites].sort((a, b) => b.start - a.start)) {
      text = text.slice(0, rewrite.start) + rewrite.newRaw + text.slice(rewrite.end);
    }
    fs.writeFileSync(file, text);
  }
  if (packageJsonEdits.length > 0) {
    const pkgPath = path.join(root, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    for (const edit of packageJsonEdits) pkg.scripts[edit.key] = edit.to;
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  }
  if (tsconfigEdits.length > 0) {
    const tsconfigPath = path.join(root, "tsconfig.json");
    const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, "utf8"));
    for (const edit of tsconfigEdits) tsconfig.include[edit.index] = edit.to;
    fs.writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`);
  }
}
