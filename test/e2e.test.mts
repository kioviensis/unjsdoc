import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureSrc = path.join(repoRoot, "examples", "mini-repo");
const binPath = path.join(repoRoot, "bin", "unjsdoc.mts");

function runBin(args: string[], cwd: string): string {
  return execFileSync(process.execPath, [binPath, ...args], { cwd, encoding: "utf8" });
}

function runBinAllowFail(
  args: string[],
  cwd: string,
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [binPath, ...args], {
      cwd,
      encoding: "utf8",
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const failure = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

function makeFixtureRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unjsdoc-e2e-"));
  fs.cpSync(fixtureSrc, root, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

function supportsTypeStripping(): boolean {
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
    out = (err as { stdout: string }).stdout;
    assert.equal((err as { status?: number }).status, 1);
  }
  assert.match(out, /FLAGGED\s+lib\/lazy\.js/);
  assert.match(out, /lazy-require/);
  assert.match(out, /NOTHING TO WRITE/);
  assert.ok(fs.existsSync(path.join(root, "lib", "lazy.js")));
  assert.ok(!fs.existsSync(path.join(root, "lib", "lazy.mts")));
});

test("an untracked source aborts the default-mode batch before the first rename", () => {
  const root = makeFixtureRepo();
  fs.writeFileSync(
    path.join(root, "lib", "zzz.js"),
    `// @ts-check\n"use strict";\n\n/**\n * @param {number} n\n * @returns {number}\n */\nfunction zed(n) { return n; }\n\nmodule.exports = { zed };\n`,
  );
  const result = runBinAllowFail(["--write", "lib"], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /preflight failed: lib\/zzz\.js is not tracked by git/);
  assert.ok(fs.existsSync(path.join(root, "lib", "leaf.js")));
  assert.ok(!fs.existsSync(path.join(root, "lib", "leaf.mts")));
  assert.ok(fs.existsSync(path.join(root, "lib", "zzz.js")));
});

test("an existing destination aborts the default-mode batch before the first rename", () => {
  const root = makeFixtureRepo();
  fs.writeFileSync(path.join(root, "lib", "leaf.mts"), "export {};\n");
  execFileSync("git", ["add", "-A"], { cwd: root });
  const result = runBinAllowFail(["--write", "lib/leaf.js"], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /preflight failed: lib\/leaf\.mts already exists/);
  assert.ok(fs.existsSync(path.join(root, "lib", "leaf.js")));
  assert.equal(
    fs.readFileSync(path.join(root, "lib", "leaf.mts"), "utf8"),
    "export {};\n",
  );
});

test("a conflicted source aborts the default-mode batch before the first rename", () => {
  const root = makeFixtureRepo();
  const leafPath = path.join(root, "lib", "leaf.js");
  const leafText = fs.readFileSync(leafPath, "utf8");
  const git = ["-c", "user.email=t@example.com", "-c", "user.name=t"];
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "base"], { cwd: root });
  execFileSync("git", ["checkout", "-q", "-b", "other"], { cwd: root });
  fs.writeFileSync(leafPath, `${leafText}// theirs\n`);
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "theirs"], { cwd: root });
  execFileSync("git", ["checkout", "-q", "-"], { cwd: root });
  fs.writeFileSync(leafPath, `${leafText}// ours\n`);
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "ours"], { cwd: root });
  try {
    execFileSync("git", [...git, "merge", "other"], { cwd: root, stdio: "ignore" });
  } catch {
    // the merge is expected to conflict on lib/leaf.js
  }
  fs.writeFileSync(leafPath, leafText);
  const unmerged = execFileSync("git", ["ls-files", "-u", "--", "lib/leaf.js"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.notEqual(unmerged.trim(), "");

  const result = runBinAllowFail(["--write", "lib/leaf.js"], root);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /preflight failed: move lib\/leaf\.js lib\/leaf\.mts: unmerged; resolve the conflict first/,
  );
  assert.ok(fs.existsSync(path.join(root, "lib", "leaf.js")));
  assert.ok(!fs.existsSync(path.join(root, "lib", "leaf.mts")));
  assert.ok(fs.readFileSync(path.join(root, "lib", "mid.js"), "utf8").includes('require("./leaf")'));
});

