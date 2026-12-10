import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureSrc = path.join(repoRoot, "examples", "mini-repo");
const binPath = path.join(repoRoot, "bin", "unjsdoc.mjs");

/** @param {string[]} args @param {string} cwd @returns {string} */
function runBin(args, cwd) {
  return execFileSync(process.execPath, [binPath, ...args], { cwd, encoding: "utf8" });
}

/** @returns {string} */
function makeFixtureRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unjsdoc-e2e-"));
  fs.cpSync(fixtureSrc, root, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

/** @returns {boolean} */
function supportsTypeStripping() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
}

test("plan reports the bottom-up order and does not touch files", () => {
  const root = makeFixtureRepo();
  const out = runBin(["--plan", "lib"], root);
  assert.match(out, /READY\s+lib\/leaf\.js -> lib\/leaf\.mts/);
  assert.match(out, /BLOCKED\s+lib\/mid\.js \(needs migration first: lib\/leaf\.js\)/);
  assert.match(out, /DRY-RUN\s+no files were touched/);
  assert.ok(fs.existsSync(path.join(root, "lib", "leaf.js")));
  assert.ok(!fs.existsSync(path.join(root, "lib", "leaf.mts")));
});

test(
  "write migrates the fixture repo bottom-up and the migrated tree runs",
  { skip: supportsTypeStripping() ? false : "type stripping needs Node >= 22.18" },
  () => {
    const root = makeFixtureRepo();

    runBin(["--write", "lib/leaf.js"], root);
    assert.ok(!fs.existsSync(path.join(root, "lib", "leaf.js")));
    const leaf = fs.readFileSync(path.join(root, "lib", "leaf.mts"), "utf8");
    assert.ok(leaf.includes("function double(n: number): number {"));
    assert.ok(leaf.includes("export { double };"));
    assert.ok(!leaf.includes("@ts-check"));
    const mid = fs.readFileSync(path.join(root, "lib", "mid.js"), "utf8");
    assert.ok(mid.includes('require("./leaf.mts")'));
    const entry = fs.readFileSync(path.join(root, "scripts", "entry.js"), "utf8");
    assert.ok(entry.includes('require("../lib/leaf.mts")'));
    const tsconfig = JSON.parse(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"));
    assert.ok(tsconfig.include.includes("lib/leaf.mts"));

    runBin(["--write", "lib/mid.js"], root);
    const midMts = fs.readFileSync(path.join(root, "lib", "mid.mts"), "utf8");
    assert.ok(midMts.includes('import { double } from "./leaf.mts";'));
    assert.ok(midMts.includes("function run(x: number): number {"));
    const midTest = fs.readFileSync(path.join(root, "test", "mid.test.js"), "utf8");
    assert.ok(midTest.includes('require("../lib/mid.mts")'));

    runBin(["--write", "scripts/entry.js"], root);
    assert.ok(!fs.existsSync(path.join(root, "scripts", "entry.js")));
    const entryMts = fs.readFileSync(path.join(root, "scripts", "entry.mts"), "utf8");
    assert.ok(entryMts.includes('import { double } from "../lib/leaf.mts";'));
    assert.ok(entryMts.includes('import { run } from "../lib/mid.mts";'));
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    assert.equal(pkg.scripts.verify, "node scripts/entry.mts");

    execFileSync(process.execPath, ["scripts/entry.mts"], { cwd: root });
    execFileSync(process.execPath, ["test/mid.test.js"], { cwd: root });
  },
);

test("flags block the write instead of being converted", () => {
  const root = makeFixtureRepo();
  fs.writeFileSync(
    path.join(root, "lib", "lazy.js"),
    `"use strict";\nfunction late() { return require("node:fs"); }\nmodule.exports = { late };\n`,
  );
  execFileSync("git", ["add", "-A"], { cwd: root });
  let out = "";
  try {
    runBin(["--write", "lib/lazy.js"], root);
    assert.fail("expected a non-zero exit");
  } catch (err) {
    out = /** @type {{ stdout: string }} */ (err).stdout;
    assert.equal(/** @type {{ status?: number }} */ (err).status, 1);
  }
  assert.match(out, /FLAGGED\s+lib\/lazy\.js/);
  assert.match(out, /lazy-require/);
  assert.match(out, /NOTHING TO WRITE/);
  assert.ok(fs.existsSync(path.join(root, "lib", "lazy.js")));
  assert.ok(!fs.existsSync(path.join(root, "lib", "lazy.mts")));
});
