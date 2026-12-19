import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { ConsumerRewrite, PackageJsonEdit, TsconfigEdit } from "./plan.mts";
import { applyTextEdits } from "./jsonc.mts";

function relPath(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

/**
 * Undo git's C-string quoting (core.quotePath=false still quotes control
 * characters and quotes), so paths with a literal quote or tab compare
 * against the plain relPath form.
 */
function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  let out = "";
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    if (next === "n") out += "\n";
    else if (next === "t") out += "\t";
    else if (next === "r") out += "\r";
    else if (next >= "0" && next <= "7") {
      const oct = /^.{1,3}/.exec(raw.slice(i + 1))?.[0] ?? "";
      const digits = /^[0-7]+/.exec(oct)?.[0] ?? "";
      if (digits.length > 0) {
        out += String.fromCharCode(parseInt(digits, 8));
        i += digits.length;
        continue;
      }
      out += next;
    } else out += next;
    i += 1;
  }
  return out;
}

function gitFailure(context: string, err: unknown): Error {
  const e = err as { stderr?: Buffer | string; message?: string };
  const why = String(e.stderr ?? e.message ?? err).trim();
  return new Error(`preflight failed: ${context}: ${why}`);
}

/**
 * Verify every move before the first real rename, in two git calls for the
 * whole batch: the source exists and is not a symlink, the destination is
 * free, every source is git-tracked, and no source or destination is
 * unmerged. Moves are plain renames staged once at the end, so git's own
 * `git mv` validation is replaced by these explicit checks.
 */
export function preflightGitMoves(
  root: string,
  moves: { from: string; to: string }[],
  alsoUnmerged: string[] = [],
): void {
  for (const { from, to } of moves) {
    const fromStat = fs.lstatSync(from, { throwIfNoEntry: false });
    if (!fromStat) throw new Error(`preflight failed: ${relPath(root, from)} does not exist`);
    if (fromStat.isSymbolicLink())
      throw new Error(`preflight failed: ${relPath(root, from)} is a symlink; refusing to follow it`);
    if (fs.lstatSync(to, { throwIfNoEntry: false }))
      throw new Error(`preflight failed: ${relPath(root, to)} already exists`);
  }

  let trackedList = "";
  try {
    trackedList = execFileSync(
      "git",
      ["-c", "core.quotePath=false", "ls-files", "--", ...moves.map((m) => m.from)],
      { cwd: root, encoding: "utf8" },
    );
  } catch (err) {
    throw gitFailure("git ls-files", err);
  }
  const tracked = new Set(trackedList.split("\n").filter(Boolean).map(unquoteGitPath));
  for (const { from } of moves) {
    if (!tracked.has(relPath(root, from)))
      throw new Error(`preflight failed: ${relPath(root, from)} is not tracked by git`);
  }

  let statusOut = "";
  try {
    statusOut = execFileSync(
      "git",
      ["-c", "core.quotePath=false", "status", "--porcelain", "--untracked-files=no"],
      { cwd: root, encoding: "utf8" },
    );
  } catch (err) {
    throw gitFailure("git status", err);
  }
  const unmerged = new Set<string>();
  for (const line of statusOut.split("\n")) {
    if (line.length < 2) continue;
    const [x, y] = [line[0], line[1]];
    if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D"))
      unmerged.add(unquoteGitPath(line.slice(3).trim()));
  }
  for (const { from, to } of moves) {
    const fromRel = relPath(root, from);
    const toRel = relPath(root, to);
    if (unmerged.has(fromRel) || unmerged.has(toRel))
      throw new Error(
        `preflight failed: move ${fromRel} ${toRel}: unmerged; resolve the conflict first`,
      );
  }
  for (const file of alsoUnmerged) {
    const rel = relPath(root, file);
    if (unmerged.has(rel))
      throw new Error(`preflight failed: ${rel} is unmerged; resolve the conflict first`);
  }
  let ignoredList = "";
  try {
    ignoredList = execFileSync(
      "git",
      ["-c", "core.quotePath=false", "check-ignore", "--", ...moves.map((m) => relPath(root, m.to))],
      { cwd: root, encoding: "utf8" },
    );
  } catch (err) {
    if ((err as { status?: number }).status !== 1) throw gitFailure("git check-ignore", err);
  }
  const ignored = new Set(ignoredList.split("\n").filter(Boolean).map(unquoteGitPath));
  for (const { to } of moves) {
    if (ignored.has(relPath(root, to)))
      throw new Error(
        `preflight failed: ${relPath(root, to)} is gitignored; the staged rename would be invisible to git`,
      );
  }
}