test("a batch write defers consumer rewrites of targets it did not write", () => {
  const root = makeFixtureRepo();
  const out = runBin(["--write", "lib"], root);
  assert.match(out, /WROTE\s+1 file\(s\) renamed to \.mts/);
  assert.match(out, /CONSUMERS 1 require rewrite\(s\) in 1 file\(s\)/);
  assert.match(out, /DEFERRED 2 require rewrite\(s\) in 2 file\(s\) \(target not written this run\):/);
  assert.match(out, /scripts\/entry\.js: \.\.\/lib\/mid -> \.\.\/lib\/mid\.mts \(needs lib\/mid\.js\)/);
  assert.match(out, /DEFERRED tsconfig include edits \(target not written this run\):/);
  assert.match(out, /lib\/mid\.js -> lib\/mid\.mts \(needs lib\/mid\.js\)/);
  const entry = fs.readFileSync(path.join(root, "scripts", "entry.js"), "utf8");
  assert.ok(entry.includes('require("../lib/leaf.mts")'));
  assert.ok(entry.includes('require("../lib/mid")'));
  assert.ok(!entry.includes('require("../lib/mid.mts")'));
  const midTest = fs.readFileSync(path.join(root, "test", "mid.test.js"), "utf8");
  assert.ok(midTest.includes('require("../lib/mid")'));
  assert.ok(!midTest.includes("mid.mts"));
  const tsconfig = JSON.parse(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"));
  assert.ok(tsconfig.include.includes("lib/leaf.mts"));
  assert.ok(tsconfig.include.includes("lib/mid.js"));
  assert.ok(!tsconfig.include.includes("lib/mid.mts"));
});

test("a commented tsconfig plans and is edited without reformatting", () => {
  const root = makeFixtureRepo();
  const tsconfigPath = path.join(root, "tsconfig.json");
  const parsed = JSON.parse(fs.readFileSync(tsconfigPath, "utf8"));
  const rewritten = `// build config\n${JSON.stringify(parsed, null, 4)}\n`;
  fs.writeFileSync(tsconfigPath, rewritten);
  execFileSync("git", ["add", "-A"], { cwd: root });
  const plan = runBin(["--plan", "lib"], root);
  assert.match(plan, /READY\s+lib\/leaf\.js -> lib\/leaf\.mts/);
  assert.doesNotMatch(plan, /CONFIG\s+tsconfig\.json/);
  runBin(["--write", "lib/leaf.js"], root);
  const after = fs.readFileSync(tsconfigPath, "utf8");
  assert.ok(after.startsWith("// build config\n"));
  assert.equal(after, rewritten.replace('"lib/leaf.js"', '"lib/leaf.mts"'));
  assert.ok(after.includes('"lib/leaf.mts"'));
  assert.ok(!after.includes('"lib/leaf.js"'));
});

test("a syntactically broken tsconfig is reported as a CONFIG error", () => {
  const root = makeFixtureRepo();
  fs.writeFileSync(path.join(root, "tsconfig.json"), '{ "include": ["lib/leaf.js"\n');
  const result = runBinAllowFail(["--plan", "lib"], root);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /CONFIG\s+tsconfig\.json:\d+:\d+ TS\d+/);
  assert.ok(fs.existsSync(path.join(root, "lib", "leaf.js")));
});

test("an out-of-scope js file argument is reported with the scope and the --ts alternative", () => {
  const root = makeFixtureRepo();
  fs.mkdirSync(path.join(root, "docs"));
  fs.writeFileSync(path.join(root, "docs", "foo.js"), `"use strict";\nmodule.exports = {};\n`);
  const { status, stdout } = runBinAllowFail(["--plan", "docs/foo.js"], root);
  assert.equal(status, 1);
  assert.match(
    stdout,
    /SKIPPED {2}docs\/foo\.js is outside the default scope \(lib\/, scripts\/, test\/\); --ts covers every file the tsconfig program checks/,
  );
  assert.match(stdout, /SUMMARY {2}targets=0/);
});

