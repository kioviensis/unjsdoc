import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const binPath = path.join(repoRoot, "bin", "unjsdoc.mjs");
const tscPath = path.join(repoRoot, "node_modules", ".bin", "tsc");
const esbuildPath = path.join(repoRoot, "node_modules", ".bin", "esbuild");

/** @param {string[]} args @param {string} cwd @returns {string} */
function runBin(args, cwd) {
  return execFileSync(process.execPath, [binPath, ...args], { cwd, encoding: "utf8" });
}

/** @param {string[]} args @param {string} cwd @returns {{ status: number, stdout: string }} */
function runBinAllowFail(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [binPath, ...args], {
      cwd,
      encoding: "utf8",
    });
    return { status: 0, stdout };
  } catch (err) {
    const failure = /** @type {{ status?: number, stdout?: string }} */ (err);
    return { status: failure.status ?? 1, stdout: failure.stdout ?? "" };
  }
}

/** @param {string} name @param {string} prefix @returns {string} */
function makeFixtureRepo(name, prefix) {
  const root = path.join(
    repoRoot,
    ".tmp",
    `${prefix}-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(root), { recursive: true });
  fs.cpSync(path.join(repoRoot, "examples", name), root, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

/** @param {string} root @returns {string} */
function buildAndRun(root) {
  execFileSync(
    esbuildPath,
    [
      path.join("src", "consumer.js"),
      "--bundle",
      "--format=cjs",
      "--outfile=out.cjs",
      "--log-level=error",
    ],
    { cwd: root },
  );
  return execFileSync(process.execPath, ["out.cjs"], { cwd: root, encoding: "utf8" }).trim();
}

/** @param {string} root @returns {string} */
function tscErrors(root) {
  try {
    execFileSync(tscPath, ["-p", ".", "--noEmit"], { cwd: root, encoding: "utf8" });
    return "";
  } catch (err) {
    return /** @type {{ stdout?: string }} */ (err).stdout ?? "";
  }
}

test("bundler fixture: same esbuild result before, during, and after migration", () => {
  const root = makeFixtureRepo("ts-bundler", "tse2e");

  assert.equal(buildAndRun(root), "5");

  const batch = runBin(["--ts", "--plan", "src"], root);
  assert.match(batch, /BLOCKED\s+src\/mid\.js \(needs migration first: src\/leaf\.js\)/);
  assert.match(batch, /FLAGGED\s+src\/consumer\.js/);
  assert.match(batch, /esm-syntax/);

  runBin(["--ts", "--write", "src/leaf.js"], root);
  const midText = fs.readFileSync(path.join(root, "src", "mid.js"), "utf8");
  assert.ok(midText.includes('require("./leaf")'));
  assert.equal(buildAndRun(root), "5");

  runBin(["--ts", "--write", "src/mid.js"], root);
  const midTs = fs.readFileSync(path.join(root, "src", "mid.ts"), "utf8");
  assert.match(midTs, /import \{ double \} from "\.\/leaf";/);
  assert.match(midTs, /function run\(x: number\): number \{/);
  assert.equal(buildAndRun(root), "5");

  const consumerAttempt = runBinAllowFail(["--ts", "--write", "src/consumer.js"], root);
  assert.match(consumerAttempt.stdout, /FLAGGED\s+src\/consumer\.js/);
  assert.match(consumerAttempt.stdout, /esm-syntax/);
  assert.match(consumerAttempt.stdout, /NOTHING TO WRITE/);
  assert.ok(fs.existsSync(path.join(root, "src", "consumer.js")));

  const tsconfig = JSON.parse(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"));
  assert.deepEqual(tsconfig.include, ["src/leaf.ts", "src/mid.ts", "src/consumer.js"]);

  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.scripts.probe, "node src/leaf.js");
});

test("nodenext fixture: generated imports name the emitted js, the tree compiles and runs after migration", () => {
  const root = makeFixtureRepo("ts-nodenext", "tsnn");

  const batch = runBin(["--ts", "--plan", "src"], root);
  assert.match(batch, /FLAGGED\s+src\/legacy\/legacy\.js/);
  assert.match(batch, /cjs-package: the nearest package\.json does not declare type module/);
  assert.match(
    batch,
    /BLOCKED\s+src\/mid\.js \(needs migration first: src\/leaf\.js, src\/utils\/index\.js\)/,
  );
  assert.match(batch, /BLOCKED\s+src\/entry\.js \(needs migration first: src\/mid\.js\)/);

  runBin(["--ts", "--write", "src/leaf.js", "src/utils"], root);
  runBin(["--ts", "--write", "src/mid.js"], root);
  const midTs = fs.readFileSync(path.join(root, "src", "mid.ts"), "utf8");
  assert.match(midTs, /import \{ double \} from "\.\/leaf\.js";/);
  assert.match(midTs, /import \{ triple \} from "\.\/utils\/index\.js";/);
  assert.match(midTs, /import nodePath from "node:path";/);
  assert.doesNotMatch(midTs, /require\(/);

  runBin(["--ts", "--write", "src/entry.js"], root);
  const entryTs = fs.readFileSync(path.join(root, "src", "entry.ts"), "utf8");
  assert.match(entryTs, /import \{ run \} from "\.\/mid\.js";/);

  assert.ok(fs.existsSync(path.join(root, "src", "legacy", "legacy.js")));

  execFileSync(tscPath, ["-p", ".", "--outDir", "build", "--noEmit", "false"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(
    execFileSync(process.execPath, [path.join("build", "entry.js")], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    "5",
  );
});

test("a wrong argument is TS2345 before migration and survives the mixed tree and full migration", () => {
  const wrongArg = 'console.log(run("two"));';
  const rightArg = "console.log(run(2));";
  /** @param {string} root */
  const consumerPath = (root) => path.join(root, "src", "consumer.js");
  /** @param {string} root */
  const withWrongArg = (root) =>
    fs.writeFileSync(
      consumerPath(root),
      fs.readFileSync(consumerPath(root), "utf8").replace(rightArg, wrongArg),
    );
  /** @param {string} root */
  const withRightArg = (root) =>
    fs.writeFileSync(
      consumerPath(root),
      fs.readFileSync(consumerPath(root), "utf8").replace(wrongArg, rightArg),
    );

  const dirty = makeFixtureRepo("ts-bundler", "tswrong");
  withWrongArg(dirty);
  execFileSync("git", ["add", "-A"], { cwd: dirty });
  const blocked = runBinAllowFail(["--ts", "--write", "src/leaf.js"], dirty);
  assert.notEqual(blocked.status, 0);
  assert.doesNotMatch(blocked.stdout, /READY/);
  assert.match(blocked.stdout, /BLOCKED\s+src\/leaf\.js \(the strict baseline is not clean\)/);
  assert.match(blocked.stdout, /SUMMARY\s+targets=1 ready=0 blocked=1 flagged=0/);
  assert.match(
    blocked.stdout,
    /BASELINE 1 error\(s\) in the original project, fix before migrating:/,
  );
  assert.match(blocked.stdout, /src\/consumer\.js:3:17 TS2345/);
  assert.match(blocked.stdout, /NOTHING TO WRITE/);
  assert.ok(fs.existsSync(path.join(dirty, "src", "leaf.js")));

  const clean = makeFixtureRepo("ts-bundler", "tsright");
  runBin(["--ts", "--write", "src/leaf.js"], clean);
  withWrongArg(clean);
  assert.match(tscErrors(clean), /consumer\.js\(3,17\): error TS2345/);

  withRightArg(clean);
  runBin(["--ts", "--write", "src/mid.js"], clean);
  withWrongArg(clean);
  assert.match(tscErrors(clean), /consumer\.js\(3,17\): error TS2345/);
});

test("a callback regression is flagged as residual-typing and stays on disk while an independent file migrates", () => {
  const root = makeFixtureRepo("ts-bundler", "tscb");
  fs.writeFileSync(
    path.join(root, "src", "cb.js"),
    `// @ts-check
"use strict";

/**
 * @callback LeafCb
 * @param {number} n the input
 * @returns {number} the output
 */

/**
 * Applies a callback.
 * @param {number} n the input
 * @param {LeafCb} cb the callback
 */
function applyCb(n, cb) {
  return cb(n);
}

module.exports = { applyCb };
`,
  );
  const tsconfigPath = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    tsconfigPath,
    fs
      .readFileSync(tsconfigPath, "utf8")
      .replace('"src/consumer.js"', '"src/consumer.js", "src/cb.js"'),
  );
  execFileSync("git", ["add", "-A"], { cwd: root });

  const out = runBin(["--ts", "--write", "src/cb.js", "src/leaf.js"], root);
  assert.match(out, /FLAGGED\s+src\/cb\.js/);
  assert.match(out, /residual-typing: src\/cb\.ts:\d+:\d+ TS2304 Cannot find name 'LeafCb'/);
  assert.match(out, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  assert.match(out, /WROTE\s+1 file\(s\) renamed to \.ts/);
  assert.ok(fs.existsSync(path.join(root, "src", "cb.js")));
  assert.ok(!fs.existsSync(path.join(root, "src", "cb.ts")));
  assert.ok(fs.existsSync(path.join(root, "src", "leaf.ts")));

  const tsconfigText = fs.readFileSync(tsconfigPath, "utf8");
  assert.ok(tsconfigText.includes('"src/leaf.ts"'));
  assert.ok(tsconfigText.includes('"src/cb.js"'));
  assert.ok(!tsconfigText.includes('"src/cb.ts"'));
});
