import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toComparePath, isInsideRoot, hasNodeModulesSegment, includeMatcher } from "../lib/paths.mts";

test("toComparePath turns windows separators into forward slashes", () => {
  assert.equal(toComparePath("C:\\repo\\lib\\a.js"), "C:/repo/lib/a.js");
  assert.equal(toComparePath("C:/repo/lib/a.js"), "C:/repo/lib/a.js");
  assert.equal(toComparePath("/repo/lib/a.js"), "/repo/lib/a.js");
});

test("isInsideRoot accepts mixed separator spellings and rejects paths outside the root", () => {
  assert.ok(isInsideRoot("C:\\repo", "C:/repo/lib/a.js"));
  assert.ok(isInsideRoot("C:/repo", "C:\\repo\\lib\\a.js"));
  assert.ok(isInsideRoot("C:/repo/", "C:/repo"));
  assert.ok(!isInsideRoot("C:\\repo", "C:/other/a.js"));
  assert.ok(!isInsideRoot("C:/repo", "C:/repository/a.js"));
});

test("hasNodeModulesSegment detects node_modules under both separator spellings", () => {
  assert.ok(hasNodeModulesSegment("C:/repo/node_modules/pkg/a.js"));
  assert.ok(hasNodeModulesSegment("C:\\repo\\node_modules\\pkg\\a.js"));
  assert.ok(!hasNodeModulesSegment("C:/repo/lib/node_modules-proxy/a.js"));
  assert.ok(!hasNodeModulesSegment("C:/repo/lib/a.js"));
});
test("includeMatcher keeps gitignore-style glob meaning", () => {
  const root = "/r";
  const literal = includeMatcher("lib/leaf.js", root);
  assert.ok(literal.test("/r/lib/leaf.js"));
  assert.ok(!literal.test("/r/lib/leaf.jsx"));
  assert.ok(!literal.test("/r/x/lib/leaf.js"));
  const dotted = includeMatcher("./lib/leaf.js", root);
  assert.ok(dotted.test("/r/lib/leaf.js"));
  const star = includeMatcher("lib/*.js", root);
  assert.ok(star.test("/r/lib/leaf.js"));
  assert.ok(!star.test("/r/lib/deep/leaf.js"));
  assert.ok(!star.test("/r/lib/leaf.ts"));
  const globstar = includeMatcher("lib/**/*.js", root);
  assert.ok(globstar.test("/r/lib/leaf.js"));
  assert.ok(globstar.test("/r/lib/a/leaf.js"));
  assert.ok(!globstar.test("/r/leaf.js"));
  const anyDepth = includeMatcher("**/*.js", root);
  assert.ok(anyDepth.test("/r/leaf.js"));
  assert.ok(anyDepth.test("/r/a/b/leaf.js"));
  assert.ok(!anyDepth.test("/r/leaf.ts"));
  const absolute = includeMatcher("/r/lib/leaf.js", root);
  assert.ok(absolute.test("/r/lib/leaf.js"));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "unjsdoc-matcher-"));
  const dir = path.join(tmpRoot, "lib");
  fs.mkdirSync(dir);
  const dirPattern = includeMatcher(path.join(tmpRoot, "lib"), tmpRoot);
  assert.ok(dirPattern.test(`${dir}/a.js`));
  assert.ok(!dirPattern.test(dir));
  assert.ok(!dirPattern.test(`${dir}x/a.js`));
});