test("batched renames plus one git add keep the migration history-traceable", () => {
  const root = makeFixtureRepo();
  fs.writeFileSync(
    path.join(root, "lib", "leaf.js"),
    `// @ts-check
"use strict";

/**
 * Doubles a number.
 * @param {number} n the input
 * @returns {number} twice the input
 */
function double(n) {
  const steps = [];
  for (let i = 0; i < n; i += 1) {
    steps.push(i * 2);
  }
  const total = steps.reduce((acc, v) => acc + v, 0);
  return total + n * 2;
}

module.exports = { double };
`,
  );
  const git = ["-c", "user.email=t@example.com", "-c", "user.name=t"];
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "base"], { cwd: root });
  const result = runBinAllowFail(["--write", "lib/leaf.js"], root);
  assert.equal(result.status, 0);

  const staged = execFileSync("git", ["diff", "--cached", "--name-status", "-M"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.match(staged, /^R\d+\s+lib\/leaf\.js\s+lib\/leaf\.mts$/m);

  execFileSync("git", [...git, "commit", "-q", "-m", "migrate"], { cwd: root });
  const history = execFileSync(
    "git",
    ["log", "--follow", "--format=%s", "--", "lib/leaf.mts"],
    { cwd: root, encoding: "utf8" },
  );
  assert.ok(history.includes("base"));
});

test("staging touches only the migrated pair, the consumers, and the configs", () => {
  const root = makeFixtureRepo();
  const git = ["-c", "user.email=t@example.com", "-c", "user.name=t"];
  fs.writeFileSync(path.join(root, "user-file.js"), "module.exports = 1;\n");
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "base"], { cwd: root });
  fs.writeFileSync(path.join(root, "NOTES.md"), "user notes\n");
  fs.writeFileSync(path.join(root, "user-file.js"), "module.exports = 2;\n");

  const result = runBinAllowFail(["--write", "lib/leaf.js"], root);
  assert.equal(result.status, 0);

  const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  assert.match(status, /^\?\? NOTES\.md$/m);
  assert.match(status, /^ M user-file\.js$/m);
  assert.match(status, /^D {2}lib\/leaf\.js$/m);
  assert.match(status, /^A {2}lib\/leaf\.mts$/m);
  assert.doesNotMatch(status, /^A {2}NOTES\.md$/m);
  assert.doesNotMatch(status, /^M {2}user-file\.js$/m);
});

test("a tracked source with a non-ascii name migrates through the batched preflight", () => {
  const root = makeFixtureRepo();
  fs.writeFileSync(
    path.join(root, "lib", "caf\u00e9.js"),
    `// @ts-check
"use strict";

/**
 * Doubles.
 * @param {number} n the input
 * @returns {number} twice
 */
function twice(n) {
  return n * 2;
}

module.exports = { twice };
`,
  );
  execFileSync("git", ["add", "-A"], { cwd: root });

  const result = runBinAllowFail(["--write", "lib/caf\u00e9.js"], root);
  assert.equal(result.status, 0);
  assert.ok(!fs.existsSync(path.join(root, "lib", "caf\u00e9.js")));
  assert.ok(fs.existsSync(path.join(root, "lib", "caf\u00e9.mts")));
});

