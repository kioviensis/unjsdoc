import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildPlan, resolveSpec } from "../lib/plan.mts";
import { transformFile } from "../lib/transform.mts";
import { applyWrites } from "../lib/rename.mts";

function makeMiniRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unjsdoc-plan-"));
  fs.mkdirSync(path.join(root, "lib"));
  fs.mkdirSync(path.join(root, "test"));
  fs.mkdirSync(path.join(root, "scripts"));
  fs.writeFileSync(
    path.join(root, "lib", "leaf.js"),
    `"use strict";\nmodule.exports = { double };\nfunction double(n) { return n * 2; }\n`,
  );
  fs.writeFileSync(
    path.join(root, "lib", "mid.js"),
    `"use strict";\nconst { double } = require("./leaf");\nmodule.exports = { run };\nfunction run(x) { return double(x) + 1; }\n`,
  );
  fs.writeFileSync(
    path.join(root, "test", "mid.test.js"),
    `"use strict";\nconst { run } = require("../lib/mid");\nmodule.exports = { run };\n`,
  );
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      { name: "mini", type: "commonjs", scripts: { verify: "node scripts/entry.js" } },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: { allowJs: true, checkJs: true, noEmit: true },
        include: ["lib/leaf.js", "lib/mid.js", "test/**/*.js"],
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(root, "scripts", "entry.js"),
    `"use strict";\nconst { double } = require("../lib/leaf");\nconst { run } = require("../lib/mid");\ndouble(2);\nrun(2);\n`,
  );
  return root;
}

test("leaf is ready, mid is blocked by the unmigrated leaf", () => {
  const root = makeMiniRepo();
  const plan = buildPlan(root, ["lib"]);
  const byFile = new Map(plan.targets.map((t) => [t.file, t]));
  const leaf = byFile.get(path.join(root, "lib", "leaf.js"));
  const mid = byFile.get(path.join(root, "lib", "mid.js"));
  assert.ok(leaf);
  assert.deepEqual(leaf.blockedBy, []);
  assert.ok(mid);
  assert.deepEqual(mid.blockedBy, [path.join(root, "lib", "leaf.js")]);
});

test("planning the leaf maps consumer require rewrites in mid, test and scripts", () => {
  const root = makeMiniRepo();
  const plan = buildPlan(root, ["lib/leaf.js"]);
  assert.equal(plan.targets.length, 1);
  const rewrites = plan.consumerRewrites.map((r) => [
    path.relative(root, r.file),
    r.spec,
    r.newSpec,
  ]);
  assert.deepEqual(rewrites, [
    ["lib/mid.js", "./leaf", "./leaf.mts"],
    ["scripts/entry.js", "../lib/leaf", "../lib/leaf.mts"],
  ]);
});

test("planning a scripts entry rewrites package.json scripts and tsconfig include", () => {
  const root = makeMiniRepo();
  const plan = buildPlan(root, ["scripts/entry.js"]);
  const target = plan.targets[0];
  assert.deepEqual(target.blockedBy, [
    path.join(root, "lib", "leaf.js"),
    path.join(root, "lib", "mid.js"),
  ]);
  assert.equal(plan.packageJsonEdits.length, 1);
  const pkgEdit = plan.packageJsonEdits[0];
  assert.equal(pkgEdit.key, "verify");
  assert.equal(pkgEdit.from, "node scripts/entry.js");
  assert.equal(pkgEdit.to, "node scripts/entry.mts");
  assert.deepEqual(pkgEdit.replacements, [
    {
      targetFrom: path.join(root, "scripts", "entry.js"),
      fromRel: "scripts/entry.js",
      toRel: "scripts/entry.mts",
    },
  ]);
  const pkgText = fs.readFileSync(path.join(root, "package.json"), "utf8");
  assert.equal(pkgText.slice(pkgEdit.start, pkgEdit.end), JSON.stringify("node scripts/entry.js"));
  assert.equal(plan.tsconfigEdits.find((e) => e.from === "lib/leaf.js"), undefined);
  const leafPlan = buildPlan(root, ["lib/leaf.js"]);
  assert.equal(leafPlan.tsconfigEdits.length, 1);
  const tsEdit = leafPlan.tsconfigEdits[0];
  assert.equal(tsEdit.from, "lib/leaf.js");
  assert.equal(tsEdit.to, "lib/leaf.mts");
  assert.equal(tsEdit.targetFrom, path.join(root, "lib", "leaf.js"));
  const tsconfigText = fs.readFileSync(path.join(root, "tsconfig.json"), "utf8");
  assert.equal(tsconfigText.slice(tsEdit.start, tsEdit.end), JSON.stringify("lib/leaf.js"));
});

