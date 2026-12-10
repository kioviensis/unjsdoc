import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildPlan } from "../lib/plan.mjs";

/** @returns {string} */
function makeMiniRepo() {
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
  assert.deepEqual(plan.packageJsonEdits[0], {
    key: "verify",
    from: "node scripts/entry.js",
    to: "node scripts/entry.mts",
  });
  const tsconfigEntry = plan.tsconfigEdits.find((e) => e.from === "lib/leaf.js");
  assert.equal(tsconfigEntry, undefined);
  const leafPlan = buildPlan(root, ["lib/leaf.js"]);
  assert.deepEqual(leafPlan.tsconfigEdits, [{ index: 0, from: "lib/leaf.js", to: "lib/leaf.mts" }]);
});