export function applyWrites({
  root,
  writes,
  consumerRewrites,
  packageJsonEdits,
  tsconfigEdits,
}: {
  root: string;
  writes: { from: string; to: string; newText: string }[];
  consumerRewrites: ConsumerRewrite[];
  packageJsonEdits: PackageJsonEdit[];
  tsconfigEdits: TsconfigEdit[];
}): void {
  preflightGitMoves(root, writes, consumerRewrites.map((rewrite) => rewrite.file));

  const byFile = new Map<string, ConsumerRewrite[]>();
  for (const rewrite of consumerRewrites) {
    let list = byFile.get(rewrite.file);
    if (!list) {
      list = [];
      byFile.set(rewrite.file, list);
    }
    list.push(rewrite);
  }
  for (const [file, rewrites] of byFile) {
    const text = fs.readFileSync(file, "utf8");
    for (const rewrite of rewrites) {
      const current = text.slice(rewrite.start, rewrite.end);
      if (current !== rewrite.oldRaw)
        throw new Error(
          `write failed: ${relPath(root, file)} changed since the plan was built (expected ${JSON.stringify(rewrite.oldRaw)}, found ${JSON.stringify(current)})`,
        );
    }
  }
  if (packageJsonEdits.length > 0) {
    const pkgPath = path.join(root, "package.json");
    const pkgText = fs.readFileSync(pkgPath, "utf8");
    for (const edit of packageJsonEdits) {
      const current = pkgText.slice(edit.start, edit.end);
      if (current !== edit.raw)
        throw new Error(
          `write failed: package.json script ${edit.key} changed since the plan was built (expected ${JSON.stringify(edit.from)}, found ${JSON.stringify(current)})`,
        );
    }
  }
  if (tsconfigEdits.length > 0) {
    const tsconfigPath = path.join(root, "tsconfig.json");
    const tsconfigText = fs.readFileSync(tsconfigPath, "utf8");
    for (const edit of tsconfigEdits) {
      const current = tsconfigText.slice(edit.start, edit.end);
      if (current !== edit.raw)
        throw new Error(
          `write failed: tsconfig.json changed since the plan was built (expected ${JSON.stringify(edit.from)}, found ${JSON.stringify(current)})`,
        );
    }
  }

  for (const write of writes) fs.renameSync(write.from, write.to);
  for (const write of writes) fs.writeFileSync(write.to, write.newText);
  for (const [file, rewrites] of byFile) {
    let text = fs.readFileSync(file, "utf8");
    for (const rewrite of [...rewrites].sort((a, b) => b.start - a.start)) {
      text = text.slice(0, rewrite.start) + rewrite.newRaw + text.slice(rewrite.end);
    }
    fs.writeFileSync(file, text);
  }
  if (packageJsonEdits.length > 0) {
    const pkgPath = path.join(root, "package.json");
    let pkgText = fs.readFileSync(pkgPath, "utf8");
    for (const edit of [...packageJsonEdits].sort((a, b) => b.start - a.start)) {
      pkgText = pkgText.slice(0, edit.start) + JSON.stringify(edit.to) + pkgText.slice(edit.end);
    }
    fs.writeFileSync(pkgPath, pkgText);
  }
  if (tsconfigEdits.length > 0) {
    const tsconfigPath = path.join(root, "tsconfig.json");
    const tsconfigText = fs.readFileSync(tsconfigPath, "utf8");
    fs.writeFileSync(tsconfigPath, applyTextEdits(tsconfigText, tsconfigEdits));
  }

  const stagePaths = new Set<string>();
  for (const write of writes) {
    stagePaths.add(write.from);
    stagePaths.add(write.to);
  }
  for (const rewrite of consumerRewrites) stagePaths.add(rewrite.file);
  if (packageJsonEdits.length > 0) stagePaths.add(path.join(root, "package.json"));
  if (tsconfigEdits.length > 0) stagePaths.add(path.join(root, "tsconfig.json"));
  execFileSync("git", ["add", "--", ...stagePaths], {
    cwd: root,
    stdio: ["ignore", "ignore", "pipe"],
  });
}