test("a consumer edited after planning aborts the write before any rename", () => {
  const root = makeMiniRepo();
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  const plan = buildPlan(root, ["lib/leaf.js"]);
  const target = plan.targets[0];
  const sourceText = fs.readFileSync(target.file, "utf8");
  const { newText } = transformFile({
    filePath: target.file,
    sourceText,
    resolveSpec: (spec) => ({ external: true, unresolved: false, file: null, spec }),
  });
  const midPath = path.join(root, "lib", "mid.js");
  fs.writeFileSync(midPath, `// touched by an editor\n${fs.readFileSync(midPath, "utf8")}`);
  assert.throws(
    () =>
      applyWrites({
        root,
        writes: [{ from: target.file, to: target.renameMap[target.file], newText }],
        consumerRewrites: plan.consumerRewrites,
        packageJsonEdits: plan.packageJsonEdits,
        tsconfigEdits: plan.tsconfigEdits,
      }),
    /lib\/mid\.js changed since the plan was built/,
  );
  assert.ok(fs.existsSync(path.join(root, "lib", "leaf.js")));
  assert.ok(!fs.existsSync(path.join(root, "lib", "leaf.mts")));
  assert.ok(fs.readFileSync(midPath, "utf8").startsWith("// touched by an editor"));
});

test("symlinked files and directories are followed into the scope", () => {
  const root = makeMiniRepo();
  fs.writeFileSync(path.join(root, "lib", "real.js"), `"use strict";\nmodule.exports = {};\n`);
  fs.symlinkSync(path.join(root, "lib", "real.js"), path.join(root, "lib", "link.js"));
  fs.mkdirSync(path.join(root, "other"));
  fs.writeFileSync(
    path.join(root, "other", "deep.js"),
    `"use strict";\nmodule.exports = {};\n`,
  );
  fs.symlinkSync(path.join(root, "other"), path.join(root, "lib", "linked"));
  fs.symlinkSync(path.join(root, "lib"), path.join(root, "lib", "loop"));
  const plan = buildPlan(root, ["lib"]);
  const files = plan.targets.map((t) => t.file);
  assert.ok(files.includes(path.join(root, "lib", "link.js")));
  assert.ok(files.includes(path.join(root, "lib", "linked", "deep.js")));
  assert.ok(!files.some((f) => f.includes(`${path.sep}loop${path.sep}`)));
  assert.equal(new Set(files).size, files.length);
});

test("node_modules is excluded from the lib and test walks", () => {
  const root = makeMiniRepo();
  fs.mkdirSync(path.join(root, "lib", "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(path.join(root, "test", "node_modules", "helper"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "lib", "node_modules", "pkg", "x.js"),
    `"use strict";\nmodule.exports = {};\n`,
  );
  fs.writeFileSync(
    path.join(root, "test", "node_modules", "helper", "y.js"),
    `"use strict";\nmodule.exports = {};\n`,
  );
  const plan = buildPlan(root, ["lib", "test"]);
  const files = plan.targets.map((t) => t.file);
  assert.ok(!files.some((f) => f.includes("node_modules")));
  const dropped = buildPlan(root, ["lib/node_modules/pkg/x.js"]);
  assert.deepEqual(dropped.targets, []);
  assert.equal(dropped.outOfScope.length, 1);
});

test("a js file argument outside the default scope is reported, not dropped", () => {
  const root = makeMiniRepo();
  fs.mkdirSync(path.join(root, "docs"));
  fs.writeFileSync(path.join(root, "docs", "foo.js"), `"use strict";\nmodule.exports = {};\n`);
  const plan = buildPlan(root, ["docs/foo.js"]);
  assert.deepEqual(plan.targets, []);
  assert.deepEqual(plan.missing, []);
  assert.deepEqual(plan.outOfScope, [path.join(root, "docs", "foo.js")]);
});

test("a require that escapes the repository root stays external", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "unjsdoc-escape-"));
  const root = path.join(parent, "repo");
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, "lib"));
  fs.writeFileSync(
    path.join(parent, "neighbor.js"),
    `"use strict";\nmodule.exports = {};\n`,
  );
  fs.writeFileSync(
    path.join(root, "lib", "a.js"),
    `"use strict";\nconst neighbor = require("../../neighbor.js");\nmodule.exports = { neighbor };\n`,
  );
  const plan = buildPlan(root, ["lib/a.js"]);
  assert.equal(plan.targets.length, 1);
  assert.deepEqual(plan.targets[0].blockedBy, []);
  const { flags, newText } = transformFile({
    filePath: path.join(root, "lib", "a.js"),
    sourceText: fs.readFileSync(path.join(root, "lib", "a.js"), "utf8"),
    resolveSpec: (spec) => resolveSpec(root, path.join(root, "lib", "a.js"), spec),
  });
  assert.deepEqual(flags, []);
  assert.ok(newText.includes('import neighbor from "../../neighbor.js"'));
  fs.rmSync(parent, { recursive: true, force: true });
});

test("a root tsconfig that only extends is reported instead of silently skipping the edit", () => {
  const root = makeMiniRepo();
  fs.writeFileSync(path.join(root, "base.json"), JSON.stringify({ include: ["lib/**/*"] }));
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ extends: "./base.json" }));
  const plan = buildPlan(root, ["lib/leaf.js"]);
  assert.ok(plan.configErrors.some((e) => e.includes("extends a base config")));
  assert.deepEqual(plan.tsconfigEdits, []);
});