test("a conflicted source with a non-ascii name is refused as unmerged", () => {
  const root = makeFixtureRepo();
  const accented = path.join(root, "lib", "caf\u00e9.js");
  fs.writeFileSync(
    accented,
    `// @ts-check
"use strict";

/**
 * Doubles.
 * @param {number} n the input
 * @returns {number} twice
 */
function twice(n) {
  return n * 2;
}

module.exports = { twice };
`,
  );
  const original = fs.readFileSync(accented, "utf8");
  const git = ["-c", "user.email=t@example.com", "-c", "user.name=t"];
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "base"], { cwd: root });
  execFileSync("git", ["checkout", "-q", "-b", "other"], { cwd: root });
  fs.writeFileSync(accented, `${original}// theirs\n`);
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "theirs"], { cwd: root });
  execFileSync("git", ["checkout", "-q", "-"], { cwd: root });
  fs.writeFileSync(accented, `${original}// ours\n`);
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "ours"], { cwd: root });
  try {
    execFileSync("git", [...git, "merge", "other"], { cwd: root, stdio: "ignore" });
  } catch {
    // the merge is expected to conflict on the accented source
  }
  fs.writeFileSync(accented, original);

  const result = runBinAllowFail(["--write", "lib/caf\u00e9.js"], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /preflight failed: move lib\/caf\u00e9\.js lib\/caf\u00e9\.mts: unmerged; resolve the conflict first/);
  assert.ok(fs.existsSync(accented));
});


test("a rename covered only by a .js glob flags config-excluded in the default mode", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unjsdoc-e2e-"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "globrepo", version: "1.0.0" }),
  );
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { allowJs: true, checkJs: true, strict: true, noEmit: true },
      include: ["test/**/*.js"],
    }),
  );
  fs.mkdirSync(path.join(root, "test"));
  fs.writeFileSync(
    path.join(root, "test", "cover.js"),
    `/**
 * @param {number} n
 * @returns {number}
 */
function sq(n) { return n * n; }
module.exports = { sq };
`,
  );
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A"], {
    cwd: root,
  });
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init"],
    { cwd: root },
  );
  const { status, stdout } = runBinAllowFail(["--write", "test/cover.js"], root);
  assert.match(stdout, /FLAGGED\s+test\/cover\.js/);
  assert.match(stdout, /config-excluded: test\/cover\.mts is not matched by tsconfig\.json after the rename \(review: test\/\*\*\/\*\.js\)/);
  assert.equal(status, 1);
  assert.ok(fs.existsSync(path.join(root, "test", "cover.js")));
});

test("a relative require that resolves to nothing flags unresolved-relative in the default mode", () => {
  const root = makeFixtureRepo();
  fs.writeFileSync(
    path.join(root, "lib", "use.js"),
    `"use strict";\nconst dep = require("./missing.js");\nmodule.exports = { dep };\n`,
  );
  const { stdout } = runBinAllowFail(["--plan", "lib/use.js"], root);
  assert.match(stdout, /FLAGGED\s+lib\/use\.js/);
  assert.match(stdout, /unresolved-relative: require\("\.\/missing\.js"\) resolves to nothing/);
  const waived = runBin(["--plan", "--allow-flags=unresolved-relative", "lib/use.js"], root);
  assert.match(waived, /READY\*\s+lib\/use\.js \(allowed flags: unresolved-relative\)/);
});

test("an unmerged consumer file aborts the write before any rename", () => {
  const root = makeFixtureRepo();
  const git = ["-c", "user.email=t@example.com", "-c", "user.name=t"];
  const consumerPath = path.join(root, "scripts", "entry.js");
  const original = fs.readFileSync(consumerPath, "utf8");
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "base"], { cwd: root });
  execFileSync("git", ["checkout", "-q", "-b", "other"], { cwd: root });
  fs.writeFileSync(consumerPath, `${original}// theirs\n`);
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "theirs"], { cwd: root });
  execFileSync("git", ["checkout", "-q", "-"], { cwd: root });
  fs.writeFileSync(consumerPath, `${original}// ours\n`);
  execFileSync("git", [...git, "add", "-A"], { cwd: root });
  execFileSync("git", [...git, "commit", "-q", "-m", "ours"], { cwd: root });
  try {
    execFileSync("git", [...git, "merge", "other"], { cwd: root, stdio: "ignore" });
  } catch {
    // the merge is expected to conflict on the consumer
  }
  const result = runBinAllowFail(["--write", "lib/leaf.js"], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /preflight failed: scripts\/entry\.js is unmerged; resolve the conflict first/);
  assert.ok(fs.existsSync(path.join(root, "lib", "leaf.js")));
  assert.ok(!fs.existsSync(path.join(root, "lib", "leaf.mts")));
});

test("package.json script edits match whole path tokens only", () => {
  const root = makeFixtureRepo();
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "base"],
    { cwd: root },
  );
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: "mini-repo",
        private: true,
        type: "commonjs",
        scripts: {
          sibling: "node lib/leaf.jsx",
          backup: "cp lib/leaf.js lib/leaf.js.bak",
          real: "node lib/leaf.js",
        },
      },
      null,
      2,
    ),
  );
  const plan = runBin(["--plan", "lib/leaf.js"], root);
  assert.match(plan, /real: node lib\/leaf\.js -> node lib\/leaf\.mts/);
  assert.match(plan, /backup: cp lib\/leaf\.js lib\/leaf\.js\.bak -> cp lib\/leaf\.mts lib\/leaf\.js\.bak/);
  assert.ok(!plan.includes("sibling:"));
  runBin(["--write", "lib/leaf.js"], root);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.scripts.sibling, "node lib/leaf.jsx");
  assert.equal(pkg.scripts.backup, "cp lib/leaf.mts lib/leaf.js.bak");
  assert.equal(pkg.scripts.real, "node lib/leaf.mts");
});

test("a gitignored destination aborts the write before any rename", () => {
  const root = makeFixtureRepo();
  fs.writeFileSync(path.join(root, ".gitignore"), "*.mts\n");
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A"], {
    cwd: root,
  });
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "gitignore"],
    { cwd: root },
  );
  const result = runBinAllowFail(["--write", "lib/leaf.js"], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /preflight failed: lib\/leaf\.mts is gitignored/);
  assert.ok(fs.existsSync(path.join(root, "lib", "leaf.js")));
});

test("a tracked source with a quote in its name migrates through the preflight", () => {
  const root = makeFixtureRepo();
  const quotedPath = path.join(root, "lib", 'a"b.js');
  fs.writeFileSync(quotedPath, `"use strict";\nmodule.exports = {};\n`);
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A"], {
    cwd: root,
  });
  const out = runBin(["--plan", 'lib/a"b.js'], root);
  assert.match(out, /READY\s+lib\/a"b\.js -> lib\/a"b\.mts/);
  runBin(["--write", 'lib/a"b.js'], root);
  assert.ok(fs.existsSync(path.join(root, "lib", 'a"b.mts')));
  assert.ok(!fs.existsSync(quotedPath));
});

test("plan-mode json previews the same applied and deferred split as --write", () => {
  const root = makeFixtureRepo();
  fs.writeFileSync(
    path.join(root, "lib", "mixed.js"),
    `/** @enum {number} */\nconst statuses = {};\nmodule.exports = { statuses };\n`,
  );
  fs.writeFileSync(
    path.join(root, "scripts", "entry.js"),
    `// @ts-check\n"use strict";\n\nconst { double } = require("../lib/leaf");\nconst { statuses } = require("../lib/mixed");\n\ndouble(2);\nconsole.log(statuses);\n`,
  );
  const tsconfig = JSON.parse(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"));
  tsconfig.include.push("lib/mixed.js");
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify(tsconfig, null, 2));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      {
        name: "mini-repo",
        private: true,
        type: "commonjs",
        scripts: { check: "node lib/leaf.js && node lib/mixed.js" },
      },
      null,
      2,
    ),
  );
  const { status, stdout } = runBinAllowFail(
    ["--format", "json", "--plan", "lib/leaf.js", "lib/mixed.js"],
    root,
  );
  assert.equal(status, 0);
  const report = JSON.parse(stdout);
  const leafRewrite = report.consumerRewrites.find((r: { newSpec: string }) =>
    r.newSpec.endsWith("/leaf.mts"),
  );
  const mixedRewrite = report.consumerRewrites.find((r: { newSpec: string }) =>
    r.newSpec.endsWith("/mixed.mts"),
  );
  assert.equal(leafRewrite.applied, true);
  assert.equal(leafRewrite.needs, undefined);
  assert.equal(mixedRewrite.applied, false);
  assert.equal(mixedRewrite.needs, "lib/mixed.js");
  const deferredPkg = report.packageJsonEdits.find(
    (e: { key: string }) => e.key === "check",
  );
  assert.equal(deferredPkg.applied, false);
  assert.deepEqual(deferredPkg.needs, ["lib/mixed.js"]);
  assert.equal(deferredPkg.to, "node lib/leaf.mts && node lib/mixed.mts");
  const mixedEdit = report.tsconfigEdits.find(
    (e: { from: string }) => e.from === "lib/mixed.js",
  );
  assert.equal(mixedEdit.applied, false);
  assert.equal(mixedEdit.needs, "lib/mixed.js");
  const leafEdit = report.tsconfigEdits.find(
    (e: { from: string }) => e.from === "lib/leaf.js",
  );
  assert.equal(leafEdit.applied, true);
});

test("a default-mode plan completes with several ready targets in one pass", () => {
  const root = makeFixtureRepo();
  fs.writeFileSync(
    path.join(root, "lib", "twin.js"),
    `"use strict";\n\n/** Adds one.\n * @param {number} n input\n */\nfunction succ(n) {\n  return n + 1;\n}\n\nmodule.exports = { succ };\n`,
  );
  const tsconfig = JSON.parse(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"));
  tsconfig.include.push("lib/twin.js");
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify(tsconfig, null, 2));
  const { status, stdout } = runBinAllowFail(["--plan", "lib/leaf.js", "lib/twin.js"], root);
  assert.equal(status, 0);
  assert.match(stdout, /READY\s+lib\/leaf\.js -> lib\/leaf\.mts/);
  assert.match(stdout, /READY\s+lib\/twin\.js -> lib\/twin\.mts/);
  assert.match(stdout, /SUMMARY {2}targets=2 ready=2 blocked=0 flagged=0/);
});

test("single-quoted tsconfig entries migrate like double-quoted ones", () => {
  const root = makeFixtureRepo();
  const configPath = path.join(root, "tsconfig.json");
  fs.writeFileSync(configPath, fs.readFileSync(configPath, "utf8").replace('"lib/leaf.js"', "'lib/leaf.js'"));
  runBin(["--write", "lib/leaf.js"], root);
  const after = fs.readFileSync(configPath, "utf8");
  assert.ok(after.includes('"lib/leaf.mts"'), after);
  assert.ok(!after.includes("'lib/leaf'"), after);
});

test("single-quoted package.json script values migrate like double-quoted ones", () => {
  const root = makeFixtureRepo();
  const pkgPath = path.join(root, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.scripts.probe = "PLACEHOLDER";
  fs.writeFileSync(
    pkgPath,
    JSON.stringify(pkg, null, 2).replace('"PLACEHOLDER"', "'node lib/leaf.js'") + "\n",
  );
  runBin(["--write", "lib/leaf.js"], root);
  const after = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  assert.equal(after.scripts.probe, "node lib/leaf.mts");
});

test("staging covers the renamed pair, the rewritten consumer, and the config", () => {
  const root = makeFixtureRepo();
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "base"],
    { cwd: root },
  );
  runBin(["--write", "lib/leaf.js"], root);
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  assert.match(status, /^D {2}lib\/leaf\.js$/m);
  assert.match(status, /^A {2}lib\/leaf\.mts$/m);
  assert.match(status, /^M {2}lib\/mid\.js$/m);
  assert.match(status, /^M {2}tsconfig\.json$/m);
});
